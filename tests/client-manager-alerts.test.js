const http = require('http');
const createManager = require('../libs/client-manager.js');

const log = { warn: jest.fn(), error: jest.fn(), info: jest.fn() };
const TOKEN = 'B'.repeat(43);

/** A client that answers GET /client with `status` and each POST path from `posts` ({ delayMs, body }). */
function fakeClient(status, posts = {}) {
    const seen = [];
    const server = http.createServer((req, res) => {
        seen.push(`${req.method} ${req.url}`);
        if (req.headers['x-agent-token'] !== TOKEN) {
            res.writeHead(404);
            return res.end();
        }
        if (req.method === 'GET' && req.url === '/client') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify(status));
        }
        const reply = req.method === 'POST' && posts[req.url];
        if (!reply) {
            res.writeHead(404);
            return res.end();
        }
        req.resume();
        setTimeout(() => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(reply.body));
        }, reply.delayMs || 0);
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, port: server.address().port })));
}

describe('client alerts, stop and log out', () => {
    const servers = [];
    afterEach(() => servers.splice(0).forEach((server) => server.close()));

    async function managed(status, posts) {
        const client = await fakeClient(status, posts);
        servers.push(client.server);
        const manager = createManager({ log });
        manager.adopt({ port: client.port, token: TOKEN });
        const [entry] = await manager.list();
        return { manager, client, entry };
    }

    test('alerts reach the view checked: known types only, bounded text, the latest 20', async () => {
        const alerts = [
            ...[...Array(25)].map((_, i) => ({ type: 'script_stopped', at: i, plugin: `P${i}`, reason: 'user', message: null })),
            { type: 'died', at: 100, plugin: null, message: 'x'.repeat(5000), secret: 'dropped' },
            { type: 'logged_out', at: 101, intended: true },
            { type: 'teleported', at: 102 },
            'junk',
            null
        ];
        const { entry } = await managed({ loggedIn: true, alerts });
        const kept = entry.status.alerts;
        expect(kept).toHaveLength(20);
        expect(kept[kept.length - 1]).toEqual({ type: 'logged_out', at: 101, intended: true });
        expect(kept[kept.length - 2].type).toBe('died');
        expect(kept[kept.length - 2].message).toHaveLength(200);
        expect(kept[kept.length - 2].secret).toBeUndefined();
        expect(kept.some((alert) => alert.type === 'teleported')).toBe(false);
        expect(kept[0]).toEqual({ type: 'script_stopped', at: 7, plugin: 'P7', reason: 'user' });
    });

    test('script heartbeats reach the view as name and quiet time only, bounded', async () => {
        const scripts = {
            'net.runelite.client.plugins.microbot.autofisher.AutoFisherScript': { scriptClassName: 'x', loopCount: 9, lastHeartbeatAt: 'y', stalledMs: 250000 },
            'bad.Entry': { stalledMs: 'soon' },
            'junk': 7
        };
        for (let i = 0; i < 300; i++) scripts[`p.S${i}`] = { stalledMs: i };
        const { entry } = await managed({ loggedIn: true, scripts });
        expect(entry.status.scripts[0]).toEqual({ name: 'net.runelite.client.plugins.microbot.autofisher.AutoFisherScript', stalledMs: 250000 });
        expect(entry.status.scripts[1]).toEqual({ name: 'bad.Entry' });
        expect(entry.status.scripts.length).toBeLessThanOrEqual(200);
        expect(JSON.stringify(entry.status.scripts)).not.toContain('loopCount');
    });

    test('a launched client remembers its jar, and whether it has ever answered', async () => {
        const manager = createManager({ log });
        await manager.newSession({ profile: 'Main', name: 'Zezima', version: '2.6.66' });
        const [quiet] = await manager.list();
        // not attached to a process yet, so not listed
        expect(quiet).toBeUndefined();
        const { entry } = await managed({ loggedIn: true });
        expect(entry.answered).toBe(true);
    });

    test('a status without alerts has none', async () => {
        const { entry } = await managed({ loggedIn: true, alerts: 'nope' });
        expect(entry.status.alerts).toBeUndefined();
    });

    test('log out waits for the client to finish, longer than a normal request', async () => {
        const { manager, client, entry } = await managed({ loggedIn: true }, {
            '/client/logout': { delayMs: 3000, body: { success: true, stopped: 1, stillRunning: 0, loggedOut: true } }
        });
        expect(await manager.control(entry.id, 'logout')).toEqual({ ok: true, stillRunning: 0 });
        expect(client.seen).toContain('POST /client/logout');
    }, 15000);

    test('a client that answers but reports failure is not ok, and scripts left running are counted', async () => {
        const { manager, entry } = await managed({ loggedIn: true }, {
            '/client/logout': { body: { success: false, stopped: 0, stillRunning: 0, loggedOut: false, error: 'not logged in' } },
            '/client/stop': { body: { success: true, stopped: 1, stillRunning: 2 } }
        });
        expect(await manager.control(entry.id, 'logout')).toEqual({ ok: false, stillRunning: 0 });
        expect(await manager.control(entry.id, 'stop')).toEqual({ ok: true, stillRunning: 2 });
    });

    test('log out only counts when the client says it logged out', async () => {
        const replies = [{}, { success: true }, { success: true, loggedOut: false }, 'not json'];
        for (const body of replies) {
            const { manager, entry } = await managed({ loggedIn: true }, { '/client/logout': { body } });
            expect((await manager.control(entry.id, 'logout')).ok).toBe(false);
        }
    });

    test('alert times a date cannot hold are dropped', async () => {
        const { entry } = await managed({ loggedIn: true, alerts: [
            { type: 'died', at: 1e300 }, { type: 'died', at: -5 }, { type: 'died', at: 1.5 }, { type: 'died', at: 1700000000000 }
        ] });
        expect(entry.status.alerts.map((alert) => alert.at)).toEqual([undefined, undefined, undefined, 1700000000000]);
    });
});

