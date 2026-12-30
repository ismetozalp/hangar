#!/usr/bin/env python3
# A stand-in for systemctl that runs the units hangar-buddy writes, as an ordinary
# user: the socket is opened, the first connection starts the service with the socket
# as fd 3, ExecStartPre can refuse, ExecStopPost runs afterwards. No sandbox, no
# accounts — tests/e2e-buddy covers those with the real systemd.
import json, os, re, select, shutil, signal, socket, subprocess, sys, time

ROOT = os.environ["FAKE_SYSTEMD"]
DIRS = [os.environ["HANGAR_UNIT_DIR"]]
at = lambda unit, what: os.path.join(ROOT, unit + "." + what)

def values(unit, key):
    for d in DIRS:
        if os.path.exists(os.path.join(d, unit)):
            text = open(os.path.join(d, unit)).read()
            return re.findall(r"^%s=(.*)$" % key, text, re.M)
    return []

def exists(unit): return any(os.path.exists(os.path.join(d, unit)) for d in DIRS)

def pid_of(unit):
    try:
        pid = int(open(at(unit, "pid")).read()); os.kill(pid, 0)
        return pid
    except (OSError, ValueError):
        return None

def command(unit, key): return [v.lstrip("+").split() for v in values(unit, key)]

def run_service(unit, listeners=()):
    """Start, wait and clean up; the caller is a process of its own."""
    root = os.environ["HANGAR_RUNTIME_ROOT"]
    name = (values(unit, "RuntimeDirectory") or [None])[0]
    if name: os.makedirs(os.path.join(root, name), exist_ok=True)
    mounts = []         # a link stands in for each, and like a mount it ends with the service
    for bind in values(unit, "BindPaths"):
        if ":" not in bind: continue        # the same place inside and outside
        src, dst = bind.split(":")
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        if os.path.islink(dst): os.unlink(dst)      # of a service that was killed with its socket
        if not os.path.lexists(dst): os.symlink(src, dst); mounts.append(dst)
    log = open(at(unit, "log"), "a")
    ok = all(subprocess.run(c, stdout=log, stderr=log).returncode == 0 for c in command(unit, "ExecStartPre"))
    if ok:
        def child():
            if listeners:
                high = [os.dup2(l.fileno(), 50 + i) for i, l in enumerate(listeners)]
                for i, fd in enumerate(high): os.dup2(fd, 3 + i)
                os.environ.update(LISTEN_FDS=str(len(listeners)), LISTEN_PID=str(os.getpid()))
        pid = os.fork()
        if pid == 0:
            child()
            os.dup2(log.fileno(), 1); os.dup2(log.fileno(), 2)
            os.execv(command(unit, "ExecStart")[0][0], command(unit, "ExecStart")[0])
        open(at(unit, "started"), "w").write(str(time.clock_gettime(time.CLOCK_MONOTONIC)))
        open(at(unit, "pid"), "w").write(str(pid))
        os.waitpid(pid, 0)
        os.unlink(at(unit, "pid"))
    for dst in mounts: os.unlink(dst)
    for c in command(unit, "ExecStopPost"): subprocess.run(c, stdout=log, stderr=log)
    if name: shutil.rmtree(os.path.join(root, name), ignore_errors=True)     # follows no link
    return ok

def daemon(fn):
    if os.fork(): return
    os.setsid()
    null = os.open(os.devnull, os.O_RDWR)
    for fd in (0, 1, 2): os.dup2(null, fd)
    try: fn()
    finally: os._exit(0)

def start(unit):
    if pid_of(unit) or not exists(unit): return 0 if exists(unit) else 5
    if unit.endswith((".timer", ".path")):     # nothing fires on its own here
        open(at(unit, "pid"), "w").write("1"); return 0
    if unit.endswith(".service"):
        socket_unit = unit[:-8] + ".socket"
        if exists(socket_unit): return 0        # comes up with the first connection
        daemon(lambda: run_service(unit)); return 0
    listeners = []
    for where in values(unit, "ListenStream"):
        if where.startswith("/"):
            if os.path.exists(where): os.unlink(where)
            os.makedirs(os.path.dirname(where), exist_ok=True)
            s, address = socket.socket(socket.AF_UNIX), where
        else:
            host, port = where.rsplit(":", 1)
            s, address = socket.socket(socket.AF_INET6 if ":" in host else socket.AF_INET), (host.strip("[]"), int(port))
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try: s.bind(address)
        except OSError as e: sys.stderr.write("bind: %s\n" % e); return 1
        s.listen(64)
        listeners.append(s)
    def loop():
        open(at(unit, "pid"), "w").write(str(os.getpid()))
        while select.select(listeners, [], []):
            if not run_service(unit[:-7] + ".service", listeners): break
        os.unlink(at(unit, "pid"))
    daemon(loop)
    for s in listeners: s.close()
    for _ in range(100):
        if pid_of(unit): return 0
        time.sleep(0.02)
    return 1

def stop(unit):
    pid = pid_of(unit)
    if pid and pid > 1:
        os.kill(pid, signal.SIGTERM)
        for _ in range(500):
            if not pid_of(unit): break
            time.sleep(0.02)
        post = command(unit, "ExecStopPost")
        if post: time.sleep(0.3)
    if os.path.exists(at(unit, "pid")): os.unlink(at(unit, "pid"))
    return 0

def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    flags = [a for a in sys.argv[1:] if a.startswith("--")]
    with open(os.path.join(ROOT, "calls"), "a") as fh: fh.write(json.dumps(sys.argv[1:]) + "\n")
    verb, units = args[0], args[1:]
    enabled = lambda u: at(u, "enabled")
    code = 0
    for u in units:
        if verb == "start": code |= start(u)
        elif verb == "stop": code |= stop(u)
        elif verb in ("restart", "try-restart"):
            if pid_of(u): stop(u)       # the next connection starts it again
        elif verb == "kill":
            if pid_of(u): os.kill(pid_of(u), signal.SIGHUP)
        elif verb == "is-active": code |= 0 if pid_of(u) or (u.endswith((".timer", ".path")) and os.path.exists(at(u, "pid"))) else 3
        elif verb == "is-enabled": code |= 0 if os.path.exists(enabled(u)) else 1
        elif verb == "enable":
            open(enabled(u), "w").close()
            if "--now" in flags: code |= start(u) if exists(u) else 0
        elif verb == "disable":
            if os.path.exists(enabled(u)): os.unlink(enabled(u))
            if "--now" in flags: stop(u)
        elif verb == "show":
            on = pid_of(u) is not None
            t = float(open(at(u, "started")).read()) if on else 0
            print("ActiveState=%s\nExecMainStartTimestampMonotonic=%d" % ("active" if on else "inactive", t * 1e6))
    return code

sys.exit(main())
