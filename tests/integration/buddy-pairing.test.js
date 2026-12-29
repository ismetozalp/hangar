// tests/integration/buddy-pairing.test.js — the switch, the pairing and its end.
// See buddy-hosts.js for what is real here and what is not.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { addRepo, hosts, pair, restic, setUp, skip } = require('./buddy-hosts.js');

test('while it is off nothing exists, and everything but looking is refused', { skip }, () => hosts(async (k) => {
    k.refused(['invite'], /switched off/, { name: 'Anna' });
    k.refused(['join'], /switched off/, { code: 'x' });
    k.buddy(['apply']);
    k.buddy(['watch']);
    assert.equal(k.buddy(['status']).enabled, false);
    assert.deepEqual(k.units(), []);
    assert.deepEqual(fs.readdirSync(k.at('buddy')), []);
    // No settings file, and one without the key: both are an existing installation.
    fs.rmSync(k.at('etc/config.json'));
    assert.equal(k.buddy(['status']).enabled, false);
    k.write('etc/config.json', { theme: 'dark', buddyBackup: 'yes' });
    assert.equal(k.buddy(['status']).enabled, false);
    // One that cannot be read is no permission either, and no reason to take things down.
    fs.writeFileSync(k.at('etc/config.json'), '{');
    k.refused(['apply'], /cannot be read/);
}, false));

test('a code works once: a second request ends the pairing, and a wrong certificate gets nothing', { skip }, () =>
    hosts(async (k, s) => {
        k.refused(['invite'], /folder and the space/, { name: 'Anna' });
        setUp(k);
        assert.deepEqual(k.units(), [], 'something listens before anyone was invited');
        const mode = (d) => (fs.statSync(k.at('place/hangar-buddy' + d)).mode & 0o777).toString(8);
        assert.deepEqual([mode(''), mode('/serve'), mode('/held')], ['700', '755', '700'], 'folders of the place');
        let inv = k.buddy(['invite'], { name: 'Anna' });
        const first = s.buddy(['join'], { code: inv.code });
        s.buddy(['join'], { code: inv.code });
        assert.equal(k.buddy(['invitation']).state, 'conflict');
        k.refused(['accept'], /Start again/, { digits: first.digits });
        s.refused(['join'], /does not answer/, { code: inv.code });
        assert.deepEqual(k.units(), []);
        assert.deepEqual(fs.readdirSync(k.at('place/hangar-buddy/serve')), [], 'a pairing that failed left something');

        inv = k.buddy(['invite'], { name: 'Anna' });
        const parts = JSON.parse(Buffer.from(inv.code.split('.')[1], 'base64url'));
        parts[2] = crypto.randomBytes(32).toString('base64url');
        const forged = 'hangar-buddy-1.' + Buffer.from(JSON.stringify(parts)).toString('base64url');
        s.refused(['join'], /not the one that made this code/, { code: forged });
        assert.equal(k.buddy(['invitation']).state, 'waiting');
        // Digits nobody has seen are not accepted.
        s.buddy(['join'], { code: inv.code });
        k.refused(['accept'], /changed or expired/, { digits: '0000 0000 0000 0000 0000' });
        // After ten minutes the password is gone, whoever still has the code.
        k.buddy(['end-code']);
        s.refused(['join'], /does not answer/, { code: inv.code });
        s.refused(['join'], /not a complete code/, { code: inv.code.slice(0, -9) });
    }));

