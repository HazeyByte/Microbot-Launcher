const http = require('http');
const createManager = require('../libs/client-manager.js');
const { clientView, walkText } = require('../client-manager.js');

const log = { warn: jest.fn(), error: jest.fn(), info: jest.fn() };
const TOKEN = 'W'.repeat(43);

describe('walking', () => {
    const servers = [];
    afterEach(() => servers.splice(0).forEach((server) => server.close()));

    async function client(status, handler = () => [200, { success: true }]) {
        const seen = [];
        const server = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', (c) => chunks.push(c));
            req.on('end', () => {
                seen.push({ method: req.method, url: req.url, body: Buffer.concat(chunks).toString('utf8') });
                res.writeHead(200, { 'Content-Type': 'application/json' });
                if (req.url === '/client') return res.end(JSON.stringify(status));
                if (req.url === '/client/walk/presets') {
                    return res.end(JSON.stringify({ presets: [
                        { id: 'nearest_bank', name: 'Nearest bank' },
                        { id: 'VARROCK_WEST', name: 'Varrock West', members: false },
                        { id: 'bad id!', name: 'Nope' },
                        { id: 'GRAND_EXCHANGE', name: 'Grand Exchange', members: false, extra: 1 }
                    ] }));
                }
                const [code, body] = handler(req, seen[seen.length - 1]);
                res.statusCode = code;
                res.end(JSON.stringify(body));
            });
        });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        servers.push(server);
        let clock = 1000;
        const manager = createManager({ log, now: () => clock });
        manager.adopt({ port: server.address().port, token: TOKEN });
        const [entry] = await manager.list();
        return { manager, entry, seen, tick: (ms) => { clock += ms; } };
    }

    test('position and the walk block reach the view, checked', async () => {
        const { entry } = await client({
            loggedIn: true,
            player: { name: 'Zezima', position: { x: 3200, y: 3400, plane: 0, extra: 1 } },
            walk: { walking: true, target: { x: 3185, y: 3436, plane: 0 }, preset: 'VARROCK_WEST', distance: 37, phase: 'walking', lastResult: null, reason: null, junk: 'x' }
        });
        expect(entry.status.player).toEqual({ name: 'Zezima', position: { x: 3200, y: 3400, plane: 0 } });
        expect(entry.status.walk).toEqual({ walking: true, target: { x: 3185, y: 3436, plane: 0 }, preset: 'VARROCK_WEST', distance: 37, phase: 'walking' });
    });

    test('presets are the client\'s own list, ids checked', async () => {
        const { manager, entry } = await client({ loggedIn: true });
        expect(await manager.walkPresets(entry.id)).toEqual([
            { id: 'nearest_bank', name: 'Nearest bank' },
            { id: 'VARROCK_WEST', name: 'Varrock West', members: false },
            { id: 'GRAND_EXCHANGE', name: 'Grand Exchange', members: false }
        ]);
    });

    test('a walk sends a listed preset or an in-bounds tile; anything else never reaches the client', async () => {
        const { manager, entry, seen, tick } = await client({ loggedIn: true }, (req, last) => (JSON.parse(last.body).preset === 'GRAND_EXCHANGE'
            ? [409, { success: false, error: 'Stop Auto Fisher first' }]
            : [200, { success: true }]));
        const walks = () => seen.filter((r) => r.url === '/client/walk');
        expect(await manager.walk(entry.id, { preset: 'VARROCK_WEST' })).toEqual({ ok: true });
        expect(JSON.parse(walks()[0].body)).toEqual({ preset: 'VARROCK_WEST' });
        tick(2500);
        expect(await manager.walk(entry.id, { x: 3164, y: 3487, plane: 0 })).toEqual({ ok: true });
        expect(JSON.parse(walks()[1].body)).toEqual({ x: 3164, y: 3487, plane: 0 });
        tick(2500);
        expect(await manager.walk(entry.id, { preset: 'GRAND_EXCHANGE' })).toEqual({ ok: false, error: 'Stop Auto Fisher first' });
        tick(2500);
        const sent = walks().length;
        expect(await manager.walk(entry.id, { preset: 'MADE_UP' })).toEqual({ ok: false, error: 'That place is not on this client\'s list.' });
        expect(await manager.walk(entry.id, { x: 3200, y: 3200, plane: 4 })).toEqual({ ok: false, error: 'That is not a place in the game.' });
        expect(await manager.walk(entry.id, { x: -1, y: 3200, plane: 0 })).toEqual({ ok: false, error: 'That is not a place in the game.' });
        expect(await manager.walk(entry.id, { x: 3.5, y: 3200, plane: 0 })).toEqual({ ok: false, error: 'That is not a place in the game.' });
        expect(await manager.walk(entry.id, { x: 3200, y: 3200, plane: 0, preset: 'VARROCK_WEST' })).toEqual({ ok: false, error: 'That is not a place in the game.' });
        expect(walks().length).toBe(sent);
    });

    test('one walk per client every 2 seconds', async () => {
        const { manager, entry, tick } = await client({ loggedIn: true });
        expect((await manager.walk(entry.id, { preset: 'VARROCK_WEST' })).ok).toBe(true);
        expect(await manager.walk(entry.id, { preset: 'VARROCK_WEST' })).toEqual({ ok: false, error: 'One walk at a time: try again in a moment.' });
        tick(2000);
        expect((await manager.walk(entry.id, { preset: 'VARROCK_WEST' })).ok).toBe(true);
    });

    test('stop walking is a control like Stop', async () => {
        const { manager, entry, seen } = await client({ loggedIn: true }, () => [200, { success: true, wasWalking: true }]);
        expect(await manager.control(entry.id, 'stopwalk')).toEqual({ ok: true });
        expect(seen.some((r) => r.method === 'POST' && r.url === '/client/walk/stop')).toBe(true);
    });
});

