// Unit tests for js/app.js — tab wiring and the two generic dialogs.
//
// app.js is an Alpine component factory, not a pure library, so these tests drive
// the returned objects directly. That is enough to cover the logic that actually
// matters here: password confirmation, secret lifetime, and dialog resolution.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

// app.js reaches for `root.document` and `root.bootstrap` only inside handlers, so
// it loads fine under node. Confirm that, since it is the reason these tests exist.
const App = require('../../js/app.js');
// The real toolsFor, so the probe-scope tests below check the shipped decision
// and not a copy of it.
const Prov = require('../../js/core/provision.js');

test('module loads with no DOM present', () => {
    assert.equal(typeof App.hangarApp, 'function');
    assert.equal(typeof App.hangarConfirm, 'function');
    assert.equal(typeof App.hangarPassword, 'function');
});

test('tabs cover every screen the plugin ships', () => {
    const ids = App.TABS.map((t) => t.id);
    assert.deepEqual(ids, ['overview', 'repos', 'jobs', 'buddy', 'logbook', 'recovery', 'settings']);
    for (const t of App.TABS) {
        assert.ok(t.label && typeof t.label === 'string', `${t.id} has no label`);
    }
});

test('tabsFor hides the Recovery tab when rescue images are off', () => {
    const full = ['overview', 'repos', 'jobs', 'logbook', 'recovery', 'settings'];
    const ids = (s) => App.tabsFor(s).map((t) => t.id);
    // Defaults and anything unusable as settings: every tab.
    for (const s of [null, undefined, {}, { rescueImages: true }, { rescueImages: 'no' }])
        assert.deepEqual(ids(s), full, JSON.stringify(s));
    assert.deepEqual(ids({ rescueImages: false }),
        ['overview', 'repos', 'jobs', 'logbook', 'settings']);
});

test('the Buddy tab is there only when the setting is exactly true', () => {
    const has = (s) => App.tabsFor(s).some((t) => t.id === 'buddy');
    for (const s of [null, {}, { buddyBackup: false }, { buddyBackup: 'true' }, { buddyBackup: 1 }])
        assert.equal(has(s), false, JSON.stringify(s));
    assert.equal(has({ buddyBackup: true, rescueImages: false }), true);
    const app = App.hangarApp();
    assert.ok(!app.tabs.some((t) => t.id === 'buddy'), 'shown before the settings are read');
    app.buddyAlerts = 2;
    assert.deepEqual(App.TABS.slice(2, 4).map((t) => app.tabLabel(t)), ['Jobs', 'Buddy (2)']);
});

test('no tab is labelled "Time Machine"', () => {
    // The feature is named Logbook. Guarded here as well as in the smoke test
    // because a label is the most likely place for it to creep back in.
    for (const t of App.TABS) assert.ok(!/time\s*machine/i.test(t.label));
});

test('app starts on overview and not ready', () => {
    const a = App.hangarApp();
    assert.equal(a.tab, 'overview');
    assert.equal(a.ready, false);
    assert.deepEqual(a.missing, []);
});

test('missingSummary renders tool names with and without reasons', () => {
    const a = App.hangarApp();
    a.missing = [{ tool: 'restic', reason: 'not packaged' }, { tool: 'fuse3' }];
    assert.equal(a.missingSummary(), 'restic (not packaged), fuse3');

    a.missing = [];
    assert.equal(a.missingSummary(), '');
});

// --- password dialog -----------------------------------------------------

function pw(overrides) {
    const p = App.hangarPassword();
    Object.assign(p, overrides || {});
    return p;
}

test('password dialog rejects an empty password', () => {
    assert.equal(pw({ password: '' }).valid(), false);
});

test('password dialog accepts a password when not confirming', () => {
    assert.equal(pw({ password: 'hunter2', confirming: false }).valid(), true);
});

test('password dialog requires a match when confirming', () => {
    assert.equal(pw({ password: 'a', confirm: 'b', confirming: true }).valid(), false);
    assert.equal(pw({ password: 'a', confirm: 'a', confirming: true }).valid(), true);
});

test('a new-repository password mismatch produces a specific message', () => {
    // A typo here is unrecoverable — there is no existing repository to check the
    // password against — so the error must say which problem it is.
    const p = pw({ password: 'a', confirm: 'b', confirming: true });
    p.submit();
    assert.match(p.error, /do not match/);
});

