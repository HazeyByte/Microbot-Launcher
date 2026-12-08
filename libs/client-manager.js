'use strict';

/**
 * Tracks the clients this launcher started so the Clients view can show what each one is doing.
 * Each client gets its own localhost port and a one-off token through the environment; the client
 * answers status and thumbnail requests there for that session only. Tokens never leave the main process.
 */
const PORT_ENV = 'MICROBOT_AGENT_PORT';
const TOKEN_ENV = 'MICROBOT_AGENT_TOKEN';
// a client that finds its port taken binds another and writes the port here
const PORT_FILE_ENV = 'MICROBOT_AGENT_PORT_FILE';
const REQUEST_TIMEOUT_MS = 2000;
// the idle timeout alone lets a client that drips bytes hold a request open forever
const REQUEST_DEADLINE_MS = 5000;
// a 1280-wide PNG is a few MB at most
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
// a status is a few KB of JSON; JSON.parse never sees more than this
const MAX_STATUS_BYTES = 256 * 1024;
// below the OS ephemeral ranges (Windows 49152+, Linux 32768+), so outgoing connections never take a port between probe and client bind
const PORT_MIN = 20000;
const PORT_MAX = 32767;
const PORT_ATTEMPTS = 50;
const UNSTARTED_TTL_MS = 5 * 60 * 1000;
const MIN_THUMBNAIL_WIDTH = 80;
const MAX_THUMBNAIL_WIDTH = 1280;
const HEARTBEAT_MS = 3000;
const RESTORED_MISSES = 3;
// a status is the client's word: lists and text are cut to these before the view sees them
const MAX_STATUS_ITEMS = 200;
const MAX_STATUS_TEXT = 200;
const MAX_PANELS = 20;
const MAX_PANEL_ROWS = 50;
const MAX_ROWS = 500;
// the client keeps its latest 20 events (deaths, bans, script errors and stops, log outs)
const MAX_ALERTS = 20;
// a Java class name: what the client's script list hands out and the only thing a start may send back
const SCRIPT_ID = /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)+$/;
const MAX_SCRIPT_ID = 200;
// starting runs on the client's Swing thread and saves the profile; a slow machine can take a while
const START_TIMEOUTS = { timeoutMs: 30000, deadlineMs: 30000 };
// a script's settings as the client describes them: checked and capped before the view sees them
const CONFIG_TYPES = new Set(['boolean', 'int', 'double', 'string', 'enum', 'unsupported']);
const CONFIG_KEY = /^[A-Za-z0-9_.-]{1,100}$/;
const MAX_CONFIG_ITEMS = 300;
const MAX_CONFIG_SECTIONS = 50;
const MAX_CONFIG_OPTIONS = 200;
const MAX_CONFIG_TEXT = 1000;
// a walk target: a preset from the client's own list, or a tile inside the game's map
const PRESET_ID = /^[A-Za-z0-9_]{1,64}$/;
const MAX_COORD = 16383;
const WALK_EVERY_MS = 2000;
const WALK_PHASES = new Set(['finding_bank', 'walking', 'paused']);
const WALK_RESULTS = new Set(['arrived', 'unreachable', 'stopped', 'replaced']);
const ALERT_TYPES = new Set(['died', 'banned', 'script_error', 'script_stopped', 'logged_out']);
// raw entries looked at per panel list, per panel's rows and over all rows, so a huge array costs bounded time
const MAX_PANEL_SCAN = 200;
const MAX_ROW_SCAN = 200;
const MAX_ROW_SCAN_TOTAL = 1000;
// a PNG's header can promise far more pixels than its bytes hold; the renderer would inflate all of them
const MAX_THUMBNAIL_BYTES = 2 * 1024 * 1024;
const MIN_THUMBNAIL_SIDE_CAP = 640;
const MAX_THUMBNAIL_PIXELS = 8000000;
const MAX_THUMBNAIL_DECODED = 16 * 1024 * 1024;
// samples per pixel for each PNG colour type
const PNG_CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
// a Windows pid is a DWORD
const MAX_PID = 4294967295;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// what newSession hands out: 32 random bytes as base64url
const TOKEN_FORMAT = /^[A-Za-z0-9_-]{43}$/;
const LOCK_STALE_MS = 10000;
// Plugin Queue and session controls
// longer than the client's own close (up to 20 s waiting out combat, 10 s for the logout)
const QUIT_KILL_MS = 40000;
// past the kill timer, so a slow close still ends in a relaunch instead of "did not close"
const RESTART_WAIT_MS = QUIT_KILL_MS + 5000;
const STUCK_MS = 3 * 60 * 1000;
const QUIET_POLL_MS = 30000;
const RELAUNCH_WINDOW_MS = 60 * 60 * 1000;
const MAX_RELAUNCHES = 3;
const QUEUE_STATES = new Set(['IDLE', 'RUNNING', 'HOLDING', 'FAILED', 'DONE', 'STOPPED']);
const QUEUE_ACTIONS = new Set(['pause', 'resume', 'skip', 'extend', 'stop']);
const STEP_KINDS_SEEN = new Set(['PLUGIN', 'LOGIN', 'LOGOUT', 'BREAK', 'HOP', 'REPEAT']);
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_LOG_LINES = 300;
const MAX_LOG_LINE = 500;
// a login waits for the game: up to 90 s on the client
const LOGIN_TIMEOUTS = { timeoutMs: 100000, deadlineMs: 100000 };
const { sanitizeRecipe, pluginsOf, journalFile } = require('./queue-store.js');
// journalFile maps a missing profile to "default", the profile such a client runs on
// a live lock is held for milliseconds; the waits add up to under a second, so a lock left by a crashed launcher
// never freezes this one's window for long (it is taken over once it is LOCK_STALE_MS old)
const LOCK_ATTEMPTS = 12;
// the only things the Clients view can ask a client to do
const CONTROLS = {
    pause: { path: '/client/pause', body: { paused: true } },
    resume: { path: '/client/pause', body: { paused: false } },
    stop: { path: '/client/stop', body: {} },
    logout: { path: '/client/logout', body: {}, timeoutMs: 15000, deadlineMs: 20000, needsLoggedOut: true },
    stopwalk: { path: '/client/walk/stop', body: {} },
    show: { path: '/client/mode', body: { mode: 'normal', focus: true } },
    minimise: { path: '/client/mode', body: { mode: 'minimised' } },
    headless: { path: '/client/mode', body: { mode: 'headless' } }
};

