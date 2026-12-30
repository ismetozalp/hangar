// tests/unit/buddy.test.js — core/buddy.js: what the Buddy screens decide.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const B = require('../../js/core/buddy.js');

const FORM = { place: '/srv ', spaceGB: '1.5', addresses: ['100.64.0.7'], holdDays: '30', staleDays: 7 };

test('only true is on, in the page and in the helper alike', () => {
    for (const v of [false, 'true', 1, null, undefined, {}]) {
        assert.equal(B.isOn({ buddyBackup: v }), false);
        assert.equal(B.isLocked({ buddyBackupLocked: v }), false);
    }
    assert.equal(B.isOn({ buddyBackup: true }), true);
    assert.equal(B.isLocked({ buddyBackupLocked: true }), true);
    assert.equal(B.isOn(null), false);
    const root = path.join(__dirname, '..', '..');
    for (const f of ['hangar-buddy', 'hangar-run'])
        assert.match(fs.readFileSync(path.join(root, 'libexec', f), 'utf8'), /get\("buddyBackup"\) is (not )?True/, f);
    assert.match(fs.readFileSync(path.join(root, 'Makefile'), 'utf8'), /hangar-run hangar-buddy/, 'not installed');
});

test('the space for buddies: checked, and turned into what the helper reads', () => {
    assert.deepEqual(B.hostProblems(FORM), []);
    assert.deepEqual(B.hostParams(FORM), { place: '/srv', spaceBytes: 1.5e9, addresses: ['100.64.0.7'], holdDays: 30, staleDays: 7 });
    const bad = { place: 'srv', spaceGB: '0.5', addresses: [], holdDays: '0', staleDays: '1.5' };
    for (const k of Object.keys(bad)) assert.equal(B.hostProblems(Object.assign({}, FORM, { [k]: bad[k] })).length, 1, k);
    assert.equal(B.hostProblems(null).length, 5);
});

test('the form starts with the addresses that matter, and later with what is set', () => {
    const addresses = [{ address: '100.64.0.7', main: true, vpn: true }, { address: 'fd00::1', main: true, vpn: true },
        { address: '192.168.1.2', main: true }, { address: '172.17.0.1', main: false }];
    // A VPN is enough when there is one, and without one it is the usual network.
    assert.deepEqual(B.hostForm({ addresses }).addresses, ['100.64.0.7']);
    assert.deepEqual(B.hostForm({ addresses: addresses.slice(2) }).addresses, ['192.168.1.2']);
    const host = { place: '/srv', spaceBytes: 2.5e9, addresses: ['10.0.0.2'], holdDays: 14, staleDays: 3 };
    assert.deepEqual(B.hostParams(B.hostForm({ host, addresses })), host);
    assert.deepEqual(B.hostForm(null).addresses, []);
});

test('the folder is fixed while someone has a copy in it, and a lost one is recognised', () => {
    assert.deepEqual([null, {}, { host: {}, partners: [] }, { host: {}, partners: [{}] }].map(B.placeIsFixed), [false, false, false, true]);
    assert.deepEqual([null, { alerts: [{ code: 'full' }] }, { alerts: [{ code: 'unreadable' }] }].map(B.placeIsLost), [false, false, true]);
});

test('an empty limit is none, and a mistake is not', () => {
    assert.deepEqual(['', ' ', null, '2', '0.5', 'x', -1].map((t) => B.limitBytes(t)),
        [[true, null], [true, null], [true, null], [true, 2e9], [false, null], [false, null], [false, null]]
            .map(([ok, bytes]) => ({ ok, bytes })));
});

test('a size reads like the one that was typed', () => {
    assert.deepEqual([0, 999, 1500, 5e11, 1.25e12, 123456789, -1, NaN, null].map(B.size),
        ['0 B', '999 B', '1.5 kB', '500 GB', '1.3 TB', '123 MB', '—', '—', '—']);
});

test('a part of the bar stays inside it', () => {
    assert.deepEqual([B.percent(50, 100), B.percent(500, 100), B.percent(-1, 100), B.percent(5, 0)], [50, 100, 0, 0]);
});

test('warnings are counted, notices are not', () => {
    assert.equal(B.alertCount({ partners: [{ alerts: [{ level: 'info' }, { level: 'danger' }] },
        { alerts: [{ level: 'warning' }] }, {}], alerts: [{ level: 'warning' }] }), 3);
    assert.equal(B.alertCount(null), 0);
});

test('the last complete backup is the latest of all jobs, and a failure is none', () => {
    assert.equal(B.lastComplete([{ last_complete: { finished: 5 } }, { last_complete: { finished: 9 } }, null,
        { status: 'failed', finished: 99 }]), 9);
    assert.equal(B.lastComplete([{ status: 'failed' }]), null);
    assert.equal(B.lastComplete(undefined), null);
});

test('the time left never runs below zero', () => {
    assert.equal(B.timeLeft(600, 0.5), '9:59');
    assert.equal(B.timeLeft(65, 0), '1:05');
    assert.equal(B.timeLeft(0, 10), '0:00');
});

test('switching off has something to say only when there is something', () => {
    assert.equal(B.offMessage({ partners: [], sends: [] }), null);
    assert.equal(B.offMessage(null), null);
    assert.match(B.offMessage({ sends: [{ name: 'Attic' }] }).message, /Attic stop/);
    assert.match(B.offMessage({ partners: [{ name: 'Lena' }] }).message, /NOT deleted/);
});

test('call: settings go to stdin and never to argv, and a refusal keeps its sentence', async () => {
    await assert.rejects(B.call(['status']), /cockpit is not available/);
    const seen = {};
    const answer = (result) => {
        globalThis.cockpit = { spawn(argv, opts) {
            Object.assign(seen, { argv, opts });
            const p = result();
            p.input = (text) => { seen.input = text; };
            return p;
        } };
    };
    try {
        answer(() => Promise.resolve('{"id": "lena"}\n'));
        assert.deepEqual(await B.call(['join'], { code: 'secret' }), { id: 'lena' });
        assert.deepEqual(seen.argv, [B.HELPER, 'join']);
        assert.equal(seen.opts.superuser, 'require');
        assert.equal(seen.input, '{"code":"secret"}');
        answer(() => Promise.resolve(''));
        assert.equal(await B.call(['apply']), null);
        answer(() => Promise.reject(Object.assign(new Error('The code has expired.\n'), { exit_status: 1 })));
        await assert.rejects(B.call(['x']), (e) => e.name === 'HangarError' && e.message === 'The code has expired.');
        answer(() => Promise.reject(Object.assign(new Error('no'), { problem: 'access-denied' })));
        await assert.rejects(B.call(['x']), (e) => e.kind === 'ADMIN_REQUIRED');
        globalThis.cockpit = { spawn() { throw new Error('gone'); } };
        await assert.rejects(B.call(['x']), /gone/);
    } finally { delete globalThis.cockpit; }
});

test('whatever may use sockets sees an empty /run, not the sockets of other daemons', () => {
    const helper = fs.readFileSync(path.join(__dirname, '..', '..', 'libexec', 'hangar-buddy'), 'utf8');
    const units = helper.split('RestrictAddressFamilies=AF_UNIX').slice(1);
    assert.equal(units.length, 1);
    assert.match(units[0], /^\nTemporaryFileSystem=\/run:ro /);
});
