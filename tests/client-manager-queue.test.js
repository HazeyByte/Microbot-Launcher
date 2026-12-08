const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { EventEmitter } = require('events');
const createManager = require('../libs/client-manager.js');
const { encodeProfile } = require('../libs/queue-store.js');

const log = { warn: jest.fn(), error: jest.fn(), info: jest.fn() };
const ANVIL = 'net.runelite.client.plugins.microbot.anvilsmither.AnvilSmitherPlugin';
const RUN = '0b5f2a8e-1111-4222-8333-944455556666';
const REF = { accountId: '111', profile: 'Mainbot#', version: '2.6.68-combined31', ramPreference: '2g', hwidSpoof: false, proxyId: null };

/** A client that answers the queue routes; `state` drives what it says. */
function fakeClient(token, state) {
    const seen = [];
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            seen.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : undefined });
            // the official client: no /client API at all
            if (req.headers['x-agent-token'] !== token || state.noApi) { res.writeHead(404); return res.end(); }
            const send = (code, value) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
            if (req.url.startsWith('/client?') || req.url === '/client') return send(200, { mode: 'NORMAL', loggedIn: state.loggedIn !== false, queue: state.queue });
            if (req.url === '/client/scripts') return send(200, { scripts: [{ id: ANVIL, name: 'Anvil Smither', running: false }] });
            if (req.url === '/client/queue' && req.method === 'GET') return send(200, { queue: { ...state.queue, evil: '<script>', goals: [{ label: '+500 XP', current: 10, target: 500, percent: 2, live: true, extra: 1 }] }, recipe: state.recipe });
            if (req.url === '/client/queue' && req.method === 'POST') return send(200, { success: true, runId: RUN });
            if (req.url === '/client/queue/control') return send(200, { success: true, state: 'RUNNING' });
            if (req.url === '/client/queue/steps') return send(req.method === 'PUT' ? 200 : 405, { success: req.method === 'PUT' });
            if (req.url === '/client/quit') return send(state.quitStatus || 202, { success: true });
            if (req.url === '/client/login') return send(200, { success: true, outcome: 'READY', retryable: false, message: 'Logged in and ready' });
            if (req.url.startsWith('/client/log?')) return send(200, { lines: ['20:43:22 INFO QueueRunner - started', 42, 'x'.repeat(900)] });
            res.writeHead(404);
            res.end();
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, port: server.address().port })));
}

function child(pid = 4242) {
    const c = new EventEmitter();
    c.pid = pid;
    c.kill = jest.fn(() => c.emit('close', null, 'SIGTERM'));
    return c;
}

function memoryQueueStore() {
    const history = [];
    return { history, addHistory: (entry) => history.push(entry), listHistory: () => history };
}

async function started({ state, home, launcher, isAlive = () => true, queueStore = memoryQueueStore(), clock } = {}) {
    const manager = createManager({ log, homeDir: home, isAlive, now: clock || Date.now });
    const session = await manager.newSession({ profile: 'Mainbot#', name: 'Brassbot', version: REF.version, launchRef: REF });
    const fake = await fakeClient(session.env.MICROBOT_AGENT_TOKEN, state);
    session.env.MICROBOT_AGENT_PORT = String(fake.port);
    // the manager picked a port; point it at the fake instead
    const proc = child();
    manager.attachForTest(session.env, proc, fake.port);
    if (launcher) manager.setLauncher(launcher);
    manager.setQueueStore(queueStore);
    const [entry] = await manager.list();
    return { manager, fake, proc, id: entry.id, queueStore };
}