module.exports = function ({
    ipcMain,
    log,
    http = require('http'),
    fs = require('fs'),
    os = require('os'),
    path = require('path'),
    net = require('net'),
    crypto = require('crypto'),
    now = Date.now,
    // { load(): [...], update(change) } for the running clients, so a restarted launcher finds them again (see fileStore).
    // The records hold each client's token, so the store must encrypt them at rest.
    store = null,
    // a client's user picked "Open the Clients view"
    onOpenRequest = () => {},
    // the set of running clients, or one of their names, changed: [{ id, name }]
    onClientsChanged = () => {},
    // where the client keeps its queue journal (~/.runelite/microbot-queue)
    homeDir = null,
    // the list as the launcher window may see it (privacy mode hides the names)
    present = (list) => list,
    // whether a process still runs; a remembered client is only forgotten once its process is gone
    isAlive = (pid) => {
        try {
            process.kill(pid, 0);
            return true;
        } catch (error) {
            return error.code === 'EPERM';
        }
    }
}) {
    const clients = new Map();
    // tokens of the clients this launcher saw end, so a save drops them but keeps other launchers' clients
    const ended = new Set();
    let nextId = 1;
    let lastNames = '';
    let retry = null;
    // set once the launcher's start functions exist (main.js): Restart, crash relaunch and the web page's Launch
    let launcher = null;
    let queueStore = null;
    // account id -> times of crash relaunches, for the 3-an-hour cap
    const relaunches = new Map();
    // queue runs already written to History
    const recorded = new Set();

    function portIsFree(port) {
        return new Promise((resolve) => {
            const probe = net.createServer();
            probe.on('error', () => resolve(false));
            probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
        });
    }

    // another program can still take the port before the client binds it: a current client then binds another and
    // reports it through its port file (followPortFile); a client from before that change is listed as offline
    async function freePort() {
        const reserved = new Set([...clients.values()].map((client) => client.port));
        for (let attempt = 0; attempt < PORT_ATTEMPTS; attempt++) {
            const port = PORT_MIN + Math.floor(Math.random() * (PORT_MAX - PORT_MIN + 1));
            if (!reserved.has(port) && (await portIsFree(port))) return port;
        }
        throw new Error('No free port for the client');
    }

    function add(entry) {
        const id = String(nextId++);
        clients.set(id, { id, createdAt: now(), ...entry });
        return id;
    }

    /** What the launcher did to a client, for its Activity on the web page (the last 15). */
    function noteEvent(client, text, problem = false) {
        if (!client) return;
        client.events = [...(client.events || []), { at: now(), text, problem }].slice(-15);
    }

    // read-merge-write: another launcher may share the file, so only this launcher's clients are added or removed
    function persist() {
        if (!store) return;
        const record = ({ port, token, name, profile, startedAt, pid, portFile, lastMode, launchRef }) => ({ port, token, name, profile, startedAt, pid, portFile, lastMode, launchRef: launchRef || null });
        const attached = [...clients.values()].filter((client) => client.attached);
        // clients this launcher started are written back; restored ones (maybe another launcher's) are only updated
        // in place, so a client the other launcher saw end and removed is never added back
        const mine = attached.filter((client) => !client.restored).map(record);
        const restored = new Map(attached.filter((client) => client.restored).map((client) => [client.token, record(client)]));
        const own = new Set(mine.map((entry) => entry.token));
        try {
            store.update((saved) =>
                (Array.isArray(saved) ? saved : [])
                    .filter((entry) => validRecord(entry) && !own.has(entry.token) && !ended.has(entry.token))
                    .map((entry) => restored.get(entry.token) || entry)
                    .concat(mine)
            );
        } catch (error) {
            log.warn(`Could not save the list of running clients: ${error?.message || error}`);
            // the holder may have died: try again once its lock has gone stale, with whatever the clients are by then
            if (error?.code === 'ELOCKED' && !retry) {
                retry = setTimeout(() => {
                    retry = null;
                    persist();
                }, LOCK_STALE_MS);
                if (retry.unref) retry.unref();
            }
        }
    }

    // the tokens in the shared list right now; null when it can't be read, so nothing is dropped on a guess
    function savedTokens() {
        try {
            const saved = store ? store.load() : null;
            return Array.isArray(saved) ? new Set(saved.filter(validRecord).map((entry) => entry.token)) : null;
        } catch {
            return null;
        }
    }

    // clients a previous run of the launcher started. There is no process handle for these, so one that stops
    // answering is listed offline and dropped after a few check-ins only once its process is gone (or unknown).
    function restore() {
        let saved = [];
        try {
            saved = (store && store.load()) || [];
        } catch (error) {
            log.warn(`Could not read the list of running clients: ${error?.message || error}`);
        }
        if (!Array.isArray(saved)) saved = [];
        const valid = saved.filter(validRecord);
        valid.forEach(({ port, token, name, profile, startedAt, pid, portFile, lastMode, launchRef }) =>
                add({ port, token, name: name || null, profile: profile || null, startedAt, pid, portFile: typeof portFile === 'string' ? portFile : null, attached: true, restored: true, misses: 0, lastRequest: now(), lastMode: typeof lastMode === 'string' ? lastMode : null, launchRef: cleanLaunchRef(launchRef) })
            );
        if (valid.length !== saved.length) persist();
    }

    /** Reserves a port and token for a client about to be launched. The entry shows once attach() sees the process. */
    async function newSession({ profile, name, version, launchRef, resumeRunId } = {}) {
        const port = await freePort();
        const token = crypto.randomBytes(32).toString('base64url');
        const portFile = path.join(os.tmpdir(), `microbot-agent-${crypto.randomBytes(8).toString('hex')}.port`);
        // a crash relaunch knows its run before the client answers: a crash at boot still counts toward the cap
        const resuming = runId(resumeRunId);
        const id = add({ port, token, portFile, profile: profile || null, name: name || null, version: typeof version === 'string' ? version.slice(0, 100) : null, attached: false, launchRef: cleanLaunchRef(launchRef), lastQueue: resuming ? { state: 'RUNNING', runId: resuming } : null });
        noteEvent(clients.get(id), resuming ? 'Relaunched after a crash; the queue carries on' : 'Launched by the launcher');
        return { env: { [PORT_ENV]: String(port), [TOKEN_ENV]: token, [PORT_FILE_ENV]: portFile } };
    }

    /** Links the spawned process to its session and forgets the client when the process ends. */
    function attach(env, child) {
        const port = Number(env && env[PORT_ENV]);
        const client = [...clients.values()].find((entry) => entry.port === port);
        if (!client || !child) return;
        client.attached = true;
        client.pid = child.pid;
        client.child = child;
        client.startedAt = now();
        const forget = () => {
            if (client.portFile) fs.rmSync(client.portFile, { force: true });
            clients.delete(client.id);
            ended.add(client.token);
            persist();
        };
        child.on('close', (code, signal) => {
            forget();
            onExit(client, code, signal).catch((error) => log.warn(`Crash relaunch check failed: ${error?.message || error}`));
        });
        child.on('error', forget);
        persist();
    }

    /** Test hook: attach a fake process to the session with this token, then point it at a test server's port. */
    function attachForTest(env, child, port) {
        const client = [...clients.values()].find((entry) => entry.token === (env && env[TOKEN_ENV]));
        if (!client) return;
        attach({ ...env, [PORT_ENV]: String(client.port) }, child);
        client.port = Number(port);
        client.portFile = null;
        persist();
    }

    function readJournal(profile) {
        try {
            return JSON.parse(fs.readFileSync(journalFile(homeDir || os.homedir(), profile), 'utf8'));
        } catch {
            return null;
        }
    }

    function recordRun(client, queue, result, failure) {
        if (!queueStore || !queue || !queue.runId || recorded.has(queue.runId)) return;
        recorded.add(queue.runId);
        try {
            queueStore.addHistory({ runId: queue.runId, account: client.displayName || client.name || client.profile || 'Client', recipeName: queue.recipeName, result, failure });
        } catch (error) {
            log.warn(`Could not save queue history: ${error?.message || error}`);
        }
    }

    /**
     * A client of ours ended. Relaunch it only when it crashed (not a clean exit, not closed on purpose) in the
     * middle of a queue run that its own journal still calls running, and at most 3 times an hour per account.
     */
    async function onExit(client, code, signal) {
        const live = client.lastQueue && (client.lastQueue.state === 'RUNNING' || client.lastQueue.state === 'HOLDING');
        if (client.closing || (code === 0 && !signal)) {
            // closed on purpose mid-queue: History says so (a Restart carries the run on, so it isn't ended)
            if (live && !client.restarting) recordRun(client, client.lastQueue, 'ENDED', client.closing ? 'Closed from the launcher' : 'The client was closed');
            return;
        }
        const queue = client.lastQueue;
        if (!queue || !(queue.state === 'RUNNING' || queue.state === 'HOLDING') || !queue.runId) return;
        if (!client.launchRef || !launcher) return;
        const saved = readJournal(client.profile);
        if (!saved || saved.state !== 'RUNNING' || saved.runId !== queue.runId) return;
        const key = client.launchRef.accountId;
        const recent = (relaunches.get(key) || []).filter((at) => now() - at < RELAUNCH_WINDOW_MS);
        if (recent.length >= MAX_RELAUNCHES) {
            relaunches.set(key, recent);
            log.warn(`${client.name || 'A client'} crashed again during its queue; stopped relaunching it`);
            recordRun(client, queue, 'FAILED', 'Stopped relaunching: the client kept crashing (3 times in an hour)');
            return;
        }
        recent.push(now());
        relaunches.set(key, recent);
        log.warn(`${client.name || 'A client'} crashed during its queue: relaunching it to carry on`);
        const result = await launcher.launchExact(client.launchRef, { extraEnv: { MICROBOT_QUEUE_RESUME: queue.runId } });
        if (result && result.problem) {
            recordRun(client, queue, 'FAILED', `Could not relaunch after a crash: ${result.problem.message || 'launch failed'}`);
        }
    }

    /** Adds a client that is already running. Used in development to point the view at test clients. */
    function adopt({ port, token, name }) {
        return add({ port: Number(port), token, profile: null, name: name || null, attached: true, startedAt: now() });
    }

    // read once: a client that writes no file (one from before the port file) keeps the port it was given
    function followPortFile(client) {
        if (!client.portFile) return;
        let port;
        try {
            port = Number(fs.readFileSync(client.portFile, 'utf8').trim());
        } catch {
            return; // not written yet
        }
        fs.rmSync(client.portFile, { force: true });
        client.portFile = null;
        if (Number.isInteger(port) && port >= 1024 && port <= 65535) client.port = port;
        persist();
    }

    function request(client, path, body, maxBytes = MAX_RESPONSE_BYTES, { timeoutMs = REQUEST_TIMEOUT_MS, deadlineMs = REQUEST_DEADLINE_MS, method = null } = {}) {
        followPortFile(client);
        return new Promise((resolve) => {
            let done = false;
            const finish = (result) => {
                if (done) return;
                done = true;
                clearTimeout(deadline);
                if (result === null) req.destroy();
                resolve(result);
            };
            const payload = body === undefined ? null : JSON.stringify(body);
            const headers = { 'X-Agent-Token': client.token };
            if (payload !== null) {
                headers['Content-Type'] = 'application/json';
                headers['Content-Length'] = Buffer.byteLength(payload);
            }
            const req = http.request(
                // agent: false, so no connection is kept open to a client that may be gone the next time
                { host: '127.0.0.1', port: client.port, path, method: method || (payload === null ? 'GET' : 'POST'), headers, timeout: timeoutMs, agent: false },
                (res) => {
                    // registered first: a response that errors or aborts while we refuse it must not throw uncaught
                    res.on('error', () => finish(null));
                    res.on('aborted', () => finish(null));
                    res.on('close', () => finish(null));
                    if (Number(res.headers['content-length']) > maxBytes) return finish(null);
                    const chunks = [];
                    let size = 0;
                    res.on('data', (chunk) => {
                        size += chunk.length;
                        if (size > maxBytes) return finish(null);
                        chunks.push(chunk);
                    });
                    res.on('end', () => finish({ status: res.statusCode, body: Buffer.concat(chunks) }));
                }
            );
            const deadline = setTimeout(() => finish(null), deadlineMs);
            req.on('timeout', () => finish(null));
            req.on('error', () => finish(null));
            req.end(payload === null ? undefined : payload);
        });
    }

    function dropUnstarted() {
        for (const client of clients.values()) {
            if (!client.attached && now() - client.createdAt > UNSTARTED_TTL_MS) clients.delete(client.id);
        }
    }

    // the heartbeat, the Sessions view and the web page all ask for the list: callers at the same moment share one round
    const listing = new Map();
    function list({ stats = false } = {}) {
        const key = Boolean(stats);
        if (!listing.has(key)) listing.set(key, listNow({ stats: key }).finally(() => listing.delete(key)));
        return listing.get(key);
    }

    /** One entry per running client. A client that does not answer is listed as offline, not dropped: it may still be starting. */
    async function listNow({ stats = false } = {}) {
        dropUnstarted();
        const running = [...clients.values()].filter((client) => client.attached);
        const settled = await Promise.allSettled(
            running.map(async (client) => {
                const entry = { id: client.id, name: client.name, profile: client.profile, startedAt: client.startedAt, version: client.version || null, answered: Boolean(client.answered || client.restored), online: false, status: null, stuck: false };
                // one that has never answered after minutes most likely runs a jar without Sessions support (the official
                // client): ask it now and then, not on every round
                const quiet = !client.answered && !client.restored && Boolean(client.startedAt) && now() - client.startedAt > STUCK_MS
                    && now() - (client.lastAsked || 0) < QUIET_POLL_MS;
                if (!quiet) client.lastAsked = now();
                // stats (what the script panels say, XP) cost the client a little work, so only when the view shows them
                const response = quiet ? null : await request(client, stats ? '/client?stats=1' : '/client', undefined, MAX_STATUS_BYTES);
                if (client.restored) client.misses = response && response.status === 200 ? 0 : client.misses + 1;
                // a client that never answers was most likely started with a jar that has no Sessions support
                if (response && response.status === 200) client.answered = true;
                entry.answered = Boolean(client.answered || client.restored);
                // started, but no word from it for minutes: worth a look (a wrong jar, a login screen it can't pass)
                entry.stuck = !client.answered && !client.restored && Boolean(client.startedAt) && now() - client.startedAt > STUCK_MS;
                if (entry.stuck && !client.notedStuck) {
                    client.notedStuck = true;
                    noteEvent(client, 'No answer for 3 minutes: its start may be stuck, or this client has no Sessions support', true);
                }
                entry.events = client.events ? client.events.slice() : [];
                if (response && response.status === 200) {
                    try {
                        entry.status = cleanStatus(JSON.parse(response.body.toString('utf8')));
                        if (!entry.status) throw new Error('not an object');
                        entry.online = true;
                        const mode = entry.status.mode || null;
                        if (mode !== client.lastMode) {
                            client.lastMode = mode;
                            persist(); // so a launcher reopened and closed at once still knows which clients are hidden
                        }
                        noteOpenRequest(client, entry.status);
                        if (entry.status.player && entry.status.player.name) client.displayName = entry.status.player.name;
                        client.lastQueue = entry.status.queue || null;
                        const queue = client.lastQueue;
                        if (queue && (queue.state === 'DONE' || queue.state === 'FAILED' || queue.state === 'STOPPED')) recordRun(client, queue, queue.state, queue.failure);
                    } catch (error) {
                        entry.status = null;
                        log.warn(`Client ${client.id} sent a status the launcher could not read: ${error.message}`);
                    }
                }
                return entry;
            })
        );
        // one client that fails (a bad port, an unreadable port file) is listed offline instead of hiding the rest
        const entries = settled.map((result, index) => {
            if (result.status === 'fulfilled') return result.value;
            const client = running[index];
            if (client.restored) client.misses += 1;
            log.warn(`Could not ask client ${client.id} for its status: ${result.reason?.message || result.reason}`);
            return { id: client.id, name: client.name, profile: client.profile, startedAt: client.startedAt, version: client.version || null, answered: Boolean(client.answered || client.restored), online: false, status: null, stuck: false };
        });
        // a restored client that stopped answering and is no longer in the shared list was closed out by the launcher
        // that started it: gone now, and that launcher writes its History
        const missing = running.some((client) => client.restored && client.misses > 0) ? savedTokens() : null;
        const closedElsewhere = (client) => Boolean(missing) && client.restored && client.misses > 0 && !missing.has(client.token);
        // a hidden client can be slow to answer for a while (startup, sleep, a busy machine): keep it while it runs
        const gone = running.filter((client) => closedElsewhere(client) || (client.restored && client.misses >= RESTORED_MISSES
            && !(Number.isInteger(client.pid) && isAlive(client.pid))));
        if (gone.length) {
            gone.forEach((client) => {
                const queueThen = client.lastQueue;
                if (!closedElsewhere(client) && queueThen && (queueThen.state === 'RUNNING' || queueThen.state === 'HOLDING')) recordRun(client, queueThen, 'FAILED', 'Client gone');
                clients.delete(client.id);
                ended.add(client.token);
            });
            persist();
        }
        const names = entries.filter((entry) => clients.has(entry.id)).map((entry) => ({
            id: entry.id,
            name: (entry.status && entry.status.player && entry.status.player.name) || entry.name || entry.profile || 'Client'
        }));
        const signature = JSON.stringify(names);
        if (signature !== lastNames) {
            lastNames = signature;
            onClientsChanged(names);
        }
        return entries.filter((entry) => clients.has(entry.id));
    }

    // a request made before this launcher knew the client (or one already acted on) does not count
    function noteOpenRequest(client, status) {
        const requested = Number(status.managerRequest) || 0;
        if (requested > (client.lastRequest || client.startedAt || 0)) {
            client.lastRequest = requested;
            onOpenRequest(client.id);
        }
    }

    /** A PNG data URL of the client's game, or null when the client does not answer. */
    async function thumbnail(id, width) {
        const client = clients.get(String(id));
        if (!client || !client.attached) return null;
        const clamped = Math.min(MAX_THUMBNAIL_WIDTH, Math.max(MIN_THUMBNAIL_WIDTH, Math.round(Number(width)) || 320));
        const response = await request(client, `/screenshot?width=${clamped}`, undefined, MAX_THUMBNAIL_BYTES);
        if (!response || response.status !== 200 || !smallPng(response.body, clamped)) return null;
        return `data:image/png;base64,${response.body.toString('base64')}`;
    }

    /** Runs one of the named controls on a client. Anything not in CONTROLS is refused. */
    async function control(id, action) {
        const client = clients.get(String(id));
        const target = Object.prototype.hasOwnProperty.call(CONTROLS, action) ? CONTROLS[action] : null;
        if (!client || !client.attached || !target) return { ok: false };
        const response = await request(client, target.path, target.body, MAX_STATUS_BYTES, target);
        if (!response || response.status !== 200) return { ok: false };
        let reply = null;
        try {
            reply = JSON.parse(response.body.toString('utf8'));
        } catch {
            // pause and the display modes may answer with no body: a 200 is enough
        }
        // log out has to say it worked; the older controls may answer a 200 with no body
        const ok = target.needsLoggedOut
            ? isObject(reply) && reply.success === true && reply.loggedOut === true
            : !(isObject(reply) && reply.success === false);
        const result = { ok };
        if (isObject(reply) && number(reply.stillRunning) !== undefined) result.stillRunning = reply.stillRunning;
        return result;
    }

    const isScriptId = (value) => typeof value === 'string' && value.length <= MAX_SCRIPT_ID && SCRIPT_ID.test(value);

    /** The Microbot scripts installed in a client, checked and capped; null when the client does not answer. */
    async function scripts(id) {
        const client = clients.get(String(id));
        if (!client || !client.attached) return null;
        const response = await request(client, '/client/scripts', undefined, MAX_STATUS_BYTES);
        if (!response || response.status !== 200) return null;
        let reply;
        try {
            reply = JSON.parse(response.body.toString('utf8'));
        } catch {
            return null;
        }
        if (!isObject(reply) || !Array.isArray(reply.scripts)) return null;
        return pick(reply.scripts, MAX_STATUS_ITEMS, MAX_STATUS_ITEMS, (script) => isObject(script) && isScriptId(script.id) && {
            id: script.id,
            name: text(script.name) || script.id,
            running: flag(script.running),
            // the plugin's own version, when the client sends one
            version: typeof script.version === 'string' && /^[\w.+-]{1,32}$/.test(script.version) ? script.version : undefined
        });
    }

    /** The places a client offers to walk to: its own list, ids checked; null when it does not answer. */
    async function walkPresets(id) {
        const client = clients.get(String(id));
        if (!client || !client.attached) return null;
        const response = await request(client, '/client/walk/presets', undefined, MAX_STATUS_BYTES);
        if (!response || response.status !== 200) return null;
        let reply;
        try {
            reply = JSON.parse(response.body.toString('utf8'));
        } catch {
            return null;
        }
        if (!isObject(reply) || !Array.isArray(reply.presets)) return null;
        return pick(reply.presets, MAX_STATUS_ITEMS, MAX_STATUS_ITEMS, (preset) => isObject(preset) && typeof preset.id === 'string' && PRESET_ID.test(preset.id) && {
            id: preset.id,
            name: text(preset.name) || preset.id,
            members: flag(preset.members)
        });
    }

    /** Sends a client walking to a preset from its own list or to a tile; one walk per client every two seconds. */
    async function walk(id, target) {
        const client = clients.get(String(id));
        if (!client || !client.attached) return { ok: false, error: 'That client is not running.' };
        if (!isObject(target)) return { ok: false, error: 'That is not a place in the game.' };
        const keys = Object.keys(target).sort().join(',');
        let body;
        if (keys === 'preset') {
            const presets = await walkPresets(id);
            if (!presets) return { ok: false, error: 'That client did not answer.' };
            if (!presets.some((preset) => preset.id === target.preset)) return { ok: false, error: "That place is not on this client's list." };
            body = { preset: target.preset };
        } else if (keys === 'plane,x,y' && tile(target)) {
            body = tile(target);
        } else {
            return { ok: false, error: 'That is not a place in the game.' };
        }
        if (client.lastWalk && now() - client.lastWalk < WALK_EVERY_MS) return { ok: false, error: 'One walk at a time: try again in a moment.' };
        client.lastWalk = now();
        const response = await request(client, '/client/walk', body, MAX_STATUS_BYTES);
        if (!response) return { ok: false, error: 'That client did not answer.' };
        let reply = null;
        try {
            reply = JSON.parse(response.body.toString('utf8'));
        } catch {
            // an unreadable answer is a walk that did not start
        }
        if ((response.status === 200 || response.status === 202) && !(isObject(reply) && reply.success === false)) return { ok: true };
        return { ok: false, error: (isObject(reply) && text(reply.error)) || 'The walk did not start.' };
    }

    // the last settings list each script reported, so a player can browse and draft while its client is away
    const configCache = new Map();

    /** A script's settings, fresh from the client, or the last copy (marked cached) when the client can't be asked. */
    async function scriptConfig(id, scriptId) {
        if (!isScriptId(scriptId)) return null;
        const client = clients.get(String(id));
        const response = client && client.attached
            ? await request(client, `/client/scripts/config?id=${encodeURIComponent(scriptId)}`, undefined, MAX_STATUS_BYTES)
            : null;
        if (response && response.status === 200) {
            let cleaned = null;
            try {
                cleaned = cleanConfig(JSON.parse(response.body.toString('utf8')));
            } catch {
                cleaned = null;
            }
            if (cleaned) {
                // per client: two clients on different profiles have different values for the same script
                configCache.set(`${id}|${scriptId}`, cleaned);
                return { ...cleaned, cached: false };
            }
        }
        const saved = configCache.get(`${id}|${scriptId}`);
        return saved ? { ...saved, cached: true } : null;
    }

    /** Applies a draft to a running script's settings without starting anything. */
    async function applyConfig(id, scriptId, config) {
        if (!isScriptId(scriptId)) return { ok: false, error: 'That is not a script.' };
        const draft = cleanDraft(config);
        if (!draft || !Object.keys(draft).length) return { ok: false, error: 'There are no changes to apply.' };
        const client = clients.get(String(id));
        if (!client || !client.attached) return { ok: false, error: 'That client is not running.' };
        const installed = await scripts(id);
        if (!installed) return { ok: false, error: 'That client did not answer.' };
        if (!installed.some((script) => script.id === scriptId)) return { ok: false, error: 'That script is not installed in this client.' };
        const response = await request(client, '/client/scripts/config', { id: scriptId, config: draft }, MAX_STATUS_BYTES, START_TIMEOUTS);
        if (!response) return { ok: false, unknown: true, error: 'No answer yet. The settings may still be saving; check again in a moment.' };
        let reply = null;
        try {
            reply = JSON.parse(response.body.toString('utf8'));
        } catch {
            // an unreadable answer is a failed save
        }
        if (response.status === 200 && isObject(reply) && reply.success === true) return { ok: true, applied: number(reply.applied) };
        return { ok: false, error: (isObject(reply) && text(reply.error)) || 'The settings were not saved.' };
    }

    /** Starts one installed script by class name; the client refuses when logged out or another script runs, and says why. */
    async function startScript(id, scriptId, config) {
        if (!isScriptId(scriptId)) return { ok: false, error: 'That is not a script.' };
        // settings to apply first, all or nothing; the client checks each against the script's own list
        const draft = config === undefined || config === null ? null : cleanDraft(config);
        if (config !== undefined && config !== null && !draft) return { ok: false, error: 'Those settings could not be read.' };
        const client = clients.get(String(id));
        if (!client || !client.attached) return { ok: false, error: 'That client is not running.' };
        // only a script the client lists as installed, and not already running, is ever sent to it
        const installed = await scripts(id);
        if (!installed) return { ok: false, error: 'That client did not answer.' };
        const chosen = installed.find((script) => script.id === scriptId);
        if (!chosen) return { ok: false, error: 'That script is not installed in this client.' };
        if (chosen.running) return { ok: false, error: `${chosen.name} is already running.` };
        const body = draft && Object.keys(draft).length ? { id: scriptId, config: draft } : { id: scriptId };
        const response = await request(client, '/client/scripts/start', body, MAX_STATUS_BYTES, START_TIMEOUTS);
        // no answer is not a no: the client may still be starting it on its own thread
        if (!response) return { ok: false, unknown: true, error: `No answer yet. ${chosen.name} may still be starting; check the client in a moment.` };
        let reply = null;
        try {
            reply = JSON.parse(response.body.toString('utf8'));
        } catch {
            // an unreadable answer is a failed start
        }
        if (response.status === 200 && isObject(reply) && reply.success === true) return { ok: true, started: text(reply.started) || scriptId };
        return { ok: false, error: (isObject(reply) && text(reply.error)) || 'The script did not start.' };
    }

    const parse = (response) => {
        try {
            return JSON.parse(response.body.toString('utf8'));
        } catch {
            return null;
        }
    };
    const running = (id) => {
        const client = clients.get(String(id));
        return client && client.attached ? client : null;
    };
    const NOT_RUNNING = { ok: false, error: 'That client is not running.' };
    const NO_ANSWER = { ok: false, error: 'That client did not answer.' };
    const NO_SESSIONS = { ok: false, error: 'That client has never answered the launcher, so it may have no Sessions support. Close its window instead.' };

    /** The client's queue as the page shows it, cleaned; null when it does not answer. */
    async function queue(id) {
        const client = running(id);
        if (!client) return null;
        const response = await request(client, '/client/queue', undefined, MAX_STATUS_BYTES);
        if (!response || response.status !== 200) return null;
        const reply = parse(response);
        if (!isObject(reply)) return null;
        const status = cleanQueueStatus(reply.queue);
        if (!status) return null;
        // the running steps for the page, rebuilt like a recipe from the page; Java leaves a missing name out or null
        const raw = isObject(reply.recipe) ? { ...reply.recipe, name: reply.recipe.name == null ? undefined : reply.recipe.name } : null;
        status.recipe = raw ? sanitizeRecipe(raw).recipe || null : null;
        return status;
    }

    /** Starts a recipe on a client: rebuilt from known fields only, and every plugin it names must be installed. */
    async function startQueue(id, raw) {
        const cleaned = sanitizeRecipe(raw);
        if (cleaned.error) return { ok: false, error: cleaned.error };
        const client = running(id);
        if (!client) return NOT_RUNNING;
        const installed = await scripts(id);
        if (!installed) return NO_ANSWER;
        const missing = pluginsOf(cleaned.recipe).find((className) => !installed.some((script) => script.id === className));
        if (missing) return { ok: false, error: `${missing.slice(missing.lastIndexOf('.') + 1)} is not installed in this client.` };
        const recipe = { ...cleaned.recipe };
        delete recipe.id;
        const response = await request(client, '/client/queue', { recipe }, MAX_STATUS_BYTES, START_TIMEOUTS);
        if (!response) return NO_ANSWER;
        const reply = parse(response);
        if (response.status === 200 && isObject(reply) && typeof reply.runId === 'string' && RUN_ID.test(reply.runId)) {
            // remembered now: a crash or Restart before the next status poll still carries this run on
            client.lastQueue = { state: 'RUNNING', runId: reply.runId, recipeName: recipe.name };
            return { ok: true, runId: reply.runId };
        }
        const result = { ok: false, error: (isObject(reply) && text(reply.error)) || 'The queue did not start.' };
        if (isObject(reply) && Array.isArray(reply.problems)) result.problems = reply.problems.slice(0, 50).map(text).filter(Boolean);
        return result;
    }

    async function queueControl(id, action, minutes) {
        if (!QUEUE_ACTIONS.has(action)) return { ok: false, error: 'That is not a queue control.' };
        if (minutes !== undefined && minutes !== null && !(Number.isInteger(minutes) && minutes >= 1 && minutes <= 240)) return { ok: false, error: 'Minutes must be 1 to 240.' };
        const client = running(id);
        if (!client) return NOT_RUNNING;
        const body = minutes ? { action, minutes } : { action };
        const response = await request(client, '/client/queue/control', body, MAX_STATUS_BYTES);
        if (!response) return NO_ANSWER;
        const reply = parse(response);
        if (response.status === 200) return { ok: true, state: isObject(reply) && QUEUE_STATES.has(reply.state) ? reply.state : undefined };
        return { ok: false, error: (isObject(reply) && text(reply.error)) || 'The queue did not take that.' };
    }

    /** Replaces the steps after the current one; checked here as part of a whole queue so a Repeat can't point forward. */
    async function queueSteps(id, fromIndex, steps) {
        if (!Number.isInteger(fromIndex) || fromIndex < 1 || fromIndex > 50 || !Array.isArray(steps)) return { ok: false, error: 'Those steps could not be read.' };
        const placeholders = Array.from({ length: fromIndex }, () => ({ kind: 'LOGIN', world: 'PROFILE' }));
        const cleaned = sanitizeRecipe({ steps: placeholders.concat(steps), whenFinished: { kind: 'STAY_IN' } });
        if (cleaned.error) return { ok: false, error: cleaned.error };
        const client = running(id);
        if (!client) return NOT_RUNNING;
        const replacement = cleaned.recipe.steps.slice(fromIndex);
        const named = replacement.filter((s) => s.kind === 'PLUGIN').map((s) => s.className);
        if (named.length) {
            const installed = await scripts(id);
            if (!installed) return NO_ANSWER;
            const missing = named.find((className) => !installed.some((script) => script.id === className));
            if (missing) return { ok: false, error: `${missing.slice(missing.lastIndexOf('.') + 1)} is not installed in this client.` };
        }
        const response = await request(client, '/client/queue/steps', { fromIndex, steps: cleaned.recipe.steps.slice(fromIndex) }, MAX_STATUS_BYTES, { method: 'PUT' });
        if (!response) return NO_ANSWER;
        const reply = parse(response);
        if (response.status === 200) return { ok: true };
        return { ok: false, error: (isObject(reply) && text(reply.error)) || 'The steps were not changed.' };
    }

    /** Logs the client in and waits until it is in the game (welcome screen gone), or says why not. */
    async function login(id, world) {
        const client = running(id);
        if (!client) return NOT_RUNNING;
        const body = Number.isInteger(world) && world >= 300 && world <= 700 ? { world } : {};
        const response = await request(client, '/client/login', body, MAX_STATUS_BYTES, LOGIN_TIMEOUTS);
        if (!response) return NO_ANSWER;
        const reply = parse(response);
        if (!isObject(reply)) return { ok: false, error: 'The client sent an answer the launcher could not read.' };
        return { ok: response.status === 200 && reply.success === true, outcome: text(reply.outcome), retryable: flag(reply.retryable), message: text(reply.message) };
    }

    /** The client's latest log lines (its own, not every client's shared log file); null when it does not answer. */
    async function log_(id, lines) {
        const client = running(id);
        if (!client) return null;
        const count = Number.isInteger(lines) && lines >= 1 && lines <= MAX_LOG_LINES ? lines : 200;
        const response = await request(client, `/client/log?lines=${count}`, undefined, MAX_STATUS_BYTES);
        if (!response || response.status !== 200) return null;
        const reply = parse(response);
        if (!isObject(reply) || !Array.isArray(reply.lines)) return null;
        return reply.lines.slice(-MAX_LOG_LINES).filter((line) => typeof line === 'string').map((line) => line.slice(0, MAX_LOG_LINE));
    }

    /** Asks the client to log out and close. Our own process is ended if it is still there QUIT_KILL_MS later; a restored one never is. */
    async function quitClient(client) {
        noteEvent(client, client.restarting ? 'Restart asked from the launcher' : 'Close asked from the launcher');
        const response = await request(client, '/client/quit', {}, MAX_STATUS_BYTES);
        // the official client has no /client API (nothing listening, or a 404): say so, instead of a bare "did not answer"
        const knownToAnswer = client.answered || client.restored;
        if (!knownToAnswer && (!response || response.status === 404)) {
            // it can never be asked to close, so our own process is ended (live 2026-12-02: a jar without
            // Sessions sat open for hours while Close and Restart from the phone did nothing)
            if (!client.child) return NO_SESSIONS;
            noteEvent(client, 'It never answered the launcher, so its process was ended');
            log.warn(`${client.name || 'A client'} never answered the launcher; ending it`);
            client.closing = true;
            client.child.kill();
            return { ok: true };
        }
        if (!response) return NO_ANSWER;
        if (response.status !== 202 && response.status !== 200) {
            const reply = parse(response);
            const error = (isObject(reply) && text(reply.error)) || 'The client would not close.';
            noteEvent(client, `${client.restarting ? 'Restart' : 'Close'} refused: ${error}`, true);
            return { ok: false, error };
        }
        client.closing = true;
        const child = client.child;
        if (child) {
            const timer = setTimeout(async () => {
                if (!clients.has(client.id) || !Number.isInteger(child.pid) || !isAlive(child.pid)) return;
                // still logged in and answering: it declined (the user took over or paused), so it stays open
                const status = await request(client, '/client', undefined, MAX_STATUS_BYTES);
                const reply = status && status.status === 200 ? parse(status) : null;
                if (isObject(reply) && reply.loggedIn === true) {
                    client.closing = false;
                    client.restarting = false;
                    noteEvent(client, 'Stayed open: it is still logged in and in use', true);
                    log.info(`${client.name || 'A client'} stayed open: the user is using it`);
                    return;
                }
                if (clients.has(client.id) && isAlive(child.pid)) {
                    log.warn(`${client.name || 'A client'} did not close by itself; ending it`);
                    child.kill();
                }
            }, QUIT_KILL_MS);
            if (timer.unref) timer.unref();
        }
        return { ok: true };
    }

    async function quit(id) {
        const client = running(id);
        return client ? quitClient(client) : NOT_RUNNING;
    }

    async function closeAll() {
        const all = [...clients.values()].filter((client) => client.attached);
        return Promise.all(all.map(async (client) => ({ id: client.id, name: client.name, ok: (await quitClient(client)).ok })));
    }

    function waitForExit(client, timeoutMs) {
        return new Promise((resolve) => {
            if (client.child) {
                const child = client.child;
                const closed = () => {
                    clearTimeout(timer);
                    resolve(true);
                };
                const timer = setTimeout(() => {
                    child.removeListener('close', closed);
                    resolve(false);
                }, timeoutMs);
                child.once('close', closed);
                return;
            }
            const started = now();
            const poll = setInterval(() => {
                if (!(Number.isInteger(client.pid) && isAlive(client.pid))) {
                    clearInterval(poll);
                    resolve(true);
                } else if (now() - started > timeoutMs) {
                    clearInterval(poll);
                    resolve(false);
                }
            }, 500);
        });
    }

    /** Close, then start again with the same account, jar and settings; a running queue carries on. */
    async function restart(id) {
        const client = running(id);
        if (!client) return NOT_RUNNING;
        if (!client.launchRef || !launcher) return { ok: false, error: 'This client was not started from this launcher with known settings, so it cannot be restarted here.' };
        const ref = client.launchRef;
        const queueNow = client.lastQueue;
        const options = queueNow && (queueNow.state === 'RUNNING' || queueNow.state === 'HOLDING') && queueNow.runId
            ? { extraEnv: { MICROBOT_QUEUE_RESUME: queueNow.runId } }
            : {};
        const exited = waitForExit(client, RESTART_WAIT_MS);
        client.restarting = true;
        const asked = await quitClient(client);
        if (!asked.ok) {
            client.restarting = false;
            return asked;
        }
        if (!(await exited)) {
            client.restarting = false;
            return { ok: false, error: 'The client did not close, so it was not started again.' };
        }
        const result = await launcher.launchExact(ref, options);
        return result && result.problem ? { ok: false, error: result.problem.message || 'The client did not start.' } : { ok: true };
    }

    function setLauncher(value) {
        launcher = value;
    }

    function setQueueStore(value) {
        queueStore = value;
    }

    // Clients treat a quiet launcher as gone and show their window again if they were headless, so keep
    // asking even while the Clients view is closed. This is also how a client's "Open the Clients view" arrives.
    const heartbeat = setInterval(() => {
        if (clients.size || lastNames !== '[]') list().catch(() => {});
    }, HEARTBEAT_MS);
    if (heartbeat.unref) heartbeat.unref();

    restore();

    if (ipcMain) {
        ipcMain.handle('client-manager:control', (_event, id, action) => control(id, action));
        ipcMain.handle('client-manager:scripts', (_event, id) => scripts(id));
        ipcMain.handle('client-manager:start-script', (_event, id, scriptId, config) => startScript(id, scriptId, config));
        ipcMain.handle('client-manager:script-config', (_event, id, scriptId) => scriptConfig(id, scriptId));
        ipcMain.handle('client-manager:walk-presets', (_event, id) => walkPresets(id));
        ipcMain.handle('client-manager:walk', (_event, id, target) => walk(id, target));
        ipcMain.handle('client-manager:apply-config', (_event, id, scriptId, config) => applyConfig(id, scriptId, config));
        ipcMain.handle('client-manager:list', (_event, options) => list({ stats: Boolean(options && options.stats) }).then(present));
        ipcMain.handle('client-manager:thumbnail', (_event, id, width) => thumbnail(id, width));
        ipcMain.handle('client-manager:quit', (_event, id) => quit(id));
        ipcMain.handle('client-manager:restart', (_event, id) => restart(id));
        ipcMain.handle('client-manager:close-all', () => closeAll());
        ipcMain.handle('client-manager:log', (_event, id, lines) => log_(id, lines));
        ipcMain.handle('client-manager:login', (_event, id, world) => login(id, world));
    }

    /** Running clients that were Headless at their last answer: a launcher closing leaves them hidden. */
    function hiddenCount() {
        return [...clients.values()].filter((client) => client.attached && client.lastMode === 'HEADLESS').length;
    }

    return {
        newSession, attach, attachForTest, adopt, list, thumbnail, control, scripts, startScript, scriptConfig, applyConfig, walkPresets, walk, hiddenCount,
        queue, startQueue, queueControl, queueSteps, login, log: log_, quit, closeAll, restart, setLauncher, setQueueStore
    };
};

