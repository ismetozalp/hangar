// tests/integration/hangar-run-shared.test.js — several jobs and machines in one repository.
//
// The real restic, because what matters is which snapshots are left. A retention policy
// without a filter thins everything in the repository, whoever made it.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HELPER = path.join(__dirname, '..', '..', 'libexec', 'hangar-run');
const skip = spawnSync('restic', ['version']).status === 0 ? false : 'restic is not installed';

function shared(fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-shared-'));
    const at = (...p) => path.join(dir, ...p);
    try {
        for (const d of ['repos', 'jobs', 'a', 'b']) fs.mkdirSync(at(d));
        for (const d of ['a', 'b']) fs.writeFileSync(at(d, 'file'), d);
        fs.writeFileSync(at('repos/main.json'), JSON.stringify({ id: 'main', kind: 'local', path: at('repo') }));
        fs.writeFileSync(at('repos/main.key'), 'pw');
        const env = Object.assign({}, process.env, { HANGAR_CONF_DIR: dir, HANGAR_STATE_DIR: at('state'),
            HANGAR_CACHE_DIR: at('cache'), CREDENTIALS_DIRECTORY: '' });
        delete env.RESTIC_HOST;
        const restic = (...args) => {
            const r = spawnSync('restic', ['-r', at('repo'), '--password-file', at('repos/main.key'), '--cache-dir', at('cache')]
                .concat(args), { env, encoding: 'utf8' });
            assert.equal(r.status, 0, r.stderr);
            return r.stdout;
        };
        const names = {};
        let day = 0;
        fn({ at, env,
            // One snapshot by hand, a day after the one before, under a name for the test.
            old(name, ...args) {
                const out = restic('backup', '--json', '--time', '2026-01-' + String(++day).padStart(2, '0') + ' 03:00:00', ...args);
                names[JSON.parse(out.trim().split('\n').at(-1)).snapshot_id] = name;
            },
            job(id, more) {
                fs.writeFileSync(at('jobs', id + '.json'), JSON.stringify(Object.assign({ id, repo: 'main', retention: { last: 1 },
                    sources: [{ id: 's', kind: 'filesystem', paths: [at('a')] }] }, more)));
            },
            run(id) {
                const r = spawnSync(HELPER, [id], { env, encoding: 'utf8' });
                assert.equal(r.status, 0, r.stderr);
                names[JSON.parse(fs.readFileSync(at('state', id + '.json'), 'utf8')).snapshot] = id;
                return r;
            },
            left: () => JSON.parse(restic('snapshots', '--json')).map((s) => names[s.id]).sort(),
            restic });
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

test('a job thins its own snapshots, and nobody else\'s', { skip }, () => shared((r) => {
    r.restic('init');
    r.job('nightly');
    r.job('weekly', { retention: { last: 3 } });
    for (const n of [1, 2]) r.old('other machine ' + n, '--host', 'elsewhere', '--tag', 'hangar-job=nightly', r.at('a'));
    for (const n of [1, 2]) r.old('by hand ' + n, '--tag', 'before-the-upgrade', r.at('a'));
    for (const n of [1, 2]) r.old('other paths ' + n, r.at('a'), r.at('b'));
    const theirs = r.left();
    for (let i = 0; i < 2; i++) { r.run('weekly'); r.run('nightly'); }
    // `weekly` stores the same folder on the same machine and keeps both of its own.
    assert.deepEqual(r.left(), theirs.concat(['nightly', 'weekly', 'weekly']).sort());
}));

test('what a job stored before there were marks still ages out by its policy', { skip }, () => shared((r) => {
    r.restic('init');
    const tagged = [{ id: 's', kind: 'filesystem', paths: [r.at('a') + '/'], tags: ['home, x'] }];
    r.job('nightly', { sources: tagged, tags: ['y'], retention: { last: 3 } });
    for (const n of [1, 2, 3, 4]) r.old('old ' + n, '--tag', 'home,x', '--tag', 'y', r.at('a'));
    r.old('fewer tags', '--tag', 'home,x', r.at('a'));
    // Old and new are counted together: three are left, and not three of each.
    r.run('nightly');
    assert.deepEqual(r.left(), ['fewer tags', 'nightly', 'old 3', 'old 4']);
    r.run('nightly'); r.run('nightly');
    assert.deepEqual(r.left(), ['fewer tags', 'nightly', 'nightly', 'nightly']);
}));

test('a job whose folders have changed still thins what it stored before, if it is alone', { skip }, () => shared((r) => {
    r.restic('init');
    for (const n of [1, 2, 3]) r.old('before ' + n, r.at('a'));
    r.old('unrelated', r.at('repos'));
    r.old('tagged', '--tag', 'by-hand', r.at('a'));
    r.old('other machine', '--host', 'elsewhere', r.at('a'));
    const both = { sources: [{ id: 's', kind: 'filesystem', paths: [r.at('a'), r.at('b')] }] };
    r.job('nightly', both);
    // With another job in the repository nobody can say whose they are.
    r.job('weekly', { sources: [{ id: 's', kind: 'filesystem', paths: [r.at('b')] }] });
    r.run('nightly');
    assert.equal(r.left().filter((n) => /^before/.test(n)).length, 3);
    // Nor with a job file that cannot be read.
    fs.writeFileSync(r.at('jobs/weekly.json'), '{');
    r.run('nightly');
    assert.equal(r.left().filter((n) => /^before/.test(n)).length, 3);
    fs.rmSync(r.at('jobs/weekly.json'));
    r.run('nightly');
    assert.deepEqual(r.left(), ['before 3', 'nightly', 'other machine', 'tagged', 'unrelated']);
}));

test('the size limit frees space from before the folders of the job changed', { skip }, () => shared((r) => {
    r.restic('init');
    const random = () => fs.writeFileSync(r.at('a/file'), require('node:crypto').randomBytes(300000));
    for (const n of [1, 2, 3, 4]) { random(); r.old('before ' + n, r.at('a')); }
    random();
    fs.writeFileSync(r.at('repos/main.json'), JSON.stringify({ id: 'main', kind: 'local', path: r.at('repo'),
        sizeLimit: '1 MB', minSnapshots: 1 }));
    r.job('nightly', { retention: null, sources: [{ id: 's', kind: 'filesystem', paths: [r.at('a'), r.at('b')] }] });
    r.run('nightly');
    assert.deepEqual(r.left(), ['before 3', 'before 4', 'nightly']);
}));

test('older snapshots that cannot be listed are kept, and the run goes on', { skip }, () => shared((r) => {
    r.restic('init');
    r.job('nightly');
    r.old('old', r.at('a'));
    // A restic whose dry run answers with something else.
    fs.mkdirSync(r.at('bin'));
    const real = spawnSync('sh', ['-c', 'command -v restic'], { encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(r.at('bin/restic'), `#!/bin/sh\ncase "$*" in *--dry-run*) echo nonsense; exit 0;; esac\nexec ${real} "$@"\n`, { mode: 0o755 });
    r.env.PATH = r.at('bin') + ':' + r.env.PATH;
    assert.match(r.run('nightly').stderr, /could not apply the retention policy to older snapshots/);
    assert.deepEqual(r.left(), ['nightly', 'old']);
}));

test('two machines of one name are told apart, and a machine that was set up again is not a second one', { skip }, () => shared((r) => {
    r.restic('init');
    r.job('nightly', { retention: { last: 9 } });
    // Each has its own id and its own memory of the last run.
    const on = (machine) => {
        fs.writeFileSync(r.at('id-' + machine), machine.repeat(32) + '\n');
        Object.assign(r.env, { HANGAR_MACHINE_ID_FILE: r.at('id-' + machine), HANGAR_STATE_DIR: r.at('state-' + machine) });
        const run = spawnSync(HELPER, ['nightly'], { env: r.env, encoding: 'utf8' });
        assert.equal(run.status, 0, run.stderr);
        const state = JSON.parse(fs.readFileSync(r.at('state-' + machine, 'nightly.json'), 'utf8'));
        assert.equal(/another machine with the same host name/.test(run.stderr), !!state.same_name);
        assert.equal(state.status, 'ok');
        return state.same_name;
    };
    assert.deepEqual([on('a'), on('a')], [undefined, undefined], 'alone');
    // Set up again: only older snapshots are from "the other".
    assert.deepEqual([on('b'), on('b')], [undefined, undefined], 'set up again');
    // The first is still there after all.
    assert.equal(on('a'), os.hostname());
    assert.equal(on('b'), os.hostname());
    assert.equal(on('b'), os.hostname(), 'nothing new from the other, but the problem is still there');
    const tags = JSON.parse(r.restic('snapshots', '--json')).map((s) => s.tags.find((t) => t.startsWith('hangar-machine=')));
    assert.equal(new Set(tags).size, 2);
    assert.ok(tags.every((t) => /^hangar-machine=[0-9a-f]{12}$/.test(t)));
    // Without an id nothing is claimed.
    fs.writeFileSync(r.at('id-c'), 'uninitialized\n');
    Object.assign(r.env, { HANGAR_MACHINE_ID_FILE: r.at('id-c') });
    const plan = JSON.parse(spawnSync(HELPER, ['nightly', '--print-plan'], { env: r.env, encoding: 'utf8' }).stdout);
    assert.ok(!plan.backup.some((a) => a.startsWith('hangar-machine=')));
}));

test('the warning outlives a failed run and the evidence, and ends when the other one is gone', { skip }, () => shared((r) => {
    r.restic('init');
    r.job('nightly');       // keeps one snapshot, so each run removes that of the other
    const file = (memory) => r.at('state-' + memory, 'nightly.json');
    const state = (memory) => JSON.parse(fs.readFileSync(file(memory), 'utf8'));
    const on = (machine, memory = machine) => {
        fs.writeFileSync(r.at('id-' + machine), machine.repeat(32) + '\n');
        Object.assign(r.env, { HANGAR_MACHINE_ID_FILE: r.at('id-' + machine), HANGAR_STATE_DIR: r.at('state-' + memory) });
        spawnSync(HELPER, ['nightly'], { env: r.env, encoding: 'utf8' });
        return [state(memory).status, !!state(memory).same_name];
    };
    // A new id with the memory of the old one: its own last snapshot is not another machine's.
    assert.deepEqual([on('c', 'a'), on('a')], [['ok', false], ['ok', false]]);

    on('b');
    fs.renameSync(r.at('repo'), r.at('away'));
    assert.deepEqual(on('a'), ['failed', false]);
    fs.renameSync(r.at('away'), r.at('repo'));
    assert.deepEqual(on('a'), ['ok', true], 'a failed run in between hid the other machine');
    assert.deepEqual([on('a'), on('a')], [['ok', true], ['ok', true]], 'its snapshot is gone by now');

    const later = state('a');
    later.machine.twin -= 36 * 86400;
    fs.writeFileSync(file('a'), JSON.stringify(later));
    assert.deepEqual(on('a'), ['ok', false], 'not seen for more than a month');

    // Renamed, as the warning advises: it must not go on under the new name.
    on('b');
    assert.deepEqual(on('a'), ['ok', true]);
    r.env.RESTIC_HOST = 'renamed';
    assert.deepEqual(on('a'), ['ok', false]);
}));

test('older snapshots are not thinned by counting those of another job', { skip }, () => shared((r) => {
    r.restic('init');
    const home = { tags: ['home'], retention: { last: 3 } };
    r.job('nightly', home);
    for (const n of [1, 2, 3, 4]) r.old('old ' + n, '--tag', 'home', r.at('a'));
    // Another job with the same folder and the same tag of the user, and newer snapshots.
    for (const n of [1, 2, 3]) r.old('other job ' + n, '--tag', 'home', '--tag', 'hangar-job=other', r.at('a'));
    const before = r.left();
    assert.match(r.run('nightly').stderr, /share their tags and folders with others/);
    assert.deepEqual(r.left(), before.concat('nightly').sort());
    // Without the others the policy applies: the new ones and the newest old one.
    r.restic('forget', '--tag', 'hangar-job=other', '--unsafe-allow-remove-all');
    r.run('nightly');
    assert.deepEqual(r.left(), ['nightly', 'nightly', 'old 4']);
}));
