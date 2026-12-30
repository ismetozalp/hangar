// Issue #4: every place that starts restic from the page has to hand it the
// backend credentials, in the environment and never on argv.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const Repos = require('../../js/core/repos.js');
const Restic = require('../../js/engine/restic.js');
const Config = require('../../js/core/config.js');
const ReposUi = require('../../js/features/repos-ui.js');
const LogbookUi = require('../../js/features/logbook-ui.js');
const Overview = require('../../js/features/overview.js');
const RecoveryUi = require('../../js/features/recovery-ui.js');
const JobsUi = require('../../js/features/jobs-ui.js');

const S3 = { id: 'off', kind: 's3', endpoint: 's3.example.com', bucket: 'bk',
    accessKeyId: 'AKIA', secretAccessKey: 'shhh' };
const NESTED = { id: 'off', kind: 's3', endpoint: 's3.example.com', bucket: 'bk',
    credentials: { AWS_ACCESS_KEY_ID: 'AKIA', AWS_SECRET_ACCESS_KEY: 'shhh' } };
const LOCAL = { id: 'nas', kind: 'local', path: '/srv/b' };
const ENVIRON = ['AWS_ACCESS_KEY_ID=AKIA', 'AWS_SECRET_ACCESS_KEY=shhh'];

// Records every restic start and answers each with an empty JSON document.
async function recording(fn) {
    const calls = [];
    globalThis.cockpit = {
        spawn(argv, opts) {
            if (argv[0] === 'restic') calls.push({ argv, opts });
            return Promise.resolve('[]');
        }
    };
    try { await fn(); } finally { delete globalThis.cockpit; }
    return calls;
}

function assertAuthenticated(calls, count) {
    assert.equal(calls.length, count);
    calls.forEach((c) => {
        assert.deepEqual(c.opts.environ, ENVIRON, c.argv.join(' '));
        assert.ok(!c.argv.join(' ').includes('shhh'), 'a secret is on argv');
    });
}

async function withRepo(repo, fn) {
    const saved = { listRepos: Config.listRepos, readRepo: Config.readRepo };
    Config.listRepos = async () => [repo.id];
    Config.readRepo = async () => repo;
    try { return await fn(); } finally { Object.assign(Config, saved); }
}

for (const [shape, repo] of [['form fields', S3], ['a credentials map', NESTED]]) {
    test('the Repositories page authenticates: ' + shape, async () => {
        const c = ReposUi.hangarReposUi();
        c.refresh = async () => {};
        const row = ReposUi.toRow(repo);
        assertAuthenticated(await recording(async () => {
            await c.testConnection(row);
            await c.unlock(row);
            await c.check(row);
        }), 5);     // unlock re-reads snapshots and stats
    });

    test('the Logbook authenticates and does not try to mount: ' + shape, async () => {
        const c = LogbookUi.hangarLogbookUi();
        c.repoId = repo.id;
        c.repo = repo;
        assertAuthenticated(await recording(() => c.loadSnapshots()), 1);
        assert.equal(await c.ensureMount(), false);
        assert.equal(c.reader, 'ls');
        assert.deepEqual(c.resticOpts({ snapshotIds: ['x'] }).environ, ENVIRON);
    });
}

test('Restic.run passes environ on, and leaves it out when there is none', async () => {
    const calls = await recording(async () => {
        await Restic.run('unlock', ReposUi.resticOptions(S3));
        await Restic.run('unlock', ReposUi.resticOptions(LOCAL));
    });
    assert.deepEqual(calls[0].opts.environ, ENVIRON);
    assert.deepEqual(calls[1].opts, { superuser: 'require', err: 'message' });
});

test('the Overview and Jobs repairs authenticate', async () => {
    const overview = Overview.hangarOverview();
    const jobs = JobsUi.hangarJobsUi();
    overview.refresh = async () => {};
    jobs.reload = async () => {};
    globalThis.HangarRepos = Repos;
    globalThis.HangarRestic = Restic;
    globalThis.HangarSecrets = require('../../js/core/secrets.js');
    try {
        assertAuthenticated(await withRepo(S3, () => recording(async () => {
            await overview.remediate({ id: 'j', repoId: 'off', remediation: 'unlock' });
            jobs.repos = [S3];
            jobs.jobs = [{ id: 'j', repo: 'off' }];
            jobs.failure = { jobId: 'j', repoId: 'off', remediation: 'unlock' };
            await jobs.applyRemediation();
        })), 2);
    } finally {
        delete globalThis.HangarRepos;
        delete globalThis.HangarRestic;
        delete globalThis.HangarSecrets;
    }
});

