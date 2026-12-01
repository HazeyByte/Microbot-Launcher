const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { EventEmitter } = require('events');
const createManager = require('../libs/client-manager.js');

const log = { warn: jest.fn(), error: jest.fn(), info: jest.fn() };
const TOKEN = 'A'.repeat(43); // the shape newSession's tokens have

/** The PNG signature and IHDR chunk of a width x height image (8-bit RGB unless given), plus padding up to size bytes. */
function png(width, height, size = 33, depth = 8, colour = 2) {
    const b = Buffer.alloc(Math.max(size, 33));
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
    b.writeUInt32BE(13, 8);
    b.write('IHDR', 12, 'latin1');
    b.writeUInt32BE(width, 16);
    b.writeUInt32BE(height, 20);
    b[24] = depth;
    b[25] = colour;
    return b;
}

// a store the test can read back, standing in for main.js's encrypted file
function memoryStore(initial = []) {
    const store = { saved: initial, load: () => store.saved, update: (change) => { store.saved = change(store.saved); } };
    return store;
}

/** Stands in for a client: answers /client and /screenshot only with the right token. */
function fakeClient(token, status = { mode: 'MINIMISED', loggedIn: true }, screenshot = png(320, 180)) {
    const seen = [];
    const server = http.createServer((req, res) => {
        seen.push(req.url);
        if (req.headers['x-agent-token'] !== token) {
            res.writeHead(404);
            return res.end();
        }
        if (req.url === '/client') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify(status));
        }
        if (req.url.startsWith('/screenshot')) {
            res.writeHead(200, { 'Content-Type': 'image/png' });
            return res.end(screenshot);
        }
        res.writeHead(404);
        res.end();
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, port: server.address().port })));
}

