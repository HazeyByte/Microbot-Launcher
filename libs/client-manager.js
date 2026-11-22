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
const LOCK_ATTEMPTS = 40;
// the only things the Clients view can ask a client to do
const CONTROLS = {
    pause: { path: '/client/pause', body: { paused: true } },
    resume: { path: '/client/pause', body: { paused: false } },
    stop: { path: '/client/stop', body: {} },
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

    // read-merge-write: another launcher may share the file, so only this launcher's clients are added or removed
    function persist() {
        if (!store) return;
        const mine = [...clients.values()]
            .filter((client) => client.attached)
            .map(({ port, token, name, profile, startedAt, pid, portFile, lastMode }) => ({ port, token, name, profile, startedAt, pid, portFile, lastMode }));
        const own = new Set(mine.map((record) => record.token));
        try {
            store.update((saved) =>
                (Array.isArray(saved) ? saved : []).filter((record) => validRecord(record) && !own.has(record.token) && !ended.has(record.token)).concat(mine)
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
        valid.forEach(({ port, token, name, profile, startedAt, pid, portFile, lastMode }) =>
                add({ port, token, name: name || null, profile: profile || null, startedAt, pid, portFile: typeof portFile === 'string' ? portFile : null, attached: true, restored: true, misses: 0, lastRequest: now(), lastMode: typeof lastMode === 'string' ? lastMode : null })
            );
        if (valid.length !== saved.length) persist();
    }

    /** Reserves a port and token for a client about to be launched. The entry shows once attach() sees the process. */
    async function newSession({ profile, name } = {}) {
        const port = await freePort();
        const token = crypto.randomBytes(32).toString('base64url');
        const portFile = path.join(os.tmpdir(), `microbot-agent-${crypto.randomBytes(8).toString('hex')}.port`);
        add({ port, token, portFile, profile: profile || null, name: name || null, attached: false });
        return { env: { [PORT_ENV]: String(port), [TOKEN_ENV]: token, [PORT_FILE_ENV]: portFile } };
    }

    /** Links the spawned process to its session and forgets the client when the process ends. */
    function attach(env, child) {
        const port = Number(env && env[PORT_ENV]);
        const client = [...clients.values()].find((entry) => entry.port === port);
        if (!client || !child) return;
        client.attached = true;
        client.pid = child.pid;
        client.startedAt = now();
        const forget = () => {
            if (client.portFile) fs.rmSync(client.portFile, { force: true });
            clients.delete(client.id);
            ended.add(client.token);
            persist();
        };
        child.on('close', forget);
        child.on('error', forget);
        persist();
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

    function request(client, path, body, maxBytes = MAX_RESPONSE_BYTES) {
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
                { host: '127.0.0.1', port: client.port, path, method: payload === null ? 'GET' : 'POST', headers, timeout: REQUEST_TIMEOUT_MS, agent: false },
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
            const deadline = setTimeout(() => finish(null), REQUEST_DEADLINE_MS);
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

    /** One entry per running client. A client that does not answer is listed as offline, not dropped: it may still be starting. */
    async function list({ stats = false } = {}) {
        dropUnstarted();
        const running = [...clients.values()].filter((client) => client.attached);
        const settled = await Promise.allSettled(
            running.map(async (client) => {
                const entry = { id: client.id, name: client.name, profile: client.profile, startedAt: client.startedAt, online: false, status: null };
                // stats (what the script panels say, XP) cost the client a little work, so only when the view shows them
                const response = await request(client, stats ? '/client?stats=1' : '/client', undefined, MAX_STATUS_BYTES);
                if (client.restored) client.misses = response && response.status === 200 ? 0 : client.misses + 1;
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
            return { id: client.id, name: client.name, profile: client.profile, startedAt: client.startedAt, online: false, status: null };
        });
        // a hidden client can be slow to answer for a while (startup, sleep, a busy machine): keep it while it runs
        const gone = running.filter((client) => client.restored && client.misses >= RESTORED_MISSES
            && !(Number.isInteger(client.pid) && isAlive(client.pid)));
        if (gone.length) {
            gone.forEach((client) => {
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
        const response = await request(client, target.path, target.body);
        return { ok: Boolean(response && response.status === 200) };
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
        ipcMain.handle('client-manager:list', (_event, options) => list({ stats: Boolean(options && options.stats) }));
        ipcMain.handle('client-manager:thumbnail', (_event, id, width) => thumbnail(id, width));
    }

    /** Running clients that were Headless at their last answer: a launcher closing leaves them hidden. */
    function hiddenCount() {
        return [...clients.values()].filter((client) => client.attached && client.lastMode === 'HEADLESS').length;
    }

    return { newSession, attach, adopt, list, thumbnail, control, hiddenCount };
};

// a saved client a restarted launcher can talk to: anything else is dropped rather than tried
function validRecord(record) {
    return Boolean(record) && Number.isInteger(record.port) && record.port >= 1024 && record.port <= 65535 &&
        typeof record.token === 'string' && TOKEN_FORMAT.test(record.token) && Number.isSafeInteger(record.pid) && record.pid > 0 && record.pid <= MAX_PID;
}

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const text = (value) => (typeof value === 'string' ? value.slice(0, MAX_STATUS_TEXT) : undefined);
const number = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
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
        player: object(status.player, (player) => ({ name: text(player.name) })),
        health: object(status.health, (health) => ({ healthy: flag(health.healthy) })),
        plugins: items(status.plugins, (plugin) => isObject(plugin) && { name: text(plugin.name) }),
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
