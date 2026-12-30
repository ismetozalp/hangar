// tests/integration/buddy-storage.test.js — what a partner can do to the stored data, and what not.
// See buddy-hosts.js for what is real here and what is not.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DAY, addRepo, backup, hosts, pair, request, restic, skip, snapshots } = require('./buddy-hosts.js');

// As if this machine had received them five days ago.
function aged(k, id, snapshots) {
    for (const s of snapshots) {
        const t = Date.now() / 1000 - 5 * DAY;
        fs.utimesSync(k.at(['place/hangar-buddy/serve', id, 'repo/snapshots', s].join('/')), t, t);
    }
}

const look = (k) => k.buddy(['arrived']);      // the path unit does this after every snapshot

test('a sender that was broken into cannot take its history with it', { skip }, () => hosts(async (k, s) => {
    const { repo, id } = pair(k, s);
    addRepo(s, repo);
    restic(s, repo, ['init']);
    for (const n of ['one', 'two', 'three', 'four']) {
        fs.writeFileSync(s.at('src/' + n), crypto.randomBytes(200000));
        assert.equal(restic(s, repo, ['backup', s.at('src')]).status, 0);
    }
    look(k);
    const before = snapshots(s, repo).map((x) => x.id).sort();
    aged(k, id, before);

    // Nothing is overwritten and nothing is stored under a false name.
    const snap = repo.url + 'snapshots/' + before[0];
    assert.equal(await request(s, repo, 'POST', snap, 'x'), 403);
    assert.equal(await request(s, repo, 'POST', repo.url + 'data/' + 'a'.repeat(64), 'x'), 400);

    // Removing works, with the owner's own policy and false dates, or file by file.
    for (let i = 0; i < 3; i++)
        restic(s, repo, ['backup', '--time', '2031-01-0' + (i + 1) + ' 00:00:00', s.at('etc/jobs')]);
    assert.equal(restic(s, repo, ['forget', '--prune', '--group-by', '', '--keep-last', '1']).status, 0);
    const left = fs.readdirSync(k.at('place/hangar-buddy/serve/' + id + '/repo/keys'));
    for (const key of left) await request(s, repo, 'DELETE', repo.url + 'keys/' + key);
    await request(s, repo, 'DELETE', repo.url + 'config');
    assert.notEqual(restic(s, repo, ['snapshots']).status, 0);
    // It is noticed, and it is not final.
    look(k);
    const row = k.buddy(['status']).partners[0];
    assert.ok(row.alerts.some((a) => a.code === 'unusual'), JSON.stringify(row.alerts));
    assert.ok(row.held > 0);
    // Even a hundred days later, as long as nobody has looked.
    k.python(`h = m["load_host"](); p = m["load_partner"]("${id}")\nfor d in range(1, 101): m["review"](h, p, time.time() + d * ${DAY})`);
    assert.ok(k.buddy(['put-back', id]).files > 0);
    const after = snapshots(s, repo).map((x) => x.id);
    assert.ok(before.every((x) => after.includes(x)), 'a snapshot is lost');
    const check = restic(s, repo, ['check', '--read-data']);
    assert.equal(check.status, 0, check.stderr);
}));

test('thinning is no alarm, and one old snapshot after the other is', { skip }, () => hosts(async (k, s) => {
    const got = pair(k, s);
    addRepo(s, got.repo);
    restic(s, got.repo, ['init']);
    for (const n of ['one', 'two', 'three', 'four']) {
        fs.writeFileSync(s.at('src/' + n), crypto.randomBytes(200000));
        restic(s, got.repo, ['backup', s.at('src')]);
    }
    look(k);
    const before = snapshots(s, got.repo).map((x) => x.id).sort();
    const alerts = () => k.buddy(['status']).partners[0].alerts.map((a) => a.code);
    restic(s, got.repo, ['forget', '--prune', '--keep-last', '1']);
    look(k);
    assert.deepEqual(alerts(), []);
    k.buddy(['put-back', got.id]);
    aged(k, got.id, before);
    for (const id of before.slice(0, 3)) {
        restic(s, got.repo, ['forget', '--prune', id]);
        look(k);
    }
    assert.deepEqual(alerts(), ['unusual']);
    k.buddy(['acknowledge', got.id]);
    look(k);
    assert.deepEqual(alerts(), [], 'the same removal is reported again after it was looked at');
    k.buddy(['put-back', got.id]);
    assert.deepEqual(snapshots(s, got.repo).map((x) => x.id).sort(), before);
}));

test('when files cannot be put aside for someone, that one is out and the others stay', { skip }, () => hosts(async (k, s) => {
    const a = pair(k, s, { name: 'Anna' });
    addRepo(s, a.repo);
    const b = pair(k, s, { name: 'Ben' });
    addRepo(s, b.repo);
    fs.renameSync(k.at('place/hangar-buddy/held/anna'), k.at('gone'));
    look(k);
    assert.equal(s.buddy(['peer', a.repo.id]).reachable, false);
    assert.equal(s.buddy(['peer', b.repo.id]).reachable, true);
    assert.ok(k.buddy(['status']).partners[0].alerts.some((x) => x.code === 'blocked'));
    fs.renameSync(k.at('gone'), k.at('place/hangar-buddy/held/anna'));
    look(k);
    assert.equal(s.buddy(['peer', a.repo.id]).reachable, true);
}));