// a saved client a restarted launcher can talk to: anything else is dropped rather than tried
function validRecord(record) {
    return Boolean(record) && Number.isInteger(record.port) && record.port >= 1024 && record.port <= 65535 &&
        typeof record.token === 'string' && TOKEN_FORMAT.test(record.token) && Number.isSafeInteger(record.pid) && record.pid > 0 && record.pid <= MAX_PID;
}

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** What a session remembers to start the same client again: references only, never a login or a proxy password. */
function cleanLaunchRef(ref) {
    if (!isObject(ref) || typeof ref.accountId !== 'string' || !ref.accountId || ref.accountId.length > 100) return null;
    if (typeof ref.version !== 'string' || !ref.version || ref.version.length > 100) return null;
    return {
        accountId: ref.accountId,
        profile: typeof ref.profile === 'string' ? ref.profile.slice(0, 100) : null,
        version: ref.version,
        ramPreference: typeof ref.ramPreference === 'string' ? ref.ramPreference.slice(0, 20) : null,
        hwidSpoof: typeof ref.hwidSpoof === 'boolean' ? ref.hwidSpoof : null,
        proxyId: typeof ref.proxyId === 'string' ? ref.proxyId.slice(0, 100) : null
    };
}

const runId = (value) => (typeof value === 'string' && RUN_ID.test(value) ? value : undefined);

