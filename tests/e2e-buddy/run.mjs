#!/usr/bin/env node
// tests/e2e-buddy/run.mjs — Buddy Backup between two real hosts, through the real page.
//
// Two containers with their own systemd and Cockpit: "keeper" (Fedora) and "sender"
// (Debian). Everything a person does is done in the browser; everything an attacker
// or an accident does is done on the machine. See hosts.sh for what it needs.
//
//   node tests/e2e-buddy/run.mjs            all of it, about three minutes
//   SHOTS=dir node tests/e2e-buddy/run.mjs  also writes screenshots there
//   KEEP=1                                  leaves the hosts running
//
// Exit 0 pass, 1 fail, 2 skipped.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const HOSTS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'hosts.sh');
const PORT = { keeper: 19090, sender: 19091 };
const HELPER = '/usr/libexec/hangar/hangar-buddy';
const SHOTS = process.env.SHOTS;
const PASSWORD = 'correct horse battery staple';

if (spawnSync('podman', ['--version']).status !== 0 || !['restic', 'rest-server'].every((c) =>
    spawnSync('sh', ['-c', `command -v "$1"`, 'sh', c]).status === 0)) {
    console.log('skip e2e-buddy (needs podman, restic and rest-server)');
    process.exit(2);
}

const hosts = (...args) => execFileSync(HOSTS, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
function on(host, script, input) {
    return spawnSync(HOSTS, ['exec', host, 'bash', '-c', script], { encoding: 'utf8', input: input || '' });
}
function sh(host, script, input) {
    const r = on(host, script, input);
    if (r.status !== 0) throw new Error(`${host}: ${script}\n${r.stdout}${r.stderr}`);
    return r.stdout.trim();
}
const helper = (host, args, params) => JSON.parse(sh(host, `${HELPER} ${args}`, JSON.stringify(params || {})) || 'null');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, seconds = 30) {
    for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(300)) if (await fn()) return;
    throw new Error('timed out: ' + what);
}
function assert(ok, message) { if (!ok) throw new Error(message || 'assertion failed'); }
function equal(a, b, what) {
    if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: ${JSON.stringify(a)} instead of ${JSON.stringify(b)}`);
}

let failed = 0;
async function step(name, fn) {
    if (failed) { console.log('  --  ' + name); return; }        // each step builds on the one before
    const t = Date.now();
    try { await fn(); console.log(`  ok  ${name} (${((Date.now() - t) / 1000).toFixed(1)}s)`); } catch (e) {
        failed++;
        console.log(`  FAIL  ${name}\n${e.message}`);
        for (const [h, p] of Object.entries(pages)) await p.screenshot({ path: `/tmp/hangar-e2e-buddy-${h}.png` }).catch(() => {});
    }
}

// --- the page --------------------------------------------------------------

const pages = {};
async function login(browser, host) {
    if (pages[host]) await pages[host].context().close();
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, ignoreHTTPSErrors: true });
    const page = pages[host] = await ctx.newPage();
    const url = `http://127.0.0.1:${PORT[host]}`;
    await until(host + ' has no Cockpit', () => page.goto(url + '/system').then(() => true, () => false));
    await page.fill('#login-user-input', 'admin');
    await page.fill('#login-password-input', 'hangar-test');
    await page.click('#login-button');
    // Administrative access, the way a person turns it on.
    const limited = page.locator('button:has-text("Limited access")').first();
    await page.locator('button:has-text("Limited access"), button:has-text("Administrative access")').first().waitFor();
    if (await limited.isVisible()) {
        await limited.click();
        await page.locator('button:has-text("Administrative access")').first().waitFor();
    }
    await page.goto(url + '/hangar');
    return frame(host);
}
async function frame(host) {
    const f = pages[host].frameLocator('iframe[name$="/hangar"]');
    await f.locator('html:not(.hangar-loading) .hangar-shell').waitFor();
    return f;
}
const tab = (f, name) => f.locator(`.nav-pills .nav-link:has-text("${name}")`).click();
async function shot(host, name) {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    const page = pages[host];
    await sleep(500);
    await page.screenshot({ path: path.join(SHOTS, name + '.png') });
    await page.setViewportSize({ width: 390, height: 844 });
    await sleep(400);
    await page.screenshot({ path: path.join(SHOTS, name + '-mobile.png') });
    await page.setViewportSize({ width: 1280, height: 900 });
}
async function toggle(f, on) {
    await tab(f, 'Settings');
    await f.locator('#hangar-buddy-switch').setChecked(on);
    await f.locator('#hangar-settings button:has-text("Save")').click();
}