test('a removal takes effect after the days this machine has counted, not after a jump of its clock', { skip }, () =>
    hosts(async (k, s) => {
        const got = pair(k, s, { holdDays: 3 });
        addRepo(s, got.repo);
        restic(s, got.repo, ['init']);
        for (const n of ['one', 'two']) {
            fs.writeFileSync(s.at('src/' + n), crypto.randomBytes(200000));
            restic(s, got.repo, ['backup', s.at('src')]);
        }
        look(k);
        restic(s, got.repo, ['forget', '--prune', '--keep-last', '1']);
        const held = (days) => Number(k.python(`print(m["review"](m["load_host"](), m["load_partner"]("${got.id}"), time.time() + ${days} * ${DAY})["heldFiles"])`));
        const first = held(0);
        assert.ok(first > 0);
        assert.equal(held(4000), first, 'one jump of the clock ended the hold period');
        assert.equal(held(4001), first);
        assert.equal(held(4002), 0, 'the hold period never ends');
        assert.equal(snapshots(s, got.repo).length, 1);
        assert.equal(restic(s, got.repo, ['check', '--read-data']).status, 0);
    }));

test('the space is shared, counts what is held, and is never the number that means no limit', { skip }, () =>
    hosts(async (k, s) => {
        pair(k, s, { name: 'Anna', spaceBytes: 1 << 30 });
        pair(k, s, { name: 'Ben' });
        const limit = (states, space) => Number(k.python(`h = m["load_host"](); h["spaceBytes"] = ${space}
for pid, st in ${JSON.stringify(states)}.items():
    with m["state"](pid) as x: x.update(st)
print(m["size_limit"](h))`));
        const none = { live: 0, held: 0 };
        const base = limit({ anna: none, ben: none }, 1 << 30);
        assert.equal(limit({ anna: { live: 5000, held: 300 << 20 }, ben: { live: 0, held: 400 << 20 } }, 1 << 30), base - (700 << 20));
        assert.ok(limit({ anna: { live: 0, held: 1 << 30 }, ben: none }, 100 << 20) > 0);
    }));

test('over a limit of their own a buddy can restore and nothing else, and the others go on', { skip }, () => hosts(async (k, s) => {
    const a = pair(k, s, { name: 'Anna' });
    addRepo(s, a.repo);
    restic(s, a.repo, ['init']);
    fs.writeFileSync(s.at('src/big'), crypto.randomBytes(110 << 20));
    assert.equal(restic(s, a.repo, ['backup', s.at('src')]).status, 0);
    const b = pair(k, s, { name: 'Ben' });
    addRepo(s, b.repo);
    const body = Buffer.from('new');
    const name = crypto.createHash('sha256').update(body).digest('hex');
    const upload = async (x) => { const c = await request(s, x.repo, 'POST', x.repo.url + 'data/' + name, body);
        return c === 200 && request(s, x.repo, 'DELETE', x.repo.url + 'data/' + name); };
    const over = () => [a, b].map((x) => s.buddy(['peer', x.repo.id])).map((p) => [p.reachable, p.over, p.free > 0]);
    assert.deepEqual([await upload(a), await upload(b)], [200, 200]);
    k.buddy(['update', a.id], { limitBytes: 100 << 20 });
    assert.deepEqual(over(), [[true, true, false], [true, false, true]]);
    assert.deepEqual(k.buddy(['status']).partners[0].alerts.map((x) => x.code), ['over']);
    assert.deepEqual([await upload(a), await upload(b)], [false, 200]);
    const [snap] = snapshots(s, a.repo);
    assert.notEqual(await request(s, a.repo, 'DELETE', a.repo.url + 'snapshots/' + snap.id), 200);
    const r = restic(s, a.repo, ['restore', 'latest', '--target', s.at('out')]);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(fs.readFileSync(path.join(s.at('out'), s.at('src/big'))).equals(fs.readFileSync(s.at('src/big'))));
    // Nobody is shut out, so nothing has to start again either.
    const restarts = () => k.calls().filter((c) => c[0] === 'restart').length;
    const before = restarts();
    k.buddy(['watch']); k.buddy(['watch']);
    assert.equal(restarts(), before);
    k.buddy(['update', a.id], { limitBytes: null });
    assert.deepEqual([over()[0], await upload(a)], [[true, false, true], 200]);
}));

