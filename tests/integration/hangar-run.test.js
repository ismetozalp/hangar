// Integration tests for libexec/hangar-run (python3).
//
// hangar-run duplicates a small amount of logic from js/core (repository URL
// construction, retention args) because it must work with no Cockpit session
// present. Duplication is only safe if it is policed, so these tests drive the
// helper's --print-plan mode and assert it agrees with the JavaScript modules.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HELPER = path.join(__dirname, '..', '..', 'libexec', 'hangar-run');
const Repos = require('../../js/core/repos.js');
const Retention = require('../../js/core/retention.js');

function withConfig(repos, jobs, fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-test-'));
    try {
        fs.mkdirSync(path.join(dir, 'repos'), { recursive: true });
        fs.mkdirSync(path.join(dir, 'jobs'), { recursive: true });
        for (const r of repos)
            fs.writeFileSync(path.join(dir, 'repos', r.id + '.json'), JSON.stringify(r));
        for (const j of jobs)
            fs.writeFileSync(path.join(dir, 'jobs', j.id + '.json'), JSON.stringify(j));
        return fn(dir);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

function plan(dir, jobId) {
    const out = execFileSync('python3', [HELPER, jobId, '--print-plan'], {
        env: Object.assign({}, process.env, { HANGAR_CONF_DIR: dir, CREDENTIALS_DIRECTORY: '' }),
        encoding: 'utf8'
    });
    return JSON.parse(out);
}

function runExpectFailure(dir, jobId) {
    try {
        execFileSync('python3', [HELPER, jobId, '--print-plan'], {
            env: Object.assign({}, process.env, { HANGAR_CONF_DIR: dir }),
            encoding: 'utf8', stdio: 'pipe'
        });
        return null;
    } catch (e) {
        return { code: e.status, stderr: String(e.stderr || '') };
    }
}

const LOCAL_REPO = { id: 'main', kind: 'local', path: '/srv/backup' };
const SIMPLE_JOB = {
    id: 'nightly', repo: 'main',
    sources: [{ kind: 'filesystem', paths: ['/home', '/etc'], excludes: ['*.tmp'] }],
    retention: { hourly: 24, daily: 30, weekly: 52, monthly: 12 }
};

test('builds a backup command for a local repository', () => {
    withConfig([LOCAL_REPO], [SIMPLE_JOB], (dir) => {
        const p = plan(dir, 'nightly');
        assert.deepEqual(p.backup.slice(0, 2), ['restic', '-r']);
        assert.equal(p.backup[2], '/srv/backup');
        assert.ok(p.backup.includes('backup'));
        assert.ok(p.backup.includes('--json'));
        assert.deepEqual(p.backup.slice(-3), ['--', '/home', '/etc']);
        assert.ok(p.backup.includes('--exclude'));
        assert.ok(p.backup.includes('*.tmp'));
    });
});

test('drains Restic stderr while reading the backup summary', () => {
    const script = `import runpy, sys
runner = runpy.run_path(sys.argv[1])
code, summary, _, diagnostic = runner["stream_restic"](
    [sys.executable, "-c", 'import json, sys; sys.stderr.write("x" * 256000); print(json.dumps({"message_type": "summary"}))'],
    None, "backup")
assert code == 0 and summary["message_type"] == "summary" and len(diagnostic) == 256000
`;
    execFileSync('python3', ['-c', script, HELPER], { timeout: 5000, stdio: 'pipe' });
});

test('an error line of restic that is JSON but no object does not end the run', () => {
    const script = `import runpy, sys
runner = runpy.run_path(sys.argv[1])
code, summary, _, _ = runner["stream_restic"](
    [sys.executable, "-c", 'import json, sys; sys.stderr.write("null\\\\n12\\\\n[]\\\\n"); print(json.dumps({"message_type": "summary"}))'],
    None, "backup")
assert code == 0 and summary["message_type"] == "summary"
`;
    execFileSync('python3', ['-c', script, HELPER], { timeout: 5000, stdio: 'pipe' });
});

test('the password file follows the name of the repository file, not an id written in it', () => {
    withConfig([LOCAL_REPO], [SIMPLE_JOB], (dir) => {
        const file = path.join(dir, 'repos', 'main.json');
        fs.writeFileSync(file, JSON.stringify({ ...LOCAL_REPO, id: '../../elsewhere/other' }));
        const p = plan(dir, 'nightly');
        assert.equal(p.backup[p.backup.indexOf('--password-file') + 1], path.join(dir, 'repos', 'main.key'));
    });
});

test('password file falls back to the on-disk key when no credential is present', () => {
    withConfig([LOCAL_REPO], [SIMPLE_JOB], (dir) => {
        const p = plan(dir, 'nightly');
        const i = p.backup.indexOf('--password-file');
        assert.ok(i > 0);
        assert.equal(p.backup[i + 1], path.join(dir, 'repos', 'main.key'));
    });
});

// What follows the host and the mark of the job.
function policyOf(forget) {
    const at = forget.indexOf('--prune') + 1;
    assert.deepEqual(forget.slice(at, at + 3).concat(forget[at + 3].replace(/=.*/, '=')),
        ['--host', os.hostname(), '--tag', Retention.JOB_TAG]);
    return forget.slice(at + 4);
}

test('a snapshot carries the mark of its job, and only those with it are thinned', () => {
    // The id is the name of the file, like for a repository.
    withConfig([LOCAL_REPO], [SIMPLE_JOB], (dir) => {
        fs.writeFileSync(path.join(dir, 'jobs', 'nightly.json'), JSON.stringify({ ...SIMPLE_JOB, id: 'other' }));
        const p = plan(dir, 'nightly');
        for (const argv of [p.backup, p.forget]) {
            assert.equal(argv[argv.indexOf('--tag') + 1], Retention.jobTag('nightly'));
            assert.equal(argv[argv.indexOf('--host') + 1], os.hostname());
        }
    });
});

test('a printed plan does not show the password in the URL of a REST server', () => {
    const urls = { 'https://me:s3cret@rest.example:8000/r@1/': 'rest:https://rest.example:8000/r@1/',
        'https://rest.example:8000/a@b/': 'rest:https://rest.example:8000/a@b/' };
    for (const [url, shown] of Object.entries(urls)) {
        const repo = { id: 'main', kind: 'rest', url, sizeLimit: '1 GB' };
        withConfig([repo], [SIMPLE_JOB], (dir) => {
            const p = plan(dir, 'nightly');
            assert.doesNotMatch(JSON.stringify(p), /s3cret/);
            for (const argv of [p.backup, p.forget, p.unmarked.select, p.guard.stats]) assert.equal(argv[2], shown);
        });
    }
});

test('forget command carries the retention policy and --prune', () => {
    withConfig([LOCAL_REPO], [SIMPLE_JOB], (dir) => {
        const p = plan(dir, 'nightly');
        assert.ok(p.forget.includes('forget'));
        assert.ok(p.forget.includes('--keep-hourly'));
        assert.ok(p.forget.includes('24'));
        assert.ok(p.forget.includes('--group-by'));
        assert.ok(p.forget.includes('host,paths'));
        // One command: forget takes an exclusive lock of its own, so splitting
        // --prune out of it only adds a second operation to be blocked.
        assert.ok(p.forget.includes('--prune'));
    });
});

test('retention args agree with js/core/retention.js', () => {
    // The contract this whole file exists to police.
    withConfig([LOCAL_REPO], [SIMPLE_JOB], (dir) => {
        const p = plan(dir, 'nightly');
        const jsArgs = Retention.toArgs(SIMPLE_JOB.retention);
        const pyArgs = policyOf(p.forget);
        assert.deepEqual(pyArgs, jsArgs,
            'python and javascript disagree on retention args');
    });
});

test('repository URLs agree with js/core/repos.js for every backend', () => {
    const backends = [
        { id: 'r-local',  kind: 'local',  path: '/srv/b' },
        { id: 'r-sftp',   kind: 'sftp',   user: 'bak', host: 'nas.lan', path: '/vol/b' },
        { id: 'r-rest',   kind: 'rest',   url: 'https://rest.lan:8000/' },
        { id: 'r-s3',     kind: 's3',     endpoint: 's3.eu-west-1.amazonaws.com', bucket: 'buck' },
        // 'prefix' (a key prefix inside a bucket) is deliberately a different field
        // from 'path' (a filesystem path). Conflating them is the drift this test
        // caught between the JS and Python implementations.
        { id: 'r-b2',     kind: 'b2',     bucket: 'buck', prefix: 'p' },
        { id: 'r-azure',  kind: 'azure',  container: 'cont', prefix: 'p' },
        { id: 'r-gs',     kind: 'gs',     bucket: 'buck', prefix: 'p' },
        { id: 'r-rclone', kind: 'rclone', remote: 'wasabi', prefix: 'p' },
        // Empty prefixes must not produce a trailing colon.
        { id: 'r-b2-bare',     kind: 'b2',     bucket: 'buck' },
        { id: 'r-rclone-bare', kind: 'rclone', remote: 'wasabi' },
        { id: 's3-prefixed',   kind: 's3', endpoint: 's3.amazonaws.com', bucket: 'b', prefix: 'hosts/db01' }
    ];
    // Keyed on the repo id, not the kind — several kinds appear more than once here.
    const jobs = backends.map((r) => ({
        id: 'j-' + r.id, repo: r.id,
        sources: [{ kind: 'filesystem', paths: ['/home'] }],
        retention: { daily: 7 }
    }));

    withConfig(backends, jobs, (dir) => {
        for (const r of backends) {
            const p = plan(dir, 'j-' + r.id);
            assert.equal(p.backup[2], Repos.buildUrl(r),
                'URL mismatch for repository ' + r.id + ' (kind ' + r.kind + ')');
        }
    });
});

test('a job with no retention policy produces no forget command', () => {
    const job = Object.assign({}, SIMPLE_JOB, { id: 'noret', retention: null });
    withConfig([LOCAL_REPO], [job], (dir) => {
        assert.equal(plan(dir, 'noret').forget, null);
    });
});

test('a retention policy that keeps nothing is refused, not silently obeyed', () => {
    // Running `forget` with no --keep flags would delete every snapshot. This is the
    // most destructive possible bug in a backup tool, so it must fail loudly.
    const job = Object.assign({}, SIMPLE_JOB, { id: 'empty', retention: { daily: 0 } });
    withConfig([LOCAL_REPO], [job], (dir) => {
        const res = runExpectFailure(dir, 'empty');
        assert.ok(res, 'helper should have exited non-zero');
        assert.equal(res.code, 1);
        assert.match(res.stderr, /keep no snapshots/);
    });
});

test('a job with no paths is refused', () => {
    const job = { id: 'nopaths', repo: 'main', sources: [{ kind: 'filesystem', paths: [] }] };
    withConfig([LOCAL_REPO], [job], (dir) => {
        const res = runExpectFailure(dir, 'nopaths');
        assert.equal(res.code, 1);
        assert.match(res.stderr, /no paths/);
    });
});

test('an unsupported source kind is refused rather than silently skipped', () => {
    // Silently ignoring a kind the helper does not implement would produce a backup
    // that looks successful while containing nothing the user asked for. ('libvirt'
    // was the example here until v2 implemented it; the invariant is the same.)
    const job = { id: 'vm', repo: 'main', sources: [{ kind: 'zfs-dataset', paths: ['/x'] }] };
    withConfig([LOCAL_REPO], [job], (dir) => {
        const res = runExpectFailure(dir, 'vm');
        assert.equal(res.code, 1);
        assert.match(res.stderr, /unsupported source kind/);
    });
});

test('a missing job file is a configuration error', () => {
    withConfig([LOCAL_REPO], [], (dir) => {
        const res = runExpectFailure(dir, 'ghost');
        assert.equal(res.code, 1);
        assert.match(res.stderr, /not found/);
    });
});

test('malformed job JSON is reported as a config error, not a crash', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-test-'));
    try {
        fs.mkdirSync(path.join(dir, 'jobs'), { recursive: true });
        fs.mkdirSync(path.join(dir, 'repos'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'jobs', 'bad.json'), '{ not json');
        const res = runExpectFailure(dir, 'bad');
        assert.equal(res.code, 1);
        assert.match(res.stderr, /not valid JSON/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('a job naming a nonexistent repository is a configuration error', () => {
    const job = Object.assign({}, SIMPLE_JOB, { id: 'orphan', repo: 'gone' });
    withConfig([], [job], (dir) => {
        const res = runExpectFailure(dir, 'orphan');
        assert.equal(res.code, 1);
    });
});

test('backend credentials are exported as environment, never as CLI arguments', () => {
    // Anything on argv is visible in `ps` to every user on the box.
    const repo = {
        id: 'main', kind: 's3', endpoint: 'backup.example', bucket: 'snapshots',
        credentials: { AWS_ACCESS_KEY_ID: 'AKIA', AWS_SECRET_ACCESS_KEY: 'shhh' }
    };
    withConfig([repo], [SIMPLE_JOB], (dir) => {
        const p = plan(dir, 'nightly');
        // Names only: a printed plan ends up in bug reports.
        assert.deepEqual(p.env, { AWS_ACCESS_KEY_ID: '***', AWS_SECRET_ACCESS_KEY: '***' });
        assert.ok(!JSON.stringify(p).includes('shhh'));
        assert.ok(!p.backup.join(' ').includes('shhh'));
        assert.ok(!(p.forget || []).join(' ').includes('shhh'));
    });
});

test('per-source and per-job tags both reach the backup command', () => {
    const job = {
        id: 'tagged', repo: 'main', tags: ['nightly'],
        sources: [{ kind: 'filesystem', paths: ['/home'], tags: ['home'] }],
        retention: { daily: 7 }
    };
    withConfig([LOCAL_REPO], [job], (dir) => {
        const p = plan(dir, 'tagged');
        assert.ok(p.backup.includes('home'));
        assert.ok(p.backup.includes('nightly'));
    });
});

test('oneFileSystem and excludeFile are honoured', () => {
    const job = {
        id: 'flags', repo: 'main',
        sources: [{
            kind: 'filesystem', paths: ['/'], oneFileSystem: true,
            excludeFile: '/etc/hangar/excludes.txt'
        }],
        retention: { daily: 7 }
    };
    withConfig([LOCAL_REPO], [job], (dir) => {
        const p = plan(dir, 'flags');
        assert.ok(p.backup.includes('--one-file-system'));
        assert.ok(p.backup.includes('--exclude-file'));
        assert.ok(p.backup.includes('/etc/hangar/excludes.txt'));
    });
});

test('paths containing spaces and unicode survive as single argv entries', () => {
    const job = {
        id: 'weird', repo: 'main',
        sources: [{ kind: 'filesystem', paths: ['/home/a b', '/srv/veriler/çöp'] }],
        retention: { daily: 7 }
    };
    withConfig([LOCAL_REPO], [job], (dir) => {
        const p = plan(dir, 'weird');
        assert.ok(p.backup.includes('/home/a b'));
        assert.ok(p.backup.includes('/srv/veriler/çöp'));
    });
});

test('the systemd credential is preferred over the on-disk key when present', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-test-'));
    const creds = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-creds-'));
    try {
        fs.mkdirSync(path.join(dir, 'repos'), { recursive: true });
        fs.mkdirSync(path.join(dir, 'jobs'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'repos', 'main.json'), JSON.stringify(LOCAL_REPO));
        fs.writeFileSync(path.join(dir, 'jobs', 'nightly.json'), JSON.stringify(SIMPLE_JOB));
        fs.writeFileSync(path.join(creds, 'hangar-repo-main'), 'secret');

        const out = execFileSync('python3', [HELPER, 'nightly', '--print-plan'], {
            env: Object.assign({}, process.env, {
                HANGAR_CONF_DIR: dir, CREDENTIALS_DIRECTORY: creds
            }),
            encoding: 'utf8'
        });
        const p = JSON.parse(out);
        const i = p.backup.indexOf('--password-file');
        assert.equal(p.backup[i + 1], path.join(creds, 'hangar-repo-main'));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(creds, { recursive: true, force: true });
    }
});

// --- the unwind survives the run being killed -------------------------------
//
// The rest of this file drives --print-plan, which is a dry run. These two
// spawn the helper for real against stub binaries, because what is being tested
// is what happens to a container when the process is stopped mid-backup — and
// that is not visible in a plan.
//
// `systemctl stop`, a unit that overruns TimeoutStartSec, and a host shutdown
// during a nightly run all deliver SIGTERM. Python's default disposition for it
// kills the process outright, with no `finally` — so the container that was
// stopped for the copy is never started again. A database left down because a
// backup was interrupted is the one outcome the design calls worse than a
// failed backup, and an operator reaches it by typing an ordinary command.

const { spawn } = require('node:child_process');

const KILLABLE_JOB = {
    id: 'vols', repo: 'main', retention: { daily: 7 },
    sources: [{
        id: 'db', kind: 'container', volumes: ['pgdata'],
        user: 'root', consistency: 'stop', containers: ['postgres']
    }]
};

// Answers `volume inspect` the way both runtimes really do (a JSON array) and
// logs every call, so the unwind can be asserted rather than assumed.
const PODMAN_STUB = `#!/bin/sh
echo "podman $*" >> "$HANGAR_TEST_CMD_LOG"
if [ "$1" = "volume" ] && [ "$2" = "inspect" ]; then
  printf '[{"Name":"%s","Mountpoint":"/stub/%s/_data"}]\\n' "$3" "$3"
fi
exit 0
`;

// A backup that never finishes on its own. The signal is what ends this run.
// `exec` matters: without it the shell stays as an extra layer, hangar-run's
// kill lands on the shell, and the orphaned sleep keeps the inherited stdout
// pipe open — which would hang the test runner rather than the helper.
const RESTIC_STUB_HANGS = `#!/bin/sh
echo "restic $*" >> "$HANGAR_TEST_CMD_LOG"
exec sleep 60
`;

// Async on purpose: these two tests await a signalled child, so a synchronous
// finally would delete the stub directory out from under the run it set up.
async function withStubHost(job, stubs, fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-sig-'));
    try {
        fs.mkdirSync(path.join(dir, 'repos'), { recursive: true });
        fs.mkdirSync(path.join(dir, 'jobs'), { recursive: true });
        const bin = path.join(dir, 'bin');
        fs.mkdirSync(bin, { recursive: true });
        fs.writeFileSync(path.join(dir, 'repos', 'main.json'), JSON.stringify(LOCAL_REPO));
        fs.writeFileSync(path.join(dir, 'jobs', job.id + '.json'), JSON.stringify(job));
        for (const [name, body] of Object.entries(stubs)) {
            fs.writeFileSync(path.join(bin, name), body);
            fs.chmodSync(path.join(bin, name), 0o755);
        }
        const log = path.join(dir, 'commands.log');
        fs.writeFileSync(log, '');
        return await fn({
            dir,
            env: Object.assign({}, process.env, {
                HANGAR_CONF_DIR: dir,
                HANGAR_STATE_DIR: path.join(dir, 'state'),
                CREDENTIALS_DIRECTORY: '',
                HANGAR_TEST_CMD_LOG: log,
                PATH: bin + ':' + process.env.PATH
            }),
            commands: () => fs.readFileSync(log, 'utf8').split('\n').filter((l) => l !== ''),
            state: () => {
                const p = path.join(dir, 'state', job.id + '.json');
                return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null;
            }
        });
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

// Starts the helper, waits until the log shows restic is running, then delivers
// `sig` and resolves with the exit status. Polling the log rather than sleeping
// a fixed time: the point is to arrive while the backup is in flight.
function runAndSignal(host, sig) {
    return new Promise((resolve, reject) => {
        const child = spawn('python3', [HELPER, 'vols'],
            { env: host.env, stdio: ['ignore', 'pipe', 'pipe'] });
        let stderr = '';
        child.stderr.on('data', (d) => { stderr += d; });
        child.on('error', reject);
        child.on('exit', (code, signal) => resolve({ code, signal, stderr }));

        const deadline = Date.now() + 15000;
        const poll = setInterval(() => {
            if (host.commands().some((c) => c.startsWith('restic '))) {
                clearInterval(poll);
                child.kill(sig);
            } else if (Date.now() > deadline) {
                clearInterval(poll);
                child.kill('SIGKILL');
                reject(new Error('restic never started'));
            }
        }, 50);
    });
}

test('a container stopped for the backup is started again when the run is killed', async () => {
    await withStubHost(KILLABLE_JOB, { podman: PODMAN_STUB, restic: RESTIC_STUB_HANGS },
        async (host) => {
            const result = await runAndSignal(host, 'SIGTERM');
            const commands = host.commands();

            assert.ok(commands.includes('podman stop postgres'),
                'the test never got as far as stopping the container');
            assert.ok(commands.includes('podman start postgres'),
                'SIGTERM left the container stopped: ' + JSON.stringify(commands));
            // Order matters: starting it again before the backup was abandoned
            // would mean the copy ran against a running database after all.
            assert.ok(commands.indexOf('podman start postgres') >
                commands.findIndex((c) => c.startsWith('restic ')));

            // Reported as what it was, and by exiting rather than by dying.
            assert.equal(result.signal, null, 'the helper was killed instead of unwinding');
            assert.equal(result.code, 130);
            assert.match(result.stderr, /backup was interrupted/);
            assert.match(result.stderr, /"kind": "CANCELLED"/);

            // The state marker is what the Jobs screen reads once the journal has
            // rotated, so an interrupted run must leave one.
            const state = host.state();
            assert.ok(state, 'no state file was written for the interrupted run');
            assert.equal(state.kind, 'CANCELLED');
            assert.equal(state.exit_code, 130);
        });
});

test('the same holds for SIGINT, which is what a hand-run helper gets', async () => {
    await withStubHost(KILLABLE_JOB, { podman: PODMAN_STUB, restic: RESTIC_STUB_HANGS },
        async (host) => {
            const result = await runAndSignal(host, 'SIGINT');
            assert.ok(host.commands().includes('podman start postgres'),
                'Ctrl-C left the container stopped');
            assert.equal(result.signal, null);
            assert.equal(result.code, 130);
        });
});

test('a forget that emits a JSON document instead of JSON lines does not crash the run', () => {
    // Found by running hangar for real, not by review. `restic forget --json` emits a
    // single JSON ARRAY, while backup emits JSON *lines* — and the runner streams
    // both through one reader. Calling .get() on a list raised AttributeError AFTER
    // the snapshot had been written, and the handler that kills restic on an early
    // exit then stranded an exclusive lock, so every later run failed REPO_LOCKED
    // until a human ran `restic unlock`. A nightly job would have broken permanently
    // the first time retention ran.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-forget-'));
    const bin = path.join(dir, 'bin');
    try {
        fs.mkdirSync(bin, { recursive: true });
        // A restic stand-in that answers backup with JSON lines and forget with the
        // document form, exactly as the real one does.
        fs.writeFileSync(path.join(bin, 'restic'),
            '#!/bin/sh\n' +
            'for a in "$@"; do [ "$a" = "forget" ] && { printf \'[{"tags":null,"keep":[],"remove":[]}]\\n\'; exit 0; }; done\n' +
            'printf \'{"message_type":"summary","snapshot_id":"deadbeef","files_new":1}\\n\'\n' +
            'exit 0\n', { mode: 0o755 });

        fs.mkdirSync(path.join(dir, 'repos'), { recursive: true });
        fs.mkdirSync(path.join(dir, 'jobs'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'repos', 'main.json'), JSON.stringify(LOCAL_REPO));
        fs.writeFileSync(path.join(dir, 'jobs', 'nightly.json'), JSON.stringify(SIMPLE_JOB));

        const r = require('node:child_process').spawnSync('python3', [HELPER, 'nightly'], {
            env: Object.assign({}, process.env, {
                HANGAR_CONF_DIR: dir,
                HANGAR_STATE_DIR: path.join(dir, 'state'),
                PATH: bin + ':' + process.env.PATH
            }),
            encoding: 'utf8'
        });

        assert.equal(r.status, 0, `run failed: ${r.stderr}`);
        assert.ok(!/Traceback/.test(r.stderr), `the run raised:\n${r.stderr}`);
        assert.ok(!/AttributeError/.test(r.stderr), 'the list-vs-dict crash is back');

        // The run must be recorded as a clean success, not merely "did not crash".
        const state = JSON.parse(fs.readFileSync(path.join(dir, 'state', 'nightly.json'), 'utf8'));
        assert.equal(state.status, 'ok');
        assert.equal(state.exit_code, 0);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

// --- an expired cloud destination is recorded, not just failed ---------------
//
// restic spawns rclone for an `rclone:` repository, so when the destination's
// authorisation lapses the evidence is a line in RESTIC's stderr and nothing
// else — there is no exit code for it. These tests run the helper for real
// against a restic stand-in that fails the way a real one does at 03:00, and
// assert the state file the UI reads in the morning says which failure it was.
//
// The stubs' stderr is the wording rclone and the providers really produce.

const Rclone = require('../../js/core/rclone.js');
const Restic = require('../../js/engine/restic.js');

const RCLONE_REPO = { id: 'main', kind: 'rclone', remote: 'gdrive', prefix: 'backups' };

// A restic that fails the way one does when rclone's token has expired.
const RESTIC_STUB_EXPIRED = '#!/bin/sh\n' +
    "cat >&2 <<'EOS'\n" +
    '2026/07/31 03:00:12 ERROR : backups/db: Failed to copy: failed to open source object: ' +
    'couldn\'t fetch token - maybe it has expired? - refresh with "rclone config reconnect gdrive:"\n' +
    '{"message_type":"exit_error","code":1,"message":"backup failed"}\n' +
    'EOS\n' +
    'exit 1\n';

// The counter-example: same exit code, same HTTP-ish shape, entirely different
// cause. Re-authorising would not free a byte of quota.
const RESTIC_STUB_QUOTA = '#!/bin/sh\n' +
    "echo '403: User Rate Limit Exceeded, userRateLimitExceeded' >&2\n" +
    'exit 1\n';

// A snapshot that WAS written, with an unreadable file — and an expiry-shaped
// line in the noise. Exit 3 must stay exit 3.
const RESTIC_STUB_READ_ERRORS = '#!/bin/sh\n' +
    'printf \'{"message_type":"summary","snapshot_id":"deadbeef","files_new":1}\\n\'\n' +
    'echo "couldn\'t fetch token - maybe it has expired?" >&2\n' +
    'exit 3\n';

function runWithStubRestic(repo, job, stub) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-auth-'));
    const bin = path.join(dir, 'bin');
    try {
        fs.mkdirSync(bin, { recursive: true });
        fs.mkdirSync(path.join(dir, 'repos'), { recursive: true });
        fs.mkdirSync(path.join(dir, 'jobs'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'repos', repo.id + '.json'), JSON.stringify(repo));
        fs.writeFileSync(path.join(dir, 'jobs', job.id + '.json'), JSON.stringify(job));
        fs.writeFileSync(path.join(bin, 'restic'), stub, { mode: 0o755 });

        const r = require('node:child_process').spawnSync('python3', [HELPER, job.id], {
            env: Object.assign({}, process.env, {
                HANGAR_CONF_DIR: dir,
                HANGAR_STATE_DIR: path.join(dir, 'state'),
                CREDENTIALS_DIRECTORY: '',
                PATH: bin + ':' + process.env.PATH
            }),
            encoding: 'utf8'
        });
        const statePath = path.join(dir, 'state', job.id + '.json');
        return {
            status: r.status,
            stderr: r.stderr || '',
            state: fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : null
        };
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

test('an expired destination is recorded as AUTH_EXPIRED in the state file', () => {
    // This is what makes the failure survivable: the UI can show an expired
    // destination in the morning without re-running the backup to find out.
    const job = Object.assign({}, SIMPLE_JOB, { id: 'nightly', repo: 'main' });
    const r = runWithStubRestic(RCLONE_REPO, job, RESTIC_STUB_EXPIRED);

    assert.ok(r.state, 'no state file was written for the failed run');
    assert.equal(r.state.kind, 'AUTH_EXPIRED');
    assert.equal(r.state.status, 'failed');
    assert.equal(r.state.exit_code, 1);
    assert.ok(!/Traceback/.test(r.stderr), 'the run raised:\n' + r.stderr);
});

test('the exit contract is preserved — an expired destination is still exit 2', () => {
    // A recoverable failure is still a failure. The unit must fail, or nothing
    // downstream (systemd, a monitoring check, an operator) ever notices.
    const job = Object.assign({}, SIMPLE_JOB, { id: 'nightly', repo: 'main' });
    const r = runWithStubRestic(RCLONE_REPO, job, RESTIC_STUB_EXPIRED);
    assert.equal(r.status, 2);
    // …and the journal says it in words, not only as a kind.
    assert.match(r.stderr, /authorisation has expired/);
    assert.match(r.stderr, /"kind": "AUTH_EXPIRED"/);
});

test('a quota refusal with the same exit code is NOT recorded as expired', () => {
    // The false positive that matters: it would send the operator to re-authorise
    // a destination that authenticated perfectly, and hide the real cause.
    const job = Object.assign({}, SIMPLE_JOB, { id: 'nightly', repo: 'main' });
    const r = runWithStubRestic(RCLONE_REPO, job, RESTIC_STUB_QUOTA);
    assert.equal(r.status, 2);
    assert.equal(r.state.kind, 'GENERIC');
    assert.equal(/AUTH_EXPIRED/.test(r.stderr), false);
});

test('a written snapshot stays a success even with an expiry-shaped line in the noise', () => {
    // restic exit 3 WROTE the snapshot. Reclassifying it as a fatal expiry would
    // report a backup that happened as one that did not — the one direction of
    // error that costs the most trust.
    const job = { id: 'partial', repo: 'main', retention: null,
        sources: [{ kind: 'filesystem', paths: ['/etc'] }] };
    const r = runWithStubRestic(RCLONE_REPO, job, RESTIC_STUB_READ_ERRORS);
    assert.equal(r.status, 0);
    assert.equal(r.state.status, 'partial');
    assert.equal(r.state.kind, 'READ_ERRORS');
    assert.equal(r.state.snapshot, 'deadbeef');
});

// --- the two implementations of the signal must not drift -------------------
//
// hangar-run duplicates isAuthExpired from js/core/rclone.js because it has to
// run with no Cockpit session and no node present. Duplication is only safe if
// it is policed, so this drives both over the same table — including the whole
// false-positive half, which is the half that costs a user a pointless
// re-authorisation if the two ever disagree.

const SIGNAL_CASES = [
    // Expiry, as rclone and the providers really word it.
    ["couldn't fetch token - maybe it has expired?", true],
    ['refresh with "rclone config reconnect gdrive:"', true],
    ['oauth2: token expired and refresh token is not set', true],
    ['{"error":"invalid_grant","error_description":"Token has been expired or revoked."}', true],
    ['AADSTS700082: The refresh token has expired due to inactivity.', true],
    ['Refresh token has expired', true],
    ['{"error_summary":"expired_access_token/..."}', true],
    ['401 Unauthorized: the bearer token is no longer accepted', true],
    ['googleapi: Error 401: Expected OAuth 2 access token, ..., unauthorized', true],
    ['INVALID_GRANT', true],
    // Not expiry. Every one of these has a different remedy.
    ['401 Unauthorized', false],
    ['403 Forbidden', false],
    ['403 Forbidden: The user does not have permission to access this folder', false],
    ['403: User Rate Limit Exceeded, userRateLimitExceeded', false],
    ['Failed to copy: 403 storageQuotaExceeded', false],
    ['error listing: permission denied', false],
    ['AccessDenied: Access Denied, status code: 403', false],
    ['dial tcp 142.250.0.1:443: i/o timeout', false],
    ['connection refused', false],
    ['no such host', false],
    ['Fatal: wrong password or no key found', false],
    ['write /srv/repo/data/ab: no space left on device', false],
    ['NOTICE: using token from the config file', false],
    ['', false],
    // Per-line pairing: a quota refusal and a token mention are not one fact.
    ['ERROR : db.sql: Failed to copy: 403 Forbidden: storageQuotaExceeded\n' +
        'NOTICE: using token from the config file', false]
];

function pythonAnswers(fn, inputs) {
    const script = [
        'import importlib.util, json, sys',
        'from importlib.machinery import SourceFileLoader',
        'loader = SourceFileLoader("hangar_run", sys.argv[1])',
        'spec = importlib.util.spec_from_loader("hangar_run", loader)',
        'mod = importlib.util.module_from_spec(spec)',
        'loader.exec_module(mod)',
        'data = json.load(sys.stdin)',
        'print(json.dumps([getattr(mod, sys.argv[2])(*args) for args in data]))'
    ].join('\n');
    return JSON.parse(execFileSync('python3', ['-c', script, HELPER, fn], {
        input: JSON.stringify(inputs), encoding: 'utf8'
    }));
}

test('hangar-run agrees with js/core/rclone.js on every expiry signal', () => {
    const answers = pythonAnswers('auth_expired', SIGNAL_CASES.map(([t]) => [t]));
    SIGNAL_CASES.forEach(([text, expected], i) => {
        assert.equal(Rclone.isAuthExpired(text), expected,
            'javascript disagrees with the table: ' + JSON.stringify(text));
        assert.equal(answers[i], expected,
            'python disagrees with the table: ' + JSON.stringify(text));
    });
});

test('hangar-run agrees with js/engine/restic.js on which kind a run gets', () => {
    // Not just the signal — the gate around it. Only GENERIC and UNKNOWN may be
    // refined; 0/3/130 must never be, and 10/11/12 carry restic's own answer.
    const codes = [0, 1, 2, 3, 10, 11, 12, 130, 99];
    const expiry = "couldn't fetch token - maybe it has expired?";
    const quota = '403: User Rate Limit Exceeded, userRateLimitExceeded';
    const pairs = [];
    // What a full REST server and one that is switched off make restic say.
    const full = 'unexpected HTTP response (507): 507 Insufficient Storage';
    const offline = 'dial tcp 192.0.2.7:8000: connect: connection refused';
    codes.forEach((c) => { [expiry, quota, full, offline].forEach((t) => pairs.push([c, t])); });

    const answers = pythonAnswers('classify_run', pairs);
    pairs.forEach(([code, text], i) => {
        assert.equal(answers[i], Restic.classifyExit(code, text).kind,
            'python and javascript disagree for exit ' + code + ' / ' + JSON.stringify(text));
    });
    // And the specific claim, spelled out rather than left to the loop.
    assert.equal(answers[pairs.findIndex(([c, t]) => c === 1 && t === expiry)], 'AUTH_EXPIRED');
    assert.equal(answers[pairs.findIndex(([c, t]) => c === 3 && t === expiry)], 'READ_ERRORS');
    assert.equal(answers[pairs.findIndex(([c, t]) => c === 1 && t === quota)], 'GENERIC');
});

// --- the whole false-positive sweep, driven through BOTH implementations -----
//
// SIGNAL_CASES above is the short table. This is the long one, and it exists
// because a disagreement between the two copies is not a cosmetic drift: the
// editor decides whether the repository shows a "sign in again" button, and the
// runner decides what the 03:00 unit writes into the state file the morning
// after. One saying expiry and the other not is a repository that looks broken
// in one place and fine in the other.
//
// The corpus is the same one tests/unit/rclone.test.js sweeps, so a case added
// in one place must be added in both — deliberately, since it is the AGREEMENT
// that is under test here, not the verdict.

const FALSE_POSITIVE_CORPUS = [
    // Ordinary failures, each with a remedy that is not re-authorising.
    ['error listing: permission denied', false],
    ['Fatal: unable to open repo: stat /srv/repo: permission denied', false],
    ['mkdir /srv/repo/data: permission denied', false],
    ['Failed to copy: 403 storageQuotaExceeded', false],
    ["googleapi: Error 403: The user's Drive storage quota has been exceeded., quotaExceeded", false],
    ['NoSuchBucket: The specified bucket does not exist', false],
    ['ContainerNotFound: The specified container does not exist', false],
    ['Get "https://s3.eu-central-1.amazonaws.com/": dial tcp: lookup s3.eu-central-1.amazonaws.com: no such host', false],
    ['temporary failure in name resolution', false],
    ['dial tcp 10.0.0.5:8000: connect: connection refused', false],
    ['read tcp 10.0.0.2:5000->10.0.0.9:443: read: connection reset by peer', false],
    ['net/http: TLS handshake timeout', false],
    ['x509: certificate signed by unknown authority', false],
    ['Fatal: wrong password or no key found', false],
    ['Fatal: unable to open repository: repository is already locked exclusively by PID 42 on host nas', false],
    ['Fatal: unable to open config file: Stat: file does not exist\nIs there a repository at the following location?', false],
    ['write /srv/repo/data/ab: no space left on device', false],
    ['disk quota exceeded', false],
    ['401 Unauthorized', false],
    ['HTTP/1.1 401 Unauthorized', false],
    ['403 Forbidden', false],
    ['403 Forbidden: The user does not have permission to access this folder', false],
    ['Access Denied', false],
    ['AccessDenied: Access Denied, status code: 403', false],
    ['access_denied', false],
    ['SignatureDoesNotMatch: The request signature we calculated does not match', false],
    ['429 Too Many Requests', false],
    ['403: User Rate Limit Exceeded, userRateLimitExceeded', false],
    ['ERROR : x: Failed to copy: googleapi: Error 429: Rate Limit Exceeded, rateLimitExceeded', false],
    ["couldn't fetch to", false],
    ['inval', false],
    [' garbled��', false],
    ['', false],
    ['   ', false],
    ['\n\n\n', false],
    ['NOTICE: using token from the config file', false],
    // A file NAME is not a diagnosis.
    ['error: lstat /home/alice/token: permission denied', false],
    ['error: open /var/log/token_expired.log: permission denied', false],
    ['error: lstat /srv/oauth2/data: permission denied', false],
    ['error: open /home/bob/bearer.key: permission denied', false],
    ['Fatal: unable to open file /etc/hangar/invalid_grant.json: permission denied', false],
    ['ERROR : secrets/token.json: Failed to copy: 403 Forbidden', false],
    ['ERROR : token/db.sql: Failed to copy: 403 Forbidden', false],
    ['error: lstat ./oauth2/data: permission denied', false],
    ['error: lstat ~/tokens: permission denied', false],
    ['error: lstat ../bearer: permission denied', false],
    ['Get "https://s3.example.com/bucket/token-store/x": 403 Forbidden', false],
    // Per-line pairing.
    ['ERROR : db.sql: Failed to copy: 403 Forbidden: storageQuotaExceeded\n' +
        'NOTICE: using token from the config file', false],
    ['403 Forbidden\nusing token from the config file', false],
    // Line separators. Python's str.splitlines() breaks on all of these and the
    // JavaScript now does too; before it did not, and a bare carriage return —
    // which fills rclone's progress output — joined two unrelated lines into one
    // false expiry on the editor side only.
    ['403 Forbidden\rTransferred: 1 token of many', false],
    ['403 Forbidden\r\nusing token from the config file', false],
    ['403 Forbidden\voauth token', false],
    ['403 Forbidden\foauth token', false],
    ['403 Forbidden\x1coauth token', false],
    ['403 Forbidden\x1doauth token', false],
    ['403 Forbidden\x1eoauth token', false],
    ['403 Forbidden\x85oauth token', false],
    ['403 Forbidden\u2028oauth token', false],
    ['403 Forbidden\u2029oauth token', false],
    ["couldn't fetch\rtoken", false],
    // The genuine article, every wording hangar claims to recognise.
    ["couldn't fetch token - maybe it has expired?", true],
    ['couldn’t fetch token - maybe it has expired?', true],
    ['couldnt fetch token', true],
    ['Failed to create file system for "gd:x": couldn\'t fetch token - maybe it has expired?', true],
    ['refresh with "rclone config reconnect gdrive:"', true],
    ['rclone config reconnect box:', true],
    ['oauth2: token expired and refresh token is not set', true],
    ['invalid_grant', true],
    ['INVALID_GRANT', true],
    ['{"error":"invalid_grant","error_description":"Token has been expired or revoked."}', true],
    ['Token has been expired or revoked.', true],
    ['Refresh token has expired', true],
    ['AADSTS700082: The refresh token has expired due to inactivity.', true],
    ['expired_access_token', true],
    ['{"error_summary":"expired_access_token/..."}', true],
    ['unexpected HTTP status 401: {"error_summary": "expired_access_token/.", ' +
        '"error": {".tag": "expired_access_token"}}', true],
    ['401 Unauthorized: the bearer token is no longer accepted', true],
    ['googleapi: Error 401: Expected OAuth 2 access token, ..., unauthorized', true],
    ['2026/07/31 03:00:12 ERROR : backups/db: Failed to copy: failed to open ' +
        'source object: couldn\'t fetch token - maybe it has expired?', true],
    ['Post "https://oauth2.googleapis.com/token": oauth2: cannot fetch token: 401', true]
];

test('the two expiry implementations agree on the whole false-positive corpus', () => {
    const answers = pythonAnswers('auth_expired', FALSE_POSITIVE_CORPUS.map(([t]) => [t]));
    FALSE_POSITIVE_CORPUS.forEach(([text, expected], i) => {
        assert.equal(Rclone.isAuthExpired(text), expected,
            'js/core/rclone.js disagrees with the table: ' + JSON.stringify(text));
        assert.equal(answers[i], expected,
            'libexec/hangar-run disagrees with the table: ' + JSON.stringify(text));
    });
    // The sweep must not be passable by a function that always answers false.
    assert.ok(FALSE_POSITIVE_CORPUS.filter(([, e]) => e).length >= 18);
    assert.ok(FALSE_POSITIVE_CORPUS.filter(([, e]) => !e).length >= 50);
});

test('the runner answers no, rather than raising, for a stderr that is not text', () => {
    // classify_run() is called on whatever the channel handed back. `text or ""`
    // let a non-string reach .splitlines() and raise an AttributeError out of a
    // classifier whose entire contract is to answer yes or no — and it would have
    // done so on the failure path, where nothing is left to catch it.
    const answers = pythonAnswers('auth_expired', [[null], [123], [true], [[]], [{}], [1.5]]);
    assert.deepEqual(answers, [false, false, false, false, false, false]);
    [null, 123, true, [], {}, 1.5].forEach((v) => {
        assert.equal(Rclone.isAuthExpired(v), false);
    });
});

// Runs the helper for real against the stub host and returns its exit status.
function runStub(host, jobId) {
    try {
        execFileSync('python3', [HELPER, jobId],
            { env: host.env, encoding: 'utf8', stdio: 'pipe' });
        return { code: 0, stderr: '' };
    } catch (e) {
        return { code: e.status, stderr: String(e.stderr || '') };
    }
}

// ------------------------------------------------- prune waits out a lock
//
// restic locks the repository for almost everything, and `prune` needs an
// EXCLUSIVE lock — so retention fails whenever anything else is touching the
// repository. That something is usually ours: an open Hangar tab polls stats
// and diff every few seconds, and a Logbook mount holds a lock for as long as
// it is mounted. Failing outright means old snapshots quietly accumulate.

// exit 11 is EXIT_REPO_LOCKED. Fails the forget twice, then lets it through.
const RESTIC_STUB_LOCKED_TWICE = `#!/bin/sh
echo "restic $*" >> "$HANGAR_TEST_CMD_LOG"
for a in "$@"; do
  if [ "$a" = forget ]; then
    n=$(cat "$HANGAR_TEST_CMD_LOG.tries" 2>/dev/null || echo 0)
    n=$((n + 1)); echo "$n" > "$HANGAR_TEST_CMD_LOG.tries"
    if [ "$n" -le 2 ]; then
      echo "unable to create lock in backend: repository is already locked" >&2
      exit 11
    fi
    echo '[]'; exit 0
  fi
done
echo '{"message_type":"summary","snapshot_id":"deadbeef","files_new":1,"data_added":1}'
exit 0
`;

test('retention waits for a lock to clear instead of giving up', async () => {
    const job = Object.assign({}, SIMPLE_JOB, { id: 'vols' });
    await withStubHost(job, { restic: RESTIC_STUB_LOCKED_TWICE }, async (host) => {
        host.env.HANGAR_PRUNE_LOCK_WAIT = '0';
        const res = runStub(host, job.id);
        assert.equal(res.code, 0, 'a lock that clears is not a failed backup: ' + res.stderr);
        const forgets = host.commands().filter((c) => / forget /.test(c + ' '));
        assert.equal(forgets.length, 3, 'two refusals then the one that worked');
        const state = host.state();
        assert.equal(state.status, 'ok');
    });
});

// Only locks are worth waiting for. Anything else should fail at once rather
// than sit there for two minutes repeating a command that cannot succeed.
const RESTIC_STUB_FORGET_BROKEN = `#!/bin/sh
echo "restic $*" >> "$HANGAR_TEST_CMD_LOG"
for a in "$@"; do
  if [ "$a" = forget ]; then
    echo "Fatal: wrong password" >&2
    exit 1
  fi
done
echo '{"message_type":"summary","snapshot_id":"deadbeef","files_new":1,"data_added":1}'
exit 0
`;

test('a retention failure that is not a lock is not retried', async () => {
    const job = Object.assign({}, SIMPLE_JOB, { id: 'vols' });
    await withStubHost(job, { restic: RESTIC_STUB_FORGET_BROKEN }, async (host) => {
        host.env.HANGAR_PRUNE_LOCK_WAIT = '0';
        const res = runStub(host, job.id);
        assert.equal(res.code, 6, 'the documented exit for a failed prune');
        const forgets = host.commands().filter((c) => / forget /.test(c + ' '));
        assert.equal(forgets.length, 1, 'tried once, reported, stopped');
        assert.equal(host.state().status, 'prune-failed');
    });
});

// ------------------------------------------- retention outlives a Logbook
//
// A Logbook mount holds a repository lock for as long as somebody is browsing,
// and prune needs an exclusive one — so an open tab means old snapshots are
// never thinned. Waiting does not help: a browsing session outlasts any
// patience. hangar's own mount is therefore released, but only after a lock has
// actually blocked the prune, so browsing is never interrupted on spec.

const RESTIC_STUB_LOCKED_ONCE = `#!/bin/sh
echo "restic $*" >> "$HANGAR_TEST_CMD_LOG"
for a in "$@"; do
  if [ "$a" = forget ]; then
    n=$(cat "$HANGAR_TEST_CMD_LOG.tries" 2>/dev/null || echo 0)
    n=$((n + 1)); echo "$n" > "$HANGAR_TEST_CMD_LOG.tries"
    if [ "$n" -le 1 ]; then
      echo "unable to create lock in backend: repository is already locked" >&2
      exit 11
    fi
    echo '[]'; exit 0
  fi
done
echo '{"message_type":"summary","snapshot_id":"deadbeef","files_new":1,"data_added":1}'
exit 0
`;

// A restic that simply works: no locks, nothing to wait for.
const RESTIC_STUB_OK = `#!/bin/sh
echo "restic $*" >> "$HANGAR_TEST_CMD_LOG"
for a in "$@"; do
  if [ "$a" = forget ]; then echo '[]'; exit 0; fi
done
echo '{"message_type":"summary","snapshot_id":"deadbeef","files_new":1,"data_added":1}'
exit 0
`;

const SYSTEMCTL_STUB_MOUNT_ACTIVE = `#!/bin/sh
echo "systemctl $*" >> "$HANGAR_TEST_CMD_LOG"
[ "$1" = is-active ] && exit 0        # yes, the mount is running
exit 0
`;

test('a Logbook mount is released so retention can run', async () => {
    const job = Object.assign({}, SIMPLE_JOB, { id: 'vols' });
    await withStubHost(job, {
        restic: RESTIC_STUB_LOCKED_ONCE,
        systemctl: SYSTEMCTL_STUB_MOUNT_ACTIVE
    }, async (host) => {
        host.env.HANGAR_PRUNE_LOCK_WAIT = '0';
        const res = runStub(host, job.id);
        assert.equal(res.code, 0, 'the backup and its retention both succeed: ' + res.stderr);
        const cmds = host.commands();
        assert.ok(cmds.some((c) => c === 'systemctl stop hangar-mount-main.service'),
            'our own mount is stopped, by name: ' + cmds.filter((c) => c.startsWith('systemctl')).join(' | '));
        assert.equal(cmds.filter((c) => / forget /.test(c + ' ')).length, 2,
            'one refusal, then the retry that worked');
    });
});

const SYSTEMCTL_STUB_NO_MOUNT = `#!/bin/sh
echo "systemctl $*" >> "$HANGAR_TEST_CMD_LOG"
[ "$1" = is-active ] && exit 3        # nothing mounted
exit 0
`;

test('nothing is stopped when the lock is somebody else', async () => {
    const job = Object.assign({}, SIMPLE_JOB, { id: 'vols' });
    await withStubHost(job, {
        restic: RESTIC_STUB_LOCKED_ONCE,
        systemctl: SYSTEMCTL_STUB_NO_MOUNT
    }, async (host) => {
        host.env.HANGAR_PRUNE_LOCK_WAIT = '0';
        runStub(host, job.id);
        assert.ok(!host.commands().some((c) => c.startsWith('systemctl stop')),
            'a lock hangar does not own is waited out, not fought');
    });
});

// A backup that never hits a lock must leave a browsing session alone.
test('an unblocked retention does not disturb the Logbook', async () => {
    const job = Object.assign({}, SIMPLE_JOB, { id: 'vols' });
    await withStubHost(job, {
        restic: RESTIC_STUB_OK,
        systemctl: SYSTEMCTL_STUB_MOUNT_ACTIVE
    }, async (host) => {
        runStub(host, job.id);
        assert.ok(!host.commands().some((c) => c.startsWith('systemctl stop')),
            'no lock, no interruption');
    });
});

// A lock whose owner has died blocks every retention run that follows, for
// ever. Seen on a real repository: a lock thirteen hours old, its PID long
// gone, and every backup since reporting "retention failed". `restic unlock`
// removes exactly those and leaves a live one alone.
const RESTIC_STUB_STALE_LOCK = `#!/bin/sh
echo "restic $*" >> "$HANGAR_TEST_CMD_LOG"
for a in "$@"; do
  if [ "$a" = unlock ]; then echo "successfully removed 1 locks"; exit 0; fi
  if [ "$a" = forget ]; then
    n=$(cat "$HANGAR_TEST_CMD_LOG.tries" 2>/dev/null || echo 0)
    n=$((n + 1)); echo "$n" > "$HANGAR_TEST_CMD_LOG.tries"
    # Blocked until the stale lock is removed.
    if ! grep -q " unlock" "$HANGAR_TEST_CMD_LOG"; then
      echo "unable to create lock in backend: repository is already locked" >&2
      exit 11
    fi
    echo '[]'; exit 0
  fi
done
echo '{"message_type":"summary","snapshot_id":"deadbeef","files_new":1,"data_added":1}'
exit 0
`;

test('a lock left by a dead process is cleared so retention can run', async () => {
    const job = Object.assign({}, SIMPLE_JOB, { id: 'vols' });
    await withStubHost(job, {
        restic: RESTIC_STUB_STALE_LOCK,
        systemctl: SYSTEMCTL_STUB_NO_MOUNT
    }, async (host) => {
        host.env.HANGAR_PRUNE_LOCK_WAIT = '0';
        const res = runStub(host, job.id);
        assert.equal(res.code, 0, 'retention succeeds once the dead lock is gone: ' + res.stderr);
        const cmds = host.commands();
        assert.ok(cmds.some((c) => / unlock$| unlock /.test(c + ' ')),
            'unlock was attempted: ' + cmds.join(' | ').slice(0, 200));
        assert.ok(cmds.filter((c) => / forget /.test(c + ' ')).length >= 2,
            'and the forget was retried afterwards');
    });
});

// unlock only ever removes locks nobody owns, so it must not be withheld — but
// it must also not be the first thing tried on a healthy repository.
test('an unblocked run never unlocks anything', async () => {
    const job = Object.assign({}, SIMPLE_JOB, { id: 'vols' });
    await withStubHost(job, {
        restic: RESTIC_STUB_OK,
        systemctl: SYSTEMCTL_STUB_NO_MOUNT
    }, async (host) => {
        runStub(host, job.id);
        assert.ok(!host.commands().some((c) => / unlock/.test(c)),
            'nothing was blocked, so nothing is unlocked');
    });
});

// ---- backend credentials (issue #4) ---------------------------------------

const ReposUi = require('../../js/features/repos-ui.js');

const formRepo = (kind, fields) => ReposUi.formStateToRepo(kind, Object.assign({ id: 'main' }, fields));
const S3_FIELDS = { endpoint: 's3.example.com', bucket: 'bk', accessKeyId: 'AKIA', secretAccessKey: 'shhh' };
const CREDENTIAL_REPOS = {
    's3 from the form': formRepo('s3', S3_FIELDS),
    'b2 from the form': formRepo('b2', { bucket: 'bk', accountId: 'id', accountKey: 'key' }),
    'azure from the form': formRepo('azure', { container: 'c', accountName: 'n', accountKey: 'key' }),
    'gs from the form': formRepo('gs', { bucket: 'bk', projectId: 'p', keyFile: '/root/gcs.json' }),
    'gs from a hand-written map': { id: 'main', kind: 'gs', bucket: 'b',
        credentials: { GOOGLE_APPLICATION_CREDENTIALS: '/root/gcs.json', GOOGLE_ACCESS_TOKEN: 'shhh', AWS_ACCESS_KEY_ID: 'x' } },
    'a hand-written map': { id: 'main', kind: 's3', endpoint: 'e', bucket: 'b',
        credentials: { AWS_ACCESS_KEY_ID: 'AKIA', AWS_SECRET_ACCESS_KEY: 'shhh' } },
    'both, where the form wins': Object.assign(formRepo('s3', S3_FIELDS),
        { credentials: { AWS_ACCESS_KEY_ID: 'old', AWS_SESSION_TOKEN: 'tok', B2_ACCOUNT_KEY: 'other-backend', HANGAR_TEST_SETTING: 'unrelated' } }),
    'rclone with an encrypted configuration': { id: 'main', kind: 'rclone', remote: 'x',
        credentials: { RCLONE_CONFIG_PASS: 'pw', AWS_PROFILE: 'work', RESTIC_CACERT: '/ca.pem' } },
    'unusable values': { id: 'main', kind: 's3', endpoint: 'e', bucket: 'b', accessKeyId: '  ',
        credentials: { 'A=B': 'x', AWS_SESSION_TOKEN: null, AWS_PROFILE: '', AWS_REGION: ['x'], AWS_OK: true } },
    'values the two languages could read differently': { id: 'main', kind: 'b2', bucket: 'b',
        accountId: true, accountKey: '\u0085',
        credentials: { B2_ACCOUNT_ID: 12345, AWS_A: 1e-7, AWS_B: 1e21, AWS_C: '\ufeff', ['__proto__']: 'x' } },
    'a map that is not one': { id: 'main', kind: 's3', endpoint: 'e', bucket: 'b', credentials: ['x'] }
};

for (const [name, repo] of Object.entries(CREDENTIAL_REPOS)) {
    test('restic gets the same credentials from the runner as from the page: ' + name, async () => {
        const names = ['AWS_', 'B2_', 'AZURE_', 'GOOGLE_', 'RCLONE_', 'RESTIC_CACERT', 'HANGAR_TEST_SETTING'];
        const stub = `#!/bin/sh
env | grep -E '^(${names.join('|')}|A=)' | sort > "$HANGAR_CONF_DIR/env.$(echo "$*" | grep -q ' forget ' && echo forget || echo backup)"
echo '{"message_type":"summary","snapshot_id":"deadbeef"}'
`;
        const hook = (phase) =>
            `env | grep -E '^(${names.join('|')})' > "$HANGAR_CONF_DIR/env.${phase}" || true`;
        const job = { id: 'vols', repo: 'main', retention: { daily: 7 },
            hooks: { pre: hook('pre'), post: hook('post') },
            sources: [{ id: 'src', kind: 'filesystem', paths: ['/etc'] }] };
        await withStubHost(job, { restic: stub }, async (host) => {
            for (const k of Object.keys(host.env)) if (names.some((n) => k.startsWith(n))) delete host.env[k];
            fs.writeFileSync(path.join(host.dir, 'repos', 'main.json'), JSON.stringify(repo));
            const res = require('node:child_process').spawnSync('python3', [HELPER, 'vols'],
                { env: host.env, encoding: 'utf8' });
            assert.equal(res.status, 0, res.stderr);
            const want = Repos.spawnEnv(repo).environ || [];
            for (const op of ['backup', 'forget']) {
                const got = fs.readFileSync(path.join(host.dir, 'env.' + op), 'utf8').split('\n').filter(Boolean);
                assert.deepEqual(got.sort(), want.slice().sort(), op);
            }
            for (const op of ['pre', 'post']) {
                assert.equal(fs.readFileSync(path.join(host.dir, 'env.' + op), 'utf8'), '', op);
            }
            assert.ok(!/shhh/.test(res.stderr + res.stdout), 'a secret reached the journal');
        });
    });
}

// ---- stopping restic -----------------------------------------------------

const PLAIN_JOB = { id: 'vols', repo: 'main',
    sources: [{ id: 'src', kind: 'filesystem', paths: ['/etc'] }] };

test('a stopped run lets restic remove its lock', async () => {
    const stub = `#!/bin/sh
echo "restic $*" >> "$HANGAR_TEST_CMD_LOG"
trap 'echo unlocked >> "$HANGAR_TEST_CMD_LOG"; kill $child; exit 130' TERM
sleep 60 & child=$!
wait
`;
    await withStubHost(PLAIN_JOB, { restic: stub }, async (host) => {
        assert.equal((await runAndSignal(host, 'SIGTERM')).code, 130);
        assert.equal(host.commands().at(-1), 'unlocked');
    });
});

test('a restic that ignores the signal is killed', async () => {
    const stub = `#!/bin/sh
trap '' TERM
echo "restic $*" >> "$HANGAR_TEST_CMD_LOG"
exec sleep 60
`;
    await withStubHost(PLAIN_JOB, { restic: stub }, async (host) => {
        host.env.HANGAR_RESTIC_STOP_WAIT = '0.2';
        assert.equal((await runAndSignal(host, 'SIGTERM')).code, 130);
    });
});

// ---- hooks and interruptions leave a record ------------------------------

const HOOK_JOB = (hooks) => ({ id: 'vols', repo: 'main', hooks,
    sources: [{ id: 'src', kind: 'filesystem', paths: ['/etc'] }] });

function runToEnd(host) {
    return require('node:child_process').spawnSync('python3', [HELPER, 'vols'], { env: host.env, encoding: 'utf8' });
}

test('a pre hook that fails is recorded and stops the backup', async () => {
    await withStubHost(HOOK_JOB({ pre: 'exit 7' }), { restic: RESTIC_STUB_OK }, async (host) => {
        assert.equal(runToEnd(host).status, 4);
        assert.deepEqual(host.commands(), []);
        const state = host.state();
        assert.equal(state.status, 'failed');
        assert.equal(state.kind, 'HOOK_FAILED');
        assert.equal(state.hook, 'pre');
        assert.equal(state.hook_exit_code, 7);
    });
});

test('a post hook that fails is recorded beside the snapshot', async () => {
    await withStubHost(HOOK_JOB({ post: 'exit 7' }), { restic: RESTIC_STUB_OK }, async (host) => {
        assert.equal(runToEnd(host).status, 4);
        const state = host.state();
        assert.equal(state.status, 'hook-failed');
        assert.equal(state.snapshot, 'deadbeef');
        assert.equal(state.last_complete, null);
    });
});

test('the last complete backup and its repository survive a later failure', async () => {
    const flag = '[ ! -e "$HANGAR_CONF_DIR/broken" ]';
    await withStubHost(HOOK_JOB({ pre: flag }), { restic: RESTIC_STUB_OK }, async (host) => {
        assert.equal(runToEnd(host).status, 0);
        const good = host.state();
        assert.match(good.repository, /^main:[0-9a-f]{64}$/);
        assert.deepEqual(good.last_complete,
            { finished: good.finished, snapshot: 'deadbeef', repository: good.repository });
        fs.writeFileSync(path.join(host.dir, 'broken'), '');
        assert.equal(runToEnd(host).status, 4);
        assert.deepEqual(host.state().last_complete, good.last_complete);
    });
});

test('a run stopped during its pre hook is recorded as cancelled', async () => {
    const pre = 'echo "restic is not reached" >> "$HANGAR_TEST_CMD_LOG"; exec sleep 60';
    await withStubHost(HOOK_JOB({ pre }), { restic: RESTIC_STUB_OK }, async (host) => {
        const result = await runAndSignal(host, 'SIGTERM');
        assert.equal(result.code, 130);
        assert.equal(host.state().kind, 'CANCELLED');
        assert.equal(host.commands().length, 1);
    });
});

const LAST = 'echo last >> "$HANGAR_TEST_CMD_LOG"';

test('the command for any case runs however the job ended, and only once', async () => {
    const failing = '#!/bin/sh\necho restic >> "$HANGAR_TEST_CMD_LOG"\nexit 1\n';
    const ok = `#!/bin/sh\necho restic >> "$HANGAR_TEST_CMD_LOG"\necho '{"message_type":"summary","snapshot_id":"new"}'\n`;
    const post = 'echo post >> "$HANGAR_TEST_CMD_LOG"';
    for (const [hooks, restic, status, commands, state] of [
        [{ post }, ok, 0, ['restic', 'post', 'last'], 'ok'],
        [{ post }, failing, 2, ['restic', 'last'], 'failed'],
        [{ pre: 'exit 7' }, ok, 4, ['last'], 'failed'],
        [{ post: 'exit 7' }, ok, 4, ['restic', 'last'], 'hook-failed']]) {
        await withStubHost(HOOK_JOB({ ...hooks, always: LAST }), { restic }, async (host) => {
            assert.equal(runToEnd(host).status, status);
            assert.deepEqual(host.commands(), commands);
            assert.equal(host.state().status, state);
        });
    }
});

test('the command for any case also runs when the job is stopped', async () => {
    const pre = 'echo "restic is not reached" >> "$HANGAR_TEST_CMD_LOG"; exec sleep 60';
    await withStubHost(HOOK_JOB({ pre, always: LAST }), { restic: RESTIC_STUB_OK }, async (host) => {
        assert.equal((await runAndSignal(host, 'SIGTERM')).code, 130);
        assert.deepEqual(host.commands(), ['restic is not reached', 'last']);
        assert.equal(host.state().kind, 'CANCELLED');
    });
});

test('a command for any case that fails is reported, and does not hide what went wrong before', async () => {
    await withStubHost(HOOK_JOB({ always: 'exit 7' }), { restic: RESTIC_STUB_OK }, async (host) => {
        assert.equal(runToEnd(host).status, 4);
        assert.equal(host.state().status, 'hook-failed');
        assert.equal(host.state().hook, 'always');
        assert.equal(host.state().snapshot, 'deadbeef');
    });
    await withStubHost(HOOK_JOB({ always: 'exit 7' }), { restic: '#!/bin/sh\nexit 1\n' }, async (host) => {
        assert.equal(runToEnd(host).status, 2);
        assert.equal(host.state().status, 'failed');
        assert.equal(host.state().always_failed, true);
        assert.equal(host.state().exit_code, 1, 'the rest of the record is still there');
    });
    const pre = 'echo "restic is not reached" >> "$HANGAR_TEST_CMD_LOG"; exec sleep 60';
    for (const always of ['exit 7', 'true'])
        await withStubHost(HOOK_JOB({ pre, always }), { restic: RESTIC_STUB_OK }, async (host) => {
            assert.equal((await runAndSignal(host, 'SIGTERM')).code, 130);
            assert.equal(host.state().kind, 'CANCELLED');
            assert.equal(host.state().always_failed, always === 'true' ? undefined : true);
        });
});

test('a job that failed is said on the desktops, unless that is switched off', { skip: process.getuid() < 1000 }, async () => {
    const runuser = '#!/bin/sh\necho "$*" >> "$HANGAR_CONF_DIR/messages"\n';
    const failing = '#!/bin/sh\nexit 1\n';
    const said = (restic, settings, job = PLAIN_JOB) => withStubHost(job, { restic, runuser }, async (host) => {
        const desk = path.join(host.dir, 'user');
        for (const uid of [process.getuid(), 42]) {     // 42 is an account of the system
            fs.mkdirSync(path.join(desk, String(uid)), { recursive: true });
            fs.writeFileSync(path.join(desk, String(uid), 'bus'), '');
        }
        host.env.HANGAR_RUN_USER_DIR = desk;
        if (settings) fs.writeFileSync(path.join(host.dir, 'config.json'), JSON.stringify(settings));
        runToEnd(host);
        const file = path.join(host.dir, 'messages');
        return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n') : [];
    });
    const messages = await said(failing);
    assert.equal(messages.length, 1);
    assert.match(messages[0], new RegExp('^-u ' + os.userInfo().username + ' -- env DBUS_SESSION_BUS_ADDRESS=unix:path=\\S+/bus notify-send .*vols needs a look'));
    assert.deepEqual(await said(failing, { notifyOnFailure: false }), []);
    assert.deepEqual(await said(RESTIC_STUB_OK), []);
    assert.deepEqual(await said('#!/bin/sh\nexit 130\n'), [], 'stopped by a person');
    assert.equal((await said('#!/bin/sh\nexit 130\n', null, HOOK_JOB({ always: 'exit 7' }))).length, 1, 'something may still be stopped');
});

// ---- what counts as complete, and as stopped ------------------------------

const RETENTION_JOB = Object.assign({ retention: { daily: 7 } }, PLAIN_JOB);
const SUMMARY = `echo '{"message_type":"summary","snapshot_id":"new"}'`;

test('an incomplete snapshot never becomes the last complete one', async () => {
    const stub = `#!/bin/sh
case "$*" in *' forget '*) exit 1;; esac
${SUMMARY}
[ -e "$HANGAR_CONF_DIR/unreadable" ] && exit 3
exit 0
`;
    await withStubHost(RETENTION_JOB, { restic: stub }, async (host) => {
        assert.equal(runToEnd(host).status, 6);
        const good = host.state().last_complete;
        assert.equal(good.snapshot, 'new');
        fs.writeFileSync(path.join(host.dir, 'unreadable'), '');
        assert.equal(runToEnd(host).status, 6);
        assert.equal(host.state().status, 'prune-failed');
        assert.deepEqual(host.state().last_complete, good);
    });
});

test('a restic that was stopped itself ends the run as stopped', async () => {
    await withStubHost(PLAIN_JOB, { restic: '#!/bin/sh\nexit 130\n' }, async (host) => {
        assert.equal(runToEnd(host).status, 130);
        assert.equal(host.state().kind, 'CANCELLED');
    });
});

test('a run stopped while it clears a stale lock does not go on pruning', async () => {
    const stub = `#!/bin/sh
case "$*" in
*' forget '*) echo forget >> "$HANGAR_TEST_CMD_LOG"; exit 11;;
*unlock*) echo "restic unlock" >> "$HANGAR_TEST_CMD_LOG"; exec sleep 60;;
esac
${SUMMARY}
`;
    await withStubHost(RETENTION_JOB, { restic: stub }, async (host) => {
        assert.equal((await runAndSignal(host, 'SIGTERM')).code, 130);
        assert.deepEqual(host.commands(), ['forget', 'restic unlock']);
        assert.equal(host.state().prune_kind, 'CANCELLED');
        assert.equal(host.state().snapshot, 'new');
    });
});

test('the post hook can read the record of its own run', async () => {
    const post = 'grep -q deadbeef "$HANGAR_STATE_DIR/vols.json"';
    await withStubHost(HOOK_JOB({ post }), { restic: RESTIC_STUB_OK }, async (host) => {
        assert.equal(runToEnd(host).status, 0);
    });
});

test('the repository in the record does not depend on its login', async () => {
    const seen = [];
    for (const login of ['', 'me:one@', 'me:t%2Fw@o@']) {
        await withStubHost(PLAIN_JOB, { restic: RESTIC_STUB_OK }, async (host) => {
            fs.writeFileSync(path.join(host.dir, 'repos', 'main.json'), JSON.stringify(
                { id: 'main', kind: 'rest', url: 'https://' + login + 'rest.example:8000/r' }));
            assert.equal(runToEnd(host).status, 0);
            seen.push(host.state().repository);
        });
    }
    assert.equal(new Set(seen).size, 1);
});

test('an @ in the path of a URL does not make two repositories one', () => {
    const script = `import json, runpy, sys
identity = runpy.run_path(sys.argv[1])["repository_identity"]
print(json.dumps([identity("main", u) for u in json.loads(sys.argv[2])]))`;
    const ids = (urls) => JSON.parse(execFileSync('python3', ['-c', script, HELPER, JSON.stringify(urls)], { encoding: 'utf8' }));
    const different = ids(['rest:https://a.example/x@1/', 'rest:https://b.example/x@1/', 'rest:https://b.example/y@1/',
        'rest:https://[fd00::1]:8000/x@1/', 'rest:https://[fd00::2]:8000/x@1/', 'rest:https://b.example:8000/x@1/', 'rest:https://1/',
        'rest:https://b.example/x://y@1/', 'rest:https://b.example/x://z@1/', '/mnt/x://y@1', '/mnt/x://1']);
    assert.equal(new Set(different).size, different.length);
    const same = ids(['rest:https://b.example:8000/x@1/', 'rest:https://me@b.example:8000/x@1/', 'rest:https://me:p@ss@b.example:8000/x@1/']);
    assert.equal(new Set(same).size, 1);
});

test('a prune whose restic was stopped ends the run as stopped', async () => {
    const stub = `#!/bin/sh
case "$*" in *' forget '*) exit 130;; esac
${SUMMARY}
`;
    await withStubHost(RETENTION_JOB, { restic: stub }, async (host) => {
        assert.equal(runToEnd(host).status, 130);
        assert.equal(host.state().prune_kind, 'CANCELLED');
        assert.equal(host.state().last_complete.snapshot, 'new');
    });
});

test('a container that cannot be stopped leaves a failed record', async () => {
    const podman = PODMAN_STUB.replace(/exit 0\n$/, '[ "$1" = stop ] && exit 1\nexit 0\n');
    await withStubHost(KILLABLE_JOB, { podman, restic: RESTIC_STUB_OK }, async (host) => {
        assert.equal(runToEnd(host).status, 4);
        assert.equal(host.state().status, 'failed');
        assert.equal(host.state().kind, 'HOOK_FAILED');
    });
});

test('a run stopped while it starts the containers again starts them and does not prune', async () => {
    // Hangs on the first start only. The log line stands in for the "restic "
    // that runAndSignal waits for.
    const podman = PODMAN_STUB.replace(/exit 0\n$/, `if [ "$1" = start ] && [ ! -e "$HANGAR_CONF_DIR/once" ]; then
  touch "$HANGAR_CONF_DIR/once"; echo "restic is done" >> "$HANGAR_TEST_CMD_LOG"; exec sleep 15
fi
exit 0
`);
    const restic = `#!/bin/sh
case "$*" in *' forget '*) echo forget >> "$HANGAR_TEST_CMD_LOG";; esac
${SUMMARY}
`;
    await withStubHost(KILLABLE_JOB, { podman, restic }, async (host) => {
        assert.equal((await runAndSignal(host, 'SIGTERM')).code, 130);
        assert.equal(host.commands().filter((c) => c === 'podman start postgres').length, 2);
        assert.ok(!host.commands().includes('forget'));
        assert.equal(host.state().snapshot, 'new');
        assert.equal(host.state().post_failures, 0);
        assert.equal(host.state().prune_kind, 'CANCELLED');
    });
});

// The page describes and accepts both spellings of a retention setting. A runner that
// knew only one of them ignored the other and deleted what it was there to keep.
test('every spelling of a retention setting the page accepts keeps the same snapshots', () => {
    const policies = [{ keepDaily: 30, monthly: 2 }, { keepLast: 3 }, { keepWithin: ' 7d ', last: 1 }, { keepTag: 'gold', daily: 7 },
        { tag: ['a', ' b '], keepYearly: 5 }, { daily: 7, keepDaily: 1 }, { keepHourly: 0, weekly: 4, tags: ' x ' },
        { keepWeekly: 4, keepMonthly: 6 }];
    policies.forEach((p) => assert.deepEqual(Retention.validate(p), [], JSON.stringify(p)));
    const jobs = policies.map((retention, i) => Object.assign({}, SIMPLE_JOB, { id: 'r' + i, retention }));
    withConfig([LOCAL_REPO], jobs, (dir) => {
        policies.forEach((p, i) => {
            const forget = plan(dir, 'r' + i).forget;
            assert.deepEqual(policyOf(forget), Retention.toArgs(p), JSON.stringify(p));
        });
    });
});

test('a retention setting that is not understood is refused, not passed over', () => {
    const job = Object.assign({}, SIMPLE_JOB, { retention: { wekly: 52, daily: 7 } });
    assert.ok(Retention.validate(job.retention).length);
    withConfig([LOCAL_REPO], [job], (dir) => {
        assert.throws(() => plan(dir, job.id), /unknown retention setting/);
    });
});

// ---------------------------------------------------------- the regular check

// Runs a job once for each answer of `restic check`, and returns [exit, status, checked].
async function checks(answers, id = 'vols', ls = '') {
    const job = { id, repo: 'main', sources: [{ id: 'src', kind: 'filesystem', paths: ['/etc'] }] };
    const stub = `#!/bin/sh
case " $* " in
*" check "*) echo x >> "$HANGAR_CONF_DIR/checked"; cat "$HANGAR_CONF_DIR/answer" >&2; test ! -s "$HANGAR_CONF_DIR/answer"; exit;;
*" ls "*) cat "$HANGAR_CONF_DIR/ls" >&2; test ! -s "$HANGAR_CONF_DIR/ls"; exit;;
esac
echo '{"message_type":"summary","snapshot_id":"deadbeef"}'
`;
    return withStubHost(job, { restic: stub }, async (host) => {
        fs.writeFileSync(path.join(host.dir, 'repos', 'main.json'),
            JSON.stringify(Object.assign({}, LOCAL_REPO, { checkEveryDays: 30 })));
        fs.writeFileSync(path.join(host.dir, 'ls'), ls);
        const count = path.join(host.dir, 'checked');
        fs.writeFileSync(count, '');
        return answers.map((answer) => {
            fs.writeFileSync(path.join(host.dir, 'answer'), answer);
            const before = fs.statSync(count).size;
            const r = require('node:child_process').spawnSync('python3', [HELPER, id], { env: host.env, encoding: 'utf8' });
            return [r.status, host.state().status, fs.statSync(count).size > before];
        });
    });
}

test('a server that answers with an error leaves the check due, but not for ever', async () => {
    const busy = 'Fatal: unexpected HTTP response (503): 503 Service Unavailable\n';
    const due = [0, 'ok', true];
    const failed = [5, 'check-failed', true];
    assert.deepEqual(await checks([busy, busy, busy, busy, '', '']), [due, due, failed, failed, due, [0, 'ok', false]]);
    // A check that works in between starts the count again, and an outage is not counted.
    assert.deepEqual(await checks(['server response unexpected: 502 Bad Gateway (502)', 'context deadline exceeded',
        'dial tcp 10.0.0.1:8000: connection refused', 'dial tcp 10.0.0.1:8000: connection refused']), [due, due, due, due]);
});

test('damaged data is reported at once, whatever else the server says', async () => {
    const failed = [5, 'check-failed', true];
    for (const text of ['ciphertext verification failed\n503 Service Unavailable\n', 'hash mismatch\ndial tcp: i/o timeout\n',
        'Fatal: repository contains errors\n',
        // As restic 0.19 prints it: a request that was repeated, and a file that is gone.
        '{"message_type":"error","message":"Load(<data/9d>, 1, 0) returned error, retrying after 1s: unexpected HTTP response (503): 503 Service Unavailable"}\n' +
        '{"message_type":"error","message":"pack 9de9: does not exist\\n"}\n',
        'retrying after 1s: dial tcp: connection refused\nFatal: repository contains errors\n'])
        assert.deepEqual(await checks([text]), [failed], text);
});

test('a problem that was found stands until a check succeeds', async () => {
    const failed = [5, 'check-failed', true];
    assert.deepEqual(await checks(['hash mismatch', '503 Service Unavailable', 'dial tcp: connection refused', '']),
        [failed, failed, failed, [0, 'ok', true]]);
});

test('a job can have the name of the file a check is recorded in', async () => {
    assert.deepEqual(await checks(['', ''], 'check-main'), [[0, 'ok', true], [0, 'ok', false]]);
});

test('a snapshot that cannot be listed is not a check that has passed', async () => {
    assert.deepEqual(await checks(['', ''], 'vols', 'Fatal: tree 1234 not found\n'), [[5, 'check-failed', true], [5, 'check-failed', true]]);
    assert.deepEqual(await checks(['', ''], 'vols', 'dial tcp: i/o timeout\n'), [[0, 'ok', true], [0, 'ok', true]]);
});
