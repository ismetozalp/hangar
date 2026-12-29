// app.js — the Alpine root component.
//
// Deliberately thin: it owns tab state and the prerequisite gate, and delegates
// everything else to the feature modules. Anything that knows about restic, ReaR or
// systemd belongs in js/core or js/engine, not here.
'use strict';
(function (root) {

    const TABS = [
        { id: 'overview',  label: 'Overview' },
        { id: 'repos',     label: 'Repositories' },
        { id: 'jobs',      label: 'Jobs' },
        { id: 'buddy',     label: 'Buddy' },
        { id: 'logbook',   label: 'Logbook' },
        { id: 'recovery',  label: 'Recovery' },
        { id: 'settings',  label: 'Settings' }
    ];

    // The tabs a settings object offers. Pure, and exported for the tests: a
    // machine that set rescueImages to false — it cannot build or boot a rescue
    // image — is not shown a Recovery tab that could only fail on it.
    // The Buddy tab is the other way round: it is there only once switched on.
    function tabsFor(settings) {
        const s = settings || {};
        return TABS.filter(function (t) {
            if (t.id === 'recovery') return s.rescueImages !== false;
            if (t.id === 'buddy') return s.buddyBackup === true;
            return true;
        });
    }

    function hangarApp() {
        // Self-update state and methods are spread in rather than nested, so the
        // version badge in index.html can bind to `update`/`installedVersion`
        // directly on the root component.
        const updateUi = (root.hangarUpdateUi ? root.hangarUpdateUi() : {
            update: { available: false, version: '', checking: false, error: '' },
            installedVersion: '',
            async initUpdate() {},
            openUpdateModal() { return false; }
        });

        return Object.assign({}, updateUi, {
            tabs: tabsFor(null),
            // Warnings of the Buddy screen, counted on its tab.
            buddyAlerts: 0,
            tab: 'overview',
            ready: false,
            missing: [],
            settings: null,
            error: null,

            // Set from the settings in init(): true when the host — not hangar —
            // installs and updates hangar and its tools. The page binds to it to
            // take away the update badge, the installer button and the update
            // settings, and openProvision refuses to dispatch behind it.
            hostManaged: false,

            // Cockpit runs every page with limited access until the user turns
            // administrative access on, and hangar's entire configuration lives
            // in root-owned /etc/hangar. Without this the refusal was invisible:
            // repositories, jobs and settings all read as "nothing configured
            // yet", and a machine with a working repository was told it had none.
            adminRequired: false,
            adminChecking: false,

            // A read of hangar's own configuration directory, used only to find out
            // whether this session is allowed to make one. Cheap, and the only
            // reliable signal available: cockpit.superuser is not exposed to pages.
            async checkAdminAccess() {
                const Config = root.HangarConfig;
                if (!Config || typeof Config.listRepos !== 'function') return false;
                this.adminChecking = true;
                try {
                    await Config.listRepos();
                    this.adminRequired = false;
                } catch (e) {
                    this.adminRequired = (e && e.kind) === 'ADMIN_REQUIRED';
                } finally {
                    this.adminChecking = false;
                }
                return this.adminRequired;
            },

            // Offered next to the banner: the user grants access in Cockpit's own
            // header, comes back, and presses this rather than reloading the page
            // and losing whatever they were in the middle of.
            async recheckAdminAccess() {
                const was = this.adminRequired;
                await this.checkAdminAccess();
                if (was && !this.adminRequired)
                    root.dispatchEvent(new CustomEvent('hangar:access-granted'));
                return !this.adminRequired;
            },

            // Warnings about a copy kept for a buddy are worth seeing from any screen.
            tabLabel(t) {
                return t.id === 'buddy' && this.buddyAlerts ? t.label + ' (' + this.buddyAlerts + ')' : t.label;
            },

            // --- theming ------------------------------------------------------
            // Match Cockpit's own explicit appearance preference before falling
            // back to OS color scheme. index.html uses the same rule on first paint.
            _prefersDark() {
                let dark = !!(root.matchMedia &&
                    root.matchMedia('(prefers-color-scheme: dark)').matches);
                try {
                    const shellTheme = root.localStorage && root.localStorage.getItem('shell:style');
                    if (shellTheme === 'dark') dark = true;
                    else if (shellTheme === 'light') dark = false;
                } catch (_e) { /* unavailable storage: OS preference is sufficient */ }
                return dark;
            },

            // Applied while the startup gate is still hiding the interface.
            applyTheme(id) {
                const T = root.HangarThemes;
                if (!T || !root.document || !root.document.documentElement) return;
                const chosen = id !== undefined ? id
                    : ((this.settings && this.settings.theme) || T.DEFAULT_THEME);
                root.document.documentElement.setAttribute(
                    'data-bs-theme', T.resolve(chosen, this._prefersDark()).attr);
            },

            // Only reveal after Alpine has bound x-show/x-text and removed
            // x-cloak. Do not wait for network, privilege or update checks.
            _revealAfterTheme() {
                const reveal = () => {
                    if (root.document && root.document.documentElement)
                        root.document.documentElement.classList.remove('hangar-loading');
                };
                if (typeof this.$nextTick === 'function') this.$nextTick(reveal);
                else if (root.Alpine && typeof root.Alpine.nextTick === 'function')
                    root.Alpine.nextTick(reveal);
                else if (typeof root.requestAnimationFrame === 'function')
                    root.requestAnimationFrame(reveal);
                else reveal();
            },

            // 'system' has to keep tracking the OS after load, or a user who
            // switches their desktop to dark at dusk is left on the light palette
            // until they reload.
            _watchSystemTheme() {
                if (this._themeWatched || !root.matchMedia) return;
                this._themeWatched = true;
                const mq = root.matchMedia('(prefers-color-scheme: dark)');
                const onChange = () => {
                    const id = (this.settings && this.settings.theme) || 'system';
                    if (id === 'system') this.applyTheme();
                };
                // addEventListener is not available on MediaQueryList everywhere;
                // addListener is the deprecated-but-universal fallback.
                if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onChange);
                else if (typeof mq.addListener === 'function') mq.addListener(onChange);
            },

            async init() {
                // The startup gate (html.hangar-loading) hides the whole page until
                // the theme is resolved and Alpine has hydrated. It MUST come down
                // even if this prelude throws — a missing HangarConfig, say — or the
                // failure leaves a permanently blank, body-hidden page with no error.
                try {
                    const Config = root.HangarConfig;
                    try {
                        this.settings = Config ? await Config.readGlobal() : null;
                    } catch (e) {
                        // A missing/unreadable global config is not fatal — defaults are
                        // sufficient to render the UI and let the user fix things.
                        // Except for contacting GitHub: the file that could not be
                        // read may be the one that forbids it.
                        this.settings = Config
                            ? Object.assign(Config.mergeGlobal({}), { updateCheckOnStartup: false })
                            : null;
                    }
                    // Before the reveal, so no frame is ever painted with a tab
                    // the settings have already turned off.
                    this.tabs = tabsFor(this.settings);
                    this.hostManaged = !!(this.settings && this.settings.hostManaged === true);
                    this.applyTheme();
                    this._watchSystemTheme();
                } finally {
                    this._revealAfterTheme();
                }
                // A theme picked on the Settings screen must repaint the whole page,
                // not just that tab, so the change comes back here as an event.
                root.addEventListener('hangar:theme', (ev) => {
                    const id = ev && ev.detail;
                    if (this.settings) this.settings.theme = id;
                    this.applyTheme(id);
                });
                // The switch in the settings adds or takes the tab without a reload.
                root.addEventListener('hangar:buddy', (ev) => {
                    const on = !!(ev && ev.detail && ev.detail.on);
                    this.settings = Object.assign({}, this.settings, { buddyBackup: on });
                    this.tabs = tabsFor(this.settings);
                    if (!on && this.tab === 'buddy') this.tab = 'settings';
                });
                root.addEventListener('hangar:buddy-alerts', (ev) => {
                    this.buddyAlerts = (ev && ev.detail && ev.detail.count) || 0;
                });
                root.addEventListener('hangar:buddy-install', () => { this.openProvision(['rest-server']); });
                root.addEventListener('storage', (ev) => {
                    if (ev && ev.key === 'shell:style' &&
                        (!this.settings || this.settings.theme === 'system'))
                        this.applyTheme();
                });

                await this.checkAdminAccess();
                await this.refreshMissing();

                // The prerequisite banner and the header chip are a view of the
                // system, not a one-off snapshot taken at load. Re-probe whenever
                // something claims to have changed it, or a successful install
                // leaves the page still saying tools are missing.
                root.addEventListener('hangar:provisioned', () => { this.refreshMissing(); });

                // A dead end is worse than a dead control: when a screen has
                // nothing to offer, it says which screen does and sends the user
                // there rather than naming a tab and leaving them to find it.
                root.addEventListener('hangar:recheck-access', () => { this.recheckAdminAccess(); });

                root.addEventListener('hangar:go', (ev) => {
                    const to = ev && ev.detail && ev.detail.tab;
                    // this.tabs, not TABS: a tab the settings turned off must not
                    // be reachable by an event or a deep link either.
                    if (to && this.tabs.some(function (t) { return t.id === to; })) this.tab = to;
                });

                // Deliberately after the prerequisite probe and never blocking on it:
                // an unreachable GitHub must not stop the plugin rendering.
                try {
                    await this.initUpdate(this.settings);
                } catch (e) { /* the badge simply stays hidden */ }

                this.ready = true;

                // Deep-link support: cockpit passes the fragment through, so
                // #/logbook lands straight on the Logbook. A tab the settings
                // turned off is not a destination.
                const frag = (root.location && root.location.hash || '').replace(/^#\/?/, '');
                if (frag && this.tabs.some(function (t) { return t.id === frag; })) this.tab = frag;
            },

            // Ask the system what is still missing. Called at load and again after
            // anything that may have installed something.
            async refreshMissing() {
                const P = root.HangarProvision;
                if (!P || typeof P.probeAll !== 'function') { this.missing = []; return this.missing; }
                try {
                    // probe() takes a single tool; probeAll()/missingFrom() is the pair
                    // that answers "what is still needed". The scope comes from the
                    // settings, so the tools of a feature the machine turned off are
                    // not reported as missing. missingFrom returns tool
                    // NAMES, so pair each with the reason the UI shows the user.
                    const results = await P.probeAll(P.toolsFor(this.settings));
                    this.missing = P.missingFrom(results).map(function (tool) {
                        let reason = '';
                        try { reason = P.requirementFor(tool).reason || ''; } catch (e) { /* unknown tool */ }
                        return { tool: tool, reason: reason };
                    });
                    // A previous probe failure must not keep an error on screen once a
                    // later probe has succeeded.
                    this.error = null;
                } catch (e) {
                    this.error = e;
                    this.missing = [];
                }
                return this.missing;
            },

            missingSummary() {
                return this.missing.map(function (m) {
                    return m.tool + (m.reason ? ' (' + m.reason + ')' : '');
                }).join(', ');
            },

            openProvision(tools) {
                // The banner hides the button when the host manages the tools;
                // this is the guard behind it, so a stale click or a dispatched
                // event cannot open an installer the host has taken away.
                if (this.hostManaged) return false;
                root.dispatchEvent(new CustomEvent('hangar:provision', { detail: Array.isArray(tools) ? tools : this.missing }));
            }
        });
    }

    // --- generic modals ---------------------------------------------------
    // These two are app-level rather than per-feature so every screen reuses one
    // confirmation dialog and one password prompt instead of shipping its own.

    // Every DOM touch in this file goes through these two helpers. They no-op when
    // there is no document (under node) or no Bootstrap yet, so component logic
    // stays unit testable and a modal that failed to load cannot take the page down.
    // --- selects whose options arrive late ---------------------------------
    //
    // Alpine binds x-model on a <select> while it walks that element, which is
    // BEFORE the <template x-for> inside it has produced a single <option>.
    // Assigning a value no option carries does nothing, so the browser keeps
    // showing the first option and the control lies about what the component
    // holds: the password dialog offered "Six words, six numbers" while its
    // Shape box read "Two words, two numbers — weak".
    //
    // x-model still carries user input the other way, so re-applying the model
    // whenever a select gains options is idempotent — and it fixes dialogs whose
    // option lists are filled asynchronously long after the page loaded.

    // Exported for the unit tests: pure decision, no DOM.
    function selectNeedsSync(current, want, values) {
        if (want === undefined || want === null) return false;
        const target = String(want);
        if (String(current) === target) return false;
        // A model value no option carries is not a display bug to fix — blanking
        // the box would hide the fact that the stored value is now unavailable.
        return values.indexOf(target) >= 0;
    }

    function syncSelect(el) {
        const expr = el.getAttribute('x-model');
        const Alpine = root.Alpine;
        if (!expr || !Alpine || typeof Alpine.evaluate !== 'function') return false;
        let want;
        try {
            want = Alpine.evaluate(el, expr);
        } catch (e) {
            return false;                   // a scope that is gone is not ours to fix
        }
        const values = Array.prototype.map.call(el.options, (o) => o.value);
        if (!selectNeedsSync(el.value, want, values)) return false;
        el.value = String(want);
        return true;
    }

    function watchLateOptions(doc) {
        if (!doc || typeof root.MutationObserver !== 'function') return null;
        const observer = new root.MutationObserver((records) => {
            const seen = [];
            for (const rec of records) {
                const el = rec.target && rec.target.closest
                    ? rec.target.closest('select[x-model]') : null;
                if (el && seen.indexOf(el) < 0) seen.push(el);
            }
            seen.forEach(syncSelect);
        });
        observer.observe(doc.body, { childList: true, subtree: true });
        // The options present at first paint arrived before the observer did.
        Array.prototype.forEach.call(doc.querySelectorAll('select[x-model]'), syncSelect);
        return observer;
    }

    if (root.document && typeof root.document.addEventListener === 'function') {
        root.document.addEventListener('alpine:initialized', function () {
            watchLateOptions(root.document);
        });
    }

    function showModal(id) {
        const el = root.document && root.document.getElementById(id);
        if (!el || !root.bootstrap) return null;
        const m = root.bootstrap.Modal.getOrCreateInstance(el);
        m.show();
        return m;
    }

    function hideModal(id) {
        const el = root.document && root.document.getElementById(id);
        if (!el || !root.bootstrap) return;
        root.bootstrap.Modal.getOrCreateInstance(el).hide();
    }

    function hangarConfirm() {
        return {
            title: '', message: '', detail: '', danger: false,
            confirmLabel: 'Confirm', cancelLabel: 'Cancel',
            _resolve: null,

            init() {
                root.addEventListener('hangar:confirm', (ev) => {
                    const o = ev.detail || {};
                    this.title = o.title || 'Are you sure?';
                    this.message = o.message || '';
                    this.detail = o.detail || '';
                    this.danger = !!o.danger;
                    this.confirmLabel = o.confirmLabel || (o.danger ? 'Delete' : 'Confirm');
                    this.cancelLabel = o.cancelLabel || 'Cancel';
                    this._resolve = o.resolve || null;
                    showModal('hangar-confirm');
                });
            },

            accept() {
                hideModal('hangar-confirm');
                if (this._resolve) this._resolve(true);
                this._resolve = null;
            }
        };
    }

    function hangarPassword() {
        const Passgen = root.HangarPassgen ||
            (typeof require === 'function' ? require('./core/passgen.js') : null);

        return {
            title: 'Repository password',
            repoLabel: '',
            password: '', confirm: '', reveal: false,
            confirming: false, error: '',
            _resolve: null,

            // --- generator ------------------------------------------------
            // A restic repository password is UNRECOVERABLE, so the dialog that
            // creates one has to do two things: make a strong password easy to
            // get, and make it impossible to close without noticing it must be
            // stored. Everything below serves that second half as much as the first.
            generated: false,
            copied: false,
            // 'memorable' by default: the one time this password is guaranteed to
            // be typed by hand is at a rescue console during a bare-metal recovery,
            // and words survive an unfamiliar keyboard layout far better than
            // symbols do.
            genMode: 'memorable',            // 'memorable' | 'random'
            genPattern: Passgen ? Passgen.DEFAULT_PATTERN : 'strong',
            genLength: Passgen ? Passgen.DEFAULT_LENGTH : 24,
            genAlphabet: Passgen ? Passgen.DEFAULT_ALPHABET : 'safe',
            genError: '',

            canGenerate() { return !!(Passgen && Passgen.hasSecureRandom()); },
            alphabets() { return Passgen ? Passgen.alphabets() : []; },
            patterns() { return Passgen ? Passgen.patterns() : []; },

            // One accessor for both modes, so the meter and the warning below it
            // never disagree with what pressing Generate would actually produce.
            strength() {
                if (!Passgen) return null;
                return this.genMode === 'memorable'
                    ? Passgen.describePassphrase({ pattern: this.genPattern })
                    : Passgen.describe({ length: this.genLength, alphabet: this.genAlphabet });
            },

            // Shown next to the shape picker so the trade-off is visible BEFORE the
            // click, not discovered from a meter afterwards. A memorable password
            // costs entropy; hiding that would be the dishonest part of offering one.
            weakChoice() {
                const s = this.strength();
                return !!s && (s.strength === 'weak' || s.strength === 'fair');
            },

            // Shown grouped, because an unbroken 24-character run is where
            // transcription errors come from. The VALUE is never grouped.
            displayPassword() {
                if (!this.password) return '';
                if (!this.generated || !Passgen) return this.password;
                // A memorable password carries its own separators; only the random
                // one needs grouping to be readable.
                if (this.genMode === 'memorable') return this.password;
                return Passgen.group(this.password, Passgen.GROUP_SIZE);
            },

            generatePassword() {
                this.genError = '';
                this.copied = false;
                if (!Passgen) { this.genError = 'The password generator is unavailable.'; return false; }
                try {
                    const value = this.genMode === 'memorable'
                        ? Passgen.generatePassphrase({ pattern: this.genPattern })
                        : Passgen.generate({ length: this.genLength, alphabet: this.genAlphabet });
                    this.password = value;
                    // Both fields, deliberately: the confirmation exists to catch a
                    // typo, and there is no typo to catch in a value the user never
                    // typed. Making them retype 24 random characters would only
                    // invite them to shorten it.
                    this.confirm = value;
                    this.generated = true;
                    this.reveal = true;      // a password you cannot see is one you cannot save
                    this.error = '';
                    return true;
                } catch (e) {
                    // hasSecureRandom() is checked before the button is offered, so
                    // this is the browser withdrawing crypto mid-session. Refusing is
                    // right: a weak password the user believes is strong is worse
                    // than no generator.
                    this.genError = (e && e.message) || 'Could not generate a password.';
                    return false;
                }
            },

            async copyPassword() {
                this.copied = false;
                if (!this.password) return false;
                try {
                    const nav = root.navigator;
                    if (nav && nav.clipboard && typeof nav.clipboard.writeText === 'function') {
                        await nav.clipboard.writeText(this.password);
                        this.copied = true;
                        return true;
                    }
                } catch (e) { /* fall through: the value is on screen to select */ }
                this.genError = 'Could not copy automatically — select the password and copy it.';
                return false;
            },

            init() {
                root.addEventListener('hangar:password', (ev) => {
                    const o = ev.detail || {};
                    this.title = o.title || 'Repository password';
                    this.repoLabel = o.repoLabel || '';
                    this.confirming = !!o.confirming;
                    this.error = o.error || '';
                    this.password = '';
                    this.confirm = '';
                    this.reveal = false;
                    this.generated = false;
                    this.copied = false;
                    this.genError = '';
                    this._resolve = o.resolve || null;
                    showModal('hangar-password');
                });
            },

            valid() {
                if (!this.password) return false;
                if (this.confirming && this.password !== this.confirm) return false;
                return true;
            },

            submit() {
                if (!this.valid()) {
                    this.error = this.confirming && this.password !== this.confirm
                        ? 'The two passwords do not match.'
                        : 'Enter a password.';
                    return;
                }
                const value = this.password;
                // Drop the secret from component state as soon as it is handed on —
                // core/secrets.js is the only thing allowed to hold it.
                this.password = '';
                this.confirm = '';
                this.generated = false;
                this.copied = false;
                this.error = '';
                hideModal('hangar-password');
                if (this._resolve) this._resolve(value);
                this._resolve = null;
            }
        };
    }

    // Promise-returning helpers so features can `await` a dialog.
    function confirmDialog(opts) {
        return new Promise((resolve) => {
            root.dispatchEvent(new CustomEvent('hangar:confirm',
                { detail: Object.assign({}, opts, { resolve }) }));
        });
    }

    function passwordDialog(opts) {
        return new Promise((resolve) => {
            root.dispatchEvent(new CustomEvent('hangar:password',
                { detail: Object.assign({}, opts, { resolve }) }));
        });
    }

    root.hangarApp = hangarApp;
    root.hangarConfirm = hangarConfirm;
    root.hangarPassword = hangarPassword;
    // MERGED, never replaced. HangarDialogs is a shared namespace: fspicker-ui.js
    // adds pickPath to it, and app.js is the LAST script index.html loads — so a
    // plain assignment here silently deleted pickPath and every Browse button in
    // the plugin did nothing at all.
    root.HangarDialogs = Object.assign({}, root.HangarDialogs || {},
        { confirmDialog, passwordDialog });
    if (typeof module !== 'undefined' && module.exports)
        module.exports = { hangarApp, hangarConfirm, hangarPassword, confirmDialog,
            passwordDialog, TABS, tabsFor, selectNeedsSync };
})(typeof window !== 'undefined' ? window : globalThis);
