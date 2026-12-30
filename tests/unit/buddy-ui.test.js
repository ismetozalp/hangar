// tests/unit/buddy-ui.test.js — the Buddy screen, its dialog, and how a pairing ends
// in the usual way of adding a repository. The real pages are in tests/e2e-buddy.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Buddy = require('../../js/core/buddy.js');
const Config = require('../../js/core/config.js');
const Secrets = require('../../js/core/secrets.js');
const Ui = require('../../js/features/buddy-ui.js');
const ReposUi = require('../../js/features/repos-ui.js');

// A page without a DOM: events, one helper that answers, and timers run by hand.
async function page(answers, fn) {
    const saved = { call: Buddy.call, readGlobal: Config.readGlobal, readState: Config.readState,
        CustomEvent: globalThis.CustomEvent, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
    const h = { events: [], calls: [], listeners: {}, timers: [], settings: { buddyBackup: true } };
    globalThis.CustomEvent = class { constructor(type, o) { this.type = type; this.detail = o && o.detail; } };
    globalThis.addEventListener = (n, f) => { (h.listeners[n] = h.listeners[n] || []).push(f); };
    globalThis.dispatchEvent = (e) => { h.events.push(e); (h.listeners[e.type] || []).forEach((f) => f(e)); return true; };
    globalThis.HangarDialogs = { confirmDialog: async () => true, pickPath: async () => '/srv/picked' };
    globalThis.setTimeout = (f) => { h.timers.push(f); return h.timers.length; };
    globalThis.clearTimeout = () => { h.timers.length = 0; };
    h.tick = async () => { const f = h.timers.pop(); if (f) await f(); };
    h.sent = (type) => h.events.filter((e) => e.type === type).map((e) => e.detail);
    Buddy.call = async (args, params) => {
        h.calls.push([args.join(' '), params]);
        const a = answers[args[0]];
        const v = typeof a === 'function' ? a(args, params) : a;
        if (v instanceof Error) throw v;
        return v === undefined ? null : v;
    };
    Config.readGlobal = async () => h.settings;
    Config.readState = async () => ({ last_complete: { finished: 1000 } });
    try { await fn(h); } finally {
        Buddy.call = saved.call; Config.readGlobal = saved.readGlobal; Config.readState = saved.readState;
        globalThis.CustomEvent = saved.CustomEvent;
        globalThis.setTimeout = saved.setTimeout; globalThis.clearTimeout = saved.clearTimeout;
        for (const k of ['addEventListener', 'dispatchEvent', 'HangarDialogs']) delete globalThis[k];
    }
}

const PARTNER = { id: 'lena', name: 'Lena', live: 1, held: 1, heldFiles: 1, limitBytes: null,
    alerts: [{ code: 'unusual', level: 'danger', text: 'x' }] };
const SEND = { repo: 'buddy-attic', name: 'Attic', jobs: ['off-site'], ready: true };
const HOST = { place: '/srv', spaceBytes: 1e9, used: 2.5e8, addresses: ['100.64.0.7'], port: 28420, holdDays: 30, staleDays: 7 };
const STATUS = { host: HOST, alerts: [], partners: [PARTNER], sends: [SEND], server: true, hostname: 'nas',
    addresses: [{ address: '100.64.0.7', interface: 'wt0', vpn: true, main: true },
        { address: '172.17.0.1', interface: 'docker0', vpn: false, main: false }] };

test('while it is off, the screen asks the machine nothing', () => page({ status: STATUS }, async (h) => {
    h.settings = {};
    const c = Ui.hangarBuddyUi();
    await c.init();
    globalThis.dispatchEvent(new CustomEvent('hangar:repos-changed'));
    assert.deepEqual(h.calls, []);
    globalThis.dispatchEvent(new CustomEvent('hangar:buddy', { detail: { on: true } }));
    assert.equal(h.calls[0][0], 'status');
}));

test('the screen shows both directions, counts warnings, and a buddy who is away is no error', () => page({
    status: STATUS, peer: new Error('10.0.0.2 does not answer') }, async (h) => {
    const c = Ui.hangarBuddyUi();
    assert.equal(c.peerBadge(SEND).text, 'Asking…');
    await c.init();
    assert.deepEqual(h.calls.map((x) => x[0]), ['status'], 'another machine was asked with nobody looking');
    await c.onScreenChange('buddy');
    assert.equal(c.onScreenChange('buddy'), null);
    assert.deepEqual(h.sent('hangar:buddy-alerts')[0], { count: 1 });
    assert.equal(c.error, '');
    assert.equal(c.peerBadge(SEND).text, 'Not reachable');
    assert.equal(c.peerSpace(SEND), '');
    assert.equal(c.lasts['buddy-attic'], 1000);
    assert.equal(c.stale(SEND), true);
    c.peers = { 'buddy-attic': { reachable: true, free: 1e7, used: 9e8 } };
    assert.equal(c.peerBadge(SEND).text, 'Reachable');
    assert.equal(c.peerFull(SEND), true);
    assert.equal(c.peerSpace(SEND), '900 MB used there, 10 MB free');
    c.peers = { 'buddy-attic': { reachable: true, free: 0, used: 9e8, over: true } };
    assert.match(c.peerSpace(SEND), /You can restore, but not back up/);
    assert.equal(Ui.ago(null), 'never');
    assert.deepEqual([c.part(5e8), c.free()], [50, 7.5e8]);
    c.status = Object.assign({}, STATUS, { host: null });
    assert.deepEqual([c.part(5e8), c.free()], [0, 0]);
}));

test('a status that cannot be read is said, and the actions say what they did', () => page({
    status: STATUS, peer: { reachable: true }, 'put-back': { files: 12 }, leave: { told: false },
    update: new Error('The settings cannot be stored.') }, async (h) => {
    const c = Ui.hangarBuddyUi();
    await c.init();
    assert.equal(await c.putBack(PARTNER), true);
    assert.equal(c.notice, '12 files are back.');
    assert.equal(await c.leave(SEND), true);
    assert.match(c.notice, /tell them yourself/);
    assert.equal(h.sent('hangar:repos-changed').length, 1);
    assert.equal(await c.pause(PARTNER), false);
    assert.equal(c.error, 'The settings cannot be stored.', 'the reload wiped the failure away');
    assert.deepEqual(h.calls.filter((x) => x[0] === 'update lena')[0][1], { paused: true });
    await c.acknowledge(PARTNER);
    for (const f of ['edit', 'again', 'unpair']) c[f](PARTNER);
    c.join(); c.invite(); c.finish(SEND); c.go('jobs');
    assert.deepEqual(h.sent('hangar:buddy-dialog').map((d) => d.step), ['edit', 'again', 'remove', 'join', 'invite']);
    c.status = Object.assign({}, STATUS, { host: null });
    c.invite(); c.space();
    assert.deepEqual(h.sent('hangar:buddy-dialog').slice(-2).map((d) => d.step), ['host', 'host']);
    c.status = Object.assign({}, STATUS, { server: false });
    c.invite();
    assert.equal(h.sent('hangar:buddy-install').length, 1);
}));

test('keeping a copy: the code, the request, and only the digits that were shown are accepted', () => {
    let seen = { state: 'waiting' };
    return page({ 'set-up': {}, invite: { id: 'lena', code: 'hangar-buddy-1.x', expires: Date.now() / 1000 + 600, port: 1, addresses: [] },
        invitation: () => seen, accept: { id: 'lena' } }, async (h) => {
        const d = Ui.hangarBuddyDialog();
        d.init();
        globalThis.dispatchEvent(new CustomEvent('hangar:buddy-dialog', { detail: { step: 'host',
            status: Object.assign({}, STATUS, { host: null }) } }));
        assert.equal(d.title(), 'Space for buddies');
        assert.deepEqual(d.shownAddresses().map((a) => a.address), ['100.64.0.7']);
        d.allAddresses = true;
        assert.equal(d.shownAddresses().length, 2);
        await d.submitHost();
        assert.ok(d.problems.length, 'an incomplete form was sent');
        await d.browse();
        await d.submitHost();
        assert.equal(h.calls[0][1].place, '/srv/picked');
        assert.equal(d.step, 'invite', 'the first setup does not go on to the invitation');
        await d.submitInvite();
        assert.equal(h.calls.length, 1, 'a code without a name');
        d.name = 'Lena';
        await d.submitInvite();
        assert.deepEqual(h.calls[1], ['invite', { name: 'Lena' }]);
        assert.equal(d.step, 'code');
        await h.tick();
        assert.equal(d.step, 'code');
        assert.match(d.left(), /^(9:5\d|10:00)$/);
        seen = { state: 'request', name: 'nas', digits: '1234 5678' };
        await h.tick();
        assert.equal(d.step, 'request');
        await d.accept();
        assert.deepEqual(h.calls.filter((c) => c[0] === 'accept')[0][1], { digits: '1234 5678' });
        assert.equal(d.step, 'kept');
        // Closed at once: the pairing is still followed, and not cancelled.
        d.closed();
        seen = { state: 'done' };
        await h.tick();
        assert.equal(h.timers.length, 0);
        assert.ok(!h.calls.some((c) => c[0] === 'end-code'));
    });
});

test('a code used twice, an expired one and a closed dialog all end the pairing', () => {
    let seen;
    return page({ invite: () => ({ id: 'lena', code: 'x', expires: 0, port: 1 }), invitation: () => seen }, async (h) => {
        for (const [state, text] of [['conflict', /Two machines/], ['expired', /expired/]]) {
            const d = Ui.hangarBuddyDialog();
            d.open({ step: 'again', partner: PARTNER });
            await new Promise(setImmediate);
            seen = { state };
            await h.tick();
            assert.match(d.error, text);
            assert.equal(h.timers.length, 0, 'still asking');
        }
        const d = Ui.hangarBuddyDialog();
        await d.createCode({ again: 'lena' });
        await d.closed();
        assert.equal(h.calls.at(-1)[0], 'end-code');
    });
});

test('one lost answer does not end a pairing, and after the ten minutes it is shown', () => {
    const now = () => Date.now() / 1000;
    let answer = new Error('the connection was lost');
    return page({ invite: () => ({ id: 'lena', code: 'x', expires: now() + 600, port: 1 }), invitation: () => answer,
        join: () => ({ digits: '1234', expires: now() + 600 }), joined: () => answer }, async (h) => {
        const keeps = Ui.hangarBuddyDialog();
        await keeps.createCode({ name: 'Lena' });
        const sends = Ui.hangarBuddyDialog();
        for (const [d, start] of [[keeps, () => {}], [sends, async () => { h.timers.length = 0; await sends.join(); sends.same(); }]]) {
            await start();
            await h.tick();
            assert.equal(d.error, '');
            assert.equal(h.timers.length, 1, 'it does not ask again');
        }
        answer = { state: 'pending' };
        await h.tick();
        answer = { state: 'ended', text: 'The code is not valid any more.' };
        await h.tick();
        assert.equal(sends.error, 'The code is not valid any more.');
        assert.equal(h.timers.length, 0);
        const realNow = Date.now;
        answer = new Error('the connection was lost');
        sends.error = '';
        sends.same();
        Date.now = () => realNow() + 601e3;
        try { await h.tick(); } finally { Date.now = realNow; }
        assert.equal(sends.error, 'the connection was lost');
        assert.equal(h.timers.length, 0);
    });
});

test('sending: the code, the digits, and then the usual way of adding a repository', () => {
    let joined = { state: 'pending' };
    const repo = { id: 'buddy-attic', kind: 'rest', url: 'https://100.64.0.7:28420/lena/repo/', buddy: true };
    return page({ join: { digits: '1234' }, joined: () => joined }, async (h) => {
        const d = Ui.hangarBuddyDialog();
        d.open({ step: 'join', hostname: 'nas' });
        d.code = 'hangar-buddy-1.x';
        await d.join();
        assert.deepEqual(h.calls[0], ['join', { code: 'hangar-buddy-1.x', name: 'nas' }]);
        assert.equal(d.code, '', 'the code stays in the page');
        d.same();
        await h.tick();
        assert.equal(d.step, 'waiting');
        joined = { state: 'ready', repo, existing: false };
        await h.tick();
        assert.deepEqual(h.sent('hangar:repository-paired'), [{ repo, existing: false }]);
        joined = new Error('The other side has closed the pairing.');
        d.same();
        await h.tick();
        assert.match(d.error, /closed the pairing/);
    });
});

test('editing and unpairing go through the same dialog', () => page({}, async (h) => {
    const d = Ui.hangarBuddyDialog();
    Buddy.call = async (args, params) => { h.calls.push([args.join(' '), params]); return {}; };
    d.open({ step: 'host', status: Object.assign({}, STATUS, { addresses: [] }) });
    assert.equal(d.isNew, false);
    assert.match(d.addresses.map((a) => d.addressLabel(a)).join(), /not present/, 'an address in use is not shown');
    d.form.spaceGB = '2';
    await d.submitHost();
    assert.equal(h.calls[0][1].spaceBytes, 2e9);
    d.open({ step: 'edit', partner: Object.assign({}, PARTNER, { limitBytes: 3e9 }) });
    assert.deepEqual([d.name, d.limitGB], ['Lena', '3']);
    d.limitGB = 'much';
    await d.submitEdit();
    assert.match(d.error, /at least 1 GB/);
    d.limitGB = '';
    await d.submitEdit();
    assert.deepEqual(h.calls.at(-1), ['update lena', { name: 'Lena', limitBytes: null }]);
    d.open({ step: 'remove', partner: PARTNER });
    await d.remove();
    assert.match(d.error, /Say what should happen/);
    d.removeData = 'keep';
    await d.remove();
    assert.deepEqual(h.calls.at(-1), ['remove lena', { data: 'keep' }]);
    assert.equal(d.lostPlace, false);
    d.open({ step: 'remove', partner: PARTNER, status: Object.assign({}, STATUS, { alerts: [{ code: 'unreadable' }] }) });
    assert.equal(d.lostPlace, true);
    d.open({ step: 'host', status: STATUS });
    assert.equal(d.fixedPlace, true);
    d.open({ step: 'host', status: Object.assign({}, STATUS, { partners: [] }) });
    assert.equal(d.fixedPlace, false);
}));

test('a paired repository is stored before the password is asked, and gets a job afterwards', async () => {
    const repo = { id: 'buddy-attic', label: 'Attic', kind: 'rest', url: 'https://100.64.0.7:1/l/repo/', buddy: true };
    const written = [];
    const saved = { writeRepo: Config.writeRepo, listRepos: Config.listRepos, writeKey: Secrets.writeKey };
    Config.writeRepo = async (r) => { written.push(r); };
    Config.listRepos = async () => [];
    Secrets.writeKey = async () => {};
    try {
        await page({}, async (h) => {
            const c = ReposUi.hangarReposUi();
            await c.init();
            globalThis.HangarDialogs.passwordDialog = async () => { assert.equal(written.length, 1); return ''; };
            await c.addPaired({ repo });
            assert.equal(h.sent('hangar:new-job').length, 0, 'a job for a repository without a password');
            globalThis.HangarDialogs.passwordDialog = async () => 'pw';
            globalThis.cockpit = { spawn: () => Promise.resolve('{}') };
            await c.addPaired({ repo });
            assert.deepEqual(h.sent('hangar:new-job'), [{ repo: 'buddy-attic', name: 'Off-site copy at Attic' }]);
            // Paired again: new sign-in, same repository, no questions.
            globalThis.HangarDialogs.passwordDialog = async () => { throw new Error('asked'); };
            await c.addPaired({ repo, existing: true });
            assert.match(c.alert.message, /new sign-in/);
            // An edit in the form does not turn it into an ordinary REST server.
            await c.update({ id: repo.id, repo }, { id: repo.id, kind: 'rest', url: 'https://10.0.0.9:1/l/repo/' });
            assert.equal(written.at(-1).buddy, true);
        });
    } finally {
        Object.assign(Config, { writeRepo: saved.writeRepo, listRepos: saved.listRepos });
        Secrets.writeKey = saved.writeKey;
        delete globalThis.cockpit;
    }
});

test('the backend list offers a buddy only when asked to, and choosing it opens the pairing', () => page({}, async (h) => {
    const e = ReposUi.hangarRepoEdit();
    e.receive({ mode: 'add' });
    assert.ok(!e.kinds.some((k) => k.value === 'buddy'));
    let result = 'pending';
    e.receive({ mode: 'add', buddy: true, resolve: (v) => { result = v; } });
    assert.ok(e.kinds.some((k) => k.value === 'buddy'));
    e.setKind('buddy');
    assert.equal(result, null, 'the form stays open behind the pairing');
    assert.deepEqual(h.sent('hangar:buddy-dialog'), [{ step: 'join' }]);
    e.setKind('sftp');
    assert.equal(e.kind, 'sftp');
}));

test('mount puts the screen in once, and only where there is a place for it', () => {
    const attrs = {};
    let html = '';
    const host = { getAttribute: (k) => attrs[k], setAttribute: (k, v) => { attrs[k] = v; }, insertAdjacentHTML: (_p, t) => { html += t; } };
    const doc = { getElementById: (id) => (id === 'hangar-buddy' ? host : null) };
    assert.equal(Ui.mount(doc), true);
    assert.equal(Ui.mount(doc), false);
    assert.equal(html, Ui.TEMPLATE);
    assert.equal(Ui.mount({ getElementById: () => null }), false);
});