test('an empty password produces its own message', () => {
    const p = pw({ password: '' });
    p.submit();
    assert.match(p.error, /Enter a password/);
});

test('submit resolves with the password and then clears it from state', () => {
    // The secret must not outlive the dialog in Alpine state; core/secrets.js is the
    // only thing allowed to hold it.
    let resolved = null;
    const p = pw({ password: 's3cret', confirming: false });
    p._resolve = (v) => { resolved = v; };
    p.submit();

    assert.equal(resolved, 's3cret');
    assert.equal(p.password, '');
    assert.equal(p.confirm, '');
    assert.equal(p.error, '');
    assert.equal(p._resolve, null, 'resolver should not be reusable');
});

test('a failed submit does not clear the typed password', () => {
    // Wiping the field on a mismatch would force the user to retype both.
    const p = pw({ password: 'a', confirm: 'b', confirming: true });
    p.submit();
    assert.equal(p.password, 'a');
});

test('password dialog does not resolve when invalid', () => {
    let called = false;
    const p = pw({ password: '' });
    p._resolve = () => { called = true; };
    p.submit();
    assert.equal(called, false);
});

// --- confirm dialog ------------------------------------------------------

test('confirm dialog defaults are safe', () => {
    const c = App.hangarConfirm();
    assert.equal(c.danger, false);
    assert.equal(c.confirmLabel, 'Confirm');
    assert.equal(c.cancelLabel, 'Cancel');
});

test('confirm dialog resolves true and drops its resolver', () => {
    let resolved = null;
    const c = App.hangarConfirm();
    c._resolve = (v) => { resolved = v; };
    // No DOM: accept() must still resolve rather than throwing on the missing modal.
    globalThis.document = { getElementById: () => null };
    try {
        c.accept();
    } finally {
        delete globalThis.document;
    }
    assert.equal(resolved, true);
    assert.equal(c._resolve, null);
});

// --- the prerequisite banner is a live view, not a load-time snapshot -----

function stubProvision(missingTools) {
    return {
        probeAll: async () => missingTools.map((t) => ({ tool: t, present: false, ok: false })),
        toolsFor: Prov.toolsFor,
        missingFrom: (results) => results.map((r) => r.tool),
        requirementFor: (t) => ({ tool: t, reason: `${t} is needed.` })
    };
}

test('refreshMissing asks the system and pairs each tool with its reason', async () => {
    const a = App.hangarApp();
    globalThis.HangarProvision = stubProvision(['rclone', 'rear']);
    try {
        await a.refreshMissing();
        assert.deepEqual(a.missing.map((m) => m.tool), ['rclone', 'rear']);
        assert.match(a.missing[0].reason, /needed/);
    } finally { delete globalThis.HangarProvision; }
});

test('a later successful probe clears an earlier probe error', async () => {
    const a = App.hangarApp();
    a.error = new Error('an earlier failure');
    globalThis.HangarProvision = stubProvision([]);
    try {
        await a.refreshMissing();
        assert.deepEqual(a.missing, []);
        assert.equal(a.error, null, 'a stale probe error stayed on screen');
    } finally { delete globalThis.HangarProvision; }
});

test('installing the missing tools clears the banner rather than leaving it stale', async () => {
    // Reported from real use: hangar installed the tools successfully, but the
    // header chip and the prerequisite banner kept saying "2 tools missing",
    // which reads as though the install had failed.
    const a = App.hangarApp();
    globalThis.HangarProvision = stubProvision(['rclone', 'rear']);
    try {
        await a.refreshMissing();
        assert.equal(a.missing.length, 2);

        // The system changed underneath us — exactly what a successful install does.
        globalThis.HangarProvision = stubProvision([]);
        await a.refreshMissing();
        assert.deepEqual(a.missing, [], 'the banner would still be showing');
        assert.equal(a.missingSummary(), '');
    } finally { delete globalThis.HangarProvision; }
});

test('refreshMissing degrades quietly when provisioning is unavailable', async () => {
    const a = App.hangarApp();
    a.missing = [{ tool: 'restic', reason: 'x' }];
    await a.refreshMissing();          // no HangarProvision global at all
    assert.deepEqual(a.missing, []);
});