describe('alert styles', () => {
    const css = require('fs').readFileSync(require('path').join(__dirname, '..', 'css', 'styles.css'), 'utf8');
    test('a flagged tile names the alert in text, not only with a red border', () => {
        expect(css).toMatch(/\.clients-alert-badge \{[^}]*position: absolute/);
        expect(css).toMatch(/\.clients-alert-badge:empty \{ display: none; \}/);
        expect(css).toMatch(/\.clients-control\.is-stop, \.clients-control\.is-logout \{/);
    });
});

describe('starting a script', () => {
    const servers = [];
    afterEach(() => servers.splice(0).forEach((server) => server.close()));

    async function managedWith(handler) {
        const seen = [];
        const server = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', (c) => chunks.push(c));
            req.on('end', () => {
                seen.push({ method: req.method, url: req.url, body: Buffer.concat(chunks).toString('utf8') });
                if (req.headers['x-agent-token'] !== TOKEN) { res.writeHead(404); return res.end(); }
                if (req.url === '/client') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"loggedIn":true}'); }
                const [status, body] = handler(req);
                res.writeHead(status, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(body));
            });
        });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        servers.push(server);
        const manager = createManager({ log });
        manager.adopt({ port: server.address().port, token: TOKEN });
        const [entry] = await manager.list();
        return { manager, id: entry.id, seen };
    }

    test('the script list is checked: class-name ids, text names, a running flag, at most 200', async () => {
        const scripts = [
            { id: 'net.runelite.client.plugins.microbot.autofisher.AutoFisherPlugin', name: '[M] Auto Fisher', running: false, extra: 'x' },
            { id: 'bad id; rm -rf', name: 'Evil' },
            { id: 'a.B', name: 7, running: 'yes' },
            ...[...Array(300)].map((_, i) => ({ id: `p.S${i}`, name: `S${i}` }))
        ];
        const { manager, id } = await managedWith(() => [200, { scripts }]);
        const list = await manager.scripts(id);
        expect(list[0]).toEqual({ id: 'net.runelite.client.plugins.microbot.autofisher.AutoFisherPlugin', name: '[M] Auto Fisher', running: false });
        expect(list.some((script) => script.id === 'bad id; rm -rf')).toBe(false);
        expect(list[1]).toEqual({ id: 'a.B', name: 'a.B' });
        expect(list.length).toBeLessThanOrEqual(200);
        expect(await manager.scripts('nope')).toBeNull();
    });

    test("a script's version comes through only when it looks like a version", async () => {
        const scripts = [
            { id: 'a.Good', name: 'Good', version: '1.0.3' },
            { id: 'a.Beta', name: 'Beta', version: '2.1.0-beta+7' },
            { id: 'a.Junk', name: 'Junk', version: '<img src=x onerror=alert(1)>' },
            { id: 'a.Long', name: 'Long', version: '1'.repeat(40) },
            { id: 'a.Num', name: 'Num', version: 3 }
        ];
        const { manager, id } = await managedWith(() => [200, { scripts }]);
        const versions = (await manager.scripts(id)).map((script) => script.version);
        expect(versions).toEqual(['1.0.3', '2.1.0-beta+7', undefined, undefined, undefined]);
    });

    test('start sends only a class-name id, and passes the client\'s reason through when it refuses', async () => {
        const { manager, id, seen } = await managedWith((req) => {
            if (req.url === '/client/scripts') {
                return [200, { scripts: [{ id: 'a.AutoFisherPlugin', name: 'Auto Fisher' }, { id: 'a.Busy', name: 'Busy' }, { id: 'a.On', name: 'On', running: true }] }];
            }
            return JSON.parse(seen[seen.length - 1].body).id === 'a.Busy'
                ? [409, { success: false, started: null, error: 'Stop Auto Fisher first' }]
                : [200, { success: true, started: 'Auto Fisher' }];
        });
        expect(await manager.startScript(id, 'a.AutoFisherPlugin')).toEqual({ ok: true, started: 'Auto Fisher' });
        expect(seen.find((r) => r.url === '/client/scripts/start')).toMatchObject({ method: 'POST', body: '{"id":"a.AutoFisherPlugin"}' });
        expect(await manager.startScript(id, 'a.Busy')).toEqual({ ok: false, error: 'Stop Auto Fisher first' });
        const before = seen.length;
        expect(await manager.startScript(id, '../x')).toEqual({ ok: false, error: 'That is not a script.' });
        expect(await manager.startScript(id, 'a'.repeat(300))).toEqual({ ok: false, error: 'That is not a script.' });
        expect(seen.length).toBe(before);
        // well formed but not listed, or already running: never sent to the client
        const starts = () => seen.filter((r) => r.url === '/client/scripts/start').length;
        const sent = starts();
        expect(await manager.startScript(id, 'a.NotInstalled')).toEqual({ ok: false, error: 'That script is not installed in this client.' });
        expect(await manager.startScript(id, 'a.On')).toEqual({ ok: false, error: 'On is already running.' });
        expect(starts()).toBe(sent);
    });
});