test('either side can end it: data is only deleted by the one who has it, and only when asked', { skip }, () =>
    hosts(async (k, s) => {
        const got = pair(k, s);
        addRepo(s, got.repo);
        assert.equal(s.buddy(['leave', got.repo.id]).told, true);
        assert.deepEqual(fs.readdirSync(s.at('etc/repos')), []);
        assert.equal(s.json('etc/jobs/nightly.json').enabled, false);
        k.buddy(['arrived']);
        assert.ok(k.buddy(['status']).partners[0].alerts.some((a) => a.code === 'ended'));
        k.refused(['remove', got.id], /kept or deleted/, {});
        const kept = k.buddy(['remove', got.id], { data: 'keep' }).kept;
        assert.ok(fs.existsSync(path.join(kept, 'held/data')));
        assert.deepEqual(k.units(), []);
        assert.deepEqual(k.buddy(['status']).partners, []);

        const again = pair(k, s);
        k.buddy(['remove', again.id], { data: 'delete' });
        assert.deepEqual(fs.readdirSync(k.at('place/hangar-buddy/ended')), [path.basename(kept)]);
        assert.deepEqual(fs.readdirSync(k.at('place/hangar-buddy/serve')), []);
    }));

test('only private addresses are ever listened on', { skip }, () => hosts(async (k) => {
    const good = { addresses: ['127.0.0.1'], place: k.at('place'), spaceBytes: 1 << 30 };
    for (const address of ['0.0.0.0', '::', '1.1.1.1', '2606:4700:4700::1111', 'fe80::1', '224.0.0.1', 'nas.lan', ''])
        k.refused(['set-up'], /address|network/, { ...good, addresses: ['127.0.0.1', address] });
    k.refused(['set-up'], /at least one address/, { ...good, addresses: [] });
    k.refused(['set-up'], /absolute path/, { ...good, place: 'x' });
    k.refused(['set-up'], /space/, { ...good, spaceBytes: 5 });
    // Text that would end up as lines of its own in a unit file: after an address, and
    // behind a link with a harmless name.
    k.refused(['set-up'], /one address only/, { ...good, addresses: ['fd00::1%x\nUser=root'] });
    const evil = k.at('x\nExecStartPre=+evil');
    fs.mkdirSync(evil);
    fs.symlinkSync(evil, k.at('backups'));
    k.refused(['set-up'], /absolute path/, { ...good, place: evil });
    k.refused(['set-up'], /link to one whose name/, { ...good, place: k.at('backups') });
    // Deeply nested nonsense is refused with a sentence like anything else.
    k.refused(['join'], /not a complete code/, { code: 'hangar-buddy-1.' + Buffer.from('['.repeat(100000)).toString('base64url') });
    k.refused(['remove', '../../etc'], /usable/, { data: 'delete' });
}));

test('several addresses, one port: the sender takes the first that answers', { skip }, () => hosts(async (k, s) => {
    const got = pair(k, s, { addresses: ['127.0.0.1', '::1'] });
    addRepo(s, got.repo);
    assert.equal(new URL(got.repo.url).port, String(k.port));
    for (const host of ['127.0.0.1', '[::1]']) {
        const repo = { ...got.repo, url: got.repo.url.replace(/\/\/(\[::1\]|127\.0\.0\.1):/, '//' + host + ':') };
        const r = restic(s, repo, host === '[::1]' ? ['init'] : ['snapshots']);
        assert.ok(r.status === 0 || /does not exist|config/.test(r.stderr), r.stderr);
    }
    assert.equal(s.buddy(['peer', got.repo.id]).reachable, true);
}));

test('the addresses can change while the server is running, and nobody pairs again', { skip }, () => hosts(async (k, s) => {
    const got = pair(k, s);
    addRepo(s, got.repo);
    const at = (host) => {
        s.write('etc/repos/' + got.repo.id + '.json', { ...got.repo, url: got.repo.url.replace('127.0.0.1', host) });
        return s.buddy(['peer', got.repo.id]).reachable;
    };
    assert.deepEqual([at('127.0.0.1'), at('[::1]')], [true, false]);
    k.buddy(['set-up'], { addresses: ['127.0.0.1', '::1'] });
    assert.deepEqual([at('127.0.0.1'), at('[::1]')], [true, true]);
    k.buddy(['set-up'], { addresses: ['::1'] });
    assert.deepEqual([at('127.0.0.1'), at('[::1]')], [false, true]);
}));
