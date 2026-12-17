const fs = require('fs');
const path = require('path');
const { bulkActions, clientView, detailsLayout, formatRuntime, loop, summary } = require('../client-manager.js');

const entry = (status, extra = {}) => ({ id: '1', name: 'Zezima', profile: 'Main', startedAt: 0, online: true, status, ...extra });

describe('Clients view', () => {
    test('runtime is hours, minutes and seconds', () => {
        expect(formatRuntime(987000)).toBe('00:16:27');
        expect(formatRuntime(3 * 3600 * 1000 + 5000)).toBe('03:00:05');
        expect(formatRuntime(NaN)).toBe('-');
    });

    test('running names the plugins without the Microbot prefix', () => {
        const view = clientView(entry({ loggedIn: true, world: 302, status: 'Fishing', mode: 'MINIMISED', player: { name: 'Zezima' },
            plugins: [{ name: '[M] Auto Fisher' }], health: { healthy: true } }), 987000);
        expect(view).toMatchObject({ name: 'Zezima', state: 'running', line: 'Running: Auto Fisher', runtime: '00:16:27' });
        expect(view.details).toEqual([
            ['Account', 'Zezima'], ['Profile', 'Main'], ['Position', '-'], ['World', '302'], ['Doing', 'Fishing'], ['Display', 'Minimised'], ['Running for', '00:16:27']
        ]);
    });

    test('each state has its own line', () => {
        expect(clientView({ ...entry(null), online: false }, 0)).toMatchObject({ state: 'offline', line: 'Not answering' });
        expect(clientView(entry({ loggedIn: true, health: { healthy: false }, plugins: [{ name: 'X' }] }), 0))
            .toMatchObject({ state: 'error', line: 'The game has stopped responding' });
        expect(clientView(entry({ loggedIn: false }), 0)).toMatchObject({ state: 'waiting', line: 'At the login screen' });
        expect(clientView(entry({ loggedIn: true, scriptsPaused: true, plugins: [{ name: 'X' }] }), 0))
            .toMatchObject({ state: 'paused', line: 'Paused: X' });
        expect(clientView(entry({ loggedIn: true, plugins: [] }), 0)).toMatchObject({ state: 'idle', line: 'Logged in, nothing running' });
    });

    test('stats are XP gained, formatted on one line each', () => {
        const view = clientView(entry({ loggedIn: true, plugins: [{ name: 'X' }], stats: {
            skills: [{ skill: 'Smithing', gained: 12500, perHour: 41200 }]
        } }), 0);
        expect(view.stats).toEqual([['Smithing XP', '12,500 · 41,200/hr']]);
        expect(clientView(entry({ loggedIn: true }), 0).stats).toEqual([]);
        // what left the tile card shows in the details instead
        const full = clientView(entry({ loggedIn: true, plugins: [{ name: 'X' }], stats: {
            skills: [{ skill: 'Smithing', gained: 12500, perHour: 41200, level: 71, msToLevel: 2280000 }], break: { active: false, seconds: 840 }
        } }), 0);
        expect(full.stats.slice(1).map(([label]) => label)).toEqual(['Smithing level', 'Break']);
        expect(full.stats[1][1]).toMatch(/^71 · 72 in /);
    });

    test('the card under a thumbnail is the same for every script', () => {
        const view = clientView(entry({ loggedIn: true, status: 'Smithing at the anvil', plugins: [{ name: '[M] Anvil Smither' }], stats: {
            runtimeMs: 4300000,
            skills: [{ skill: 'Smithing', gained: 12500, perHour: 41200, level: 71, percent: 43, msToLevel: 2280000 }],
            break: { active: false, seconds: 840 },
            panels: [
                { name: '[M] Wood Cutter', rows: [['Wood Cutter', ''], ['Logs cut:', '120'], ['Profit: 54k', ''], ['Walking to bank', '']] },
                { name: 'Empty', rows: [['Empty', '']] }
            ]
        } }), 0);
        expect(view.card).toEqual({
            title: 'Anvil Smither',
            runtime: '1h 11m',
            activity: 'Smithing at the anvil',
            skills: [{ name: 'Smithing 71', next: '72 in 38m', percent: 43, gained: '+12.5K xp', rate: '41.2K/hr' }],
            rest: 'Next break in 14m',
            panels: [{ name: 'Wood Cutter', rows: [['Logs cut', '120'], ['Profit', '54k'], ['Walking to bank', '']] }]
        });
        const resting = clientView(entry({ loggedIn: true, plugins: [], stats: { runtimeMs: -1, skills: [], break: { active: true, seconds: 180 } } }), 0).card;
        expect(resting).toMatchObject({ title: 'Nothing running', runtime: '', rest: 'On a break, back in 3m' });
        expect(clientView(entry({ loggedIn: true }), 0).card).toBeNull();
        expect(clientView(entry({ loggedIn: false, stats: {} }), 0).card).toBeNull();
    });

    test('controls: script buttons follow what it is doing, the display row marks the current mode', () => {
        const controls = (status, extra) => clientView(entry(status, extra), 0).controls;
        expect(controls({ loggedIn: true, mode: 'NORMAL', plugins: [{ name: 'X' }] })).toEqual({
            script: [['pause', 'Pause'], ['stop', 'Stop'], ['logout', 'Log out']],
            display: [['show', 'Game', true], ['minimise', 'Minimised', false], ['headless', 'Headless', false]],
            start: true,
            startBlocked: 'Stop X to start another.',
            startNote: '',
            walk: true,
            walkBlocked: 'Stop X to walk.',
            walking: false
        });
        expect(controls({ loggedIn: true, mode: 'HEADLESS', scriptsPaused: true, plugins: [{ name: 'X' }] }).script).toEqual([['resume', 'Resume'], ['stop', 'Stop'], ['logout', 'Log out']]);
        expect(controls({ loggedIn: true, mode: 'NORMAL' }).script).toEqual([['logout', 'Log out']]);
        expect(controls({ loggedIn: false, mode: 'MINIMISED' }).script).toEqual([]);
        expect(controls(null, { online: false })).toEqual({ script: [], display: [], start: false, startBlocked: '', startNote: '', walk: false, walkBlocked: '', walking: false });
    });

    test('alerts: the latest few, newest first, in plain words with the time', () => {
        const at = (h, m) => new Date(2026, 10, 28, h, m).getTime();
        const view = clientView(entry({
            loggedIn: true,
            alerts: [
                { type: 'script_stopped', at: at(9, 0), plugin: '[M] Auto Fisher', reason: 'user' },
                { type: 'script_error', at: at(9, 5), plugin: 'Auto Fisher', message: 'NullPointerException' },
                { type: 'logged_out', at: at(9, 6), intended: true },
                { type: 'died', at: at(9, 7) },
                { type: 'banned', at: at(9, 8) }
            ]
        }), 0);
        expect(view.alerts).toEqual([
            ['09:08', 'Banned'],
            ['09:07', 'Died'],
            ['09:06', 'Logged out (asked to)']
        ]);
        const older = clientView(entry({ loggedIn: true, alerts: [
            { type: 'script_stopped', at: at(9, 0), plugin: '[M] Auto Fisher', reason: 'user' },
            { type: 'script_stopped', at: at(9, 1), plugin: null, reason: 'error' },
            { type: 'script_error', at: at(9, 5), plugin: 'Auto Fisher', message: 'NullPointerException' },
            { type: 'logged_out', at: at(9, 6), intended: false }
        ] }), 0);
        expect(older.alerts).toEqual([
            ['09:06', 'Logged out unexpectedly'],
            ['09:05', 'Auto Fisher hit an error: NullPointerException'],
            ['09:01', 'A script stopped after an error']
        ]);
    });

    test('only deaths, bans, script errors and unexpected log outs flag a client', () => {
        const flag = (alerts) => clientView(entry({ loggedIn: true, alerts }), 0);
        expect(flag(undefined).alertAt).toBe(0);
        expect(flag([{ type: 'script_stopped', at: 5, reason: 'user' }, { type: 'logged_out', at: 6, intended: true }]).alertAt).toBe(0);
        const died = flag([{ type: 'died', at: 5 }, { type: 'script_stopped', at: 9, reason: 'error' }]);
        expect(died.alertAt).toBe(5);
        expect(died.alertLine).toBe('Died');
        expect(flag([{ type: 'logged_out', at: 7, intended: false }]).alertLine).toBe('Logged out unexpectedly');
        expect(flag([{ type: 'banned', at: 'soon' }]).alertAt).toBe(0);
        const twice = flag([{ type: 'died', at: 5 }, { type: 'banned', at: 5 }]);
        expect([twice.alertAt, twice.alertSame, twice.alertLine]).toEqual([5, 2, 'Banned']);
        expect(flag([{ type: 'died', at: 0 }]).alertLine).toBe('Died');
    });

    test('a script whose loop has been quiet for 5 minutes shows as maybe stuck, by its plain name', () => {
        const stuck = (scripts, extra = {}) => clientView(entry({ loggedIn: true, plugins: [{ name: '[M] Auto Fisher' }], scripts, ...extra }), 0);
        const view = stuck([{ name: 'net.runelite.client.plugins.microbot.autofisher.AutoFisherScript', stalledMs: 330000 }]);
        expect(view.state).toBe('error');
        expect(view.line).toBe('Auto Fisher may be stuck (no loop for 5m)');
        const two = stuck([{ name: 'a.b.AutoFisherScript', stalledMs: 330000 }], { plugins: [{ name: 'Auto Fisher' }, { name: 'Banker' }] });
        expect(two.line).toBe('AutoFisher may be stuck (no loop for 5m)');
        expect(stuck([{ name: 'a.b.AutoFisherScript', stalledMs: 299999 }]).state).toBe('running');
        expect(stuck([{ name: 'a.b.AutoFisherScript', stalledMs: 999999 }], { loggedIn: false }).state).toBe('waiting');
        expect(stuck([{ name: 'a.b.AutoFisherScript' }]).state).toBe('running');
    });

    test('the script picker shows on every answering client, and says why Start has to wait', () => {
        const v = (status, extra) => clientView(entry(status, extra), 0).controls;
        expect(v({ loggedIn: true })).toMatchObject({ start: true, startBlocked: '' });
        expect(v({ loggedIn: true, plugins: [{ name: '[M] Auto Fisher' }] })).toMatchObject({ start: true, startBlocked: 'Stop Auto Fisher to start another.' });
        // login scripts handle the login screen, so a start isn't refused there; it says what will happen
        expect(v({ loggedIn: false })).toMatchObject({ start: true, startBlocked: '' });
        expect(v({ loggedIn: false }).startNote).toMatch(/^Not logged in yet/);
        expect(v(null, { online: false })).toMatchObject({ start: false, startBlocked: '' });
    });

    test('a client that never answered after 30 s says its jar has no Sessions support', () => {
        const quiet = (extra, now) => clientView(entry(null, { online: false, startedAt: 0, ...extra }), now);
        const view = quiet({ answered: false, version: '2.6.66' }, 31000);
        expect(view.state).toBe('error');
        expect(view.line).toBe('Client 2.6.66 has no Sessions support. Pick a combined jar in Version and press Play again.');
        expect(quiet({ answered: false, version: '2.6.66' }, 29000).line).toBe('Not answering');
        expect(quiet({ answered: true }, 99000).line).toBe('Not answering');
        expect(quiet({}, 99000).line).toBe('Not answering');
    });

    test('bulk buttons: pause all while any run, resume all when all are paused, stop all while any has a script', () => {
        const v = (status, extra) => clientView(entry(status, extra), 0);
        const running = v({ loggedIn: true, plugins: [{ name: 'A' }] });
        const paused = v({ loggedIn: true, scriptsPaused: true, plugins: [{ name: 'B' }] }, { id: '2' });
        const idle = v({ loggedIn: true }, { id: '3' });
        expect(bulkActions([running, paused, idle])).toEqual([['pause', 'Pause all', ['1']], ['stop', 'Stop all', ['1', '2']]]);
        expect(bulkActions([paused, idle])).toEqual([['resume', 'Resume all', ['2']], ['stop', 'Stop all', ['2']]]);
        expect(bulkActions([idle])).toEqual([]);
    });

    test('new alerts rebuild the details, so they show at once', () => {
        const a = clientView(entry({ loggedIn: true, alerts: [{ type: 'died', at: 1 }] }), 0);
        const b = clientView(entry({ loggedIn: true, alerts: [{ type: 'died', at: 1 }, { type: 'banned', at: 2 }] }), 0);
        expect(detailsLayout(a)).not.toBe(detailsLayout(b));
    });

    test('the details are rebuilt for another layout, not for new values', () => {
        const at = (status, nowMs) => detailsLayout(clientView(entry({ loggedIn: true, mode: 'NORMAL', plugins: [{ name: 'X' }], ...status }), nowMs));
        expect(at({ status: 'Fishing' }, 1000)).toBe(at({ status: 'Banking' }, 9000));
        expect(at({ scriptsPaused: true }, 1000)).not.toBe(at({}, 1000)); // Pause becomes Resume
        expect(at({ mode: 'HEADLESS' }, 1000)).not.toBe(at({}, 1000));
        expect(detailsLayout(undefined)).toBe('null');
    });

    test('a client at the login screen falls back to the launcher name and shows no world', () => {
        const view = clientView(entry({ loggedIn: false, world: 301, profile: 'Main' }), 0);
        expect(view.name).toBe('Zezima');
        expect(view.details[3]).toEqual(['World', '-']);
    });

    test('a status with the wrong shapes still renders a client', () => {
        const garbage = { loggedIn: true, plugins: {}, player: 'x', health: 5, stats: { skills: {}, panels: [{ name: 'A', rows: {} }, null], break: 'soon' } };
        const view = clientView(entry(garbage), 0);
        expect(view).toMatchObject({ state: 'idle', line: 'Logged in, nothing running', name: 'Zezima' });
        expect(view.card).toMatchObject({ skills: [], panels: [] });
        expect(clientView(entry({ loggedIn: true, plugins: 'P', stats: { skills: [null, 5] } }), 0).stats).toEqual([]);
    });

    test('a refresh that throws still schedules the next one', async () => {
        const scheduled = [];
        const errors = [];
        await loop(() => { throw new Error('bad status'); }, 2000, (timer) => scheduled.push(timer), () => true, (error) => errors.push(error.message));
        expect(errors).toEqual(['bad status']);
        expect(scheduled).toHaveLength(1);
        clearTimeout(scheduled[0]);
        await loop(async () => {}, 2000, (timer) => scheduled.push(timer), () => false, () => {});
        expect(scheduled).toHaveLength(1); // closed: no next round
    });

    test('the view says which clients it lists', () => {
        expect(summary(2, 1)).toBe("2 clients started with Play from this launcher, 1 answering. Click a preview to show that client's game.");
        expect(summary(1, 1)).toMatch(/^1 client started with Play from this launcher/);
        expect(summary(0, 0)).toBe('');
        expect(summary(2, 1, true)).toBe('2 clients started with Play from this launcher, 1 answering. Click a preview to see it larger.');
        const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
        expect(html).toContain('Clients started with Play from this launcher appear here.');
    });

    test('activity: alerts, queue events and launcher events in one timeline, newest first, each with its source', () => {
        const at = (h, m) => new Date(2026, 10, 30, h, m).getTime();
        const view = clientView(entry({
            loggedIn: true,
            alerts: [{ type: 'logged_out', at: at(22, 16), intended: true }],
            queue: { state: 'STOPPED', events: [
                { at: at(22, 0), text: 'Started "Smithing day"' },
                { at: at(22, 1), text: 'Step 1: Anvil Smither' },
                { at: at(22, 15), text: 'Stopped: Stopped by you' }
            ] }
        }, { events: [{ at: at(21, 59), text: 'Launched' }, { at: at(22, 17), text: 'Closed from the launcher' }] }), 0);
        expect(view.activity).toEqual([
            ['22:17', 'Closed from the launcher', 'Launcher'],
            ['22:16', 'Logged out (asked to)', 'Alert'],
            ['22:15', 'Stopped: Stopped by you', 'Queue'],
            ['22:01', 'Step 1: Anvil Smither', 'Queue'],
            ['22:00', 'Started "Smithing day"', 'Queue'],
            ['21:59', 'Launched', 'Launcher']
        ]);
        // the old three-line list stays for the launcher's own view
        expect(view.alerts).toEqual([['22:16', 'Logged out (asked to)']]);
    });

    test('a queue failure flags the client like a death does', () => {
        const at = new Date(2026, 10, 30, 22, 5).getTime();
        const view = clientView(entry({ loggedIn: true, queue: { state: 'FAILED', events: [{ at, text: 'Failed: Could not log in', problem: true }] } }), 0);
        expect(view.alertLine).toBe('Failed: Could not log in');
        expect(view.alertAt).toBe(at);
    });

    test('a queue waiting for you says so on the card, whatever else the client is doing', () => {
        const view = clientView(entry({ loggedIn: true, queue: { state: 'HOLDING', waitingForUser: true, holdReason: 'Anvil Smither stopped - waiting for you' } }), 0);
        expect(view.state).toBe('paused');
        expect(view.line).toBe('Queue waiting for you: Anvil Smither stopped - waiting for you');
    });
});
