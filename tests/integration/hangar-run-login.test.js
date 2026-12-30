// tests/integration/hangar-run-login.test.js — a login in the URL of a repository.
//
// restic repeats a URL it cannot parse in its error, with the password in it, and the
// runner writes the errors of restic to the journal. Real restic where it is installed.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn, spawnSync } = require('node:child_process');

const HELPER = path.join(__dirname, '..', '..', 'libexec', 'hangar-run');
const Repos = require('../../js/core/repos.js');
const skip = spawnSync('restic', ['version']).status === 0 ? false : 'restic is not installed';

// Runs one job and returns everything it said, with the command lines it used.
async function run(repo) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-login-'));
    const at = (...p) => path.join(dir, ...p);
    try {
        for (const d of ['repos', 'jobs', 'src', 'bin']) fs.mkdirSync(at(d));
        fs.writeFileSync(at('src/file'), 'x');
        fs.writeFileSync(at('repos/main.json'), JSON.stringify(Object.assign({ id: 'main' }, repo)));
        fs.writeFileSync(at('repos/main.key'), 'pw');
        fs.writeFileSync(at('jobs/j.json'), JSON.stringify({ id: 'j', repo: 'main',
            sources: [{ id: 's', kind: 'filesystem', paths: [at('src')] }] }));
        const real = spawnSync('sh', ['-c', 'command -v restic'], { encoding: 'utf8' }).stdout.trim() || '/bin/false';
        fs.writeFileSync(at('bin/restic'), `#!/bin/sh\necho "$@" >> '${at('argv')}'\nexec ${real} "$@"\n`, { mode: 0o755 });
        const env = Object.assign({}, process.env, { HANGAR_CONF_DIR: dir, HANGAR_STATE_DIR: at('state'),
            HANGAR_CACHE_DIR: at('cache'), CREDENTIALS_DIRECTORY: '', PATH: at('bin') + ':' + process.env.PATH });
        for (const k of ['RESTIC_REST_USERNAME', 'RESTIC_REST_PASSWORD']) delete env[k];
        const child = spawn('python3', [HELPER, 'j'], { env });
        let said = '';
        for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { said += d; });
        const status = await new Promise((r) => child.on('close', r));
        const read = (f) => (fs.existsSync(at(f)) ? fs.readFileSync(at(f), 'utf8') : '');
        return { status, said, argv: read('argv'), state: read('state/j.json') };
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

test('a URL restic could not parse never reaches it, and is not shown', async () => {
    for (const bad of ['%zz', '/x', '?x', '#x', ' x', '%00']) {
        for (const repo of [{ kind: 'rest', url: 'https://me:s3cret' + bad + '@127.0.0.1:9/r/' },
            { kind: 's3', endpoint: 'https://me:s3cret' + bad + '@127.0.0.1:9', bucket: 'b' }]) {
            const r = await run(repo);
            assert.equal(r.status, 1, JSON.stringify(bad));
            assert.match(r.said, /not a valid URL/);
            assert.equal(r.argv, '');
            assert.doesNotMatch(r.said + r.state, /s3cret/);
        }
    }
});

test('the server gets the password of a valid URL, and nobody else', { skip }, async () => {
    const seen = new Set();
    const server = http.createServer((req, res) => {
        seen.add(Buffer.from((req.headers.authorization || '').replace('Basic ', ''), 'base64').toString());
        res.writeHead(404).end();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
        const r = await run({ kind: 'rest', url: 'http://me:s3cret%2F%25@x@127.0.0.1:' + server.address().port + '/r@1/' });
        assert.notEqual(r.status, 0);
        assert.deepEqual([...seen], ['me:s3cret/%@x']);
        assert.match(r.argv, /-r rest:http:\/\/127\.0\.0\.1:\d+\/r@1\//);
        assert.doesNotMatch(r.said + r.argv + r.state, /s3cret/);
    } finally { server.close(); }
});

test('the page and the runner take a URL apart the same way', () => {
    const parts = ['me', ':', 'p', '@', '%40', '%2F', '%', '/r', '/r@1', '?', '#', ' ', '[::1]', 'h', ':80', '+', 'ü'];
    let seed = 7;
    const next = (n) => { seed = (seed * 48271) % 2147483647; return seed % n; };
    const urls = Array.from({ length: 4000 }, () => 'https://' +
        Array.from({ length: 1 + next(7) }, () => parts[next(parts.length)]).join(''));
    const repos = urls.map((url) => ({ id: 'x', kind: 'rest', url }))
        .concat(urls.map((url) => ({ id: 'x', kind: 's3', endpoint: url, bucket: 'b' })));
    const script = `import contextlib, io, json, runpy, sys
m = runpy.run_path(sys.argv[1])
def one(repo):
    try:
        with contextlib.redirect_stderr(io.StringIO()): return [m["repo_url"](repo), m["backend_env"](repo)]
    except SystemExit: return None
print(json.dumps([one(r) for r in json.load(sys.stdin)]))`;
    const python = JSON.parse(execFileSync('python3', ['-c', script, HELPER], { input: JSON.stringify(repos), encoding: 'utf8', maxBuffer: 1 << 26 }));
    const js = repos.map((r) => { try { return [Repos.buildUrl(r), Repos.envFor(r)]; } catch (e) { return null; } });
    const good = js.filter(Boolean).length;
    assert.ok(good > 200 && good < repos.length - 200, 'the corpus says nothing: ' + good);
    js.forEach((v, i) => assert.deepEqual(python[i], v, JSON.stringify(repos[i])));
});
