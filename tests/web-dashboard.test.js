const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const createWebDashboard = require('../libs/web-dashboard.js');

const log = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };

function call(port, { method = 'GET', path: url = '/', headers = {} } = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.end();
    });
}

describe('web dashboard', () => {
    let dir;
    let dashboard;
    let port;
    let key;
    let manager;

    beforeEach(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'web-dashboard-'));
        manager = {
            list: jest.fn(async () => [{ id: 'c1', name: 'Zezima', profile: 'Main', startedAt: 1, online: true, status: { loggedIn: true, world: 302 } }]),
            thumbnail: jest.fn(async () => 'data:image/png;base64,AAAA'),
            control: jest.fn(async (id, action) => ({ ok: id === 'c1', action }))
        };
        dashboard = createWebDashboard({ clientManager: manager, log, keyFile: path.join(dir, 'web-dashboard.json'), port: 0 });
        ({ port } = await dashboard.start());
        key = new URLSearchParams(new URL(dashboard.url()).hash.slice(1)).get('key');
    });

    afterEach(async () => {
        await dashboard.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    test('listens on 127.0.0.1 and hands out a keyed URL', () => {
        expect(dashboard.url()).toBe(`http://127.0.0.1:${port}/#key=${key}`);
        expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    });

    test('the key is kept between launcher starts', async () => {
        await dashboard.stop();
        const again = createWebDashboard({ clientManager: manager, log, keyFile: path.join(dir, 'web-dashboard.json'), port: 0 });
        await again.start();
        expect(new URLSearchParams(new URL(again.url()).hash.slice(1)).get("key")).toBe(key);
        dashboard = again;
    });

    test('the page needs a local Host header; it holds no secrets, the API needs the key', async () => {
        expect((await call(port, { path: '/', headers: { Host: `evil.example:${port}` } })).status).toBe(403);
        expect((await call(port, { path: '/' })).status).toBe(200);
        const page = await call(port, { path: `/?key=${key}`, headers: { Host: `localhost:${port}` } });
        expect(page.status).toBe(200);
        expect(page.headers['content-type']).toMatch(/text\/html/);
        expect(page.headers['content-security-policy']).toMatch(/default-src 'none'/);
        expect(page.headers['cache-control']).toBe('no-store');
        expect(page.headers['referrer-policy']).toBe('no-referrer');
        expect(page.body).not.toContain(key);
        // the launcher's own Sessions code and styles, so the page looks and behaves the same
        expect(page.body).toContain('src="/assets/client-manager.js"');
        expect(page.body).toContain('src="/assets/app.js"');
        expect(page.body).toContain('href="/assets/app.css"');
        expect(page.body).toContain('id="grid"');
    });

    test('the API takes the key only as a header, never in the URL', async () => {
        expect((await call(port, { path: '/api/clients' })).status).toBe(403);
        expect((await call(port, { path: `/api/clients?key=${key}` })).status).toBe(403);
        const list = await call(port, { path: '/api/clients', headers: { 'X-Dashboard-Key': key } });
        expect(list.status).toBe(200);
        expect(JSON.parse(list.body)).toEqual([expect.objectContaining({ id: 'c1', name: 'Zezima' })]);
        expect(manager.list).toHaveBeenLastCalledWith({ stats: false });
        await call(port, { path: '/api/clients?stats=1', headers: { 'X-Dashboard-Key': key } });
        expect(manager.list).toHaveBeenLastCalledWith({ stats: true });
    });

    test('thumbnails pass through with a bounded width', async () => {
        const res = await call(port, { path: '/api/clients/c1/thumbnail?width=99999', headers: { 'X-Dashboard-Key': key } });
        expect(JSON.parse(res.body)).toEqual({ image: 'data:image/png;base64,AAAA' });
        expect(manager.thumbnail).toHaveBeenCalledWith('c1', 1280);
    });

    test('stop and log out only by POST with the key; nothing else reaches the client', async () => {
        const auth = { 'X-Dashboard-Key': key };
        expect((await call(port, { path: '/api/clients/c1/stop', headers: auth })).status).toBe(405);
        expect((await call(port, { method: 'POST', path: '/api/clients/c1/stop' })).status).toBe(403);
        const stop = await call(port, { method: 'POST', path: '/api/clients/c1/stop', headers: auth });
        expect(JSON.parse(stop.body)).toMatchObject({ ok: true });
        await call(port, { method: 'POST', path: '/api/clients/c1/logout', headers: auth });
        expect(manager.control.mock.calls).toEqual([['c1', 'stop'], ['c1', 'logout']]);
        expect((await call(port, { method: 'POST', path: '/api/clients/c1/teleport', headers: auth })).status).toBe(404);
        expect((await call(port, { method: 'POST', path: '/api/clients/..%2F..%2Fx/stop', headers: auth })).status).toBe(404);
        expect(manager.control).toHaveBeenCalledTimes(2);
    });

    test('a POST from another origin is refused even with the key', async () => {
        const res = await call(port, { method: 'POST', path: '/api/clients/c1/stop', headers: { 'X-Dashboard-Key': key, Origin: 'https://evil.example' } });
        expect(res.status).toBe(403);
        expect(manager.control).not.toHaveBeenCalled();
    });

    test('a key of the right length in characters but not in bytes is refused, not a crash', async () => {
        const odd = '\u{1F600}'.repeat(21) + 'a';
        expect(odd.length).toBe(43);
        const res = await call(port, { path: '/api/clients', headers: { 'X-Dashboard-Key': encodeURIComponent(odd) } });
        expect(res.status).toBe(403);
        expect(log.error).not.toHaveBeenCalled();
    });

    test('a saved key that is not text is replaced', async () => {
        await dashboard.stop();
        const file = path.join(dir, 'web-dashboard.json');
        fs.writeFileSync(file, JSON.stringify({ key: [key] }));
        dashboard = createWebDashboard({ clientManager: manager, log, keyFile: file, port: 0 });
        await dashboard.start();
        const fresh = new URLSearchParams(new URL(dashboard.url()).hash.slice(1)).get('key');
        expect(fresh).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(fresh).not.toBe(key);
    });

    test('the Sessions buttons all pass through: pause, resume and the display modes too', async () => {
        const auth = { 'X-Dashboard-Key': key };
        for (const action of ['pause', 'resume', 'show', 'minimise', 'headless']) {
            await call(port, { method: 'POST', path: `/api/clients/c1/${action}`, headers: auth });
        }
        expect(manager.control.mock.calls.map(([, action]) => action)).toEqual(['pause', 'resume', 'show', 'minimise', 'headless']);
    });

    test('the page\'s own files load without the key; nothing else on disk does', async () => {
        const css = await call(port, { path: '/assets/styles.css' });
        expect(css.status).toBe(200);
        expect(css.headers['content-type']).toMatch(/text\/css/);
        expect((await call(port, { path: '/assets/client-manager.js' })).headers['content-type']).toMatch(/javascript/);
        expect((await call(port, { path: '/assets/app.js' })).headers['content-type']).toMatch(/javascript/);
        expect((await call(port, { path: '/assets/app.css' })).headers['content-type']).toMatch(/text\/css/);
        expect((await call(port, { path: '/fonts/cinzel-latin-700.woff2' })).headers['content-type']).toBe('font/woff2');
        for (const bad of ['/assets/../main.js', '/assets/main.js', '/fonts/../package.json', '/libs/web-dashboard.js', '/assets/styles.css/']) {
            expect((await call(port, { path: bad })).status).toBe(404);
        }
        expect((await call(port, { method: 'POST', path: '/assets/styles.css' })).status).toBe(405);
    });

    test('the theme needs the key', async () => {
        expect((await call(port, { path: '/api/theme' })).status).toBe(403);
        const theme = await call(port, { path: '/api/theme', headers: { 'X-Dashboard-Key': key } });
        expect(theme.status).toBe(200);
        expect(JSON.parse(theme.body)).toEqual({});
    });

    test('a busy port falls back to a free one', async () => {
        const second = createWebDashboard({ clientManager: manager, log, keyFile: path.join(dir, 'web-dashboard.json'), port });
        const started = await second.start();
        expect(started.port).not.toBe(port);
        await second.stop();
    });
});

