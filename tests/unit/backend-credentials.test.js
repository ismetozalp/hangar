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