/** The queue line on a Sessions card. */
function cleanQueueSummary(queue) {
    if (!isObject(queue) || !QUEUE_STATES.has(queue.state)) return undefined;
    return {
        state: queue.state,
        runId: runId(queue.runId),
        recipeName: text(queue.recipeName),
        label: text(queue.label),
        stepIndex: number(queue.stepIndex),
        stepCount: number(queue.stepCount),
        percent: number(queue.percent),
        holdReason: text(queue.holdReason),
        // a plugin stopped without the queue asking: it waits for Resume, Skip or Stop
        waitingForUser: queue.waitingForUser === true ? true : undefined,
        failure: text(queue.failure),
        events: Array.isArray(queue.events) ? pick(queue.events, 20, 10, (event) => isObject(event) && epochMs(event.at) !== undefined
            && typeof event.text === 'string' && { at: event.at, text: event.text.slice(0, 200), problem: event.problem === true }) : []
    };
}

/** The whole queue for the Queue page. */
function cleanQueueStatus(queue) {
    const summary = cleanQueueSummary(queue);
    if (!summary) return null;
    const rolled = {};
    if (isObject(queue.rolledMinutes)) {
        Object.keys(queue.rolledMinutes).slice(0, 200).forEach((key) => {
            if (/^(step|goal|hop):\d{1,3}(:\d{1,2})?$/.test(key) && Number.isSafeInteger(queue.rolledMinutes[key])) rolled[key] = queue.rolledMinutes[key];
        });
    }
    return {
        ...summary,
        kind: STEP_KINDS_SEEN.has(queue.kind) ? queue.kind : undefined,
        phase: text(queue.phase),
        rolledMinutes: rolled,
        goals: Array.isArray(queue.goals) ? pick(queue.goals, 20, 20, (goal) => isObject(goal) && {
            label: text(goal.label),
            current: number(goal.current),
            target: number(goal.target),
            percent: number(goal.percent),
            live: flag(goal.live)
        }) : [],
        etaMs: number(queue.etaMs),
        failureOutcome: text(queue.failureOutcome)
    };
}
const text = (value) => (typeof value === 'string' ? value.slice(0, MAX_STATUS_TEXT) : undefined);
const number = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
// a time the view can show: whole milliseconds inside the range a Date holds
const epochMs = (value) => (Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15 ? value : undefined);
const flag = (value) => (typeof value === 'boolean' ? value : undefined);
const items = (value, clean) => (Array.isArray(value) ? value.slice(0, MAX_STATUS_ITEMS).map(clean).filter(Boolean) : undefined);
/** The first `cap` accepted entries among the first `scan` raw ones; the rest of a huge array is never touched. */
function pick(array, scan, cap, accept) {
    const kept = [];
    for (let i = 0; i < Math.min(array.length, scan) && kept.length < cap; i++) {
        const entry = accept(array[i]);
        if (entry) kept.push(entry);
    }
    return kept;
}
const object = (value, clean) => (isObject(value) ? clean(value) : undefined);