describe('script settings', () => {
    const servers = [];
    afterEach(() => servers.splice(0).forEach((server) => server.close()));

    async function client(handler) {
        const seen = [];
        const server = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', (c) => chunks.push(c));
            req.on('end', () => {
                seen.push({ method: req.method, url: req.url, body: Buffer.concat(chunks).toString('utf8') });
                if (req.url === '/client') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"loggedIn":true}'); }
                if (req.url === '/client/scripts') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    return res.end(JSON.stringify({ scripts: [{ id: 'a.AutoFisherPlugin', name: 'Auto Fisher' }] }));
                }
                const [status, body] = handler(req, seen[seen.length - 1]);
                res.writeHead(status, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(body));
            });
        });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        servers.push(server);
        const manager = createManager({ log });
        manager.adopt({ port: server.address().port, token: TOKEN });
        const [entry] = await manager.list();
        return { manager, id: entry.id, seen, server };
    }

    test('a settings list is cut to known types and shapes, and kept for when the client is away', async () => {
        const items = [
            { key: 'bank', name: 'Bank fish', type: 'boolean', value: true, section: 'general', secret: 'x' },
            { key: 'amount', name: 'Amount', type: 'int', value: 5.5, min: 1, max: 28 },
            { key: 'mode', name: 'Mode', type: 'enum', value: 'FAST', options: [{ value: 'FAST', label: 'Fast' }, 'junk'] },
            { key: 'bad key!', name: 'Nope', type: 'boolean' },
            { key: 'script', name: 'Evil', type: 'function' },
            { key: 'note', name: 'Note', type: 'string', value: 'y'.repeat(5000) }
        ];
        const { manager, id, server } = await client(() => [200, { name: 'Auto Fisher', sections: [{ key: 'general', name: 'General' }], items }]);
        const config = await manager.scriptConfig(id, 'a.AutoFisherPlugin');
        expect(config.cached).toBe(false);
        expect(config.items.map((item) => item.key)).toEqual(['bank', 'amount', 'mode', 'note']);
        expect(config.items[0]).toMatchObject({ key: 'bank', type: 'boolean', value: true, section: 'general' });
        expect(config.items[0].secret).toBeUndefined();
        expect(config.items[1].value).toBeUndefined();
        expect(config.items[2].options).toEqual([{ value: 'FAST', label: 'Fast' }]);
        expect(config.items[3].value).toHaveLength(1000);
        expect(await manager.scriptConfig(id, '../x')).toBeNull();
        await new Promise((resolve) => server.close(resolve));
        const later = await manager.scriptConfig(id, 'a.AutoFisherPlugin');
        expect(later.cached).toBe(true);
        expect(later.items).toHaveLength(4);
        // another client's copy is its own: nothing cached for a client that never answered
        expect(await manager.scriptConfig('999', 'a.AutoFisherPlugin')).toBeNull();
    });

    test('a start carries the draft; a bad draft never reaches the client', async () => {
        const { manager, id, seen } = await client(() => [200, { success: true, started: 'Auto Fisher' }]);
        expect(await manager.startScript(id, 'a.AutoFisherPlugin', { bank: false, amount: 5 })).toEqual({ ok: true, started: 'Auto Fisher' });
        expect(JSON.parse(seen.find((r) => r.url === '/client/scripts/start').body)).toEqual({ id: 'a.AutoFisherPlugin', config: { bank: false, amount: 5 } });
        const sent = seen.length;
        expect(await manager.startScript(id, 'a.AutoFisherPlugin', { 'bad key!': 1 })).toEqual({ ok: false, error: 'Those settings could not be read.' });
        expect(await manager.startScript(id, 'a.AutoFisherPlugin', { obj: { nested: true } })).toEqual({ ok: false, error: 'Those settings could not be read.' });
        expect(seen.length).toBe(sent);
    });

    test("apply sends only a non-empty draft for an installed script, and passes the client's refusal through", async () => {
        const { manager, id, seen } = await client((req, last) => (JSON.parse(last.body).config.amount === 99
            ? [400, { success: false, error: 'Amount: must be 28 or less' }]
            : [200, { success: true, applied: 1 }]));
        expect(await manager.applyConfig(id, 'a.AutoFisherPlugin', { amount: 3 })).toEqual({ ok: true, applied: 1 });
        expect(await manager.applyConfig(id, 'a.AutoFisherPlugin', { amount: 99 })).toEqual({ ok: false, error: 'Amount: must be 28 or less' });
        const sent = seen.filter((r) => r.url === '/client/scripts/config').length;
        expect(await manager.applyConfig(id, 'a.AutoFisherPlugin', {})).toEqual({ ok: false, error: 'There are no changes to apply.' });
        expect(await manager.applyConfig(id, 'a.Missing', { amount: 3 })).toEqual({ ok: false, error: 'That script is not installed in this client.' });
        expect(seen.filter((r) => r.url === '/client/scripts/config').length).toBe(sent);
    });
});
