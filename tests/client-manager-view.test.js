const fs = require('fs');
const path = require('path');
const { clientView, detailsLayout, formatRuntime, loop, summary } = require('../client-manager.js');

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
            ['Account', 'Zezima'], ['Profile', 'Main'], ['World', '302'], ['Doing', 'Fishing'], ['Display', 'Minimised'], ['Running for', '00:16:27']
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
            script: [['pause', 'Pause'], ['stop', 'Stop']],
            display: [['show', 'Game', true], ['minimise', 'Minimised', false], ['headless', 'Headless', false]]
        });
        expect(controls({ loggedIn: true, mode: 'HEADLESS', scriptsPaused: true, plugins: [{ name: 'X' }] }).script).toEqual([['resume', 'Resume'], ['stop', 'Stop']]);
        expect(controls({ loggedIn: false, mode: 'MINIMISED' }).script).toEqual([]);
        expect(controls(null, { online: false })).toEqual({ script: [], display: [] });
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
        expect(view.details[2]).toEqual(['World', '-']);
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
        const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
        expect(html).toContain('Clients started with Play from this launcher appear here.');
    });
});