// the first MAX_STATUS_ITEMS keys only: a huge object is never listed in full
function scriptBeats(scripts) {
    const kept = [];
    let seen = 0;
    for (const name in scripts) {
        if (!Object.prototype.hasOwnProperty.call(scripts, name)) continue;
        if (++seen > MAX_STATUS_ITEMS) break;
        const beat = scripts[name];
        if (isObject(beat)) kept.push({ name: text(name), stalledMs: number(beat.stalledMs) });
    }
    return kept;
}

const isCoord = (value, max) => Number.isSafeInteger(value) && value >= 0 && value <= max;
// a game tile, or nothing
const tile = (value) => (isObject(value) && isCoord(value.x, MAX_COORD) && isCoord(value.y, MAX_COORD) && isCoord(value.plane, 3)
    ? { x: value.x, y: value.y, plane: value.plane }
    : undefined);
const configText = (value) => (typeof value === 'string' ? value.slice(0, MAX_CONFIG_TEXT) : undefined);

// a value of the item's own type, or nothing
function configValue(type, value) {
    if (type === 'boolean') return flag(value);
    if (type === 'int') return Number.isSafeInteger(value) ? value : undefined;
    if (type === 'double') return number(value);
    if (type === 'string' || type === 'enum') return configText(value);
    return undefined;
}