test('Recovery authenticates, but only to the configured address', async () => {
    const c = RecoveryUi.hangarRecoveryUi();
    const calls = await withRepo(S3, () => recording(async () => {
        globalThis.cockpit.file = () => ({});
        await c.loadRepos();
        c.form.repoId = 'off';
        c.form.repoUrl = Repos.buildUrl(S3);
        await c.resticFix('unlock');
        c.form.repoUrl = 's3:elsewhere.example.net/bk';
        await c.resticFix('unlock');
        c.form.repoUrl = Repos.buildUrl(S3);
        c.form.repoId = 'other';
        await c.resticFix('unlock');
    }));
    assert.equal(calls.length, 3);
    assert.equal(calls[2].opts.environ, undefined, 'credentials of a repository that is not selected');
    assert.deepEqual(calls[0].opts.environ, ENVIRON);
    assert.equal(calls[1].opts.environ, undefined);
});

test('editing a repository keeps credentials that were written by hand', () => {
    const before = Object.assign({}, NESTED,
        { credentials: Object.assign({ AWS_SESSION_TOKEN: 'tok' }, NESTED.credentials) });
    const form = ReposUi.repoToFormState(before);
    assert.equal(form.secretAccessKey, 'shhh');
    const edit = (kind) => ReposUi.keepExtraCredentials(before, ReposUi.formStateToRepo(kind, form));

    form.label = 'renamed';
    assert.deepEqual(Repos.envFor(edit('s3')), Repos.envFor(before));

    // Clearing the fields clears the credentials, rather than reviving the old ones.
    form.accessKeyId = form.secretAccessKey = '';
    assert.deepEqual(Repos.envFor(edit('s3')), { AWS_SESSION_TOKEN: 'tok' });

    assert.equal(edit('local').credentials, undefined);

    // Blank fields must not hide the map, and a map entry must not fill other fields.
    const odd = Object.assign({}, NESTED, { accessKeyId: '  ', secretAccessKey: '  ',
        credentials: Object.assign({ undefined: 'SECRET' }, NESTED.credentials) });
    const shown = ReposUi.repoToFormState(odd);
    assert.equal(shown.accessKeyId, 'AKIA');
    assert.equal(shown.prefix, '');
});

// ---- the rescue image ------------------------------------------------------

const Dr = require('../../js/core/dr.js');
const Secrets = require('../../js/core/secrets.js');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('saving and building the rescue image writes the credentials, not into local.conf', async () => {
    const files = {};
    const modes = [];
    const c = RecoveryUi.hangarRecoveryUi();
    await withRepo(S3, async () => {
        globalThis.cockpit = {
            spawn(argv) { if (argv[0] === 'chmod') modes.push(argv.slice(1)); return Promise.resolve(''); },
            file: (p) => ({
                read: async () => (p in files ? files[p] : null),
                replace: async (t) => { files[p] = t; },
                close() {}
            })
        };
        try {
            await c.loadRepos();
            c.form.repoId = 'off';
            c.onRepoChange();
            assert.equal(await c.save(), true, JSON.stringify(c.error));
            files['/etc/hangar/repos/off.env'] = 'stale';
            await c.build();
        } finally { delete globalThis.cockpit; }
    });
    assert.match(files['/etc/hangar/repos/off.env'], /^AWS_SECRET_ACCESS_KEY=shhh$/m);
    assert.deepEqual(modes[0], ['0600', '/etc/hangar/repos/off.env']);
    assert.match(files['/etc/rear/local.conf'], /COPY_AS_IS\+=\([^)]*off\.env/);
    for (const p of ['/etc/rear/local.conf', '/etc/hangar/dr.json'])
        assert.ok(!files[p].includes('shhh'), 'a secret is in ' + p);
});