describe('web dashboard: starting a script', () => {
    let dir;
    let dashboard;
    let port;
    let key;
    let manager;

    beforeEach(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'web-dashboard-start-'));
        manager = {
            list: jest.fn(async () => []),
            thumbnail: jest.fn(),
            control: jest.fn(),
            scripts: jest.fn(async () => [{ id: 'a.AutoFisherPlugin', name: 'Auto Fisher', running: false }]),
            startScript: jest.fn(async () => ({ ok: true, started: 'Auto Fisher' }))
        };
        dashboard = createWebDashboard({ clientManager: manager, log, keyFile: path.join(dir, 'k.json'), port: 0 });
        ({ port } = await dashboard.start());
        key = new URLSearchParams(new URL(dashboard.url()).hash.slice(1)).get('key');
    });

    afterEach(async () => {
        await dashboard.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    test('lists scripts and starts one only by POST with the key', async () => {
        const auth = { 'X-Dashboard-Key': key };
        expect((await call(port, { path: '/api/clients/c1/scripts' })).status).toBe(403);
        const list = await call(port, { path: '/api/clients/c1/scripts', headers: auth });
        expect(JSON.parse(list.body)).toEqual({ scripts: [{ id: 'a.AutoFisherPlugin', name: 'Auto Fisher', running: false }] });
        expect((await call(port, { path: '/api/clients/c1/start?script=a.AutoFisherPlugin', headers: auth })).status).toBe(405);
        expect((await call(port, { method: 'POST', path: '/api/clients/c1/start?script=a.AutoFisherPlugin' })).status).toBe(403);
        const started = await call(port, { method: 'POST', path: '/api/clients/c1/start?script=a.AutoFisherPlugin', headers: auth });
        expect(JSON.parse(started.body)).toEqual({ ok: true, started: 'Auto Fisher' });
        expect(manager.startScript).toHaveBeenCalledWith('c1', 'a.AutoFisherPlugin', undefined);
        const foreign = await call(port, { method: 'POST', path: '/api/clients/c1/start?script=a.X', headers: { ...auth, Origin: 'https://evil.example' } });
        expect(foreign.status).toBe(403);
        expect(manager.startScript).toHaveBeenCalledTimes(1);
    });
});