/** A script's settings list from the client: sections and items with their types and limits, nothing else. */
function cleanConfig(reply) {
    if (!isObject(reply) || !Array.isArray(reply.items)) return null;
    const sections = Array.isArray(reply.sections) ? pick(reply.sections, MAX_CONFIG_SECTIONS, MAX_CONFIG_SECTIONS, (section) =>
        isObject(section) && typeof section.key === 'string' && CONFIG_KEY.test(section.key) && {
            key: section.key,
            name: text(section.name) || section.key,
            position: number(section.position),
            closedByDefault: flag(section.closedByDefault)
        }) : [];
    const items = pick(reply.items, MAX_CONFIG_ITEMS, MAX_CONFIG_ITEMS, (item) => {
        if (!isObject(item) || typeof item.key !== 'string' || !CONFIG_KEY.test(item.key) || !CONFIG_TYPES.has(item.type)) return null;
        return {
            key: item.key,
            name: text(item.name) || item.key,
            description: configText(item.description),
            section: typeof item.section === 'string' && CONFIG_KEY.test(item.section) ? item.section : null,
            position: number(item.position),
            type: item.type,
            value: configValue(item.type, item.value),
            min: number(item.min),
            max: number(item.max),
            step: number(item.step),
            units: text(item.units),
            options: item.type === 'enum' && Array.isArray(item.options)
                ? pick(item.options, MAX_CONFIG_OPTIONS, MAX_CONFIG_OPTIONS, (option) => isObject(option) && typeof option.value === 'string' && {
                    value: option.value.slice(0, 200),
                    label: text(option.label) || option.value.slice(0, 200)
                })
                : undefined,
            warning: text(item.warning)
        };
    });
    return { name: text(reply.name), sections, items };
}