test('local.conf hands restic the credentials, whatever they contain', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-dr-'));
    try {
        const envFile = path.join(dir, 'off.env');
        const nasty = 'a\'b$(touch ' + dir + '/pwned)`id`"\\ =z ';
        fs.writeFileSync(envFile, Dr.renderEnv(['AWS_SECRET_ACCESS_KEY=' + nasty]));
        fs.writeFileSync(path.join(dir, 'local.conf'), Dr.renderLocalConf(
            { repoId: 'off', repoUrl: 's3:e/b', repoKind: 's3', envFile: envFile }));
        fs.writeFileSync(path.join(dir, 'restic'), '#!/bin/sh\nprintf %s "$AWS_SECRET_ACCESS_KEY"\n', { mode: 0o755 });
        const run = () => spawnSync('bash', ['-exc',
            '. "$1/local.conf"; PATH="$1:$PATH"; eval "${EXTERNAL_RESTORE[@]}"', '-', dir], { encoding: 'utf8' });
        const res = run();
        assert.equal(res.stdout, nasty);
        assert.ok(!res.stderr.includes('pwned'), 'a trace shows the secret');
        assert.throws(() => Dr.renderEnv(['A=x\ny']), (e) => !/x/.test(e.message));
        assert.ok(!fs.existsSync(path.join(dir, 'pwned')));
        fs.rmSync(envFile);
        assert.equal(run().status, 0, 'a missing file must not stop ReaR');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('a repository without credentials gets no credentials file', () => {
    assert.ok(!Dr.renderLocalConf({ repoId: 'nas', repoUrl: '/srv/b', repoKind: 'local' }).includes('.env'));
    assert.equal(Secrets.envPath('nas'), '/etc/hangar/repos/nas.env');
});

test('removing a repository, or its credentials, removes the copy for the rescue image', async () => {
    const removed = [];
    globalThis.cockpit = {
        spawn: () => Promise.resolve(''),
        file: (p) => ({ replace: async (t) => { if (t === null) removed.push(p); }, close() {} })
    };
    const saved = globalThis.HangarDialogs;
    globalThis.HangarDialogs = { confirmDialog: async () => true };
    try {
        const c = ReposUi.hangarReposUi();
        c.refresh = async () => {};
        await c.update(ReposUi.toRow(S3), S3);
        assert.deepEqual(removed, []);
        const cleared = { id: 'off', kind: 's3', endpoint: 's3.example.com', bucket: 'bk' };
        await c.update(ReposUi.toRow(S3), cleared);
        assert.deepEqual(removed.splice(0), ['/etc/hangar/repos/off.env']);
        await c.remove(ReposUi.toRow(cleared));
        assert.ok(removed.includes('/etc/hangar/repos/off.env'));
    } finally {
        delete globalThis.cockpit;
        globalThis.HangarDialogs = saved;
    }
});

// ------------------------------------------------ a private REST server

const REST = { id: 'off', kind: 'rest', url: 'https://nas:1/',
    restUser: 'me', restPassword: 'shhh', caCertFile: '/etc/hangar/repos/off.pem' };

test('the rescue image takes the certificate file of the repository with it, once', async () => {
    const c = RecoveryUi.hangarRecoveryUi();
    await withRepo(REST, () => recording(async () => {
        globalThis.cockpit.file = () => ({});
        await c.loadRepos();
    }));
    c.form.repoId = 'off';
    c.form.repoUrl = Repos.buildUrl(REST);
    assert.deepEqual(c.config().extraCopyAsIs, ['/etc/hangar/repos/off.pem']);
    c.form.extraCopyAsIs = '/etc/hangar/repos/off.pem';
    assert.deepEqual(c.config().extraCopyAsIs, ['/etc/hangar/repos/off.pem']);
});

test('the rescue image takes the key file of a service account with it', async () => {
    const gs = { id: 'gcs', kind: 'gs', bucket: 'b', credentials: { GOOGLE_APPLICATION_CREDENTIALS: '/etc/hangar/repos/gcs.json' } };
    const c = RecoveryUi.hangarRecoveryUi();
    await withRepo(gs, () => recording(async () => {
        globalThis.cockpit.file = () => ({});
        await c.loadRepos();
    }));
    c.form.repoId = 'gcs';
    c.form.repoUrl = Repos.buildUrl(gs);
    assert.deepEqual(c.config().extraCopyAsIs, ['/etc/hangar/repos/gcs.json']);
});

test('a failed check is red on both screens although the snapshot was written', () => {
    assert.equal(JobsUi.lastResultLabel({ status: 'check-failed' }).tone, 'failed');
    const row = Overview.summarizeJob({}, { status: 'check-failed', kind: 'OK' }, null);
    assert.equal(row.status, 'failed');
    assert.match(row.detail, /snapshot was written/);
});