test('someone who is not let in does not make the server start again every ten minutes', { skip }, () => hosts(async (k, s) => {
    const { repo, id } = pair(k, s);
    addRepo(s, repo);
    pair(k, s, { name: 'Ben' });
    // Files can be put aside, so only the full review finds the fault.
    fs.renameSync(k.at('place/hangar-buddy/serve/' + id + '/info/keys'), k.at('gone'));
    const restarts = () => k.calls().filter((c) => c[0] === 'restart').length;
    look(k);
    assert.equal(s.buddy(['peer', repo.id]).reachable, false);
    const before = restarts();
    k.buddy(['watch']); k.buddy(['watch']);
    assert.equal(restarts(), before);
    fs.renameSync(k.at('gone'), k.at('place/hangar-buddy/serve/' + id + '/info/keys'));
    k.buddy(['watch']);
    assert.equal(s.buddy(['peer', repo.id]).reachable, true, 'they stay outside after the fault is gone');
}));

test('the server counts again in the middle of someone\'s work only when the space or the disk is used up', { skip }, () =>
    hosts(async (k, s) => {
        const G = 2 ** 30;
        const again = (...a) => k.python(`print(m["must_count_again"](${a.map((x) => x === true ? 'True' : x === false ? 'False' : x)}))`).trim() === 'True';
        // excess, space, full, working
        assert.deepEqual([again(2 * G, 100 * G, false, true), again(2 * G, 100 * G, false, false), again(G / 2, 100 * G, false, false),
            again(-2 * G, 100 * G, false, false), again(-2 * G, 100 * G, true, true)], [false, true, false, true, false]);
        assert.deepEqual([again(G / 2, 100 * G, true, true), again(1000, 100 * G, true, true)], [true, false]);

        // The same with a running server, a restic at work, and a disk something else has filled.
        const { repo, id } = pair(k, s, { spaceBytes: 2 * G });
        addRepo(s, repo);
        assert.equal(s.buddy(['peer', repo.id]).reachable, true);
        fs.writeFileSync(k.at('place/hangar-buddy/serve/' + id + '/repo/locks/' + 'a'.repeat(64)), '');
        const restarts = (disk) => JSON.parse(k.python(`calls = []
g = m["after_review"].__globals__
g["systemctl"] = lambda *a, **kw: calls.append(a[0])
g["active"] = lambda unit: True
g["disk_spare"] = lambda h: ${disk}
m["after_review"](m["load_host"](), [])
print(json.dumps(calls))`));
        assert.deepEqual([restarts(50 * G), restarts(0)], [[], ['restart']]);
    }));

test('what the server reads is in a folder of root, and gone when it stops', { skip }, () => hosts(async (k, s) => {
    const { repo } = pair(k, s);
    addRepo(s, repo);
    assert.equal(s.buddy(['peer', repo.id]).reachable, true);
    const dir = k.at('run/hangar-buddy-server');
    const files = () => fs.readdirSync(dir).filter((f) => f !== 'serve').sort();
    assert.equal((fs.statSync(dir).mode & 0o777).toString(8), '750');
    assert.deepEqual(files(), ['cert.pem', 'htpasswd', 'key.pem', 'server.json']);
    for (const f of files()) assert.equal((fs.statSync(path.join(dir, f)).mode & 0o777).toString(8), '640');
    // systemd gives a RuntimeDirectory= to the account, whoever it belonged to before.
    assert.doesNotMatch(fs.readFileSync(k.at('units/hangar-buddy-server.service'), 'utf8'), /RuntimeDirectory/);
    const copies = fs.readdirSync(k.at('place/hangar-buddy/serve'));
    k.systemctl('stop', 'hangar-buddy-server.service');
    for (let i = 0; i < 50 && files().length; i++) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(files(), []);
    assert.deepEqual(fs.readdirSync(k.at('place/hangar-buddy/serve')), copies);
}));

test('while an alarm waits for an answer nothing is dropped, also with a shorter hold period', { skip }, () => hosts(async (k, s) => {
    const got = pair(k, s, { holdDays: 30 });
    addRepo(s, got.repo);
    restic(s, got.repo, ['init']);
    fs.writeFileSync(s.at('src/f'), 'x');
    restic(s, got.repo, ['backup', s.at('src')]);
    look(k);
    const days = (from, to) => k.python(`h = m["load_host"](); p = m["load_partner"]("${got.id}")
for d in range(${from}, ${to}): st = m["review"](h, p, time.time() + d * ${DAY})
print(st["heldFiles"])`);
    restic(s, got.repo, ['forget', '--prune', '--keep-last', '1', '--group-by', '']);
    fs.rmSync(k.at('place/hangar-buddy/serve/' + got.id + '/repo/snapshots/' + snapshots(s, got.repo)[0].id));
    // Aged a little before the alarm, by hand: the alarm comes with the same look here.
    k.python(`with m["state"]("${got.id}") as st: st["unusual"] = None`);
    const held = days(0, 1);
    k.python(`with m["state"]("${got.id}") as st: st["gone"] = {r: 10 * ${DAY} for r in st["gone"]}; st["unusual"] = {"at": 0, "reason": "test"}`);
    k.buddy(['set-up'], { holdDays: 3 });
    assert.equal(days(1, 9), held);
}));