/** The draft a player wants applied: known-shaped keys and plain values only; the client checks each against its settings. */
function cleanDraft(config) {
    if (!isObject(config)) return null;
    const keys = Object.keys(config);
    if (keys.length > MAX_CONFIG_ITEMS) return null;
    const draft = {};
    for (const key of keys) {
        const value = config[key];
        const plain = typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)) || (typeof value === 'string' && value.length <= MAX_CONFIG_TEXT);
        if (!CONFIG_KEY.test(key) || !plain) return null;
        draft[key] = value;
    }
    return draft;
}

/** The status fields the Clients view reads, each checked and bounded; null for a status that is not an object. */
function cleanStatus(status) {
    if (!isObject(status)) return null;
    let rowsLeft = MAX_ROWS;
    let scanLeft = MAX_ROW_SCAN_TOTAL;
    const panelRows = (rows) => {
        if (!Array.isArray(rows)) return undefined;
        let scanned = 0;
        const kept = pick(rows, Math.min(MAX_ROW_SCAN, scanLeft), Math.min(MAX_PANEL_ROWS, rowsLeft), (row) => {
            scanned++;
            return Array.isArray(row) && [text(row[0]) || '', text(row[1]) || ''];
        });
        scanLeft -= scanned;
        rowsLeft -= kept.length;
        return kept;
    };
    return {
        loggedIn: flag(status.loggedIn),
        scriptsPaused: flag(status.scriptsPaused),
        status: text(status.status),
        mode: text(status.mode),
        profile: text(status.profile),
        world: number(status.world),
        managerRequest: number(status.managerRequest),
        player: object(status.player, (player) => ({ name: text(player.name), position: tile(player.position) })),
        walk: object(status.walk, (walk) => ({
            walking: flag(walk.walking),
            target: tile(walk.target),
            preset: typeof walk.preset === 'string' && PRESET_ID.test(walk.preset) ? walk.preset : undefined,
            distance: number(walk.distance),
            phase: WALK_PHASES.has(walk.phase) ? walk.phase : undefined,
            lastResult: WALK_RESULTS.has(walk.lastResult) ? walk.lastResult : undefined,
            reason: text(walk.reason)
        })),
        health: object(status.health, (health) => ({ healthy: flag(health.healthy) })),
        queue: cleanQueueSummary(status.queue),
        plugins: items(status.plugins, (plugin) => isObject(plugin) && { name: text(plugin.name) }),
        // per running script: its class and how long since its loop last went round; nothing else from the heartbeat
        scripts: isObject(status.scripts) ? scriptBeats(status.scripts) : undefined,
        alerts: Array.isArray(status.alerts) ? pick(status.alerts.slice(-MAX_STATUS_ITEMS), MAX_STATUS_ITEMS, MAX_STATUS_ITEMS, (alert) =>
            isObject(alert) && ALERT_TYPES.has(alert.type) && {
                type: alert.type,
                at: epochMs(alert.at),
                plugin: text(alert.plugin),
                reason: text(alert.reason),
                message: text(alert.message),
                intended: flag(alert.intended)
            }).slice(-MAX_ALERTS) : undefined,
        stats: object(status.stats, (stats) => ({
            runtimeMs: number(stats.runtimeMs),
            break: object(stats.break, (rest) => ({ active: flag(rest.active), seconds: number(rest.seconds) })),
            skills: items(stats.skills, (skill) => isObject(skill) && {
                skill: text(skill.skill),
                gained: number(skill.gained),
                perHour: number(skill.perHour),
                level: number(skill.level),
                msToLevel: number(skill.msToLevel),
                percent: number(skill.percent)
            }),
            panels: Array.isArray(stats.panels) ? pick(stats.panels, MAX_PANEL_SCAN, MAX_PANELS, (panel) => isObject(panel) && {
                name: text(panel.name),
                rows: panelRows(panel.rows)
            }) : undefined
        }))
    };
}