describe('web dashboard: script settings', () => {
    let dir;
    let dashboard;
    let port;
    let key;
    let manager;

    function post(path, body, headers = {}) {
        return new Promise((resolve, reject) => {
            const payload = typeof body === 'string' ? body : JSON.stringify(body);
            const req = http.request({ host: '127.0.0.1', port, method: 'POST', path, headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...headers } }, (res) => {
                const chunks = [];
                res.on('data', (c) => chunks.push(c));
                res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
            });
            req.on('error', reject);
            req.end(payload);
        });
    }

    beforeEach(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'web-dashboard-config-'));
        manager = {
            list: jest.fn(async () => []),
            thumbnail: jest.fn(),
            control: jest.fn(),
            scripts: jest.fn(),
            scriptConfig: jest.fn(async () => ({ name: 'Auto Fisher', sections: [], items: [{ key: 'bank', name: 'Bank fish', type: 'boolean', value: true }], cached: false })),
            startScript: jest.fn(async () => ({ ok: true, started: 'Auto Fisher' })),
            applyConfig: jest.fn(async () => ({ ok: true, applied: 1 }))
        };
        dashboard = createWebDashboard({ clientManager: manager, log, keyFile: path.join(dir, 'k.json'), port: 0 });
        ({ port } = await dashboard.start());
        key = new URLSearchParams(new URL(dashboard.url()).hash.slice(1)).get('key');
    });

    afterEach(async () => {
        await dashboard.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    test("reads a script's settings with the key", async () => {
        expect((await call(port, { path: '/api/clients/c1/config?script=a.AutoFisherPlugin' })).status).toBe(403);
        const res = await call(port, { path: '/api/clients/c1/config?script=a.AutoFisherPlugin', headers: { 'X-Dashboard-Key': key } });
        expect(JSON.parse(res.body).config.items[0]).toMatchObject({ key: 'bank', type: 'boolean' });
        expect(manager.scriptConfig).toHaveBeenCalledWith('c1', 'a.AutoFisherPlugin');
    });

    test('starts with a settings draft from the JSON body, and applies one to a running script', async () => {
        const auth = { 'X-Dashboard-Key': key };
        await post('/api/clients/c1/start?script=a.AutoFisherPlugin', { config: { bank: false, amount: 5 } }, auth);
        expect(manager.startScript).toHaveBeenCalledWith('c1', 'a.AutoFisherPlugin', { bank: false, amount: 5 });
        await post('/api/clients/c1/applyconfig?script=a.AutoFisherPlugin', { config: { bank: true } }, auth);
        expect(manager.applyConfig).toHaveBeenCalledWith('c1', 'a.AutoFisherPlugin', { bank: true });
        expect((await post('/api/clients/c1/applyconfig?script=a.X', { config: {} }, { ...auth, Origin: 'https://evil.example' })).status).toBe(403);
        expect((await post('/api/clients/c1/applyconfig?script=a.X', { config: {} })).status).toBe(403);
        expect(manager.applyConfig).toHaveBeenCalledTimes(1);
    });

    test('a body that is not JSON, or too big, is refused; only no body at all means no settings', async () => {
        const auth = { 'X-Dashboard-Key': key };
        expect((await post('/api/clients/c1/start?script=a.AutoFisherPlugin', 'not json', auth)).status).toBe(400);
        expect((await post('/api/clients/c1/start?script=a.AutoFisherPlugin', { config: { big: 'x'.repeat(70 * 1024) } }, auth)).status).toBe(400);
        expect(manager.startScript).not.toHaveBeenCalled();
        expect((await post('/api/clients/c1/start?script=a.AutoFisherPlugin', '', auth)).status).toBe(200);
        expect(manager.startScript).toHaveBeenLastCalledWith('c1', 'a.AutoFisherPlugin', undefined);
    });
});

