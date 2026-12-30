// tests/integration/buddy-life.test.js — from the first copy to a new machine, off and on, locked settings.
// See buddy-hosts.js for what is real here and what is not.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Host, addRepo, backup, hosts, pair, restic, skip, snapshots } = require('./buddy-hosts.js');

test('pair, back up, thin, lose the sender, pair again and restore', { skip }, () => hosts(async (k, s) => {
    const got = pair(k, s);
    const repo = got.repo;
    assert.equal(got.existing, false);
    assert.deepEqual([repo.kind, repo.buddy, repo.id], ['rest', true, 'buddy-' + os.hostname().toLowerCase()
        .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40)]);
    addRepo(s, repo);
    assert.equal(restic(s, repo, ['init']).status, 0);
    const secret = crypto.randomBytes(1 << 20);
    fs.writeFileSync(s.at('src/file'), secret);
    for (let i = 0; i < 2; i++) { const r = backup(s); assert.equal(r.status, 0, r.stderr); }
    assert.equal(s.json('state/nightly.json').status, 'ok');
    assert.equal(snapshots(s, repo).length, 1, 'the retention of the sender did not work');

    // Neither the key nor a readable file reached the other side.
    const leak = spawnSync('grep', ['-rlaF', '-e', 'only-the-sender-knows', '-e', s.at('src'), k.dir]);
    assert.equal(leak.status, 1, 'found in ' + leak.stdout);

    k.buddy(['arrived']);
    const peer = s.buddy(['peer', repo.id]);
    assert.equal(peer.reachable, true);
    assert.ok(peer.used > 1 << 20 && peer.used + peer.free <= 200 << 20);
    assert.ok(peer.lastReceived > Date.now() / 1000 - 600);

    // The sender burns down. A new machine, the same buddy, and the password.
    const fresh = new Host(path.dirname(s.dir), 'fresh');
    const inv = k.buddy(['invite'], { again: got.id });
    const asked = fresh.buddy(['join'], { code: inv.code });
    k.buddy(['accept'], { digits: asked.digits });
    const back = fresh.buddy(['joined']).repo;
    addRepo(fresh, back);
    const r = restic(fresh, back, ['restore', 'latest', '--target', fresh.at('out')]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(fs.readFileSync(path.join(fresh.at('out'), s.at('src/file'))), secret);
    // And whoever has the old machine is out.
    assert.match(s.buddy(['peer', repo.id]).text, /does not accept this machine/);
}));

test('switching off closes the door and stops sending, and keeps the data for the next time', { skip }, () =>
    hosts(async (k, s) => {
        const got = pair(k, s);
        addRepo(s, got.repo);
        restic(s, got.repo, ['init']);
        fs.writeFileSync(s.at('src/f'), 'x');
        fs.writeFileSync(s.at('units/hangar-backup@nightly.timer'), '[Timer]\n');
        spawnSync('systemctl', ['enable', '--now', 'hangar-backup@nightly.timer'], { env: s.env });
        assert.equal(backup(s).status, 0);
        k.buddy(['arrived']);
        const before = snapshots(s, got.repo).length;

        k.switch(false); k.buddy(['apply']);
        assert.deepEqual(k.units(), []);
        assert.equal(s.buddy(['peer', got.repo.id]).reachable, false);
        assert.ok(fs.existsSync(k.at('place/hangar-buddy/held/' + got.id + '/config')));
        assert.equal(k.buddy(['status']).partners[0].snapshots, before);

        s.switch(false); s.buddy(['apply']);
        const timer = () => spawnSync('systemctl', ['is-enabled', 'hangar-backup@nightly.timer'], { env: s.env }).status === 0;
        assert.equal(timer(), false);
        const refused = backup(s);
        assert.equal(refused.status, 1);
        assert.match(refused.stderr, /switched off/);

        k.switch(true); k.buddy(['apply']);
        s.switch(true); s.buddy(['apply']);
        assert.equal(timer(), true);
        assert.equal(backup(s).status, 0);
    }));

test('settings that are locked away close the door and remove nothing', { skip }, () => hosts(async (k, s) => {
    const got = pair(k, s);
    addRepo(s, got.repo);
    fs.renameSync(k.at('etc/buddy'), k.at('locked'));
    k.refused(['apply'], /locked store/);
    assert.equal(s.buddy(['peer', got.repo.id]).reachable, false);
    const seen = k.buddy(['status']);
    assert.equal(seen.partners[0].name, 'Anna');
    assert.match(seen.alerts[0].text, /locked store/);
    assert.ok(k.units().includes('hangar-buddy-server.socket'));
    fs.renameSync(k.at('locked'), k.at('etc/buddy'));
    k.buddy(['apply']);
    assert.equal(s.buddy(['peer', got.repo.id]).reachable, true);

    // A disk that is not connected is the same case. An empty folder is not a place.
    fs.renameSync(k.at('place'), k.at('unplugged'));
    fs.mkdirSync(k.at('place'));
    k.refused(['apply'], /Is its disk connected/);
    assert.equal(s.buddy(['peer', got.repo.id]).reachable, false);
    assert.deepEqual(fs.readdirSync(k.at('place')), []);
}));

test('a start that fails is reported, and the timer that tries again runs all the same', { skip }, () => hosts(async (k, s) => {
    const got = pair(k, s);
    addRepo(s, got.repo);
    k.stop();
    for (const u of k.units()) k.systemctl('stop', u);      // a machine that has just started, without its disk
    fs.renameSync(k.at('place'), k.at('unplugged'));
    k.refused(['apply'], /Is its disk connected/);
    assert.equal(k.systemctl('is-active', 'hangar-buddy-watch.timer'), 0, 'nothing tries again');
    fs.renameSync(k.at('unplugged'), k.at('place'));
    k.buddy(['watch']);
    assert.equal(s.buddy(['peer', got.repo.id]).reachable, true);
}));

test('jobs that were paused stay on the list until they have really started again', { skip }, () => hosts(async (k, s) => {
    const got = pair(k, s);
    addRepo(s, got.repo);
    const timer = 'hangar-backup@nightly.timer';
    fs.writeFileSync(s.at('units/' + timer), '[Timer]\n');
    s.systemctl('enable', '--now', timer);
    s.switch(false); s.buddy(['apply']); s.buddy(['apply']);
    assert.notEqual(s.systemctl('is-enabled', timer), 0);
    // Switched on while the store with the repositories is locked: there is no job to be seen.
    fs.renameSync(s.at('etc/repos'), s.at('locked'));
    s.switch(true); s.buddy(['apply']);
    fs.renameSync(s.at('locked'), s.at('etc/repos'));
    s.buddy(['apply']);
    assert.equal(s.systemctl('is-enabled', timer), 0, 'the backups never start again');
    assert.ok(!fs.existsSync(s.at('buddy/paused-jobs')));
    // One that someone has switched off meanwhile stays off.
    s.switch(false); s.buddy(['apply']);
    s.write('etc/jobs/nightly.json', { ...s.json('etc/jobs/nightly.json'), enabled: false });
    s.switch(true); s.buddy(['apply']);
    assert.notEqual(s.systemctl('is-enabled', timer), 0);
}));