function journal(home, profile, value) {
    const file = path.join(home, '.runelite', 'microbot-queue', `${encodeProfile(profile)}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
}

describe('client manager: queue, close, restart, crash relaunch', () => {
    const servers = [];
    afterEach(() => {
        servers.splice(0).forEach((s) => s.close());
        jest.useRealTimers();
    });
    const track = (setup) => { servers.push(setup.fake.server); return setup; };

    test('the queue status is cleaned before the page sees it', async () => {
        const { manager, id } = track(await started({ state: { queue: { state: 'RUNNING', runId: RUN, label: 'Anvil Smither' } } }));
        const queue = await manager.queue(id);
        expect(queue.state).toBe('RUNNING');
        expect(queue.evil).toBeUndefined();
        expect(queue.goals[0]).toEqual({ label: '+500 XP', current: 10, target: 500, percent: 2, live: true });
    });

    test('a queue start is sanitised and its plugins must be installed', async () => {
        const { manager, fake, id } = track(await started({ state: { queue: { state: 'IDLE' } } }));
        const recipe = { name: 'Day', steps: [{ kind: 'PLUGIN', className: ANVIL, goals: [], junk: 1 }], whenFinished: { kind: 'STAY_IN' } };
        await expect(manager.startQueue(id, recipe)).resolves.toEqual({ ok: true, runId: RUN });
        const sent = fake.seen.find((r) => r.url === '/client/queue' && r.method === 'POST').body.recipe;
        expect(sent.steps[0].junk).toBeUndefined();
        const missing = await manager.startQueue(id, { ...recipe, steps: [{ kind: 'PLUGIN', className: 'a.b.NotInstalled', goals: [] }] });
        expect(missing.ok).toBe(false);
        expect(missing.error).toMatch(/not installed/);
        expect((await manager.startQueue(id, { steps: 'nope' })).ok).toBe(false);
    });

    test('step edits go to the client as a PUT, checked first', async () => {
        const { manager, fake, id } = track(await started({ state: { queue: { state: 'RUNNING', runId: RUN } } }));
        await expect(manager.queueSteps(id, 2, [{ kind: 'LOGOUT' }])).resolves.toEqual({ ok: true });
        expect(fake.seen.find((r) => r.url === '/client/queue/steps').method).toBe('PUT');
        expect((await manager.queueSteps(id, 2, [{ kind: 'REPEAT', fromStep: 5, times: 2 }])).ok).toBe(false);
        expect((await manager.queueControl(id, 'explode')).ok).toBe(false);
        expect((await manager.queueControl(id, 'extend', 999)).ok).toBe(false);
        await expect(manager.queueControl(id, 'extend', 30)).resolves.toEqual({ ok: true, state: 'RUNNING' });
    });

    test('quit asks, then ends our own child after 40 s if it logged out but did not exit', async () => {
        const setup = track(await started({ state: { queue: { state: 'IDLE' }, loggedIn: false } }));
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
        await expect(setup.manager.quit(setup.id)).resolves.toEqual({ ok: true });
        jest.advanceTimersByTime(39000);
        expect(setup.proc.kill).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1000);
        jest.useRealTimers();
        await new Promise((r) => setTimeout(r, 200));
        expect(setup.proc.kill).toHaveBeenCalled();
    });

    test('a restored client (no child handle) only gets the polite quit', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-restored-'));
        const state = { queue: { state: 'IDLE' } };
        const tokenFile = { saved: [] };
        const manager0 = createManager({ log, store: { load: () => tokenFile.saved, update: (c) => { tokenFile.saved = c(tokenFile.saved); } } });
        const session = await manager0.newSession({ profile: 'Mainbot#' });
        const fake = await fakeClient(session.env.MICROBOT_AGENT_TOKEN, state);
        servers.push(fake.server);
        manager0.attachForTest(session.env, child(5151), fake.port);
        const restored = createManager({ log, homeDir: dir, store: { load: () => tokenFile.saved, update: () => {} }, isAlive: () => true });
        const [entry] = await restored.list();
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
        const killSpy = jest.spyOn(process, 'kill').mockImplementation(() => true);
        await expect(restored.quit(entry.id)).resolves.toEqual({ ok: true });
        jest.advanceTimersByTime(60000);
        expect(killSpy).not.toHaveBeenCalledWith(5151, expect.anything());
        killSpy.mockRestore();
    });

    test('close all quits every client', async () => {
        const one = track(await started({ state: { queue: { state: 'IDLE' } } }));
        const results = await one.manager.closeAll();
        expect(results).toEqual([{ id: one.id, name: 'Brassbot', ok: true }]);
    });

    test('restart quits, waits for the exit, then launches the same references and resumes a running queue', async () => {
        const launcher = { launchExact: jest.fn(async () => ({ started: true })) };
        const setup = track(await started({ state: { queue: { state: 'RUNNING', runId: RUN } }, launcher }));
        const restarting = setup.manager.restart(setup.id);
        setTimeout(() => setup.proc.emit('close', 0, null), 50);
        await expect(restarting).resolves.toEqual({ ok: true });
        expect(launcher.launchExact).toHaveBeenCalledWith(REF, { extraEnv: { MICROBOT_QUEUE_RESUME: RUN } });
    });

    test('a crash during a queue relaunches with the run to resume', async () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-crash-'));
        journal(home, 'Mainbot#', { state: 'RUNNING', runId: RUN, profile: 'Mainbot#' });
        const launcher = { launchExact: jest.fn(async () => ({ started: true })) };
        const setup = track(await started({ state: { queue: { state: 'RUNNING', runId: RUN } }, launcher, home }));
        setup.proc.emit('close', 1, null);
        await new Promise((r) => setTimeout(r, 20));
        expect(launcher.launchExact).toHaveBeenCalledWith(REF, { extraEnv: { MICROBOT_QUEUE_RESUME: RUN } });
    });

    test('closing the window normally during a queue does not relaunch', async () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-normal-'));
        journal(home, 'Mainbot#', { state: 'RUNNING', runId: RUN, profile: 'Mainbot#' });
        const launcher = { launchExact: jest.fn(async () => ({ started: true })) };
        const setup = track(await started({ state: { queue: { state: 'RUNNING', runId: RUN } }, launcher, home }));
        setup.proc.emit('close', 0, null);
        await new Promise((r) => setTimeout(r, 20));
        expect(launcher.launchExact).not.toHaveBeenCalled();
    });

    test('no relaunch unless the journal says that run is still going', async () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-journal-'));
        journal(home, 'Mainbot#', { state: 'FAILED', runId: RUN, profile: 'Mainbot#' });
        const launcher = { launchExact: jest.fn(async () => ({ started: true })) };
        const setup = track(await started({ state: { queue: { state: 'RUNNING', runId: RUN } }, launcher, home }));
        setup.proc.emit('close', 1, null);
        await new Promise((r) => setTimeout(r, 20));
        expect(launcher.launchExact).not.toHaveBeenCalled();
    });

    test('at most 3 relaunches an hour per account, then History says why', async () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-cap-'));
        journal(home, 'Mainbot#', { state: 'RUNNING', runId: RUN, profile: 'Mainbot#' });
        const launcher = { launchExact: jest.fn(async () => ({ started: true })) };
        const queueStore = memoryQueueStore();
        let t = 1_000_000;
        const manager = createManager({ log, homeDir: home, isAlive: () => true, now: () => t });
        manager.setLauncher(launcher);
        manager.setQueueStore(queueStore);
        for (let i = 0; i < 4; i++) {
            // each relaunch is a new session of the same account
            const session = await manager.newSession({ profile: 'Mainbot#', name: 'Brassbot', version: REF.version, launchRef: REF });
            const fake = await fakeClient(session.env.MICROBOT_AGENT_TOKEN, { queue: { state: 'RUNNING', runId: RUN, recipeName: 'Day' } });
            servers.push(fake.server);
            const proc = child(5000 + i);
            manager.attachForTest(session.env, proc, fake.port);
            await manager.list();
            proc.emit('close', 1, null);
            await new Promise((r) => setTimeout(r, 20));
            t += 60_000;
        }
        expect(launcher.launchExact).toHaveBeenCalledTimes(3);
        expect(queueStore.history.some((h) => h.result === 'FAILED' && /kept crashing/.test(h.failure))).toBe(true);
    });

    test('a finished run is recorded in History once', async () => {
        const queueStore = memoryQueueStore();
        const setup = track(await started({ state: { queue: { state: 'DONE', runId: RUN, recipeName: 'Day' } }, queueStore }));
        await setup.manager.list();
        await setup.manager.list();
        expect(queueStore.history).toEqual([expect.objectContaining({ runId: RUN, result: 'DONE', recipeName: 'Day', account: 'Brassbot' })]);
    });

    test('a client that has not answered for 3 minutes is listed as stuck', async () => {
        let t = 1_000_000;
        const manager = createManager({ log, now: () => t });
        const session = await manager.newSession({ profile: 'Mainbot#', name: 'Brassbot' });
        manager.attachForTest(session.env, child(), 1); // port 1: never answers
        expect((await manager.list())[0].stuck).toBe(false);
        t += 181_000;
        expect((await manager.list())[0].stuck).toBe(true);
    });

    test('log lines and login answers are cleaned', async () => {
        const { manager, id } = track(await started({ state: { queue: { state: 'IDLE' } } }));
        const lines = await manager.log(id, 50);
        expect(lines).toHaveLength(2);
        expect(lines[1].length).toBeLessThanOrEqual(500);
        await expect(manager.login(id)).resolves.toEqual({ ok: true, outcome: 'READY', retryable: false, message: 'Logged in and ready' });
    });

    test('a profile-less account finds the client journal under "default"', async () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-default-'));
        journal(home, 'default', { state: 'RUNNING', runId: RUN, profile: 'default' });
        const launcher = { launchExact: jest.fn(async () => ({ started: true })) };
        const manager = createManager({ log, homeDir: home, isAlive: () => true });
        manager.setLauncher(launcher);
        const session = await manager.newSession({ profile: null, name: 'Brassbot', version: REF.version, launchRef: { ...REF, profile: null } });
        const fake = await fakeClient(session.env.MICROBOT_AGENT_TOKEN, { queue: { state: 'RUNNING', runId: RUN } });
        servers.push(fake.server);
        const proc = child();
        manager.attachForTest(session.env, proc, fake.port);
        await manager.list();
        proc.emit('close', 1, null);
        await new Promise((r) => setTimeout(r, 20));
        expect(launcher.launchExact).toHaveBeenCalled();
    });

    test('a relaunched client that crashes before it ever answers still counts toward the cap', async () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-boot-'));
        journal(home, 'Mainbot#', { state: 'RUNNING', runId: RUN, profile: 'Mainbot#' });
        const launcher = { launchExact: jest.fn(async () => ({ started: true })) };
        const queueStore = memoryQueueStore();
        let t = 1_000_000;
        const manager = createManager({ log, homeDir: home, isAlive: () => true, now: () => t });
        manager.setLauncher(launcher);
        manager.setQueueStore(queueStore);
        for (let i = 0; i < 4; i++) {
            // the relaunch says which run it resumes; this client never gets to answer a status
            const session = await manager.newSession({ profile: 'Mainbot#', name: 'Brassbot', version: REF.version, launchRef: REF, resumeRunId: RUN });
            const proc = child(6000 + i);
            manager.attachForTest(session.env, proc, 1);
            proc.emit('close', 1, null);
            await new Promise((r) => setTimeout(r, 20));
            t += 60_000;
        }
        expect(launcher.launchExact).toHaveBeenCalledTimes(3);
        expect(queueStore.history.some((h) => /kept crashing/.test(h.failure || ''))).toBe(true);
    });

    test('a queue just started is remembered for a crash before the next status poll', async () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-fresh-'));
        journal(home, 'Mainbot#', { state: 'RUNNING', runId: RUN, profile: 'Mainbot#' });
        const launcher = { launchExact: jest.fn(async () => ({ started: true })) };
        const setup = track(await started({ state: { queue: { state: 'IDLE' } }, launcher, home }));
        await setup.manager.startQueue(setup.id, { name: 'Day', steps: [{ kind: 'PLUGIN', className: ANVIL, goals: [] }], whenFinished: { kind: 'STAY_IN' } });
        setup.proc.emit('close', 1, null);
        await new Promise((r) => setTimeout(r, 20));
        expect(launcher.launchExact).toHaveBeenCalledWith(REF, { extraEnv: { MICROBOT_QUEUE_RESUME: RUN } });
    });

    test('quit does not kill a client that is still logged in and answering (it declined: the user is playing)', async () => {
        const setup = track(await started({ state: { queue: { state: 'IDLE' } } }));
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
        await setup.manager.quit(setup.id);
        jest.advanceTimersByTime(40000);
        jest.useRealTimers();
        await new Promise((r) => setTimeout(r, 200));
        expect(setup.proc.kill).not.toHaveBeenCalled();
    });

    test('live step edits check the plugins are installed', async () => {
        const { manager, fake, id } = track(await started({ state: { queue: { state: 'RUNNING', runId: RUN } } }));
        const result = await manager.queueSteps(id, 1, [{ kind: 'PLUGIN', className: 'a.b.NotInstalled', goals: [] }]);
        expect(result.ok).toBe(false);
        expect(fake.seen.some((r) => r.url === '/client/queue/steps')).toBe(false);
    });

    test('a restored client that disappears mid-queue is written to History as gone', async () => {
        const queueStore = memoryQueueStore();
        const tokenFile = { saved: [] };
        const first = createManager({ log, store: { load: () => tokenFile.saved, update: (c) => { tokenFile.saved = c(tokenFile.saved); } } });
        const session = await first.newSession({ profile: 'Mainbot#', name: 'Brassbot' });
        const fake = await fakeClient(session.env.MICROBOT_AGENT_TOKEN, { queue: { state: 'RUNNING', runId: RUN, recipeName: 'Day' } });
        first.attachForTest(session.env, child(7070), fake.port);
        const restored = createManager({ log, store: { load: () => tokenFile.saved, update: () => {} }, isAlive: () => false });
        restored.setQueueStore(queueStore);
        await restored.list();
        await new Promise((r) => fake.server.close(r));
        for (let i = 0; i < 4; i++) await restored.list();
        expect(queueStore.history).toEqual([expect.objectContaining({ runId: RUN, result: 'FAILED', failure: 'Client gone' })]);
    });

    test('the running recipe reaches the page cleaned, and a bad one is dropped', async () => {
        const recipe = { id: null, name: null, steps: [{ kind: 'BREAK', minMinutes: 5, maxMinutes: 9, offline: true, world: 'PROFILE', evil: 1 }], whenFinished: { kind: 'STAY_IN' } };
        const { manager, id } = track(await started({ state: { queue: { state: 'RUNNING', runId: RUN }, recipe } }));
        const queue = await manager.queue(id);
        expect(queue.recipe.steps).toEqual([{ kind: 'BREAK', minMinutes: 5, maxMinutes: 9, offline: true }]);
        const bad = track(await started({ state: { queue: { state: 'RUNNING', runId: RUN }, recipe: { steps: 'x' } } }));
        expect((await bad.manager.queue(bad.id)).recipe).toBeNull();
    });

    test('a client closed normally mid-queue is written to History as ended, not relaunched', async () => {
        const queueStore = memoryQueueStore();
        const launcher = { launchExact: jest.fn(async () => ({ started: true })) };
        const setup = track(await started({ state: { queue: { state: 'RUNNING', runId: RUN, recipeName: 'Day' } }, launcher, queueStore }));
        await setup.manager.list();
        setup.proc.emit('close', 0, null);
        await new Promise((r) => setTimeout(r, 20));
        expect(launcher.launchExact).not.toHaveBeenCalled();
        expect(queueStore.history).toEqual([expect.objectContaining({ runId: RUN, result: 'ENDED' })]);
    });

    test('a queue stopped on purpose is kept as STOPPED with its reason, in status and History', async () => {
        const queueStore = memoryQueueStore();
        const setup = track(await started({ state: { queue: { state: 'STOPPED', runId: RUN, recipeName: 'Day', failure: 'Stopped by you' } }, queueStore }));
        const [entry] = await setup.manager.list();
        expect(entry.status.queue.state).toBe('STOPPED');
        expect(queueStore.history).toEqual([expect.objectContaining({ runId: RUN, result: 'STOPPED', failure: 'Stopped by you' })]);
    });

    test('the queue status keeps its activity events, cleaned and capped', async () => {
        const events = [{ at: 5, text: 'Started "Day"', problem: false, evil: 1 }, { at: 'x', text: 'bad' }, { at: 6, text: 'y'.repeat(900), problem: true }];
        const { manager } = track(await started({ state: { queue: { state: 'RUNNING', runId: RUN, events } } }));
        const [entry] = await manager.list();
        expect(entry.status.queue.events[0]).toEqual({ at: 5, text: 'Started "Day"', problem: false });
        expect(entry.status.queue.events).toHaveLength(2);
        expect(entry.status.queue.events[1].text.length).toBeLessThanOrEqual(200);
    });

    test('the launcher notes what it did to a client: launched, close asked, crash relaunch', async () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-events-'));
        journal(home, 'Mainbot#', { state: 'RUNNING', runId: RUN, profile: 'Mainbot#' });
        const launcher = { launchExact: jest.fn(async () => ({ started: true })) };
        const setup = track(await started({ state: { queue: { state: 'RUNNING', runId: RUN } }, launcher, home }));
        const texts = async () => (await setup.manager.list())[0].events.map((e) => e.text);
        expect(await texts()).toContain('Launched by the launcher');
        await setup.manager.quit(setup.id);
        expect(await texts()).toContain('Close asked from the launcher');
    });

    test('a refused close or restart puts the client\'s reason in Activity', async () => {
        const launcher = { launchExact: jest.fn() };
        const setup = track(await started({ state: {}, launcher }));
        const answer = setup.fake.server.listeners('request')[0];
        setup.fake.server.removeAllListeners('request');
        setup.fake.server.on('request', (req, res) => {
            if (req.url !== '/client/quit') return answer(req, res);
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'Scripts are paused - resume, or close it yourself' }));
        });
        const events = async () => (await setup.manager.list())[0].events;
        expect(await setup.manager.quit(setup.id)).toEqual({ ok: false, error: 'Scripts are paused - resume, or close it yourself' });
        expect(await events()).toContainEqual(expect.objectContaining({ text: 'Close refused: Scripts are paused - resume, or close it yourself', problem: true }));
        await setup.manager.restart(setup.id);
        expect((await events()).map((e) => e.text)).toContain('Restart refused: Scripts are paused - resume, or close it yourself');
        expect(launcher.launchExact).not.toHaveBeenCalled();
    });

    test('a client with no /client API is asked every 30 s once it is past 3 minutes, and Close ends its process', async () => {
        let t = 1_000_000;
        const setup = track(await started({ state: { noApi: true }, clock: () => t }));
        const asked = () => setup.fake.seen.filter((r) => r.url === '/client').length;
        t += 4 * 60 * 1000;
        await setup.manager.list();
        const first = asked();
        t += 3000;
        await setup.manager.list();
        expect(asked()).toBe(first);
        t += 30000;
        await setup.manager.list();
        expect(asked()).toBe(first + 1);
        const [entry] = await setup.manager.list();
        expect(entry.stuck).toBe(true);
        expect(entry.events.map((e) => e.text)).toContain('No answer for 3 minutes: its start may be stuck, or this client has no Sessions support');
        // it cannot be asked, so Close ends our own process
        expect(await setup.manager.quit(setup.id)).toEqual({ ok: true });
        expect(setup.proc.kill).toHaveBeenCalled();
    });

    test('two launchers sharing the client list never add back a client the other one saw end', async () => {
        let saved = [];
        const store = { load: () => saved, update: (change) => { saved = change(saved); } };
        const queueStore = memoryQueueStore();
        // launcher A starts a client that is running a queue
        const a = createManager({ log, store });
        const session = await a.newSession({ profile: 'Mainbot#', name: 'Brassbot', version: REF.version, launchRef: REF });
        const fake = await fakeClient(session.env.MICROBOT_AGENT_TOKEN, { queue: { state: 'RUNNING', runId: RUN } });
        servers.push(fake.server);
        const proc = child();
        a.attachForTest(session.env, proc, fake.port);
        expect(saved).toHaveLength(1);
        // launcher B opens, adopts it and sees its queue running
        const b = createManager({ log, store, isAlive: () => true });
        b.setQueueStore(queueStore);
        expect(await b.list()).toMatchObject([{ online: true }]);
        // the client ends: A removes it from the list
        fake.server.close();
        proc.emit('close', 0, null);
        expect(saved).toEqual([]);
        // B saves for its own reasons and must not write it back; its next look drops it, with no FAILED run
        const own = await b.newSession({ profile: 'Alt', name: 'Other', version: REF.version, launchRef: REF });
        const otherFake = await fakeClient(own.env.MICROBOT_AGENT_TOKEN, {});
        servers.push(otherFake.server);
        b.attachForTest(own.env, child(5151), otherFake.port);
        expect(saved.map((entry) => entry.token)).toEqual([own.env.MICROBOT_AGENT_TOKEN]);
        expect((await b.list()).map((entry) => entry.name)).toEqual(['Other']);
        expect(queueStore.history).toEqual([]);
    });

    test('list calls at the same moment share one round of requests', async () => {
        const setup = track(await started({ state: {} }));
        const before = setup.fake.seen.length;
        await Promise.all([setup.manager.list(), setup.manager.list(), setup.manager.list()]);
        expect(setup.fake.seen.length - before).toBe(1);
    });

    test('the queue status carries waitingForUser, and only as a boolean', async () => {
        const { manager } = track(await started({ state: { queue: { state: 'HOLDING', runId: RUN, waitingForUser: true, holdReason: 'x stopped' } } }));
        const [entry] = await manager.list();
        expect(entry.status.queue.waitingForUser).toBe(true);
        const other = track(await started({ state: { queue: { state: 'HOLDING', runId: RUN, waitingForUser: 'yes' } } }));
        const [second] = await other.manager.list();
        expect(second.status.queue.waitingForUser).toBeUndefined();
    });
});