const restic = (args) => on('sender', `cd /; R=/etc/hangar/repos/buddy-keeper; eval "$(python3 -c '
import json, shlex; r = json.load(open("'$R'.json"))
for k, v in (("RESTIC_REST_USERNAME", r["restUser"]), ("RESTIC_REST_PASSWORD", r["restPassword"]), ("RESTIC_CACERT", r["caCertFile"]), ("RESTIC_REPOSITORY", "rest:" + r["url"])):
    print("export %s=%s" % (k, shlex.quote(v)))')"; restic --password-file $R.key --cache-dir /var/cache/hangar/restic ${args}`);
const snapshots = () => JSON.parse(restic('snapshots --json').stdout).map((s) => s.id).sort();
const backup = () => {
    on('sender', 'systemctl start hangar-backup@off-site.service');
    return JSON.parse(sh('sender', 'cat /var/lib/hangar/state/off-site.json'));
};
const units = (host) => sh(host, "systemctl list-units --all --plain --no-legend 'hangar-buddy*' | awk '{print $1}'; ls /etc/systemd/system | grep hangar-buddy || true");
const listening = () => sh('keeper', "ss -Hltn | awk '{print $4}' | grep -v ':9090$' || true").split('\n').filter(Boolean);
const account = () => sh('keeper', 'getent passwd | grep -c hangar-buddy || true');

async function pair(k, s, start) {
    await start();
    const code = await k.locator('textarea[aria-label="The code"]').textContent();
    await shot('keeper', 'buddy-code');
    await s.locator('#hangar-buddy-code').fill(code);
    await s.locator('#hangar-buddy-dialog button:visible:has-text("Continue")').click();
    const digits = s.locator('#hangar-buddy-dialog p.fs-3');
    await digits.waitFor();
    const theirs = k.locator('#hangar-buddy-dialog p.fs-3');
    await theirs.waitFor();
    equal(await theirs.textContent(), await digits.textContent(), 'the digits on the two screens');
    await shot('keeper', 'buddy-digits');
    await s.locator('button:has-text("They are the same")').click();
    await k.locator('button:has-text("Same digits, accept")').click();
    await k.locator('#hangar-buddy-dialog:has-text("Your buddy can back up here now")').waitFor();
    // Closed at once, like anyone would. The pairing must still come to its end.
    await k.locator('#hangar-buddy-dialog .modal-footer button:has-text("Close")').click();
    await until('the pairing is over', () => helper('keeper', 'invitation').state === 'expired');
}

