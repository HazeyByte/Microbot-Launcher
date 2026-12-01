const { fleetSummary, fleetXp, primaryAction, sparklinePath, fuzzyScore, paletteSearch, timeAgo, walkProgress, matchesFilter, scriptTag } = require('../libs/web-dashboard-app.js');

const view = (state, { controls, ...extra } = {}) => ({
    id: extra.id || state,
    name: extra.name || state,
    state,
    alertLine: extra.alertLine || '',
    ...extra,
    controls: { script: [], display: [], start: true, startBlocked: '', walk: true, walkBlocked: '', walking: false, ...(controls || {}) }
});

describe('web dashboard helpers', () => {
    test('the fleet summary counts what needs a look', () => {
        const views = [view('running'), view('running', { id: 'r2' }), view('paused'), view('waiting'), view('offline'), view('error'), view('idle', { alertLine: 'Died' })];
        expect(fleetSummary(views, () => false)).toEqual({ total: 7, running: 2, paused: 1, idle: 1, login: 1, offline: 1, attention: 1 });
        // a flagged alert counts as attention, whatever state the client is in
        expect(fleetSummary(views, (v) => v.alertLine === 'Died').attention).toBe(2);
    });

    test('fleet XP adds up every reporting client and averages XP/h per client', () => {
        const stats = (...skills) => ({ skills });
        expect(fleetXp([stats({ gained: 1000, perHour: 30000 }, { gained: 500, perHour: 10000 }), null, stats(), stats({ gained: 2000, perHour: 20000 })]))
            .toEqual({ gained: 3500, average: 30000, reporting: 2 });
        expect(fleetXp([undefined, {}])).toEqual({ gained: 0, average: 0, reporting: 0 });
    });

    test('filters pick the clients a chip names', () => {
        expect(matchesFilter(view('running'), 'running', () => false)).toBe(true);
        expect(matchesFilter(view('paused'), 'running', () => false)).toBe(false);
        expect(matchesFilter(view('error'), 'attention', () => false)).toBe(true);
        expect(matchesFilter(view('idle'), 'attention', () => true)).toBe(true);
        expect(matchesFilter(view('waiting'), 'login', () => false)).toBe(true);
        expect(matchesFilter(view('offline'), 'all', () => false)).toBe(true);
    });

    test('each card offers the one thing that state needs', () => {
        expect(primaryAction(view('running', { controls: { script: [['pause', 'Pause'], ['stop', 'Stop']] } }))).toEqual({ action: 'pause', label: 'Pause' });
        expect(primaryAction(view('paused', { controls: { script: [['resume', 'Resume']] } }))).toEqual({ action: 'resume', label: 'Resume' });
        expect(primaryAction(view('idle'))).toEqual({ action: 'scripts', label: 'Start a script' });
        expect(primaryAction(view('waiting'))).toEqual({ action: 'viewer', label: 'Show the game' });
        expect(primaryAction(view('error', { controls: { script: [['stop', 'Stop']] } }))).toEqual({ action: 'viewer', label: 'Show the game' });
        expect(primaryAction(view('offline', { controls: { start: false } }))).toBeNull();
    });

    test('a sparkline fits its box and needs two points', () => {
        expect(sparklinePath([], 100, 20)).toBe('');
        expect(sparklinePath([{ t: 0, v: 5 }], 100, 20)).toBe('');
        expect(sparklinePath([{ t: 0, v: 0 }, { t: 10, v: 10 }], 100, 20)).toBe('M0.0,20.0 L100.0,0.0');
        expect(sparklinePath([{ t: 0, v: 3 }, { t: 5, v: 3 }], 100, 20)).toBe('M0.0,10.0 L100.0,10.0');
    });

    test('fuzzy search finds letters in order, preferring word starts and runs', () => {
        expect(fuzzyScore('gex', 'Walk to Grand Exchange')).toBeGreaterThan(0);
        expect(fuzzyScore('xyz', 'Walk to Grand Exchange')).toBe(0);
        expect(fuzzyScore('ge', 'Grand Exchange')).toBeGreaterThan(fuzzyScore('ge', 'Huge'));
        expect(fuzzyScore('', 'anything')).toBe(1);
    });

    test('the palette ranks commands by the search and caps the list', () => {
        const commands = [
            { label: 'Pause every client' },
            { label: 'Walk Brassbot to Grand Exchange' },
            { label: 'Walk Brassbot to Varrock West' },
            { label: 'Start Auto Fisher on Brassbot' }
        ];
        expect(paletteSearch(commands, 'walk bra ge').map((c) => c.label)).toEqual(['Walk Brassbot to Grand Exchange']);
        expect(paletteSearch(commands, 'fish')[0].label).toBe('Start Auto Fisher on Brassbot');
        expect(paletteSearch(commands, '', 2)).toHaveLength(2);
    });

    test('times read short', () => {
        expect(timeAgo(1500)).toBe('just now');
        expect(timeAgo(12000)).toBe('12s ago');
        expect(timeAgo(130000)).toBe('2m ago');
        expect(timeAgo(7300000)).toBe('2h ago');
    });

    test('walk progress uses the longest distance seen for this walk', () => {
        expect(walkProgress(null, { walking: true, distance: 40 })).toEqual({ start: 40, percent: 0 });
        expect(walkProgress({ start: 40, percent: 0 }, { walking: true, distance: 10 })).toEqual({ start: 40, percent: 75 });
        expect(walkProgress({ start: 40, percent: 75 }, { walking: true, distance: 60 })).toEqual({ start: 60, percent: 0 });
        expect(walkProgress({ start: 40, percent: 75 }, { walking: false })).toBeNull();
        expect(walkProgress(null, { walking: true })).toEqual({ start: null, percent: null });
    });

    test("a script's author tag is split from its name, so two scripts with one name can be told apart", () => {
        expect(scriptTag({ name: '[irk] Anvil Smither' })).toEqual({ tag: 'irk', title: 'Anvil Smither' });
        expect(scriptTag({ name: '[M] Anvil Smither' })).toEqual({ tag: 'M', title: 'Anvil Smither' });
        expect(scriptTag({ name: 'Tempoross' })).toEqual({ tag: '', title: 'Tempoross' });
        expect(scriptTag({ name: '[]  Odd' })).toEqual({ tag: '', title: 'Odd' });
        expect(scriptTag({ name: '' , id: 'a.b.FooPlugin' })).toEqual({ tag: '', title: 'a.b.FooPlugin' });
    });
});