describe('walking in the view', () => {
    const entry = (status) => ({ id: '1', name: 'Zezima', startedAt: 0, online: true, status });

    test('the walk reads in plain words', () => {
        expect(walkText({ walking: true, preset: 'VARROCK_WEST', distance: 37, phase: 'walking' }, [{ id: 'VARROCK_WEST', name: 'Varrock West' }]))
            .toBe('Walking to Varrock West, 37 tiles to go');
        expect(walkText({ walking: true, preset: 'nearest_bank', phase: 'finding_bank' }, [])).toBe('Finding the nearest bank…');
        expect(walkText({ walking: true, target: { x: 3164, y: 3487, plane: 0 }, phase: 'paused' }, [])).toBe('Walk to 3164, 3487 is paused (the walker is switched off)');
        expect(walkText({ walking: false, lastResult: 'arrived' }, [])).toBe('Arrived');
        expect(walkText({ walking: false, lastResult: 'unreachable', reason: 'No path found' }, [])).toBe("Couldn't get there: No path found");
        expect(walkText({ walking: false, lastResult: 'stopped' }, [])).toBe('Walk stopped');
        expect(walkText({ walking: false, lastResult: 'replaced' }, [])).toBe('Walk replaced by another one in the client');
        expect(walkText(undefined, [])).toBe('');
    });

    test('position shows in the details, and walking is offered while logged in with nothing running', () => {
        const view = clientView(entry({ loggedIn: true, player: { name: 'Zezima', position: { x: 3200, y: 3400, plane: 1 } } }), 0);
        expect(view.details).toContainEqual(['Position', '3200, 3400 (floor 1)']);
        expect(view.controls).toMatchObject({ walk: true, walkBlocked: '', walking: false });
        const busy = clientView(entry({ loggedIn: true, plugins: [{ name: '[M] Auto Fisher' }], walk: { walking: true } }), 0);
        expect(busy.controls).toMatchObject({ walk: true, walkBlocked: 'Stop Auto Fisher to walk.', walking: true });
        expect(clientView(entry({ loggedIn: false }), 0).controls.walk).toBe(false);
    });
});