/**
 * A PNG, under the byte cap, no bigger than about twice the width asked for, whose header promises a picture
 * the renderer can decode without running out of memory.
 */
function smallPng(body, requestedWidth) {
    if (body.length < 26 || body.length > MAX_THUMBNAIL_BYTES) return false;
    if (!body.subarray(0, 8).equals(PNG_SIGNATURE) || body.toString('latin1', 12, 16) !== 'IHDR') return false;
    const width = body.readUInt32BE(16);
    const height = body.readUInt32BE(20);
    const depth = body[24];
    const channels = PNG_CHANNELS[body[25]];
    const maxWidth = Math.max(2 * requestedWidth, MIN_THUMBNAIL_SIDE_CAP);
    if (!channels || ![1, 2, 4, 8, 16].includes(depth)) return false;
    if (!(width > 0 && height > 0 && width <= maxWidth && height <= 2 * maxWidth && width * height <= MAX_THUMBNAIL_PIXELS)) return false;
    // each row inflates to a filter byte plus its packed samples
    return height * (Math.ceil((width * channels * depth) / 8) + 1) <= MAX_THUMBNAIL_DECODED;
}

/**
 * The encrypted list of running clients that several launchers may share. update() holds an exclusive lock file
 * while it reads, changes and writes the list, and writes through a temp file so a reader never sees half a list.
 */
function fileStore({ file, encrypt, decrypt, fs = require('fs'), crypto = require('crypto'), staleMs = LOCK_STALE_MS, attempts = LOCK_ATTEMPTS }) {
    const lock = `${file}.lock`;
    const owner = crypto.randomBytes(16).toString('hex');
    const load = () => (fs.existsSync(file) ? JSON.parse(decrypt(fs.readFileSync(file))) : []);
    // the store is called from synchronous code (a process exit); a lock is only ever held for a few milliseconds
    const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

    function acquire() {
        for (let attempt = 0; attempt < attempts; attempt++) {
            let handle;
            try {
                handle = fs.openSync(lock, 'wx');
            } catch (error) {
                if (error.code !== 'EEXIST') throw error;
            }
            if (handle !== undefined) {
                try {
                    fs.writeSync(handle, owner);
                } finally {
                    fs.closeSync(handle);
                }
                return;
            }
            try {
                if (Date.now() - fs.statSync(lock).mtimeMs > staleMs) {
                    takeOver();
                    continue;
                }
            } catch {
                continue; // released between the two calls
            }
            pause(Math.min(100, 5 * 2 ** attempt));
        }
        const error = new Error('The list of running clients is locked by another launcher');
        error.code = 'ELOCKED';
        throw error;
    }

    // the rename moves whatever lock is there now, which may be a live one another launcher made since the
    // stale check: a lock that is fresh once moved aside goes back (link fails if a newer lock already exists)
    function takeOver() {
        const tombstone = `${lock}.${crypto.randomBytes(8).toString('hex')}.stale`;
        fs.renameSync(lock, tombstone);
        try {
            if (Date.now() - fs.statSync(tombstone).mtimeMs <= staleMs) fs.linkSync(tombstone, lock);
        } catch {
            // shortcut: a newer lock took its place, so its owner and that lock's maker overlap once; upgrade if writes ever get lost (a full fix needs an OS advisory lock)
        } finally {
            fs.rmSync(tombstone, { force: true });
        }
    }

    function release() {
        try {
            if (fs.readFileSync(lock, 'utf8') === owner) fs.rmSync(lock, { force: true });
        } catch {
            // already gone
        }
    }

    function update(change) {
        acquire();
        const temp = `${file}.${process.pid}.tmp`;
        try {
            let current = [];
            try {
                current = load();
            } catch {
                // unreadable (another user's key, a cut-off write): this launcher's clients start it over
            }
            fs.writeFileSync(temp, encrypt(JSON.stringify(change(Array.isArray(current) ? current : []))), { mode: 0o600 });
            fs.renameSync(temp, file);
        } catch (error) {
            fs.rmSync(temp, { force: true });
            throw error;
        } finally {
            release();
        }
    }

    return { load, update };
}

module.exports.fileStore = fileStore;
module.exports.cleanStatus = cleanStatus;
module.exports.PORT_ENV = PORT_ENV;
module.exports.TOKEN_ENV = TOKEN_ENV;
module.exports.PORT_FILE_ENV = PORT_FILE_ENV;