const browser = await chromium.launch();
try {
    hosts('up');
    let k, s, before, sum;

    await step('an existing installation sees no change', async () => {
        for (const h of ['keeper', 'sender'])
            sh(h, 'cat > /etc/hangar/config.json', JSON.stringify({ version: 1, theme: 'nord', mountIdleTimeoutSec: 1200,
                rescueImages: false, updateRepo: '', updateCheckOnStartup: false }));
        [k, s] = [await login(browser, 'keeper'), await login(browser, 'sender')];
        await tab(k, 'Settings');
        equal(await k.locator('.nav-link:has-text("Buddy")').count(), 0, 'Buddy tabs');
        await shot('keeper', 'settings-off');
        for (const h of ['keeper', 'sender']) equal(units(h), '', 'units on ' + h);
        equal([listening(), account()], [[], '0'], 'listeners and accounts');
    });

    await step('the switch adds the screen, and still nothing else', async () => {
        for (const f of [k, s]) { await toggle(f, true); await f.locator('.nav-link:has-text("Buddy")').waitFor(); }
        const c = JSON.parse(sh('keeper', 'cat /etc/hangar/config.json'));
        equal([c.buddyBackup, c.theme, c.mountIdleTimeoutSec, c.rescueImages], [true, 'nord', 1200, false], 'settings');
        equal([units('keeper'), listening(), account()], ['', [], '0'], 'units, listeners and accounts');
    });

    await step('pair: a code, the same digits on both screens, and a repository with a job', async () => {
        sh('keeper', 'mkdir -p "/srv/my buddies"');
        await tab(s, 'Repositories');
        await s.locator('#hangar-repos button:has-text("Add repository")').click();
        await s.locator('#hangar-repo-kind').selectOption('buddy');
        await s.locator('#hangar-buddy-own').fill('Lena, office');
        await pair(k, s, async () => {
            await tab(k, 'Buddy');
            await k.locator('#hangar-buddy button:has-text("Keep a copy for a buddy")').click();
            await k.locator('#hangar-buddy-folder').fill('/srv/my buddies');
            await k.locator('#hangar-buddy-space').fill('1');
            await shot('keeper', 'buddy-space');
            await k.locator('#hangar-buddy-dialog button:visible:has-text("Continue")').click();
            await k.locator('#hangar-buddy-name').fill('Lena');
            await k.locator('button:has-text("Create code")').click();
        });
        const pw = s.locator('#hangar-password');
        await pw.locator('input').first().waitFor();
        for (const i of await pw.locator('input[type="password"]').all()) if (await i.isVisible()) await i.fill(PASSWORD);
        await pw.locator('.modal-footer .btn-primary').click();
        const job = s.locator('#hangar-job-edit');
        await job.locator('#hangar-job-id').waitFor();
        equal(await job.locator('#hangar-job-repo').inputValue(), 'buddy-keeper', 'the repository of the new job');
        await job.locator('#hangar-job-id').fill('off-site');
        await job.locator('#hangar-job-paths').fill('/srv/files');
        await shot('sender', 'buddy-job');
        await job.locator('.modal-footer .btn-primary').click();
        await until('the job has a timer', () => on('sender', 'systemctl is-enabled hangar-backup@off-site.timer').status === 0);
    });

    await step('back up, and restore on the sender', async () => {
        for (let i = 1; i <= 4; i++) {
            sh('sender', `mkdir -p /srv/files; head -c 3000000 /dev/urandom > /srv/files/f${i}`);
            const state = backup();
            equal([state.status, state.kind], ['ok', 'OK'], 'backup ' + i);
        }
        sum = sh('sender', 'cd /srv/files && sha256sum *');
        before = snapshots();
        const r = restic('restore latest --target /srv/back');
        assert(r.status === 0, r.stderr);
        equal(sh('sender', 'cd /srv/back/srv/files && sha256sum *'), sum, 'the restored files');
        equal(listening(), ['10.89.77.2:28420'], 'the only listener');
        await tab(s, 'Logbook');
        await s.locator('#hangar-logbook .hangar-moment').first().waitFor();
        await tab(k, 'Buddy');
        await k.locator('#hangar-buddy button:has-text("Refresh")').click();
        await k.locator('#hangar-buddy li:has-text("Lena")').waitFor();
        await shot('keeper', 'buddy-keeps');
        await tab(s, 'Buddy');
        await s.locator('#hangar-buddy .badge:text-is("Reachable")').waitFor();
        await s.locator('#hangar-buddy li:has-text("Last complete backup: just now")').waitFor();
        await shot('sender', 'buddy-sends');
    });

    await step('a hacked sender: no delete, no overwrite, and what it cleans up comes back', async () => {
        const attack = (method, what) => sh('sender', `python3 - <<'P'
import base64, http.client, json, ssl, urllib.parse
r = json.load(open("/etc/hangar/repos/buddy-keeper.json"))
u = urllib.parse.urlparse(r["url"] + "${what}")
c = http.client.HTTPSConnection(u.hostname, u.port, context=ssl.create_default_context(cafile=r["caCertFile"]))
c.request("${method}", u.path, body=b"x", headers={"Authorization": "Basic " + base64.b64encode((r["restUser"] + ":" + r["restPassword"]).encode()).decode()})
print(c.getresponse().status)
P`);
        equal(attack('POST', 'snapshots/' + before[0]), '403', 'overwriting a snapshot');
        equal(attack('GET', '../other/config'), '307', 'climbing out');
        assert(attack('DELETE', 'config') !== '200', 'the config was removed');
        assert(restic('forget --prune --unsafe-allow-remove-all --host sender').status === 0, 'forget');
        equal(snapshots(), [], 'snapshots after the attack');
        const row = () => helper('keeper', 'status').partners[0];
        await until('the keeper notices by itself', () => row().alerts.some((a) => a.code === 'unusual'), 15);
        await k.locator('#hangar-buddy button:has-text("Refresh")').click();
        await k.locator('#hangar-buddy .alert:has-text("Unusual removal")').waitFor();
        await shot('keeper', 'buddy-alert');
        await k.locator('#hangar-buddy button:text-is("Put back")').click();
        await k.locator('#hangar-confirm .modal-footer .btn-primary').click();
        await k.locator('#hangar-buddy .alert-success:has-text("files are back")').waitFor();
        // Also what the retention had thinned before: everything of the hold period.
        equal(before.filter((id) => !snapshots().includes(id)), [], 'snapshots that did not come back');
        before = snapshots();
        const check = restic('check --read-data');
        assert(check.status === 0, check.stderr);
    });

    await step('the server process cannot reach anything but its own folder', async () => {
        const pid = sh('keeper', 'systemctl show -p MainPID --value hangar-buddy-server.service');
        equal(sh('keeper', `ps -o user:20= -p ${pid}`), 'hangar-buddy', 'account');
        const inside = (c) => on('keeper', `nsenter -t ${pid} -m -n setpriv --reuid hangar-buddy --regid hangar-buddy --clear-groups sh -c '${c}'`).status;
        const base = '/run/hangar-buddy-server/serve/lena/repo';
        equal([inside('ls /etc/hangar'), inside('ls "/srv/my buddies/hangar-buddy"'), inside('touch /etc/x /srv/x /var/x'),
            inside(`echo x >> ${base}/config`), inside(`rm -f ${base}/config`)].map((c) => c !== 0),
        [true, true, true, true, true], 'refusals');
        equal(inside(`touch ${base}/index/probe && rm ${base}/index/probe`), 0, 'its own folder');
        equal(sh('keeper', `nsenter -t ${pid} -n ip -o link | wc -l`), '1', 'networks besides none');
        // Root writes the password file. The server can read it, and not put another in its place.
        const dir = '/run/hangar-buddy-server';
        equal(sh('keeper', `stat -c '%U:%G %a' ${dir} ${dir}/*.*  ${dir}/htpasswd`).split('\n'),
            ['root:hangar-buddy 750'].concat(Array(4).fill('root:hangar-buddy 640')), 'what the server reads');
        const account = (c) => on('keeper', `setpriv --reuid hangar-buddy --regid hangar-buddy --clear-groups sh -c '${c}'`).status;
        equal([account(`cat ${dir}/htpasswd`), account(`ln -sf /etc/shadow ${dir}/x`) !== 0, account(`mv ${dir}/htpasswd ${dir}/y`) !== 0],
            [0, true, true], 'what the account can do there');
    });

    await step('over a limit of their own: a restore works, a backup does not, and both do again afterwards', async () => {
        sh('sender', 'head -c 150000000 /dev/urandom > /srv/files/big');
        equal(backup().status, 'ok', 'within the limit');
        const kept = snapshots();
        const pid = () => sh('keeper', 'systemctl show -p MainPID --value hangar-buddy-server.service');
        const server = pid();
        helper('keeper', 'update lena', { limitBytes: 110 << 20 });
        equal([helper('sender', 'peer buddy-keeper').over, pid()], [true, server], 'over the limit, with the same server');
        const r = restic('restore latest --target /srv/over');
        assert(r.status === 0, r.stderr);
        sh('sender', 'cmp /srv/files/big /srv/over/srv/files/big && rm -r /srv/over && head -c 1000000 /dev/urandom > /srv/files/more');
        assert(on('sender', 'timeout 10 systemctl start hangar-backup@off-site.service').status !== 0, 'a backup was accepted');
        sh('sender', 'systemctl stop hangar-backup@off-site.service; rm /srv/files/more /srv/files/big');
        equal(snapshots(), kept, 'snapshots');
        helper('keeper', 'update lena', { limitBytes: null });
        equal(backup().status, 'ok', 'after the limit is gone');
        before = snapshots();
    });

    await step('a code nobody uses ends by itself, with everything that was there for it', async () => {
        helper('keeper', 'invite', { name: 'Mia' });
        // As the timer does it, in the unit that this takes away when nobody else is paired.
        sh('keeper', 'systemctl start hangar-buddy-code.service');
        equal(helper('keeper', 'invitation').state, 'expired', 'the code');
        equal(sh('keeper', 'ls "/srv/my buddies/hangar-buddy/serve"'), 'lena', 'sections');
    });

    await step('another address is added and taken away while the server runs', async () => {
        sh('keeper', 'ip addr add 10.89.77.12/24 dev eth0');
        assert(helper('sender', 'peer buddy-keeper').reachable, 'before');
        helper('keeper', 'set-up', { addresses: ['10.89.77.2', '10.89.77.12'] });
        equal(listening().sort(), ['10.89.77.12:28420', '10.89.77.2:28420'], 'listeners');
        assert(helper('sender', 'peer buddy-keeper').reachable, 'with two');
        helper('keeper', 'set-up', { addresses: ['10.89.77.2'] });
        equal(listening(), ['10.89.77.2:28420'], 'the listener');
        equal(snapshots(), before, 'snapshots');
    });

    await step('the server cannot start: a new code ends with the reason, and it all works again after that', async () => {
        const dir = '/run/systemd/system/hangar-buddy-server.service.d';
        sh('keeper', `mkdir -p ${dir} && printf '[Service]\\nExecStartPre=/bin/false\\n' > ${dir}/broken.conf &&
            systemctl daemon-reload && systemctl stop hangar-buddy-server.service`);
        const r = on('keeper', `timeout 60 ${HELPER} invite`, JSON.stringify({ name: 'Mia' }));
        equal(r.status, 1, 'exit code of invite');
        assert(/does not answer|cannot listen/.test(r.stderr), r.stderr);
        sh('keeper', `rm -r ${dir} && systemctl daemon-reload && systemctl reset-failed 'hangar-buddy-*'`);
        helper('keeper', 'apply');
        await until('the buddy can come in again', () => helper('sender', 'peer buddy-keeper').reachable === true);
        equal(snapshots(), before, 'snapshots');
    });

    await step('the place is full: refused, reported on both sides, and the history stays', async () => {
        // Large enough that the few uploads restic runs side by side are a small part.
        const limit = 700 << 20;
        helper('keeper', 'set-up', { spaceBytes: limit });
        sh('sender', 'head -c 900000000 /dev/urandom > /srv/files/big');
        const state = backup();
        equal([state.status, state.kind], ['failed', 'NO_SPACE'], 'the job');
        const used = Number(sh('keeper', 'du -sb --apparent-size "/srv/my buddies/hangar-buddy" | cut -f1'));
        assert(used < limit + (2 << 20), 'stored ' + used);
        equal(snapshots(), before, 'snapshots');
        sh('keeper', HELPER + ' arrived');
        const codes = helper('keeper', 'status').alerts.map((a) => a.code);
        assert(codes.includes('full') || codes.includes('nearly-full'), 'alerts: ' + codes);
        helper('keeper', 'set-up', { spaceBytes: 1e9 });
        sh('sender', 'rm /srv/files/big');
        equal(backup().status, 'ok', 'after more space');
        before = snapshots();
    });

    await step('the keeper is away: the sender says so, and it all comes back after a reboot', async () => {
        hosts('stop', 'keeper');
        await s.locator('#hangar-buddy button:has-text("Refresh")').click();
        await s.locator('#hangar-buddy .badge:text-is("Not reachable")').waitFor();
        await shot('sender', 'buddy-away');
        hosts('start', 'keeper');
        await until('the sockets are back without anyone', () => listening().length === 1);
        equal(sh('keeper', 'systemctl is-active hangar-buddy-watch.timer'), 'active', 'the timer that looks after it');
        equal(backup().status, 'ok', 'the next backup');
        before = snapshots();
    });

    await step('the sender is lost: a new machine, the same buddy, the password', async () => {
        hosts('fresh');
        k = await login(browser, 'keeper');
        s = await login(browser, 'sender');
        await toggle(s, true);
        await tab(s, 'Buddy');
        await s.locator('#hangar-buddy button:has-text("Send backups to a buddy")').click();
        await pair(k, s, async () => {
            await tab(k, 'Buddy');
            await k.locator('#hangar-buddy button:has-text("Pair again")').click();
        });
        const pw = s.locator('#hangar-password');
        await pw.locator('input').first().waitFor();
        for (const i of await pw.locator('input[type="password"]').all()) if (await i.isVisible()) await i.fill(PASSWORD);
        await pw.locator('.modal-footer .btn-primary').click();
        await s.locator('#hangar-repos .alert:has-text("already existed")').waitFor();
        await shot('sender', 'buddy-recovered');
        equal(snapshots(), before, 'the history on the new machine');
        assert(restic('restore latest --target /srv/back').status === 0, 'restore');
        equal(sh('sender', 'cd /srv/back/srv/files && sha256sum *'), sum, 'the restored files');
    });

    await step('off: nothing listens, no unit and no account is left, and the copy is still there', async () => {
        await toggle(k, false);
        await k.locator('#hangar-confirm:has-text("NOT deleted")').waitFor();
        await shot('keeper', 'settings-switch-off');
        await k.locator('#hangar-confirm .modal-footer .btn-primary').click();
        await until('the tab is gone', async () => await k.locator('.nav-link:has-text("Buddy")').count() === 0);
        equal([units('keeper'), listening(), account()], ['', [], '0'], 'units, listeners and accounts');
        equal(sh('keeper', 'find "/srv/my buddies" ! -user root | wc -l'), '0', 'files that do not belong to root');
        assert(helper('sender', 'peer buddy-keeper').reachable === false, 'still reachable');
        await toggle(k, true);
        await until('the door is open again', () => helper('sender', 'peer buddy-keeper').reachable === true);
        equal(snapshots(), before, 'the history afterwards');
    });

    await step('locked by the host: shown, and not changed', async () => {
        sh('keeper', `python3 - <<'P'
import json; p = "/etc/hangar/config.json"; c = json.load(open(p)); c["buddyBackupLocked"] = True; json.dump(c, open(p, "w"))
P`);
        k = await login(browser, 'keeper');
        await tab(k, 'Settings');
        assert(await k.locator('#hangar-buddy-switch').isDisabled(), 'the switch can be changed');
        await shot('keeper', 'settings-locked');
    });

    await step('unpair from both sides', async () => {
        await tab(s, 'Buddy');
        await s.locator('#hangar-buddy button:text-is("Unpair")').click();
        await s.locator('#hangar-confirm .btn-danger').click();
        await s.locator('#hangar-buddy .alert-success:has-text("Unpaired")').waitFor();
        equal(sh('sender', 'ls /etc/hangar/repos'), '', 'repositories');
        sh('keeper', HELPER + ' arrived');
        await tab(k, 'Buddy');
        await k.locator('#hangar-buddy button:has-text("Refresh")').click();
        await k.locator('#hangar-buddy .alert:has-text("ended the pairing")').waitFor();
        await k.locator('#hangar-buddy li button:text-is("Unpair")').click();
        await k.locator('#hangar-buddy-delete').check();
        await shot('keeper', 'buddy-unpair');
        await k.locator('#hangar-buddy-dialog .btn-danger').click();
        await k.locator('#hangar-buddy p:has-text("listens for nobody")').waitFor();
        equal([units('keeper'), listening(), account(), sh('keeper', 'ls -A "/srv/my buddies/hangar-buddy/serve" "/srv/my buddies/hangar-buddy/held" | grep -v ":$" | grep . || true')], ['', [], '0', ''], 'what is left');
        equal(sh('keeper', 'systemctl --failed --plain --no-legend | grep hangar || true'), '', 'failed units');
    });

    await step('the last code ends by itself, and its unit does not stop halfway', async () => {
        helper('keeper', 'invite', { name: 'Mia' });
        assert(units('keeper') !== '', 'nothing was started');
        sh('keeper', 'systemctl start hangar-buddy-code.service');
        equal([units('keeper'), listening()], ['', []], 'units and listeners');
        equal(sh('keeper', 'ls -A /run | grep hangar-buddy- || true'), '', 'folders in /run');
    });
} finally {
    await browser.close();
    if (!process.env.KEEP) hosts('down');
}
console.log(failed ? '\ne2e-buddy: FAILED' : '\ne2e-buddy: all steps passed');
process.exit(failed ? 1 : 0);