test('the banner probes only the tools the settings enable', async () => {
    // A machine that turned rescue images off must not be told rear and libvirt
    // are missing: it cannot install them and does not need them.
    const a = App.hangarApp();
    let seen = null;
    globalThis.HangarProvision = {
        probeAll: async (tools) => { seen = tools; return []; },
        toolsFor: Prov.toolsFor,
        missingFrom: () => [],
        requirementFor: () => ({})
    };
    try {
        a.settings = { rescueImages: false };
        await a.refreshMissing();
        assert.deepEqual(seen, ['restic', 'rclone', 'fuse3', 'unzip', 'curl']);
        a.settings = null;
        await a.refreshMissing();
        assert.deepEqual(seen, Prov.TOOLS);
    } finally { delete globalThis.HangarProvision; }
});

test('a probe that rejects is reported and does not leave a stale list', async () => {
    const a = App.hangarApp();
    a.missing = [{ tool: 'rclone', reason: 'x' }];
    globalThis.HangarProvision = {
        probeAll: async () => { throw new Error('bridge gone'); },
        toolsFor: Prov.toolsFor,
        missingFrom: () => [], requirementFor: () => ({})
    };
    try {
        await a.refreshMissing();
        assert.deepEqual(a.missing, []);
        assert.ok(a.error, 'the failure was swallowed');
    } finally { delete globalThis.HangarProvision; }
});

// --- selects whose options arrive late ------------------------------------
//
// Alpine binds x-model on a <select> before the <template x-for> inside it has
// produced any <option>, so the browser keeps showing the first one. The
// password dialog generated a six-word passphrase while its Shape box read
// "Two words, two numbers — weak".

test('a select showing something other than its model is resynced', () => {
    assert.equal(App.selectNeedsSync('short', 'longer', ['short', 'longer']), true);
});

test('a select already showing its model is left alone', () => {
    // Re-applying on every mutation would fight a user mid-selection.
    assert.equal(App.selectNeedsSync('longer', 'longer', ['short', 'longer']), false);
});

test('a model value no option carries is not forced onto the box', () => {
    // The repository this job points at was deleted: blanking the select would
    // hide that the stored value is now unavailable, which is the one thing the
    // user needs to see.
    assert.equal(App.selectNeedsSync('short', 'gone', ['short', 'longer']), false);
});

test('an absent model is not a mismatch', () => {
    for (const want of [undefined, null])
        assert.equal(App.selectNeedsSync('a', want, ['a', 'b']), false, String(want));
});

test('values are compared as strings, the way a select holds them', () => {
    // x-model on a number field yields a number; el.value is always a string.
    assert.equal(App.selectNeedsSync('30', 30, ['30', '60']), false);
    assert.equal(App.selectNeedsSync('60', 30, ['30', '60']), true);
});


