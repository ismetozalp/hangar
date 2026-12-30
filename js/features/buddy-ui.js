// features/buddy-ui.js — the Buddy screen and its dialog.
//
// Shown only while Buddy Backup is switched on in the settings; until then nothing
// here asks the machine anything. The screen has what is special about a buddy: the
// pairing, and the place this machine keeps for someone else. Backing up, thinning,
// browsing and restoring happen on the screens that already do that, because on the
// sending side a buddy is a repository like any other.
'use strict';
(function (root) {
    const req = (typeof require !== 'undefined' && typeof module !== 'undefined' && module.exports)
        ? require : null;
    const Buddy = root.HangarBuddy || (req ? req('../core/buddy.js') : null);
    const Config = root.HangarConfig || (req ? req('../core/config.js') : null);
    const Logbook = root.HangarLogbook || (req ? req('../core/logbook.js') : null);

    const POLL_MS = 2000;

    function str(v) { return v === null || v === undefined ? '' : String(v); }
    function errorText(e) { return str(e && e.message) || str(e); }

    function emit(name, detail) {
        if (typeof root.dispatchEvent !== 'function' || typeof root.CustomEvent !== 'function') return false;
        root.dispatchEvent(new root.CustomEvent(name, { detail: detail || {} }));
        return true;
    }

    function modal(show) {
        const el = root.document && root.document.getElementById('hangar-buddy-dialog');
        if (!el || !root.bootstrap) return;
        const m = root.bootstrap.Modal.getOrCreateInstance(el);
        if (show) m.show(); else m.hide();
    }

    function ago(seconds) {
        if (!seconds) return 'never';
        return (Logbook && Logbook.formatRelative(seconds * 1000)) || 'unknown';
    }

    // ------------------------------------------------------------- the screen

    function hangarBuddyUi() {
        return {
            on: false,
            visible: false,
            loading: false,
            busy: '',
            // The host installs the tools then, and hangar only says what is missing.
            hostManaged: false,
            status: { host: null, alerts: [], partners: [], sends: [], addresses: [], server: true },
            peers: {},
            lasts: {},
            error: '',
            notice: '',

            ago: ago,
            size: Buddy.size,

            async init() {
                if (typeof root.addEventListener === 'function') {
                    root.addEventListener('hangar:buddy', (ev) => {
                        this.on = !!(ev && ev.detail && ev.detail.on);
                        if (this.on) this.load();
                    });
                    ['hangar:buddy-changed', 'hangar:repos-changed', 'hangar:access-granted', 'hangar:provisioned']
                        .forEach((name) => root.addEventListener(name, () => { if (this.on) this.load(); }));
                }
                try {
                    const settings = await Config.readGlobal();
                    this.on = Buddy.isOn(settings);
                    this.hostManaged = settings.hostManaged === true;
                } catch (e) { this.on = false; }
                if (this.on) await this.load();
            },

            async load() {
                this.loading = true;
                this.error = '';
                try {
                    this.status = await Buddy.call(['status']);
                    emit('hangar:buddy-alerts', { count: Buddy.alertCount(this.status) });
                } catch (e) {
                    this.error = errorText(e);
                } finally {
                    this.loading = false;
                }
                // Only while someone looks: this asks other machines. One that is switched
                // off takes ten seconds or so, and the rest does not wait for it.
                if (!this.visible) return;
                await Promise.all((this.status.sends || []).map((s) => this.loadSend(s)));
            },

            // Driven by x-effect on the tab, so it runs often and acts on a change only.
            onScreenChange(tab) {
                const now = tab === 'buddy';
                if (now === this.visible) return null;
                this.visible = now;
                return now && this.on ? this.load() : null;
            },

            async loadSend(s) {
                const states = await Promise.all((s.jobs || []).map((id) => Config.readState(id).catch(() => null)));
                this.lasts = Object.assign({}, this.lasts, { [s.repo]: Buddy.lastComplete(states) });
                let peer;
                try {
                    peer = await Buddy.call(['peer', s.repo]);
                } catch (e) {
                    peer = { reachable: false, text: errorText(e) };
                }
                this.peers = Object.assign({}, this.peers, { [s.repo]: peer });
            },

            peer(s) { return this.peers[s.repo] || null; },

            peerBadge(s) {
                const p = this.peer(s);
                if (!p) return { text: 'Asking…', cls: 'text-bg-secondary' };
                return p.reachable ? { text: 'Reachable', cls: 'text-bg-success' }
                    : { text: 'Not reachable', cls: 'text-bg-warning' };
            },

            peerSpace(s) {
                const p = this.peer(s);
                if (!p || !p.reachable || typeof p.free !== 'number') return '';
                if (p.over) return Buddy.size(p.used) + ' used there, more than your buddy allows. You can restore, ' +
                    'but not back up until they raise the limit.';
                return Buddy.size(p.used) + ' used there, ' + Buddy.size(p.free) + ' free';
            },

            peerFull(s) {
                const p = this.peer(s);
                return !!(p && typeof p.free === 'number' && p.free < 0.1 * (p.used + p.free));
            },

            // A copy of today that nobody can reach is worth less than it looks, and
            // so is one from last month.
            stale(s) {
                const t = this.lasts[s.repo];
                return !!(s.jobs || []).length && (!t || Date.now() / 1000 - t > 7 * Buddy.DAY);
            },

            alertClass(a) { return 'alert py-2 px-3 small mb-2 alert-' + a.level; },

            // --- actions --------------------------------------------------

            async run(what, args, params, done) {
                this.busy = what;
                this.error = '';
                this.notice = '';
                try {
                    const result = await Buddy.call(args, params);
                    if (done) this.notice = typeof done === 'function' ? done(result) : done;
                } catch (e) {
                    this.error = errorText(e);
                }
                this.busy = '';
                const failed = this.error;
                await this.load();
                if (failed) this.error = failed;
                return !failed;
            },

            invite() {
                if (!this.status.server) return this.install();
                return emit('hangar:buddy-dialog', { step: this.status.host ? 'invite' : 'host', status: this.status });
            },
            space() { return emit('hangar:buddy-dialog', { step: 'host', status: this.status }); },

            // The whole bar is the space for everyone.
            part(bytes) { return Buddy.percent(bytes, this.status.host ? this.status.host.spaceBytes : 0); },
            free() { return this.status.host ? Math.max(0, this.status.host.spaceBytes - this.status.host.used) : 0; },

            install() { return emit('hangar:buddy-install'); },
            join() { return emit('hangar:buddy-dialog', { step: 'join', hostname: this.status.hostname }); },
            edit(p) { return emit('hangar:buddy-dialog', { step: 'edit', partner: p }); },
            again(p) { return emit('hangar:buddy-dialog', { step: 'again', partner: p }); },
            unpair(p) { return emit('hangar:buddy-dialog', { step: 'remove', partner: p, status: this.status }); },
            pause(p) { return this.run(p.id, ['update', p.id], { paused: !p.paused }); },
            acknowledge(p) { return this.run(p.id, ['acknowledge', p.id]); },
            finish(s) { return emit('hangar:repository-paired', { repoId: s.repo }); },
            go(tab) { return emit('hangar:go', { tab: tab }); },

            async putBack(p) {
                await root.HangarDialogs.confirmDialog({
                    title: 'Put back what ' + p.name + ' removed?',
                    message: 'Every file removed in the last ' + this.status.host.holdDays + ' days becomes part of the copy again, ' +
                        'with all its snapshots. Nothing is overwritten.',
                    detail: 'Do this together with your buddy: their next cleanup removes the old snapshots again.',
                    confirmLabel: 'Put back'
                });
                return this.run(p.id, ['put-back', p.id], undefined, (r) => r.files + ' files are back.');
            },

            async leave(s) {
                await root.HangarDialogs.confirmDialog({
                    title: 'Stop backing up to ' + s.name + '?', danger: true, confirmLabel: 'Unpair',
                    message: 'The jobs that go there are switched off, and hangar forgets the address and the ' +
                        'password of this repository.',
                    detail: 'The copy itself stays with your buddy, who is told and can delete it. To restore from it ' +
                        'later you need to pair again, and you need the repository password.'
                });
                const ok = await this.run(s.repo, ['leave', s.repo], undefined, (r) => r.told
                    ? 'Unpaired. Your buddy will see it.'
                    : 'Unpaired here. Your buddy could not be reached, so tell them yourself.');
                emit('hangar:repos-changed');
                return ok;
            }
        };
    }

    // ------------------------------------------------------------- the dialog

    function hangarBuddyDialog() {
        return {
            step: '',
            partner: null,
            addresses: [],
            form: Buddy.hostForm(null),
            isNew: true,
            fixedPlace: false,
            lostPlace: false,
            name: '',
            limitGB: '',
            problems: [],
            error: '',
            busy: false,
            invitation: null,       // { id, code, expires, port, address }
            request: null,          // { name, digits }
            code: '',
            ownName: '',
            digits: '',
            expires: 0,
            copied: false,
            removeData: '',
            accepted: false,
            allAddresses: false,
            now: 0,
            _timer: null,

            init() {
                if (typeof root.addEventListener === 'function')
                    root.addEventListener('hangar:buddy-dialog', (ev) => { this.open((ev && ev.detail) || {}); });
                const el = root.document && root.document.getElementById('hangar-buddy-dialog');
                if (el) el.addEventListener('hidden.bs.modal', () => { this.closed(); });
            },

            open(o) {
                this.stop();
                const status = o.status || {};
                Object.assign(this, { step: o.step, partner: o.partner || null, addresses: status.addresses || [],
                    form: Buddy.hostForm(status), isNew: !status.host, fixedPlace: Buddy.placeIsFixed(status),
                    lostPlace: Buddy.placeIsLost(status), name: o.step === 'edit' ? o.partner.name : '',
                    limitGB: o.partner && o.partner.limitBytes ? String(o.partner.limitBytes / Buddy.GB) : '',
                    problems: [], error: '', busy: false, invitation: null, request: null, code: '', digits: '',
                    ownName: o.hostname || '', copied: false, removeData: '', accepted: false });
                // One in use that is gone now stays visible, and so can be taken out.
                this.form.addresses.forEach((x) => {
                    if (!this.addresses.some((a) => a.address === x))
                        this.addresses = this.addresses.concat([{ address: x, interface: 'not present', main: true }]);
                });
                modal(true);
                if (o.step === 'again') this.createCode({ again: o.partner.id });
            },

            title() {
                const name = this.partner ? this.partner.name : '';
                return { host: 'Space for buddies', invite: 'Keep a copy for a buddy', edit: 'Edit ' + name, again: 'Pair again with ' + name,
                    code: 'Give this code to your buddy', request: 'Is this your buddy?', kept: 'Paired',
                    join: 'Send backups to a buddy', compare: 'Compare the digits', waiting: 'Waiting for your buddy',
                    remove: 'Unpair ' + name }[this.step] || '';
            },

            addressLabel(a) { return a.address + ' (' + a.interface + (a.vpn ? ', VPN' : '') + ')'; },

            async browse() {
                const D = root.HangarDialogs;
                if (!D || typeof D.pickPath !== 'function') return;
                const picked = await D.pickPath({ mode: 'dir', current: this.form.place, title: 'Choose the folder' });
                if (picked) this.form.place = picked;
            },

            // One request at a time, and its failure in the dialog that caused it.
            async attempt(fn) {
                if (this.busy) return null;
                this.busy = true;
                this.error = '';
                try {
                    return await fn();
                } catch (e) {
                    this.error = errorText(e);
                    return null;
                } finally {
                    this.busy = false;
                }
            },

            // The first ones are what almost everyone needs. A machine with containers or
            // virtual machines has dozens.
            shownAddresses() {
                return this.addresses.filter((a) => this.allAddresses || a.main || this.form.addresses.indexOf(a.address) >= 0);
            },

            async submitHost() {
                this.problems = Buddy.hostProblems(this.form);
                if (this.problems.length) return;
                const ok = await this.attempt(() => Buddy.call(['set-up'], Buddy.hostParams(this.form)));
                if (!ok) return;
                emit('hangar:buddy-changed');
                if (this.isNew) this.step = 'invite'; else this.finish();
            },

            async submitInvite() {
                if (this.name.trim()) await this.createCode({ name: this.name.trim() });
            },

            async submitEdit() {
                const limit = Buddy.limitBytes(this.limitGB);
                if (!limit.ok) { this.error = 'The limit must be at least 1 GB, or empty for none.'; return; }
                const ok = await this.attempt(() => Buddy.call(['update', this.partner.id],
                    { name: this.name, limitBytes: limit.bytes }));
                if (ok) this.finish();
            },

            // --- the one who keeps the copy --------------------------------

            async createCode(params) {
                const got = await this.attempt(() => Buddy.call(['invite'], params));
                if (!got) return;
                this.invitation = got;
                this.step = 'code';
                this.poll(() => this.look(), got.expires);
            },

            async look() {
                this.now = Date.now() / 1000;
                const seen = await Buddy.call(['invitation']);
                if (this.accepted) {
                    // The other side has fetched the answer, or never will.
                    if (seen.state === 'done' || seen.state === 'expired') this.stop();
                } else if (seen.state === 'request' && this.step === 'code') {
                    this.request = seen;
                    this.step = 'request';
                } else if (seen.state === 'conflict') {
                    this.fail('Two machines used this code, so it was cancelled. Create a new one, and send it ' +
                        'in a way that nobody else can read.');
                } else if (seen.state === 'expired') {
                    this.fail('The code has expired. Create a new one.');
                }
            },

            async accept() {
                const ok = await this.attempt(() => Buddy.call(['accept'],
                    { digits: this.request.digits }));
                if (!ok) return;
                this.accepted = true;
                this.step = 'kept';
                emit('hangar:buddy-changed');
            },

            left() { return this.invitation ? Buddy.timeLeft(this.invitation.expires, this.now || Date.now() / 1000) : ''; },

            async copy() {
                try {
                    await root.navigator.clipboard.writeText(this.invitation.code);
                    this.copied = true;
                } catch (e) { this.copied = false; }
            },

            // --- the one who sends -----------------------------------------

            async join() {
                const got = await this.attempt(() => Buddy.call(['join'], { code: this.code, name: this.ownName }));
                if (!got) return;
                this.digits = got.digits;
                this.expires = got.expires;
                this.code = '';
                this.step = 'compare';
            },

            same() {
                this.step = 'waiting';
                this.poll(async () => {
                    const got = await Buddy.call(['joined']);
                    if (got.state === 'ended') this.fail(got.text);
                    if (got.state !== 'ready') return;
                    this.finish();
                    emit('hangar:repository-paired', { repo: got.repo, existing: got.existing });
                }, this.expires);
            },

            // --- the end ----------------------------------------------------

            async remove() {
                if (!this.removeData) { this.error = 'Say what should happen to the stored copy.'; return; }
                const ok = await this.attempt(() => Buddy.call(['remove', this.partner.id], { data: this.removeData }));
                if (ok) this.finish();
            },

            finish() {
                this.stop();
                this.step = '';
                modal(false);
                emit('hangar:buddy-changed');
            },

            fail(text) {
                this.stop();
                this.invitation = null;
                this.error = text;
            },

            // Closing the dialog ends a pairing nobody has accepted yet: a code whose
            // screen is gone cannot be confirmed any more.
            // An accepted one is followed to its end, so that the code is not good for
            // longer than it is needed.
            closed() {
                if (this.accepted) { this.step = ''; return null; }
                this.stop();
                const open = this.invitation && (this.step === 'code' || this.step === 'request');
                this.step = '';
                this.invitation = null;
                if (open) return Buddy.call(['end-code']).catch(() => null);
                return null;
            },

            // Asks again after an error, until the code is over at `expires`: one lost
            // answer must not end a pairing that two people are in the middle of.
            poll(fn, expires) {
                this.stop();
                if (typeof root.setTimeout !== 'function') return;
                const again = async () => {
                    const mine = this._timer;
                    try { await fn(); } catch (e) {
                        if (!(Date.now() / 1000 < expires)) this.fail(errorText(e));
                    }
                    if (this._timer === mine && mine !== null) this._timer = root.setTimeout(again, POLL_MS);
                };
                this._timer = root.setTimeout(again, 200);
            },

            stop() {
                if (this._timer !== null && typeof root.clearTimeout === 'function') root.clearTimeout(this._timer);
                this._timer = null;
            }
        };
    }

    const TEMPLATE = [
        '<div x-data="hangarBuddyUi()" x-effect="onScreenChange(tab)">',
        '  <div class="d-flex align-items-center gap-2 mb-3 flex-wrap">',
        '    <h5 class="mb-0 flex-grow-1">Buddy Backup</h5>',
        '    <button type="button" class="btn btn-sm btn-outline-secondary" @click="load()" :disabled="loading">Refresh</button>',
        '  </div>',
        '  <p class="text-secondary small">Two people who trust each other with disk space: one keeps an off-site copy for',
        '     the other. Everything is encrypted before it leaves, and the one who keeps it cannot read it.</p>',

        '  <div x-show="error" class="alert alert-danger" role="alert" x-text="error"></div>',
        '  <div x-show="notice" class="alert alert-success" role="status" x-text="notice"></div>',

        // --- my copies elsewhere ------------------------------------------
        '  <section class="mb-4" aria-labelledby="hangar-buddy-sends">',
        '    <div class="d-flex align-items-center gap-2 mb-2 flex-wrap">',
        '      <h6 class="mb-0 flex-grow-1" id="hangar-buddy-sends">My copies at a buddy</h6>',
        '      <button type="button" class="btn btn-sm btn-primary" @click="join()">Send backups to a buddy</button>',
        '    </div>',
        '    <p x-show="!status.sends.length" class="small text-secondary">None yet. Ask your buddy for a code.</p>',
        '    <ul class="list-group" x-show="status.sends.length">',
        '      <template x-for="s in status.sends" :key="s.repo">',
        '        <li class="list-group-item">',
        '          <div class="d-flex align-items-start gap-3 flex-wrap">',
        '            <div class="flex-grow-1">',
        '              <div><span x-text="s.name"></span>',
        '                <span class="badge ms-2" :class="peerBadge(s).cls" x-text="peerBadge(s).text"></span>',
        '                <span class="badge text-bg-warning ms-1" x-show="peerFull(s)">Almost full</span></div>',
        '              <div class="small text-secondary" x-show="peerSpace(s)" x-text="peerSpace(s)"></div>',
        '              <div class="small text-secondary" x-show="s.jobs.length">',
        '                Last complete backup: <span x-text="ago(lasts[s.repo])"></span>',
        '                <span class="badge text-bg-warning ms-1" x-show="stale(s)">Too long ago</span></div>',
        '              <div class="small" x-show="s.ready && !s.jobs.length">No job sends anything here yet.</div>',
        '              <div class="small" x-show="!s.ready">The repository has no password yet.</div>',
        '              <div class="small" x-show="peer(s) && !peer(s).reachable" x-text="peer(s) && peer(s).text"></div>',
        '            </div>',
        '            <div class="btn-group btn-group-sm" role="group" :aria-label="\'Actions for \' + s.name">',
        '              <button type="button" class="btn btn-primary" x-show="!s.ready" @click="finish(s)">Finish</button>',
        '              <button type="button" class="btn btn-outline-secondary" @click="go(\'jobs\')">Jobs</button>',
        '              <button type="button" class="btn btn-outline-secondary" @click="go(\'logbook\')">Restore</button>',
        '              <button type="button" class="btn btn-outline-danger" :disabled="!!busy" @click="leave(s)">Unpair</button>',
        '            </div>',
        '          </div>',
        '        </li>',
        '      </template>',
        '    </ul>',
        '  </section>',

        // --- what this machine keeps ---------------------------------------
        '  <section aria-labelledby="hangar-buddy-keeps">',
        '    <div class="d-flex align-items-center gap-2 mb-2 flex-wrap">',
        '      <h6 class="mb-0 flex-grow-1" id="hangar-buddy-keeps">Copies I keep for others</h6>',
        '      <button type="button" class="btn btn-sm btn-outline-secondary" x-show="status.host" @click="space()">Space</button>',
        '      <button type="button" class="btn btn-sm btn-primary" @click="invite()" x-show="status.server || !hostManaged"',
        '              x-text="status.server ? \'Keep a copy for a buddy\' : \'Install what this needs\'"></button>',
        '    </div>',
        '    <p x-show="!status.server" class="small text-secondary">Keeping a copy for someone needs restic&#39;s own',
        '       rest-server on this machine. Sending does not.</p>',
        '    <template x-for="a in status.alerts" :key="a.code"><div :class="alertClass(a)" role="alert" x-text="a.text"></div></template>',
        '    <p x-show="status.server && !status.partners.length" class="small text-secondary">None yet. This machine listens for nobody.</p>',
        '    <template x-if="status.host && status.partners.length">',
        '      <div class="mb-2">',
        '        <div class="progress mb-1" style="height: .8rem" role="img"',
        '             :aria-label="size(status.host.used) + \' of \' + size(status.host.spaceBytes) + \' used\'">',
        '          <template x-for="(p, i) in status.partners" :key="p.id">',
        '            <div class="progress-bar" :class="i % 2 ? \'bg-info\' : \'\'" :title="p.name"',
        '                 :style="\'width:\' + part(p.live + p.held) + \'%\'"></div>',
        '          </template>',
        '        </div>',
        '        <div class="small text-secondary"><span x-text="size(status.host.used)"></span> of',
        '          <span x-text="size(status.host.spaceBytes)"></span> for all buddies used,',
        '          <span x-text="size(free())"></span> free. In <span class="hangar-mono text-break" x-text="status.host.place"></span>,',
        '          reached on port <span class="hangar-mono" x-text="status.host.port"></span> of',
        '          <span class="hangar-mono text-break" x-text="status.host.addresses.join(\', \')"></span>.</div>',
        '      </div>',
        '    </template>',
        '    <ul class="list-group" x-show="status.partners.length">',
        '      <template x-for="p in status.partners" :key="p.id">',
        '        <li class="list-group-item">',
        '          <template x-for="a in p.alerts" :key="a.code">',
        '            <div :class="alertClass(a)" role="alert">',
        '              <span x-text="a.text"></span>',
        '              <button type="button" class="btn btn-sm btn-outline-secondary ms-2" x-show="a.code === \'unusual\'"',
        '                      :disabled="!!busy" @click="acknowledge(p)">It was intended</button>',
        '            </div>',
        '          </template>',
        '          <div class="d-flex align-items-start gap-3 flex-wrap">',
        '            <div class="flex-grow-1" style="min-width: 14rem">',
        '              <div x-text="p.name"></div>',
        '              <div class="small text-secondary"><span x-text="size(p.live + p.held)"></span><span x-show="p.limitBytes"',
        '                x-text="\' of at most \' + size(p.limitBytes)"></span><span x-show="p.held"',
        '                x-text="\', of which \' + size(p.held) + \' was removed and is kept for a while\'"></span></div>',
        '              <div class="small text-secondary">Last copy: <span x-text="ago(p.lastReceived)"></span>,',
        '                <span x-text="p.snapshots"></span> snapshot(s)</div>',
        '            </div>',
        '            <div class="d-flex gap-1 flex-wrap" role="group" :aria-label="\'Actions for \' + p.name">',
        '              <button type="button" class="btn btn-sm btn-outline-secondary" :disabled="!!busy" @click="edit(p)">Edit</button>',
        '              <button type="button" class="btn btn-sm btn-outline-secondary" :disabled="!!busy" @click="pause(p)"',
        '                      x-text="p.paused ? \'Resume\' : \'Pause\'"></button>',
        '              <button type="button" class="btn btn-sm btn-outline-secondary" :disabled="!!busy" x-show="p.heldFiles"',
        '                      @click="putBack(p)">Put back</button>',
        '              <button type="button" class="btn btn-sm btn-outline-secondary" :disabled="!!busy" @click="again(p)">Pair again</button>',
        '              <button type="button" class="btn btn-sm btn-outline-danger" :disabled="!!busy" @click="unpair(p)">Unpair</button>',
        '            </div>',
        '          </div>',
        '        </li>',
        '      </template>',
        '    </ul>',
        '  </section>',
        '</div>'
    ].join('\n');

    function mount(doc) {
        const d = doc || root.document || null;
        const host = d && typeof d.getElementById === 'function' ? d.getElementById('hangar-buddy') : null;
        if (!host || host.getAttribute('data-hangar-mounted')) return false;
        host.setAttribute('data-hangar-mounted', '1');
        // A first-party constant, like every other screen.
        host.insertAdjacentHTML('beforeend', TEMPLATE);
        return true;
    }

    if (root.document && typeof root.addEventListener === 'function') {
        if (root.document.readyState === 'loading')
            root.addEventListener('DOMContentLoaded', function () { mount(); });
        else mount();
    }

    root.hangarBuddyUi = hangarBuddyUi;
    root.hangarBuddyDialog = hangarBuddyDialog;
    const HangarBuddyUi = { TEMPLATE, POLL_MS, ago, mount, hangarBuddyUi, hangarBuddyDialog };
    root.HangarBuddyUi = HangarBuddyUi;
    if (typeof module !== 'undefined' && module.exports) module.exports = HangarBuddyUi;
})(typeof window !== 'undefined' ? window : globalThis);
