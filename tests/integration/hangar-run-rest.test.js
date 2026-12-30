// tests/integration/hangar-run-rest.test.js — the runner against restic's own REST
// server: a private certificate, a sign-in, a refusal to delete, the upload limit and the regular check.
//
// Real restic and real rest-server, and a clean skip when either is not installed.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { execFileSync, spawn, spawnSync } = require('node:child_process');

const Repos = require('../../js/core/repos.js');

const HELPER = path.join(__dirname, '..', '..', 'libexec', 'hangar-run');
const have = (cmd, arg) => spawnSync(cmd, [arg]).status === 0;
const skip = !have('restic', 'version') || !have('rest-server', '--version') || !have('openssl', 'version')
    ? 'restic, rest-server or openssl is not installed' : false;

function freePort() {
    return new Promise((resolve) => {
        const s = net.createServer().listen(0, '127.0.0.1', () => {
            const port = s.address().port;
            s.close(() => resolve(port));
        });
    });
}

async function listening(port) {
    for (let i = 0; i < 100; i++) {
        const up = await new Promise((resolve) => {
            const c = net.connect(port, '127.0.0.1', () => { c.destroy(); resolve(true); });
            c.on('error', () => resolve(false));
        });
        if (up) return;
        await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('rest-server did not start');
}

async function withServer(extra, fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-rest-'));
    const children = [];
    try {
        for (const d of ['repos', 'jobs', 'srv', 'src']) fs.mkdirSync(path.join(dir, d));
        const at = (n) => path.join(dir, n);
        execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
            '-nodes', '-days', '2', '-subj', '/CN=test', '-addext', 'subjectAltName=IP:127.0.0.1',
            '-keyout', at('key.pem'), '-out', at('ca.pem')], { stdio: 'ignore' });
        fs.writeFileSync(at('htpasswd'), 'me:{SHA}' + crypto.createHash('sha1').update('pw').digest('base64') + '\n');
        const ports = [await freePort(), await freePort()];
        const serve = (port, flags) => children.push(spawn('rest-server', ['--path', at('srv'), '--listen',
            '127.0.0.1:' + port, '--htpasswd-file', at('htpasswd'), '--private-repos', '--tls',
            '--tls-cert', at('ca.pem'), '--tls-key', at('key.pem')].concat(flags), { stdio: 'ignore' }));
        serve(ports[0], []);
        serve(ports[1], ['--append-only']);
        await Promise.all(ports.map(listening));

        const url = (port) => 'https://127.0.0.1:' + port + '/me/';
        const repo = Object.assign({ id: 'rest', kind: 'rest', url: url(ports[0]),
            restUser: 'me', restPassword: 'pw', caCertFile: at('ca.pem') }, extra);
        const job = { id: 'j', repo: 'rest', retention: { last: 1 },
            sources: [{ id: 's', kind: 'filesystem', paths: [at('src')] }] };
        fs.writeFileSync(at('repos/rest.json'), JSON.stringify(repo));
        fs.writeFileSync(at('repos/rest.key'), 'secret');
        fs.writeFileSync(at('jobs/j.json'), JSON.stringify(job));
        fs.writeFileSync(at('src/file'), crypto.randomBytes(3 << 20));
        const env = Object.assign({}, process.env, { HANGAR_CONF_DIR: dir, HANGAR_STATE_DIR: at('state'),
            HANGAR_CACHE_DIR: at('cache'), CREDENTIALS_DIRECTORY: '' });
        const resticEnv = Object.assign({}, env, { RESTIC_REST_USERNAME: 'me', RESTIC_REST_PASSWORD: 'pw',
            RESTIC_CACERT: at('ca.pem') });
        const restic = (...args) => spawnSync('restic', ['-r', 'rest:' + repo.url, '--password-file',
            at('repos/rest.key'), '--cache-dir', at('cache')].concat(args), { env: resticEnv, encoding: 'utf8' });
        assert.equal(restic('init').status, 0);
        await fn({ dir, at, restic, repo, appendOnly: url(ports[1]),
            run: () => spawnSync('python3', [HELPER, 'j'], { env, encoding: 'utf8' }),
            state: () => JSON.parse(fs.readFileSync(at('state/j.json'), 'utf8')),
            save: (r) => fs.writeFileSync(at('repos/rest.json'), JSON.stringify(r)) });
    } finally {
        children.forEach((c) => c.kill());
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

const count = (h) => JSON.parse(h.restic('snapshots', '--json').stdout).length;

test('the runner and the page agree on the credentials of a REST server', () => {
    const repo = { id: 'r', kind: 'rest', url: 'https://r/', restUser: 'me', restPassword: 'shhh',
        caCertFile: '/etc/ca.pem' };
    const out = execFileSync('python3', ['-B', '-c', 'import json, runpy, sys\n' +
        'print(json.dumps(runpy.run_path(sys.argv[1])["backend_env"](json.loads(sys.argv[2]))))',
    HELPER, JSON.stringify(repo)], { encoding: 'utf8' });
    assert.deepEqual(JSON.parse(out), Repos.envFor(repo));
});

test('retention works with a sign-in and a private certificate, and a refusal is said', { skip }, () =>
    withServer({}, async (h) => {
        assert.equal(h.run().status, 0);
        const second = h.run();
        assert.equal(second.status, 0, second.stderr);
        assert.equal(h.state().status, 'ok');
        assert.equal(count(h), 1);
        assert.ok(!/pw|secret/.test(JSON.stringify(h.state())), 'a password reached the state file');
        h.save(Object.assign({}, h.repo, { url: h.appendOnly }));
        assert.notEqual(h.run().status, 0);
        assert.equal(h.state().status, 'prune-failed');
        assert.equal(count(h), 2);
    }));

test('the regular check reads data back, restores a sample and is not repeated early', { skip }, () =>
    withServer({ checkEveryDays: 7, uploadLimit: 100000 }, async (h) => {
        assert.equal(h.run().status, 0);
        assert.equal(h.state().check.ok, true);
        assert.equal(h.state().check.restored_bytes, 3 << 20);
        assert.equal(h.run().status, 0);
        assert.equal(h.state().check, undefined, 'checked again before it was due');
    }));

test('a damaged repository turns the job red although the snapshot was written', { skip }, () =>
    withServer({ checkEveryDays: 7 }, async (h) => {
        assert.equal(h.run().status, 0);
        // Rot, not loss: every pack is still there with its size, and prune, which
        // only looks at names and sizes, is content with it.
        const data = h.at('srv/me/data');
        for (const sub of fs.readdirSync(data))
            for (const f of fs.readdirSync(path.join(data, sub))) {
                const file = path.join(data, sub, f);
                const bytes = fs.readFileSync(file);
                bytes[bytes.length >> 1] ^= 0xff;
                fs.writeFileSync(file, bytes);
            }
        fs.rmSync(h.at('state/_check-rest.json'));
        const job = JSON.parse(fs.readFileSync(h.at('jobs/j.json'), 'utf8'));
        fs.writeFileSync(h.at('jobs/j.json'), JSON.stringify(Object.assign(job, { retention: null })));
        const res = h.run();
        assert.equal(res.status, 5, res.stderr);
        assert.equal(h.state().status, 'check-failed');
        assert.ok(h.state().snapshot);
        // Still due: a broken repository is not given a week of silence.
        assert.equal(h.run().status, 5);
    }));
