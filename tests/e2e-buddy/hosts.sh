#!/bin/sh
# Two hosts with a real systemd for the tests of Buddy Backup: "keeper" (Fedora) keeps
# the copy of "sender" (Debian), on a private network of their own. Rootless podman.
#
#   hosts.sh up | down | exec HOST COMMAND… | install HOST
#
# restic and rest-server come from this machine (RESTIC, REST_SERVER, or the PATH).
# Cockpit is published on 127.0.0.1:19090 (keeper) and :19091 (sender).
set -eu
here=$(cd "$(dirname "$0")" && pwd); src=$(cd "$here/../.." && pwd)
P="podman ${PODMAN_ARGS:-}"
net=hangar-e2e
base_of() { [ "$1" = keeper ] && echo fedora || echo debian; }

start() { # name image address port
    $P run -d --replace --name "hangar-e2e-$1" --hostname "$1" --privileged --systemd=always \
        --memory 1g --network "$net" --ip "$3" -p "127.0.0.1:$4:9090" \
        -v "$src:/src:ro" -v "$(command -v "${RESTIC:-restic}"):/usr/local/bin/restic:ro" \
        -v "$(command -v "${REST_SERVER:-rest-server}"):/usr/local/bin/rest-server:ro" "$2" >/dev/null
}

case "$1" in
up)
    for b in fedora:registry.fedoraproject.org/fedora:43 debian:docker.io/library/debian:13; do
        $P image exists "hangar-e2e:${b%%:*}" || $P build -q -t "hangar-e2e:${b%%:*}" --build-arg "BASE=${b#*:}" "$here"
    done
    $P network exists "$net" || $P network create --subnet 10.89.77.0/24 "$net" >/dev/null
    start keeper hangar-e2e:fedora 10.89.77.2 19090
    start sender hangar-e2e:debian 10.89.77.3 19091
    for h in keeper sender; do
        $P exec "hangar-e2e-$h" sh -c 'systemctl is-system-running --wait >/dev/null 2>&1 || true'
        "$0" install "$h"
    done ;;
fresh) # a new machine in the place of the sender
    start sender hangar-e2e:debian 10.89.77.3 19091
    $P exec hangar-e2e-sender sh -c 'systemctl is-system-running --wait >/dev/null 2>&1 || true'
    "$0" install sender ;;
install) $P exec "hangar-e2e-$2" sh -c 'cp -r /src /tmp/hangar-src 2>/dev/null; make -s -C /tmp/hangar-src install >/dev/null; rm -rf /tmp/hangar-src' ;;
exec) h=$2; shift 2; exec $P exec -i "hangar-e2e-$h" "$@" ;;
stop|start) $P "$1" "hangar-e2e-$2" >/dev/null ;;
down) $P rm -f -t 2 hangar-e2e-keeper hangar-e2e-sender >/dev/null; $P network rm "$net" >/dev/null ;;
esac
