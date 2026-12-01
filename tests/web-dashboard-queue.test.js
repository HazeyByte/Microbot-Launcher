const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const createWebDashboard = require('../libs/web-dashboard.js');

const log = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };

function call(port, { method = 'GET', path: url, headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
        const payload = body === undefined ? null : JSON.stringify(body);
        const all = { Host: `127.0.0.1:${port}`, ...headers };
        if (payload !== null) {
            all['Content-Type'] = 'application/json';
            all['Content-Length'] = Buffer.byteLength(payload);
        }
        const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: all }, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let json = null;
                try { json = JSON.parse(text); } catch { /* not json */ }
                resolve({ status: res.statusCode, json });
            });
        });
        req.on('error', reject);
        req.end(payload === null ? undefined : payload);
    });
}

describe('web dashboard: queue, launch and session controls', () => {
    let dir;
    let dashboard;
    let port;
    let key;
    let manager;
    let store;
    let launcher;
    const k = () => ({ 'X-Dashboard-Key': key });

    beforeEach(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'web-dashboard-queue-'));
        manager = {
            list: jest.fn(async () => []),
            queue: jest.fn(async () => ({ state: 'RUNNING' })),
            startQueue: jest.fn(async () => ({ ok: true, runId: 'r' })),
            queueControl: jest.fn(async () => ({ ok: true })),
            queueSteps: jest.fn(async () => ({ ok: true })),
            login: jest.fn(async () => ({ ok: true, outcome: 'READY' })),
            log: jest.fn(async () => ['a line']),
            quit: jest.fn(async () => ({ ok: true })),
            restart: jest.fn(async () => ({ ok: true })),
            closeAll: jest.fn(async () => [{ id: 'c1', name: 'Zezima', ok: true }])
        };
        const recipes = [];
        store = {
            listRecipes: jest.fn(() => recipes),
            saveRecipe: jest.fn((recipe) => {
                const saved = { ...recipe, id: '0b5f2a8e-1111-4222-8333-944455556666' };
                recipes.push(saved);
                return { ok: true, recipe: saved };
            }),
            deleteRecipe: jest.fn(() => true),
            listHistory: jest.fn(() => [{ runId: 'r', result: 'DONE' }])
        };
        launcher = {
            launchExact: jest.fn(async () => ({ started: true })),
            launchChoices: jest.fn(() => ({ accounts: [{ accountId: '111', name: 'Zezima', profile: 'main' }], versions: ['2.6.68'] }))
        };
        dashboard = createWebDashboard({
            clientManager: manager, log, keyFile: path.join(dir, 'web-dashboard.json'), port: 0,
            queueStore: () => store, launcher: () => launcher
        });
        ({ port } = await dashboard.start());
        key = new URLSearchParams(new URL(dashboard.url()).hash.slice(1)).get('key');
    });

    afterEach(async () => {
        await dashboard.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    test('every new route needs the key', async () => {
        for (const [method, url] of [['GET', '/api/recipes'], ['POST', '/api/recipes'], ['GET', '/api/history'], ['GET', '/api/launchchoices'],
            ['POST', '/api/launch'], ['POST', '/api/closeall'], ['GET', '/api/clients/c1/queue'], ['POST', '/api/clients/c1/quit'],
            ['POST', '/api/clients/c1/restart'], ['GET', '/api/clients/c1/log'], ['POST', '/api/clients/c1/login']]) {
            expect((await call(port, { method, path: url })).status).toBe(403);
        }
        expect(manager.quit).not.toHaveBeenCalled();
        expect(launcher.launchExact).not.toHaveBeenCalled();
    });

    test('write routes need the same origin, and only POST', async () => {
        const evil = { ...k(), Origin: 'https://evil.example' };
        for (const url of ['/api/recipes', '/api/launch', '/api/closeall', '/api/clients/c1/quit', '/api/clients/c1/restart',
            '/api/clients/c1/queue', '/api/clients/c1/queuecontrol', '/api/clients/c1/queuesteps', '/api/clients/c1/login', '/api/recipes/delete']) {
            expect((await call(port, { method: 'POST', path: url, headers: evil, body: {} })).status).toBe(403);
        }
        expect((await call(port, { method: 'GET', path: '/api/clients/c1/quit', headers: k() })).status).toBe(405);
        expect((await call(port, { method: 'GET', path: '/api/closeall', headers: k() })).status).toBe(405);
        expect(manager.quit).not.toHaveBeenCalled();
        expect(manager.closeAll).not.toHaveBeenCalled();
    });

    test('launch passes only the account and the jar', async () => {
        const res = await call(port, { method: 'POST', path: '/api/launch', headers: k(), body: { accountId: '111', version: '2.6.68', ramPreference: '64g', extraEnv: { PATH: 'x' }, hwidSpoof: true } });
        expect(res.status).toBe(200);
        expect(launcher.launchExact).toHaveBeenCalledWith({ accountId: '111', version: '2.6.68' });
        expect((await call(port, { method: 'POST', path: '/api/launch', headers: k(), body: { accountId: 5 } })).status).toBe(400);
        expect((await call(port, { path: '/api/launchchoices', headers: k() })).json.accounts[0].name).toBe('Zezima');
    });

    test('a launch problem is reported, not thrown', async () => {
        launcher.launchExact.mockResolvedValueOnce({ problem: { message: 'Sign in again in the launcher.' } });
        const res = await call(port, { method: 'POST', path: '/api/launch', headers: k(), body: { accountId: '111', version: '2.6.68' } });
        expect(res.json).toEqual({ ok: false, error: 'Sign in again in the launcher.' });
    });

    test('recipes save, list and delete; history reads', async () => {
        const saved = await call(port, { method: 'POST', path: '/api/recipes', headers: k(), body: { recipe: { name: 'Day', steps: [] } } });
        expect(saved.json.ok).toBe(true);
        expect((await call(port, { path: '/api/recipes', headers: k() })).json.recipes).toHaveLength(1);
        expect((await call(port, { method: 'POST', path: '/api/recipes/delete', headers: k(), body: { id: saved.json.recipe.id } })).json).toEqual({ ok: true });
        expect((await call(port, { path: '/api/history', headers: k() })).json.history[0].runId).toBe('r');
    });

    test('a queue starts from a body recipe or a saved one', async () => {
        await call(port, { method: 'POST', path: '/api/clients/c1/queue', headers: k(), body: { recipe: { name: 'x' } } });
        expect(manager.startQueue).toHaveBeenCalledWith('c1', { name: 'x' });
        store.saveRecipe({ name: 'saved' });
        await call(port, { method: 'POST', path: '/api/clients/c1/queue', headers: k(), body: { recipeId: '0b5f2a8e-1111-4222-8333-944455556666' } });
        expect(manager.startQueue).toHaveBeenLastCalledWith('c1', expect.objectContaining({ name: 'saved' }));
        expect((await call(port, { method: 'POST', path: '/api/clients/c1/queue', headers: k(), body: { recipeId: 'gone' } })).status).toBe(404);
    });

    test('controls, steps, login, log, quit, restart and close all pass through', async () => {
        await call(port, { method: 'POST', path: '/api/clients/c1/queuecontrol', headers: k(), body: { action: 'extend', minutes: 30 } });
        expect(manager.queueControl).toHaveBeenCalledWith('c1', 'extend', 30);
        await call(port, { method: 'POST', path: '/api/clients/c1/queuesteps', headers: k(), body: { fromIndex: 2, steps: [] } });
        expect(manager.queueSteps).toHaveBeenCalledWith('c1', 2, []);
        await call(port, { method: 'POST', path: '/api/clients/c1/login', headers: k(), body: { world: 330 } });
        expect(manager.login).toHaveBeenCalledWith('c1', 330);
        expect((await call(port, { path: '/api/clients/c1/log?lines=50', headers: k() })).json).toEqual({ lines: ['a line'] });
        expect(manager.log).toHaveBeenCalledWith('c1', 50);
        expect((await call(port, { method: 'POST', path: '/api/clients/c1/quit', headers: k() })).json).toEqual({ ok: true });
        expect((await call(port, { method: 'POST', path: '/api/clients/c1/restart', headers: k() })).json).toEqual({ ok: true });
        expect((await call(port, { method: 'POST', path: '/api/closeall', headers: k() })).json.results).toHaveLength(1);
        expect((await call(port, { path: '/api/clients/c1/queue', headers: k() })).json).toEqual({ queue: { state: 'RUNNING' } });
    });
});