describe('client manager', () => {
    const servers = [];
    afterEach(() => servers.splice(0).forEach((server) => server.close()));

    test('each launch gets its own port and token, and is not listed until its process exists', async () => {
        const manager = createManager({ log });
        const first = await manager.newSession({ profile: 'Main', name: 'Zezima' });
        const second = await manager.newSession({ profile: 'Alt' });

        expect(first.env.MICROBOT_AGENT_PORT).not.toBe(second.env.MICROBOT_AGENT_PORT);
        expect(first.env.MICROBOT_AGENT_TOKEN).not.toBe(second.env.MICROBOT_AGENT_TOKEN);
        expect(first.env.MICROBOT_AGENT_TOKEN).toMatch(/^[A-Za-z0-9_-]{32,128}$/);
        expect(await manager.list()).toEqual([]);
    });

    test('a running client is listed with its status, and the token stays in the main process', async () => {
        const manager = createManager({ log, now: () => 5000 });
        const client = await fakeClient('secret-token');
        servers.push(client.server);
        manager.adopt({ port: client.port, token: 'secret-token', name: 'Zezima' });

        const list = await manager.list();

        expect(list).toEqual([
            { id: '1', name: 'Zezima', profile: null, startedAt: 5000, version: null, answered: true, online: true, stuck: false, events: [], status: { mode: 'MINIMISED', loggedIn: true } }
        ]);
        expect(JSON.stringify(list)).not.toContain('secret-token');
        expect(JSON.stringify(list)).not.toContain(String(client.port));
    });

    test('a client that does not answer is listed as offline', async () => {
        const manager = createManager({ log });
        const client = await fakeClient('right-token');
        servers.push(client.server);
        manager.adopt({ port: client.port, token: 'wrong-token', name: 'Alt' });

        expect(await manager.list()).toMatchObject([{ name: 'Alt', online: false, status: null }]);
    });

    test('attach links the process, and the client is forgotten when it exits', async () => {
        const manager = createManager({ log });
        const session = await manager.newSession({ profile: 'Main', name: 'Zezima' });
        const child = new EventEmitter();
        child.pid = 4242;

        manager.attach(session.env, child);
        expect(await manager.list()).toMatchObject([{ name: 'Zezima', profile: 'Main', online: false }]);

        child.emit('close', 0);
        expect(await manager.list()).toEqual([]);
    });

    test('a client asking for the Clients view opens it once, and the tray hears about name changes', async () => {
        const opened = [];
        const changes = [];
        const status = { loggedIn: true, managerRequest: 0, player: { name: 'Zezima' } };
        const client = await fakeClient('secret-token', status);
        servers.push(client.server);
        const manager = createManager({ log, now: () => 1000, onOpenRequest: (id) => opened.push(id), onClientsChanged: (list) => changes.push(list) });
        const id = manager.adopt({ port: client.port, token: 'secret-token', name: 'Main' });

        status.managerRequest = 500; // asked before this launcher knew the client
        await manager.list();
        expect(opened).toEqual([]);

        status.managerRequest = 2000;
        await manager.list();
        await manager.list();
        expect(opened).toEqual([id]);

        status.managerRequest = 3000;
        await manager.list();
        expect(opened).toEqual([id, id]);
        expect(changes).toEqual([[{ id, name: 'Zezima' }]]);
    });

    test('a restarted launcher finds its running clients again and drops one that stopped answering', async () => {
        const client = await fakeClient(TOKEN, { loggedIn: true, managerRequest: 3000 });
        servers.push(client.server);
        const store = memoryStore();

        const first = createManager({ log, store, now: () => 1000 });
        const session = await first.newSession({ profile: 'Main', name: 'Zezima' });
        // the port a real launch would have handed the client is the fake client's port here
        store.saved = [{ port: client.port, token: TOKEN, name: 'Zezima', profile: 'Main', startedAt: 1000, pid: 1 }];
        expect(session.env.MICROBOT_AGENT_TOKEN).toBeTruthy();

        const opened = [];
        const restarted = createManager({ log, store, now: () => 5000, onOpenRequest: (id) => opened.push(id), isAlive: () => false });
        expect(await restarted.list()).toMatchObject([{ name: 'Zezima', profile: 'Main', startedAt: 1000, online: true }]);
        expect(opened).toEqual([]);

        client.server.close();
        await restarted.list();
        await restarted.list();
        expect(await restarted.list()).toEqual([]);
        expect(store.saved).toEqual([]);
    });

    test('a remembered client that stops answering is kept, offline, while its process runs', async () => {
        const token = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
        const client = await fakeClient(token, { mode: 'HEADLESS', loggedIn: true });
        servers.push(client.server);
        let saved = [{ port: client.port, token, name: 'Zezima', profile: 'Main', startedAt: 1000, pid: 4242 }];
        const store = { load: () => saved, update: (change) => { saved = change(saved); } };
        let alive = true;
        const manager = createManager({ log, store, now: () => 5000, isAlive: (pid) => pid === 4242 && alive });

        expect(await manager.list()).toMatchObject([{ name: 'Zezima', online: true }]);
        expect(manager.hiddenCount()).toBe(1);

        client.server.close();
        for (let i = 0; i < 6; i++) await manager.list();
        expect(await manager.list()).toMatchObject([{ name: 'Zezima', online: false }]);
        expect(manager.hiddenCount()).toBe(1); // not answering, but still running hidden
        expect(saved).toHaveLength(1);

        alive = false;
        await manager.list();
        expect(await manager.list()).toEqual([]);
        expect(saved).toEqual([]);
    });

    test('a launcher reopened and closed at once still knows which remembered clients are hidden', () => {
        const store = { load: () => [{ port: 43594, token: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', name: 'Zezima', startedAt: 1, pid: 7, lastMode: 'HEADLESS' }], update: () => {} };
        expect(createManager({ log, store }).hiddenCount()).toBe(1);
    });

    test('hiddenCount counts only clients whose last answer was Headless', async () => {
        const hidden = await fakeClient('a', { mode: 'HEADLESS', loggedIn: true });
        const shown = await fakeClient('b', { mode: 'NORMAL', loggedIn: true });
        servers.push(hidden.server, shown.server);
        const manager = createManager({ log });
        manager.adopt({ port: hidden.port, token: 'a', name: 'Hidden' });
        manager.adopt({ port: shown.port, token: 'b', name: 'Shown' });
        expect(manager.hiddenCount()).toBe(0);
        await manager.list();
        expect(manager.hiddenCount()).toBe(1);
    });

    test('attaching a process saves the client, and its exit removes it', async () => {
        const store = memoryStore();
        const manager = createManager({ log, store });
        const session = await manager.newSession({ profile: 'Main', name: 'Zezima' });
        const child = new EventEmitter();
        child.pid = 4242;

        manager.attach(session.env, child);
        expect(store.saved).toMatchObject([{ name: 'Zezima', profile: 'Main', pid: 4242, token: session.env.MICROBOT_AGENT_TOKEN }]);
        child.emit('close', 0);
        expect(store.saved).toEqual([]);
    });

    test('stats are only asked for when the view wants them', async () => {
        const manager = createManager({ log });
        const client = await fakeClient('secret-token');
        servers.push(client.server);
        client.server.removeAllListeners('request');
        const seen = [];
        client.server.on('request', (req, res) => {
            seen.push(req.url);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('{}');
        });
        manager.adopt({ port: client.port, token: 'secret-token' });

        await manager.list();
        await manager.list({ stats: true });
        expect(seen).toEqual(['/client', '/client?stats=1']);
    });

    test('a control posts its fixed request, and anything not on the list is refused', async () => {
        const posts = [];
        const server = http.createServer((req, res) => {
            let body = '';
            req.on('data', (chunk) => { body += chunk; });
            req.on('end', () => {
                posts.push([req.method, req.url, req.headers['x-agent-token'], body]);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end('{}');
            });
        });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        servers.push(server);
        const manager = createManager({ log });
        const id = manager.adopt({ port: server.address().port, token: 'secret-token' });

        expect(await manager.control(id, 'pause')).toEqual({ ok: true });
        expect(await manager.control(id, 'show')).toEqual({ ok: true });
        expect(await manager.control(id, '/walk')).toEqual({ ok: false });
        expect(await manager.control(id, 'constructor')).toEqual({ ok: false });
        expect(await manager.control('nope', 'pause')).toEqual({ ok: false });
        expect(posts).toEqual([
            ['POST', '/client/pause', 'secret-token', '{"paused":true}'],
            ['POST', '/client/mode', 'secret-token', '{"mode":"normal","focus":true}']
        ]);
    });

    test('thumbnail returns a PNG data URL and keeps the width in range', async () => {
        const manager = createManager({ log });
        const client = await fakeClient('secret-token');
        servers.push(client.server);
        const id = manager.adopt({ port: client.port, token: 'secret-token' });

        expect(await manager.thumbnail(id, 320)).toBe(`data:image/png;base64,${png(320, 180).toString('base64')}`);
        await manager.thumbnail(id, 999999);
        await manager.thumbnail(id, 'x; rm');
        expect(client.seen).toEqual(['/screenshot?width=320', '/screenshot?width=1280', '/screenshot?width=320']);
        expect(await manager.thumbnail('nope', 320)).toBeNull();
    });

    test('a thumbnail over 2 MiB is refused by length and cut off while streaming', async () => {
        const manager = createManager({ log });
        let written = 0;
        const make = (handler) => new Promise((resolve) => {
            const server = http.createServer(handler);
            servers.push(server);
            server.listen(0, '127.0.0.1', () => resolve(server.address().port));
        });
        const declared = await make((req, res) => { res.writeHead(200, { 'Content-Length': 3 * 1024 * 1024 }); res.end(Buffer.alloc(3 * 1024 * 1024)); });
        const streamed = await make((req, res) => {
            res.writeHead(200);
            const chunk = Buffer.alloc(256 * 1024);
            const timer = setInterval(() => { written += chunk.length; res.write(chunk); }, 5);
            res.on('close', () => clearInterval(timer));
        });
        await expect(manager.thumbnail(manager.adopt({ port: declared, token: 't' }), 320)).resolves.toBeNull();
        await expect(manager.thumbnail(manager.adopt({ port: streamed, token: 't' }), 320)).resolves.toBeNull();
        await new Promise((resolve) => setTimeout(resolve, 100));
        const after = written;
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(written).toBe(after); // the request was destroyed, so the server stopped writing
        expect(written).toBeLessThan(8 * 1024 * 1024);
    });

    test('a status over 256 KiB is refused before it is parsed', async () => {
        const big = JSON.stringify({ status: 'x'.repeat(300 * 1024) });
        const server = http.createServer((req, res) => res.end(big));
        servers.push(server);
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const manager = createManager({ log });
        manager.adopt({ port: server.address().port, token: TOKEN });
        const [entry] = await manager.list();
        expect(entry.online).toBe(false);
        expect(entry.status).toBeNull();
    });

    test('a refused response that then aborts and errors does not throw and gives no thumbnail', async () => {
        const res = new EventEmitter();
        res.headers = { 'content-length': String(3 * 1024 * 1024) };
        const req = new EventEmitter();
        req.end = () => {};
        req.destroy = jest.fn();
        const fakeHttp = { request: (options, onResponse) => { setImmediate(() => { onResponse(res); res.emit('aborted'); res.emit('error', new Error('aborted')); }); return req; } };
        const manager = createManager({ log, http: fakeHttp });
        await expect(manager.thumbnail(manager.adopt({ port: 12345, token: TOKEN }), 320)).resolves.toBeNull();
        expect(req.destroy).toHaveBeenCalled();
    });

    const counting = (array, onRead) => new Proxy(array, { get(target, key) { if (typeof key === 'string' && /^\d+$/.test(key)) onRead(); return target[key]; } });

    test('the sanitizer reads at most 200 raw panel entries, invalid ones included', () => {
        let reads = 0;
        // 250 invalid entries come first, so only the scan limit stops the loop before the valid panels behind them
        const raw = [...Array(250).fill(null).map((_, i) => (i % 2 ? i : null)), ...Array(50).fill({ name: 'late', rows: [] })];
        const status = createManager.cleanStatus({ stats: { panels: counting(raw, () => reads++) } });
        expect(reads).toBe(200);
        expect(status.stats.panels).toEqual([]);
    });

    test('the sanitizer reads at most 200 raw rows per panel and 1000 over all panels', () => {
        const counts = [];
        const panels = [...Array(30)].map((_, i) => {
            const n = { count: 0 };
            counts.push(n);
            // hostile rows: invalid entries first, valid ones past the scan limit
            const rows = [...Array(250).fill(0), ['late', 'row']];
            return { name: 'p' + i, rows: counting(rows, () => n.count++) };
        });
        const status = createManager.cleanStatus({ stats: { panels } });
        counts.forEach((n) => expect(n.count).toBeLessThanOrEqual(200));
        const total = counts.reduce((sum, n) => sum + n.count, 0);
        expect(total).toBe(1000);
        expect(status.stats.panels.length).toBeLessThanOrEqual(20);
        status.stats.panels.forEach((panel) => expect(panel.rows).toEqual([]));
    });

    test('a new port skips one another session already holds', async () => {
        const manager = createManager({ log });
        const random = jest.spyOn(Math, 'random').mockReturnValueOnce(0.5).mockReturnValueOnce(0.5).mockReturnValueOnce(0.25);
        try {
            const first = Number((await manager.newSession()).env.MICROBOT_AGENT_PORT);
            const second = Number((await manager.newSession()).env.MICROBOT_AGENT_PORT);
            expect(second).not.toBe(first);
            for (const port of [first, second]) {
                expect(port).toBeGreaterThanOrEqual(20000);
                expect(port).toBeLessThanOrEqual(32767);
            }
        } finally {
            random.mockRestore();
        }
    });

    test('an oversized or never-ending reply is dropped instead of buffered', async () => {
        const manager = createManager({ log });
        const make = (handler) => new Promise((resolve) => {
            const server = http.createServer(handler);
            servers.push(server);
            server.listen(0, '127.0.0.1', () => resolve(server.address().port));
        });
        const huge = await make((req, res) => {
            res.writeHead(200, { 'Content-Length': 64 * 1024 * 1024 });
            res.write('x');
        });
        const drip = await make((req, res) => {
            res.writeHead(200);
            const timer = setInterval(() => res.write('x'), 500);
            res.on('close', () => clearInterval(timer));
        });
        const big = manager.adopt({ port: huge, token: 't' });
        const slow = manager.adopt({ port: drip, token: 't' });
        const started = Date.now();
        await expect(manager.thumbnail(big, 320)).resolves.toBeNull();
        await expect(manager.thumbnail(slow, 320)).resolves.toBeNull();
        expect(Date.now() - started).toBeLessThan(8000);
    }, 10000);

    test('a client that had to bind another port is found through its port file', async () => {
        const store = memoryStore();
        const manager = createManager({ log, store });
        const session = await manager.newSession({ name: 'Zezima' });
        const client = await fakeClient(session.env.MICROBOT_AGENT_TOKEN);
        servers.push(client.server);
        const portFile = session.env.MICROBOT_AGENT_PORT_FILE;
        const child = new EventEmitter();
        child.pid = 4242;
        manager.attach(session.env, child);
        fs.writeFileSync(portFile, String(client.port)); // what ManagedStatusServer.bind writes

        expect(await manager.list()).toMatchObject([{ name: 'Zezima', online: true }]);
        expect(fs.existsSync(portFile)).toBe(false);
        expect(store.saved).toMatchObject([{ port: client.port, portFile: null }]);
        child.emit('close', 0);
    });

    test('a client that writes no port file keeps the port it was given', async () => {
        const manager = createManager({ log });
        const session = await manager.newSession({ name: 'Old' });
        manager.attach(session.env, Object.assign(new EventEmitter(), { pid: 1 }));
        expect(await manager.list()).toMatchObject([{ name: 'Old', online: false }]);
        expect(fs.existsSync(session.env.MICROBOT_AGENT_PORT_FILE)).toBe(false);
    });

    test('a malformed status is cut down to the fields the view reads, with bounded lists and text', async () => {
        const status = {
            loggedIn: 'yes', world: Infinity, status: 'x'.repeat(5000), player: { name: 7 }, mode: 'NORMAL', secret: 'dropped',
            plugins: [...Array(500)].map((_, i) => ({ name: `P${i}` })).concat([null, 'str']),
            stats: { skills: { length: 3 }, panels: [{ name: 'A', rows: 'nope' }, { name: 'B', rows: [['k', 'v'], 'bad', [1, 2]] }], runtimeMs: 'NaN', break: { active: true, seconds: 5 } }
        };
        const client = await fakeClient(TOKEN, status);
        servers.push(client.server);
        const manager = createManager({ log });
        manager.adopt({ port: client.port, token: TOKEN });

        const [entry] = await manager.list({ stats: false });
        expect(entry.online).toBe(true);
        expect(entry.status.loggedIn).toBeUndefined();
        expect(entry.status.world).toBeUndefined();
        expect(entry.status.secret).toBeUndefined();
        expect(entry.status.status).toHaveLength(200);
        expect(entry.status.player).toEqual({});
        expect(entry.status.plugins).toHaveLength(200);
        expect(entry.status.stats.skills).toBeUndefined();
        expect(entry.status.stats.panels).toEqual([{ name: 'A' }, { name: 'B', rows: [['k', 'v'], ['', '']] }]);
        expect(entry.status.stats.runtimeMs).toBeUndefined();
        expect(entry.status.stats.break).toEqual({ active: true, seconds: 5 });
    });

    test('script panels are capped in count, rows per panel and rows overall', async () => {
        const panels = [...Array(30)].map((_, p) => ({ name: `P${p}`, rows: [...Array(60)].map((_, r) => [`k${r}`, 'v']) }));
        const client = await fakeClient(TOKEN, { stats: { panels } });
        servers.push(client.server);
        const manager = createManager({ log });
        manager.adopt({ port: client.port, token: TOKEN });

        const [entry] = await manager.list();
        const kept = entry.status.stats.panels;
        expect(kept).toHaveLength(20);
        kept.forEach((panel) => expect(panel.rows.length).toBeLessThanOrEqual(50));
        expect(kept.reduce((sum, panel) => sum + panel.rows.length, 0)).toBe(500);
    });

    test('a status that is not an object leaves the client offline', async () => {
        const client = await fakeClient(TOKEN, [1, 2]);
        servers.push(client.server);
        const manager = createManager({ log });
        manager.adopt({ port: client.port, token: TOKEN });
        expect(await manager.list()).toMatchObject([{ online: false, status: null }]);
    });

    test('a thumbnail that is not a small PNG is refused before it reaches the view', async () => {
        const manager = createManager({ log });
        const thumb = async (body) => {
            const client = await fakeClient(TOKEN, undefined, body);
            servers.push(client.server);
            return manager.thumbnail(manager.adopt({ port: client.port, token: TOKEN }), 320);
        };
        expect(await thumb(png(640, 1280))).toMatch(/^data:image\/png;base64,/); // asked for 320: up to 640 wide, twice as tall
        expect(await thumb(png(100000, 100000))).toBeNull(); // decompresses to gigabytes
        expect(await thumb(png(641, 10))).toBeNull();
        expect(await thumb(png(640, 1281))).toBeNull();
        expect(await thumb(png(0, 10))).toBeNull();
        expect(await thumb(png(10, 10, 33, 3, 2))).toBeNull(); // no such bit depth
        expect(await thumb(png(10, 10, 33, 8, 5))).toBeNull(); // no such colour type
        expect(await thumb(Buffer.concat([Buffer.from('GIF89a'), png(10, 10).subarray(6)]))).toBeNull();
        const noHeader = png(10, 10);
        noHeader.write('IDAT', 12, 'latin1');
        expect(await thumb(noHeader)).toBeNull();
        expect(await thumb(png(10, 10, 2 * 1024 * 1024 + 1))).toBeNull();
    });

    test('a wide thumbnail is allowed for a wide request, within the pixel and decoded-size caps', async () => {
        const manager = createManager({ log });
        const thumb = async (body) => {
            const client = await fakeClient(TOKEN, undefined, body);
            servers.push(client.server);
            return manager.thumbnail(manager.adopt({ port: client.port, token: TOKEN }), 1280);
        };
        expect(await thumb(png(2560, 3000, 33, 8, 0))).toMatch(/^data:image\/png;base64,/); // 8-bit grey: about 7.7 MB decoded
        expect(await thumb(png(2561, 10))).toBeNull();
        expect(await thumb(png(2560, 3200))).toBeNull(); // 8.2 megapixels
        expect(await thumb(png(2560, 3000, 33, 16, 6))).toBeNull(); // 16-bit RGBA: about 61 MB decoded
    });

    test('a restored record with a bad port, token or pid is dropped and the list saved without it', async () => {
        const good = { port: 25000, token: TOKEN, name: 'Good', pid: 1 };
        const store = memoryStore([
            good,
            { port: 70000, token: TOKEN, pid: 2 },
            { port: 80, token: TOKEN, pid: 3 },
            { port: 25001, token: 'short', pid: 4 },
            { port: 25002, token: TOKEN, pid: 'x' },
            { port: 25003, token: TOKEN, pid: 0 },
            { port: 25004, token: TOKEN, pid: -1 },
            { port: 25005, token: TOKEN, pid: 2 ** 53 },
            { port: 25006, token: TOKEN, pid: 4294967296 },
            { port: 25007, token: TOKEN, pid: 1.5 },
            { port: 25008, token: 'B'.repeat(43), pid: 4294967295, name: 'Max' },
            null
        ]);
        const manager = createManager({ log, store });
        expect(store.saved).toMatchObject([{ name: 'Good', port: 25000 }, { name: 'Max', pid: 4294967295 }]);
        expect(await manager.list()).toMatchObject([{ name: 'Good', online: false }, { name: 'Max' }]);
    });

    test('one client whose request fails does not hide the others', async () => {
        const client = await fakeClient(TOKEN);
        servers.push(client.server);
        const manager = createManager({ log });
        manager.adopt({ port: 70000, token: TOKEN, name: 'Broken' }); // http.request throws for this port
        manager.adopt({ port: client.port, token: TOKEN, name: 'Fine' });
        expect(await manager.list()).toMatchObject([{ name: 'Broken', online: false }, { name: 'Fine', online: true }]);
    });
});

describe('client store file', () => {
    let dir;
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clients-store-')); });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
    const open = (options = {}) => createManager.fileStore({
        file: path.join(dir, 'managed-clients.dat'),
        encrypt: (text) => Buffer.from(text, 'utf8'),
        decrypt: (buffer) => buffer.toString('utf8'),
        ...options
    });
    const launch = async (manager, name) => {
        const session = await manager.newSession({ name });
        const child = Object.assign(new EventEmitter(), { pid: 100 });
        manager.attach(session.env, child);
        return child;
    };

    test('two launchers sharing the file keep each other\'s clients', async () => {
        const store = open();
        const first = createManager({ log, store });
        const second = createManager({ log, store: open() });
        const a = await launch(first, 'A');
        const b = await launch(second, 'B');
        expect(store.load().map((record) => record.name).sort()).toEqual(['A', 'B']);
        a.emit('close', 0);
        expect(store.load().map((record) => record.name)).toEqual(['B']);
        b.emit('close', 0);
        expect(store.load()).toEqual([]);
        expect(fs.readdirSync(dir)).toEqual(['managed-clients.dat']); // no lock or temp file left behind
    });

    test('a lock left by a launcher that died is taken over once stale', () => {
        const lock = path.join(dir, 'managed-clients.dat.lock');
        fs.writeFileSync(lock, '');
        const old = new Date(Date.now() - 60000);
        fs.utimesSync(lock, old, old);
        open().update(() => [{ name: 'X' }]);
        expect(open().load()).toEqual([{ name: 'X' }]);
        expect(fs.existsSync(lock)).toBe(false);
    });

    test('a lock is only released while it is still this writer\'s own', () => {
        const lock = path.join(dir, 'managed-clients.dat.lock');
        open().update(() => {
            fs.writeFileSync(lock, 'someone-else'); // another launcher took the lock over meanwhile
            return [];
        });
        expect(fs.readFileSync(lock, 'utf8')).toBe('someone-else');
    });

    test('a stale lock replaced by a live one before the takeover is put back, not removed', () => {
        const lock = path.join(dir, 'managed-clients.dat.lock');
        fs.writeFileSync(lock, 'dead');
        const old = new Date(Date.now() - 60000);
        fs.utimesSync(lock, old, old);
        let raced = false;
        const racing = { ...fs, statSync: (...args) => {
            const stat = fs.statSync(...args);
            if (!raced) {
                raced = true;
                fs.writeFileSync(lock, 'alive'); // another launcher took it over between our look and our rename
            }
            return stat;
        } };
        expect(() => open({ fs: racing, attempts: 2 }).update(() => [])).toThrow(/locked/);
        expect(fs.readFileSync(lock, 'utf8')).toBe('alive');
        expect(fs.readdirSync(dir)).toEqual(['managed-clients.dat.lock']); // no tombstone left behind
    });

    test('a write that finds the list locked lands once the lock goes stale', async () => {
        const lock = path.join(dir, 'managed-clients.dat.lock');
        const store = open({ attempts: 2 });
        const manager = createManager({ log, store });
        jest.useFakeTimers();
        try {
            fs.writeFileSync(lock, 'busy');
            const recent = new Date(Date.now() - 5000); // held for 5 s: not stale yet
            fs.utimesSync(lock, recent, recent);
            await launch(manager, 'A');
            expect(store.load()).toEqual([]);
            jest.advanceTimersByTime(10001);
            expect(store.load().map((record) => record.name)).toEqual(['A']);
        } finally {
            jest.useRealTimers();
        }
    });

    test('a fresh lock held by another launcher is waited on, then the write gives up', () => {
        fs.writeFileSync(path.join(dir, 'managed-clients.dat.lock'), '');
        expect(() => open({ attempts: 3 }).update(() => [])).toThrow(/locked/);
        expect(fs.existsSync(path.join(dir, 'managed-clients.dat'))).toBe(false);
    });
});
