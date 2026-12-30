// core/buddy.js — what the Buddy Backup screens decide, and the one door to the
// helper that does the work (libexec/hangar-buddy).
//
// Pure except for call(). A buddy who keeps a copy for this machine is an ordinary
// REST repository with `buddy: true`, so nothing here knows about backing up.
'use strict';
(function (root) {
    const Errors = (typeof module !== 'undefined' && module.exports)
        ? require('./errors.js')
        : root.HangarErrors;

    const HELPER = '/usr/libexec/hangar/hangar-buddy';
    const GB = 1e9;
    const DAY = 86400;

    // Exactly true. A setting that turns on a listener is not switched on by "no",
    // and the helper reads it the same way.
    function isOn(settings) { return !!settings && settings.buddyBackup === true; }
    function isLocked(settings) { return !!settings && settings.buddyBackupLocked === true; }

    function whole(value, low, high) {
        const text = String(value === null || value === undefined ? '' : value).trim();
        const n = /^\d+$/.test(text) ? Number(text) : NaN;
        return n >= low && n <= high ? n : null;
    }

    // The space for all buddies: what is there, or a first proposal.
    function hostForm(status) {
        const h = status && status.host;
        const all = (status && status.addresses) || [];
        if (h) return { place: h.place, spaceGB: String(Math.round(h.spaceBytes / GB * 10) / 10),
            addresses: h.addresses.slice(), holdDays: String(h.holdDays), staleDays: String(h.staleDays) };
        // The VPN if there is one: it works from everywhere, and nobody else in the house
        // reaches the port. The usual network is one click away, for a first copy at home.
        const main = all.filter(function (a) { return a.main && a.address.indexOf(':') < 0; });
        const vpn = main.filter(function (a) { return a.vpn; });
        return { place: '', spaceGB: '500', addresses: (vpn.length ? vpn : main).map(function (a) { return a.address; }),
            holdDays: '30', staleDays: '7' };
    }

    // The folder can change while nobody's copy is in it.
    function placeIsFixed(status) {
        return !!(status && status.host && (status.partners || []).length);
    }

    // The disk with the copies is gone, or its settings are.
    function placeIsLost(status) {
        return ((status && status.alerts) || []).some(function (a) { return a.code === 'unreadable'; });
    }

    // The helper checks everything again. This is for an answer beside the form.
    function hostProblems(form) {
        const f = form || {};
        const problems = [];
        if (!/^\//.test(String(f.place || ''))) problems.push('Choose a folder for the copies.');
        if (!(Number(f.spaceGB) >= 1 && Number(f.spaceGB) <= 1e6)) problems.push('The space must be at least 1 GB.');
        if (!(f.addresses || []).length) problems.push('Choose at least one address.');
        if (whole(f.holdDays, 1, 3650) === null) problems.push('Removed files are kept for 1 to 3650 days.');
        if (whole(f.staleDays, 1, 3650) === null) problems.push('The warning must come after 1 to 3650 days.');
        return problems;
    }

    function hostParams(form) {
        return { place: form.place.trim(), spaceBytes: Math.round(Number(form.spaceGB) * GB),
            addresses: form.addresses.slice(), holdDays: whole(form.holdDays, 1, 3650),
            staleDays: whole(form.staleDays, 1, 3650) };
    }

    // An empty limit is none. Anything that is not a number is a mistake, not none.
    function limitBytes(text) {
        const t = String(text === null || text === undefined ? '' : text).trim();
        if (t === '') return { ok: true, bytes: null };
        const n = Number(t);
        return n >= 1 && n <= 1e6 ? { ok: true, bytes: Math.round(n * GB) } : { ok: false, bytes: null };
    }

    // Decimal, like the space that was typed in and like the label on a disk. The other
    // screens count in powers of 1024, and 500 GB would come back as 465.7 GiB.
    function size(bytes) {
        if (typeof bytes !== 'number' || !isFinite(bytes) || bytes < 0) return '—';
        const units = ['B', 'kB', 'MB', 'GB', 'TB', 'PB'];
        let v = bytes;
        let i = 0;
        while (v >= 1000 && i < units.length - 1) { v /= 1000; i++; }
        return (i === 0 || v >= 100 ? Math.round(v) : Math.round(v * 10) / 10) + ' ' + units[i];
    }

    // One part of the bar, in percent of the space for all.
    function percent(bytes, space) {
        return space > 0 ? Math.min(100, Math.max(0, bytes / space * 100)) : 0;
    }

    // Everything a person should look at. Notices are not counted.
    function alertCount(status) {
        const partners = (status && status.partners) || [];
        return partners.concat([status || {}]).reduce(function (n, p) {
            return n + (p.alerts || []).filter(function (a) { return a.level !== 'info'; }).length;
        }, 0);
    }

    // The latest complete backup of any job that goes to this buddy, in seconds.
    function lastComplete(states) {
        const times = (states || []).map(function (s) {
            return s && s.last_complete && Number(s.last_complete.finished);
        }).filter(function (t) { return t > 0; });
        return times.length ? Math.max.apply(null, times) : null;
    }

    function timeLeft(expires, now) {
        const s = Math.max(0, Math.floor(expires - now));
        return Math.floor(s / 60) + ':' + ('0' + s % 60).slice(-2);
    }

    // What switching off means for what is already there. Null when there is nothing
    // to say, and then nobody is asked.
    function offMessage(status) {
        const kept = ((status && status.partners) || []).map(function (p) { return p.name; });
        const sends = ((status && status.sends) || []).map(function (s) { return s.name; });
        if (!kept.length && !sends.length) return null;
        const parts = [];
        if (kept.length)
            parts.push('This machine stops listening, so ' + kept.join(', ') + ' cannot back up here any more. ' +
                'The stored copies are NOT deleted: they stay where they are, readable by root only, ' +
                'and are accepted again when you switch this on.');
        if (sends.length)
            parts.push('Your backups to ' + sends.join(', ') + ' stop. The copies there stay, and the ' +
                'repositories stay in the list, so you can still restore from them.');
        return { title: 'Switch Buddy Backup off?', message: parts[0], detail: parts[1] || '',
            confirmLabel: 'Switch off' };
    }

    // The settings of a pairing travel on stdin: argv is readable by every user.
    function call(args, params) {
        if (typeof cockpit === 'undefined' || !cockpit || typeof cockpit.spawn !== 'function')
            return Promise.reject(Errors.create('GENERIC', 'cockpit is not available.'));
        let proc;
        try {
            proc = cockpit.spawn([HELPER].concat(args), { superuser: 'require', err: 'message' });
            if (params !== undefined && typeof proc.input === 'function') proc.input(JSON.stringify(params));
        } catch (e) {
            return Promise.reject(e);
        }
        return Promise.resolve(proc).then(function (out) {
            const text = String(out || '').trim();
            return text ? JSON.parse(text) : null;
        }, function (e) {
            if (e && e.problem === 'access-denied')
                throw Errors.create('ADMIN_REQUIRED', 'Buddy Backup needs administrative access.');
            // The helper writes one sentence for the person at the screen.
            throw Errors.create('GENERIC', String((e && e.message) || 'hangar-buddy failed.').trim());
        });
    }

    const HangarBuddy = {
        HELPER, GB, DAY, isOn, isLocked, hostForm, placeIsFixed, placeIsLost, hostProblems, hostParams, limitBytes, size, percent,
        alertCount, lastComplete, timeLeft, offMessage, call
    };
    root.HangarBuddy = HangarBuddy;
    if (typeof module !== 'undefined' && module.exports) module.exports = HangarBuddy;
})(typeof window !== 'undefined' ? window : globalThis);