// --- startup paint: theme + hydration gate --------------------------------
test('the first paint uses a theme bootstrap before external stylesheets', () => {
    const fs = require('node:fs');
    const html = fs.readFileSync(__dirname + '/../../index.html', 'utf8');
    const css = fs.readFileSync(__dirname + '/../../css/hangar.css', 'utf8');
    assert.match(html, /<html[^>]*class="hangar-loading"/);
    assert.match(html, /html\.hangar-loading body\s*\{\s*visibility:\s*hidden/);
    assert.match(css, /\[x-cloak\]\s*\{\s*display:\s*none\s*!important/);
    const match = html.match(/<script id="hangar-initial-theme">([\s\S]*?)<\/script>/);
    assert.ok(match, 'initial theme script is missing');
    assert.ok(html.indexOf('hangar-initial-theme') < html.indexOf('css/bootstrap.min.css'),
        'theme must be resolved before the CSS can first paint');
    const run = new Function('window', 'localStorage', 'document', match[1]);
    for (const [preference, osDark, expected] of [
        ['dark', false, 'dark'], ['light', true, 'light'],
        ['auto', true, 'dark'], ['auto', false, 'light']
    ]) {
        let attr = null;
        run({ matchMedia: () => ({ matches: osDark }) },
            { getItem: () => preference },
            { documentElement: { setAttribute: (_k, v) => { attr = v; } } });
        assert.equal(attr, expected);
    }
    let fallback = null;
    run({ matchMedia: () => ({ matches: true }) },
        { getItem: () => { throw new Error('blocked'); } },
        { documentElement: { setAttribute: (_k, v) => { fallback = v; } } });
    assert.equal(fallback, 'dark', 'blocked storage should fall back to OS dark mode');
});

test('the loading gate is removed only after Alpine has updated its bindings', () => {
    const savedDocument = globalThis.document;
    const removed = [];
    globalThis.document = {
        documentElement: { classList: { remove: (c) => removed.push(c) } }
    };
    try {
        const app = App.hangarApp();
        let nextTick = null;
        app.$nextTick = (callback) => { nextTick = callback; };
        app._revealAfterTheme();
        assert.deepEqual(removed, [], 'interface was shown before Alpine nextTick');
        assert.equal(typeof nextTick, 'function');
        nextTick();
        assert.deepEqual(removed, ['hangar-loading']);
    } finally {
        if (savedDocument === undefined) delete globalThis.document;
        else globalThis.document = savedDocument;
    }
});

test('explicit Cockpit light/dark preference overrides the OS in system mode', () => {
    const saved = {
        document: globalThis.document,
        localStorage: globalThis.localStorage,
        matchMedia: globalThis.matchMedia,
        HangarThemes: globalThis.HangarThemes
    };
    const applied = [];
    globalThis.document = { documentElement: {
        setAttribute: (_key, value) => applied.push(value)
    } };
    globalThis.matchMedia = () => ({ matches: false });
    globalThis.HangarThemes = {
        DEFAULT_THEME: 'system',
        resolve: (id, dark) => ({ attr: id === 'system' ? (dark ? 'dark' : 'light') : id })
    };
    try {
        const app = App.hangarApp();
        app.settings = { theme: 'system' };
        globalThis.localStorage = { getItem: () => 'dark' };
        app.applyTheme();
        assert.equal(applied.at(-1), 'dark');
        globalThis.localStorage = { getItem: () => 'light' };
        globalThis.matchMedia = () => ({ matches: true });
        app.applyTheme();
        assert.equal(applied.at(-1), 'light');
        app.applyTheme('dracula');
        assert.equal(applied.at(-1), 'dracula',
            'Hangar custom themes must retain precedence over the shell');
    } finally {
        for (const [key, value] of Object.entries(saved)) {
            if (value === undefined) delete globalThis[key];
            else globalThis[key] = value;
        }
    }
});

test('init lifts the startup gate even when HangarConfig is unavailable', async () => {
    const saved = {
        document: globalThis.document,
        matchMedia: globalThis.matchMedia,
        HangarThemes: globalThis.HangarThemes,
        HangarConfig: globalThis.HangarConfig,
        addEventListener: globalThis.addEventListener
    };
    const removed = [];
    globalThis.document = { documentElement: {
        setAttribute: () => {},
        classList: { remove: (c) => removed.push(c) }
    } };
    globalThis.matchMedia = () => ({ matches: false, addEventListener: () => {}, addListener: () => {} });
    globalThis.HangarThemes = { DEFAULT_THEME: 'system', resolve: () => ({ attr: 'light' }) };
    // The whole point: the config module failed to load. The old code threw in the
    // catch block (HangarConfig.mergeGlobal on undefined) before revealing, leaving
    // a permanently hidden page.
    delete globalThis.HangarConfig;
    globalThis.addEventListener = () => {};
    try {
        const app = App.hangarApp();
        app.$nextTick = (cb) => cb();
        app.checkAdminAccess = async () => {};
        app.refreshMissing = async () => {};
        await app.init();
        assert.deepEqual(removed, ['hangar-loading'],
            'the loading gate must be removed even without HangarConfig');
        assert.equal(app.settings, null);
    } finally {
        for (const [key, value] of Object.entries(saved)) {
            if (value === undefined) delete globalThis[key];
            else globalThis[key] = value;
        }
    }
});

// --- the settings decide which tabs exist ----------------------------------

async function initAppWith(settings, hash) {
    const saved = {
        document: globalThis.document,
        matchMedia: globalThis.matchMedia,
        HangarThemes: globalThis.HangarThemes,
        HangarConfig: globalThis.HangarConfig,
        addEventListener: globalThis.addEventListener,
        location: globalThis.location
    };
    const removed = [];
    const listeners = {};
    globalThis.document = { documentElement: {
        setAttribute: () => {},
        classList: { remove: (c) => removed.push(c) }
    } };
    globalThis.matchMedia = () => ({ matches: false, addEventListener: () => {}, addListener: () => {} });
    globalThis.HangarThemes = { DEFAULT_THEME: 'system', resolve: () => ({ attr: 'light' }) };
    globalThis.HangarConfig = {
        readGlobal: async () => settings,
        mergeGlobal: (s) => Object.assign({}, settings, s || {}),
        listRepos: async () => []
    };
    globalThis.addEventListener = (name, fn) => { (listeners[name] = listeners[name] || []).push(fn); };
    globalThis.location = hash === undefined ? undefined : { hash };
    try {
        const app = App.hangarApp();
        app.$nextTick = (cb) => cb();
        app.checkAdminAccess = async () => {};
        app.refreshMissing = async () => {};
        app.initUpdate = async () => {};
        await app.init();
        return { app, listeners, removed };
    } finally {
        for (const [key, value] of Object.entries(saved)) {
            if (value === undefined) delete globalThis[key];
            else globalThis[key] = value;
        }
    }
}

test('a machine with rescue images off is not offered the Recovery tab', async () => {
    const { app, listeners, removed } = await initAppWith(
        { rescueImages: false }, '#/recovery');
    assert.deepEqual(removed, ['hangar-loading']);
    assert.ok(!app.tabs.some((t) => t.id === 'recovery'), 'the tab is still offered');
    // Neither a deep link nor an event reaches a tab that does not exist…
    assert.equal(app.tab, 'overview');
    (listeners['hangar:go'] || []).forEach((fn) => fn({ detail: { tab: 'recovery' } }));
    assert.equal(app.tab, 'overview');
    // …while the tabs that remain are reachable.
    (listeners['hangar:go'] || []).forEach((fn) => fn({ detail: { tab: 'jobs' } }));
    assert.equal(app.tab, 'jobs');
});

test('with the default settings every tab is offered, recovery included', async () => {
    const { app } = await initAppWith(null, '#/recovery');
    assert.ok(app.tabs.some((t) => t.id === 'recovery'));
    assert.equal(app.tab, 'recovery', 'the deep link was ignored');
});

test('init reads hostManaged from the settings', async () => {
    const managed = await initAppWith({ hostManaged: true });
    assert.equal(managed.app.hostManaged, true);
    const plain = await initAppWith({});
    assert.equal(plain.app.hostManaged, false);
});

test('openProvision refuses on a host-managed install', () => {
    const a = App.hangarApp();
    a.hostManaged = true;
    // No dispatchEvent stub installed: if the guard were missing, this would
    // throw on the missing global instead of refusing.
    assert.equal(a.openProvision(), false);

    // And the control: with the flag off, the event goes out as before.
    a.hostManaged = false;
    const seen = [];
    const saved = { CustomEvent: globalThis.CustomEvent, dispatchEvent: globalThis.dispatchEvent };
    globalThis.CustomEvent = class {
        constructor(name, opts) { this.type = name; this.detail = (opts || {}).detail; }
    };
    globalThis.dispatchEvent = (ev) => { seen.push(ev); return true; };
    try {
        a.openProvision();
        assert.equal(seen.length, 1);
        assert.equal(seen[0].type, 'hangar:provision');
    } finally {
        for (const [key, value] of Object.entries(saved)) {
            if (value === undefined) delete globalThis[key];
            else globalThis[key] = value;
        }
    }
});

test('settings that cannot be read do not start an update check', async () => {
    const saved = {};
    const names = ['document', 'HangarConfig', 'addEventListener', 'location'];
    names.forEach((n) => { saved[n] = globalThis[n]; });
    globalThis.document = undefined;
    globalThis.location = undefined;
    globalThis.addEventListener = () => {};
    globalThis.HangarConfig = Object.assign({}, require('../../js/core/config.js'), {
        readGlobal: async () => { throw new Error('refused'); }
    });
    let given = null;
    try {
        const app = App.hangarApp();
        app.$nextTick = (cb) => cb();
        app.checkAdminAccess = async () => {};
        app.refreshMissing = async () => {};
        app.initUpdate = async (s) => { given = s; };
        await app.init();
    } finally {
        names.forEach((n) => {
            if (saved[n] === undefined) delete globalThis[n]; else globalThis[n] = saved[n];
        });
    }
    // The file may say the host manages updates; not knowing is not permission.
    assert.equal(given.updateCheckOnStartup, false);
    assert.equal(given.updateRepo, 'ismetozalp/hangar', 'checking by hand still works');
});
