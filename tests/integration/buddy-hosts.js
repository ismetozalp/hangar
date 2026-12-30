// tests/integration/buddy-hosts.js — two Hangar configurations on this machine for the
// tests of Buddy Backup: the real helper, restic and rest-server, and a stand-in for systemd
// that runs the units the helper writes. The sandbox, the accounts and the exact
// quota need root and a real systemd; tests/e2e-buddy has those.
'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const https = require('node:https');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const LIBEXEC = path.join(__dirname, '..', '..', 'libexec');
const HELPER = path.join(LIBEXEC, 'hangar-buddy');
const have = (cmd, arg) => spawnSync(cmd, [arg]).status === 0;
const skip = !have('restic', 'version') || !have('rest-server', '--version') || !have('openssl', 'version')
    ? 'restic, rest-server or openssl is not installed' : false;

// The test files run at the same time, so each has a range of its own, whatever its pid.
const FILES = ['life', 'pairing', 'port', 'storage'];
let nextPort = 20000 + (process.pid % 20) * 400 +
    100 * FILES.findIndex((f) => process.argv.some((a) => a.endsWith('buddy-' + f + '.test.js')));
const DAY = 86400;

// One Hangar host: its own configuration, state and units.
class Host {
    constructor(root, name, on = true) {
        this.dir = path.join(root, name);
        for (const d of ['etc/repos', 'etc/jobs', 'units', 'run', 'state', 'buddy', 'fake', 'bin', 'place', 'src'])
            fs.mkdirSync(this.at(d), { recursive: true });
        fs.symlinkSync(path.join(__dirname, 'fake-systemctl.py'), this.at('bin/systemctl'));
        this.env = Object.assign({}, process.env, {
            HANGAR_CONF_DIR: this.at('etc'), HANGAR_STATE_DIR: this.at('state'), HANGAR_CACHE_DIR: this.at('cache'),
            HANGAR_BUDDY_STATE_DIR: this.at('buddy'), HANGAR_BUDDY_RUN_DIR: this.at('run/helper'),
            HANGAR_RUNTIME_ROOT: this.at('run'), HANGAR_UNIT_DIR: this.at('units'),
            HANGAR_BUDDY_HELPER: HELPER,
            HANGAR_BUDDY_PORT: String(this.port = (nextPort += 1)), HANGAR_PRUNE_LOCK_RETRIES: '1', HANGAR_PRUNE_LOCK_WAIT: '1',
            FAKE_SYSTEMD: this.at('fake'), CREDENTIALS_DIRECTORY: '', PYTHONDONTWRITEBYTECODE: '1',
            PATH: this.at('bin') + ':' + process.env.PATH });
        this.switch(on);
    }
    at(p) { return path.join(this.dir, p); }
    switch(on) { this.write('etc/config.json', { buddyBackup: on }); }
    write(p, v) { fs.writeFileSync(this.at(p), JSON.stringify(v)); }
    json(p) { return JSON.parse(fs.readFileSync(this.at(p), 'utf8')); }
    raw(args, input) {
        return spawnSync(HELPER, args, { env: this.env, encoding: 'utf8', input: JSON.stringify(input || {}) });
    }
    buddy(args, input) {
        const r = this.raw(args, input);
        assert.equal(r.status, 0, args.join(' ') + ': ' + r.stderr);
        return r.stdout ? JSON.parse(r.stdout) : null;
    }
    refused(args, pattern, input) {
        const r = this.raw(args, input);
        assert.equal(r.status, 1, args.join(' ') + ' was accepted');
        assert.match(r.stderr, pattern);
    }
    // Calls one function of the helper with a clock of our choice.
    python(code) {
        return execFileSync('python3', ['-c', 'import runpy, sys, json, time\nm = runpy.run_path(sys.argv[1])\n' + code, HELPER],
            { env: this.env, encoding: 'utf8' });
    }
    units() { return fs.readdirSync(this.at('units')).sort(); }
    systemctl(...args) { return spawnSync('systemctl', args, { env: this.env }).status; }
    // Every systemctl the helper has run, as lists of words.
    calls() { return fs.readFileSync(this.at('fake/calls'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)); }
    stop() {
        for (const u of fs.readdirSync(this.at('fake')).filter((f) => f.endsWith('.socket.pid') || f.endsWith('.service.pid')).sort())
            spawnSync('systemctl', ['stop', u.replace(/\.pid$/, '')], { env: this.env });
    }
}

// The space for all buddies, once per host.
function setUp(keeper, extra) {
    keeper.buddy(['set-up'], Object.assign({ addresses: ['127.0.0.1'], place: keeper.at('place'),
        spaceBytes: 200 << 20 }, extra));
}

function pair(keeper, sender, { name = 'Anna', ...extra } = {}) {
    if (!fs.existsSync(keeper.at('etc/buddy/_host.json')) || Object.keys(extra).length) setUp(keeper, extra);
    const inv = keeper.buddy(['invite'], { name });
    const asked = sender.buddy(['join'], { code: inv.code, name: 'Sender <b>' });
    const seen = keeper.buddy(['invitation']);
    assert.equal(seen.state, 'request');
    assert.equal(seen.name, 'Sender <b>');
    assert.equal(seen.digits, asked.digits, 'the two screens show different digits');
    assert.equal(sender.buddy(['joined']).state, 'pending');
    keeper.buddy(['accept'], { digits: seen.digits });
    const got = sender.buddy(['joined']);
    assert.equal(got.state, 'ready');
    assert.equal(keeper.buddy(['invitation']).state, 'done');
    return Object.assign(got, { id: inv.id, code: inv.code });
}

function addRepo(sender, repo, password = 'only-the-sender-knows') {
    sender.write('etc/repos/' + repo.id + '.json', repo);
    fs.writeFileSync(sender.at('etc/repos/' + repo.id + '.key'), password);
    sender.write('etc/jobs/nightly.json', { id: 'nightly', repo: repo.id, enabled: true, retention: { last: 1 },
        sources: [{ id: 's', kind: 'filesystem', paths: [sender.at('src')] }] });
}

function restic(host, repo, args) {
    return spawnSync('restic', ['-r', 'rest:' + repo.url, '--password-file',
        host.at('etc/repos/' + repo.id + '.key'), '--cache-dir', host.at('cache')].concat(args),
    { encoding: 'utf8', env: Object.assign({}, host.env, { RESTIC_REST_USERNAME: repo.restUser,
        RESTIC_REST_PASSWORD: repo.restPassword, RESTIC_CACERT: repo.caCertFile }) });
}
const snapshots = (h, repo) => JSON.parse(restic(h, repo, ['snapshots', '--json']).stdout);
const backup = (h) => spawnSync(path.join(LIBEXEC, 'hangar-run'), ['nightly'], { env: h.env, encoding: 'utf8' });

function request(h, repo, method, url, body) {
    return new Promise((resolve, reject) => {
        const req = https.request(url, { method, ca: fs.readFileSync(repo.caCertFile),
            auth: repo.restUser + ':' + repo.restPassword }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
        req.on('error', reject);
        req.end(body);
    });
}

async function hosts(fn, on) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-buddy-'));
    const keeper = new Host(root, 'keeper', on);
    const sender = new Host(root, 'sender', on);
    try { await fn(keeper, sender); } finally {
        keeper.stop();
        fs.rmSync(root, { recursive: true, force: true });
    }
}

module.exports = { DAY, LIBEXEC, Host, addRepo, backup, hosts, pair, request, restic, setUp, skip, snapshots };