describe('web dashboard over Tailscale', () => {
    let dir;
    let dashboard;
    let port;
    let key;
    let tailnet;

    beforeEach(async () => {
        tailnet = 'gaming-pc.tail1234.ts.net';
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'web-dashboard-ts-'));
        const manager = { list: jest.fn(async () => []), thumbnail: jest.fn(), control: jest.fn(async () => ({ ok: true })) };
        dashboard = createWebDashboard({ clientManager: manager, log, keyFile: path.join(dir, 'k.json'), port: 0, tailnetHost: () => tailnet });
        ({ port } = await dashboard.start());
        key = new URLSearchParams(new URL(dashboard.url()).hash.slice(1)).get('key');
    });

    afterEach(async () => {
        await dashboard.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    test("this PC's own tailnet name is let in, with or without the HTTPS port; nothing else is", async () => {
        expect((await call(port, { path: '/', headers: { Host: tailnet } })).status).toBe(200);
        expect((await call(port, { path: '/', headers: { Host: `${tailnet}:8443` } })).status).toBe(200);
        expect((await call(port, { path: '/', headers: { Host: 'other-pc.tail1234.ts.net' } })).status).toBe(403);
        tailnet = null;
        expect((await call(port, { path: '/', headers: { Host: 'gaming-pc.tail1234.ts.net' } })).status).toBe(403);
    });

    test('a phone on the tailnet can use the controls from its https page, still only with the key', async () => {
        const headers = { Host: tailnet, Origin: `https://${tailnet}:8443` };
        expect((await call(port, { method: 'POST', path: '/api/clients/c1/stop', headers })).status).toBe(403);
        expect((await call(port, { method: 'POST', path: '/api/clients/c1/stop', headers: { ...headers, 'X-Dashboard-Key': key } })).status).toBe(200);
        expect((await call(port, { method: 'POST', path: '/api/clients/c1/stop', headers: { ...headers, 'X-Dashboard-Key': key, Origin: 'https://evil.example' } })).status).toBe(403);
    });

    test('a new key retires every link handed out before', async () => {
        dashboard.rotateKey();
        const fresh = new URLSearchParams(new URL(dashboard.url()).hash.slice(1)).get('key');
        expect(fresh).not.toBe(key);
        expect((await call(port, { path: '/api/clients', headers: { 'X-Dashboard-Key': key } })).status).toBe(403);
        expect((await call(port, { path: '/api/clients', headers: { 'X-Dashboard-Key': fresh } })).status).toBe(200);
        expect(JSON.parse(fs.readFileSync(path.join(dir, 'k.json'), 'utf8')).key).toBe(fresh);
    });

    test('the phone QR code is shown on this PC only, and only with the key', async () => {
        const local = await call(port, { path: '/api/phone', headers: { 'X-Dashboard-Key': key } });
        expect(local.status).toBe(200);
        const body = JSON.parse(local.body);
        expect(body.url).toBe(`https://${tailnet}:8443/#key=${key}`);
        expect(body.qr).toMatch(/^data:image\/png;base64,/);
        expect((await call(port, { path: '/api/phone' })).status).toBe(403);
        expect((await call(port, { path: '/api/phone', headers: { Host: tailnet, 'X-Dashboard-Key': key } })).status).toBe(403);
        tailnet = null;
        expect((await call(port, { path: '/api/phone', headers: { 'X-Dashboard-Key': key } })).status).toBe(404);
    });

    test('the phone link uses the tailnet name over HTTPS', () => {
        expect(dashboard.phoneUrl()).toBe(`https://${tailnet}:8443/#key=${key}`);
        tailnet = null;
        expect(dashboard.phoneUrl()).toBeNull();
    });
});
