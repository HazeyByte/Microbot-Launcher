/**
 * A local web page version of the Sessions view, on 127.0.0.1 only.
 * Every request needs the key from the launcher's menu: the page takes it in its URL once, the API only as a header,
 * so a link or an image on another website can't use it. Client ports and tokens never leave client-manager.
 */
const crypto = require('crypto');
const path = require('path');
const { TAILNET_PORT } = require('./tailscale.js');

const KEY_FORMAT = /^[A-Za-z0-9_-]{43}$/;
const ID_FORMAT = /^[A-Za-z0-9_-]{1,64}$/;
// the same buttons as the launcher's Sessions view; client-manager.js still refuses anything not in its own table
// Plugin Queue and session routes per client: GET queue/log; POST the rest (key + same origin)
const CLIENT_QUEUE_ACTIONS = new Set(['queue', 'queuecontrol', 'queuesteps', 'login', 'quit', 'restart', 'log']);
const CONTROLS = new Set(['pause', 'resume', 'stop', 'logout', 'show', 'minimise', 'headless', 'stopwalk']);
const ROOT = path.join(__dirname, '..');
// files the page loads; public code, so no key, and nothing outside this list is ever served
const ASSETS = {
    '/assets/styles.css': ['css/styles.css', 'text/css; charset=utf-8'],
    '/assets/client-manager.js': ['client-manager.js', 'text/javascript; charset=utf-8'],
    '/assets/custom-theme.js': ['libs/custom-theme.js', 'text/javascript; charset=utf-8'],
    '/assets/theme-apply.js': ['libs/theme-apply.js', 'text/javascript; charset=utf-8'],
    '/assets/app.js': ['libs/web-dashboard-app.js', 'text/javascript; charset=utf-8'],
    '/assets/queue.js': ['libs/web-dashboard-queue.js', 'text/javascript; charset=utf-8'],
    '/assets/app.css': ['libs/web-dashboard.css', 'text/css; charset=utf-8'],
    '/fonts/montserrat-latin-wght.woff2': ['fonts/montserrat-latin-wght.woff2', 'font/woff2'],
    '/fonts/cinzel-latin-700.woff2': ['fonts/cinzel-latin-700.woff2', 'font/woff2']
};
// a settings draft is a few KB at most
const MAX_BODY_BYTES = 64 * 1024;
const BODY_DEADLINE_MS = 10000;
// what readJson hands back for a body that is there but can't be used
const BAD_BODY = Symbol('bad body');
const MIN_THUMBNAIL_WIDTH = 80;
const MAX_THUMBNAIL_WIDTH = 1280;

module.exports = function createWebDashboard({
    clientManager,
    log,
    keyFile,
    port: wantedPort = 8765,
    http = require('http'),
    fs = require('fs'),
    pageFile = path.join(__dirname, 'web-dashboard.html'),
    readTheme = () => ({}),
    // privacy mode (libs/privacy.js): names are swapped out before any route sends them
    privacy = { on: () => false, set: () => false, clients: (v) => v, history: (v) => v, choices: (v) => v },
    // this PC's own Tailscale name while it is on a tailnet (Tailscale Serve forwards a phone's request here)
    tailnetHost = () => null,
    // Plugin Queue: saved recipes and history, and the launcher's start functions; getters, since both appear later
    queueStore = () => null,
    launcher = () => null
}) {
    let key = loadKey();
    let server = null;
    let port = null;

    function saveKey(value) {
        try {
            fs.writeFileSync(keyFile, JSON.stringify({ key: value }), { mode: 0o600 });
        } catch (error) {
            log.warn(`Web dashboard: could not save its key: ${error.message}`);
        }
    }

    function loadKey() {
        try {
            const saved = JSON.parse(fs.readFileSync(keyFile, 'utf8')).key;
            if (typeof saved === 'string' && KEY_FORMAT.test(saved)) return saved;
        } catch {
            // first start, or an unreadable file: make a new key
        }
        const fresh = crypto.randomBytes(32).toString('base64url');
        saveKey(fresh);
        return fresh;
    }

    // compared as bytes: a string of the right length in characters can still be a different number of bytes
    const keyMatches = (given) => {
        if (typeof given !== 'string') return false;
        const bytes = Buffer.from(given);
        const keyBytes = Buffer.from(key);
        return bytes.length === keyBytes.length && crypto.timingSafeEqual(bytes, keyBytes);
    };

    /** A new key: every link handed out before, on any device, stops working. */
    const rotateKey = () => {
        key = crypto.randomBytes(32).toString('base64url');
        saveKey(key);
    };

    // a website that points its own name at 127.0.0.1 (DNS rebinding) still sends its own name as Host
    const localHost = (host) => {
        if (host === `127.0.0.1:${port}` || host === `localhost:${port}`) return true;
        const tailnet = tailnetHost();
        return Boolean(tailnet) && (host === tailnet || host === `${tailnet}:${TAILNET_PORT}`);
    };

    function send(res, status, body, type = 'application/json; charset=utf-8', extra = {}) {
        res.writeHead(status, {
            'Content-Type': type,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
            'X-Frame-Options': 'DENY',
            ...extra
        });
        res.end(typeof body === 'string' ? body : JSON.stringify(body));
    }

    function page(res) {
        const nonce = crypto.randomBytes(16).toString('base64');
        const html = fs.readFileSync(pageFile, 'utf8').replace(/__NONCE__/g, nonce);
        send(res, 200, html, 'text/html; charset=utf-8', {
            'Content-Security-Policy': `default-src 'none'; script-src 'self' 'nonce-${nonce}'; style-src 'self' 'nonce-${nonce}'; font-src 'self'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`
        });
    }

    // the custom key header already stops other sites; an Origin that isn't this page is refused as well
    const sameOrigin = (req) => {
        const origin = req.headers.origin;
        const tailnet = tailnetHost();
        return !origin || origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}` || (Boolean(tailnet) && origin === `https://${tailnet}:${TAILNET_PORT}`);
    };

    // the parsed JSON body; undefined when there is none; BAD_BODY when it is too big, too slow, cut off or not JSON
    function readJson(req) {
        if (Number(req.headers['content-length']) > MAX_BODY_BYTES) return Promise.resolve(BAD_BODY);
        return new Promise((resolve) => {
            const chunks = [];
            let size = 0;
            let done = false;
            const finish = (value) => {
                if (done) return;
                done = true;
                clearTimeout(deadline);
                resolve(value);
            };
            // a body dripped in a byte at a time must not hold the request open
            const deadline = setTimeout(() => finish(BAD_BODY), BODY_DEADLINE_MS);
            req.on('data', (chunk) => {
                size += chunk.length;
                if (size > MAX_BODY_BYTES) return finish(BAD_BODY);
                chunks.push(chunk);
            });
            req.on('end', () => {
                if (!size) return finish(undefined);
                try {
                    finish(JSON.parse(Buffer.concat(chunks).toString('utf8')));
                } catch {
                    finish(BAD_BODY);
                }
            });
            req.on('aborted', () => finish(BAD_BODY));
            req.on('close', () => finish(BAD_BODY));
            req.on('error', () => finish(BAD_BODY));
        });
    }

    async function handle(req, res) {
        if (!localHost(req.headers.host)) return send(res, 403, { error: 'Open the dashboard from the launcher menu.' });
        const url = new URL(req.url, `http://127.0.0.1:${port}`);
        if (url.pathname === '/') {
            if (req.method !== 'GET') return send(res, 405, { error: 'Method not allowed' });
            // the page holds no secrets; it takes the key from its first URL into tab storage, and the API checks it
            return page(res);
        }
        if (Object.prototype.hasOwnProperty.call(ASSETS, url.pathname)) {
            if (req.method !== 'GET') return send(res, 405, { error: 'Method not allowed' });
            const [file, type] = ASSETS[url.pathname];
            res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
            return res.end(fs.readFileSync(path.join(ROOT, file)));
        }
        if (!url.pathname.startsWith('/api/')) return send(res, 404, { error: 'Not found' });
        if (!keyMatches(req.headers['x-dashboard-key'])) return send(res, 403, { error: 'Wrong or missing key' });

        if (url.pathname === '/api/clients') {
            if (req.method !== 'GET') return send(res, 405, { error: 'Method not allowed' });
            // stats cost every client work: only while the page's "Show stats" is on, like the launcher
            return send(res, 200, privacy.clients(await clientManager.list({ stats: url.searchParams.get('stats') === '1' })));
        }
        if (url.pathname === '/api/phone') {
            if (req.method !== 'GET') return send(res, 405, { error: 'Method not allowed' });
            // the QR code is for this PC's screen; the phone side never needs it
            if (!/^(127\.0\.0\.1|localhost):\d+$/.test(req.headers.host || '')) return send(res, 403, { error: 'Only on this PC' });
            const link = phoneUrl();
            if (!link) return send(res, 404, { error: 'Phone access is not set up. Use Phone access in the launcher menu.' });
            return send(res, 200, { url: link, qr: await require('qrcode').toDataURL(link, { margin: 2, width: 320, errorCorrectionLevel: 'M' }) });
        }
        if (url.pathname === '/api/privacy') {
            if (req.method === 'GET') return send(res, 200, { on: privacy.on() });
            const body = await writeBody(req, res);
            if (body === BAD_BODY) return undefined;
            return send(res, 200, { on: privacy.set(body.on === true) });
        }
        if (url.pathname === '/api/theme') {
            if (req.method !== 'GET') return send(res, 405, { error: 'Method not allowed' });
            return send(res, 200, readTheme());
        }
        if (url.pathname.startsWith('/api/recipes') || ['/api/history', '/api/launchchoices', '/api/launch', '/api/closeall'].includes(url.pathname)) {
            return queueRoutes(req, res, url);
        }
        const match = url.pathname.match(/^\/api\/clients\/([^/]+)\/([a-z]+)$/);
        if (!match || !ID_FORMAT.test(match[1])) return send(res, 404, { error: 'Not found' });
        const [, id, action] = match;
        if (action === 'scripts') {
            if (req.method !== 'GET') return send(res, 405, { error: 'Method not allowed' });
            return send(res, 200, { scripts: (await clientManager.scripts(id)) || [] });
        }
        if (action === 'walkpresets') {
            if (req.method !== 'GET') return send(res, 405, { error: 'Method not allowed' });
            return send(res, 200, { presets: (await clientManager.walkPresets(id)) || [] });
        }
        if (action === 'walk') {
            if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' });
            if (!sameOrigin(req)) return send(res, 403, { error: 'Wrong origin' });
            // client-manager checks the preset against the client's own list, or the tile against the map's bounds
            const body = await readJson(req);
            if (body === BAD_BODY || body === undefined) return send(res, 400, { error: 'That is not a place in the game.' });
            return send(res, 200, await clientManager.walk(id, body));
        }
        if (action === 'config') {
            if (req.method !== 'GET') return send(res, 405, { error: 'Method not allowed' });
            return send(res, 200, { config: await clientManager.scriptConfig(id, url.searchParams.get('script') || '') });
        }
        if (action === 'start' || action === 'applyconfig') {
            if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' });
            if (!sameOrigin(req)) return send(res, 403, { error: 'Wrong origin' });
            const body = await readJson(req);
            // a broken body is an error, never "start without settings"
            if (body === BAD_BODY) return send(res, 400, { error: 'Those settings could not be read.' });
            const config = body && typeof body === 'object' ? body.config : undefined;
            const script = url.searchParams.get('script') || '';
            // client-manager checks the script is a class name and the draft's shape before anything reaches the client
            if (action === 'applyconfig') return send(res, 200, await clientManager.applyConfig(id, script, config));
            return send(res, 200, await clientManager.startScript(id, script, config));
        }
        if (CLIENT_QUEUE_ACTIONS.has(action)) return clientQueueRoute(req, res, url, id, action);
        if (action === 'thumbnail') {
            if (req.method !== 'GET') return send(res, 405, { error: 'Method not allowed' });
            const width = Math.min(MAX_THUMBNAIL_WIDTH, Math.max(MIN_THUMBNAIL_WIDTH, Number(url.searchParams.get('width')) || 320));
            return send(res, 200, { image: await clientManager.thumbnail(id, width) });
        }
        if (!CONTROLS.has(action)) return send(res, 404, { error: 'Not found' });
        if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' });
        if (!sameOrigin(req)) return send(res, 403, { error: 'Wrong origin' });
        return send(res, 200, await clientManager.control(id, action));
    }

    const unavailable = (res) => send(res, 503, { error: 'The launcher is still starting; try again in a moment.' });
    // a POST that changes something: key (checked already), same origin, and a readable JSON body
    async function writeBody(req, res) {
        if (req.method !== 'POST') {
            send(res, 405, { error: 'Method not allowed' });
            return BAD_BODY;
        }
        if (!sameOrigin(req)) {
            send(res, 403, { error: 'Wrong origin' });
            return BAD_BODY;
        }
        const body = await readJson(req);
        if (body === BAD_BODY || (body !== undefined && (typeof body !== 'object' || body === null || Array.isArray(body)))) {
            send(res, 400, { error: 'That could not be read.' });
            return BAD_BODY;
        }
        return body || {};
    }

    async function queueRoutes(req, res, url) {
        const store = queueStore();
        if (url.pathname === '/api/recipes' && req.method === 'GET') {
            if (!store) return unavailable(res);
            return send(res, 200, { recipes: store.listRecipes() });
        }
        if (url.pathname === '/api/history') {
            if (req.method !== 'GET') return send(res, 405, { error: 'Method not allowed' });
            if (!store) return unavailable(res);
            return send(res, 200, { history: privacy.history(store.listHistory()) });
        }
        if (url.pathname === '/api/launchchoices') {
            if (req.method !== 'GET') return send(res, 405, { error: 'Method not allowed' });
            const starter = launcher();
            if (!starter) return unavailable(res);
            return send(res, 200, privacy.choices(starter.launchChoices()));
        }
        const body = await writeBody(req, res);
        if (body === BAD_BODY) return undefined;
        if (url.pathname === '/api/recipes') {
            if (!store) return unavailable(res);
            const saved = store.saveRecipe(body.recipe);
            return send(res, saved.ok ? 200 : 400, saved);
        }
        if (url.pathname === '/api/recipes/delete') {
            if (!store) return unavailable(res);
            return send(res, 200, { ok: typeof body.id === 'string' && store.deleteRecipe(body.id) });
        }
        if (url.pathname === '/api/launch') {
            const starter = launcher();
            if (!starter) return unavailable(res);
            // the account and the jar only: RAM, proxy and spoofing come from the launcher's own settings
            if (typeof body.accountId !== 'string' || !body.accountId || typeof body.version !== 'string' || !body.version) {
                return send(res, 400, { error: 'Pick an account and a client version.' });
            }
            const result = await starter.launchExact({ accountId: body.accountId, version: body.version });
            return send(res, 200, result && result.problem ? { ok: false, error: result.problem.message || 'The client did not start.' } : { ok: true });
        }
        if (url.pathname === '/api/closeall') return send(res, 200, { results: await clientManager.closeAll() });
        return send(res, 404, { error: 'Not found' });
    }

    async function clientQueueRoute(req, res, url, id, action) {
        if (action === 'queue' && req.method === 'GET') return send(res, 200, { queue: await clientManager.queue(id) });
        if (action === 'log') {
            if (req.method !== 'GET') return send(res, 405, { error: 'Method not allowed' });
            const lines = Number(url.searchParams.get('lines'));
            return send(res, 200, { lines: await clientManager.log(id, Number.isInteger(lines) ? lines : undefined) });
        }
        const body = await writeBody(req, res);
        if (body === BAD_BODY) return undefined;
        switch (action) {
            case 'queue': {
                let recipe = body.recipe;
                if (typeof body.recipeId === 'string') {
                    const store = queueStore();
                    recipe = store ? store.listRecipes().find((saved) => saved.id === body.recipeId) : undefined;
                    if (!recipe) return send(res, 404, { error: 'That recipe is no longer saved.' });
                }
                return send(res, 200, await clientManager.startQueue(id, recipe));
            }
            case 'queuecontrol':
                return send(res, 200, await clientManager.queueControl(id, body.action, body.minutes));
            case 'queuesteps':
                return send(res, 200, await clientManager.queueSteps(id, body.fromIndex, body.steps));
            case 'login':
                return send(res, 200, await clientManager.login(id, body.world));
            case 'quit':
                return send(res, 200, await clientManager.quit(id));
            default:
                return send(res, 200, await clientManager.restart(id));
        }
    }

    function listen(onPort) {
        return new Promise((resolve, reject) => {
            const candidate = http.createServer((req, res) => {
                handle(req, res).catch((error) => {
                    log.error(`Web dashboard: ${error.message}`);
                    if (!res.headersSent) send(res, 500, { error: 'Something went wrong' });
                }).finally(() => req.resume()); // a body no route read is still drained
            });
            candidate.once('error', reject);
            candidate.listen(onPort, '127.0.0.1', () => resolve(candidate));
        });
    }

    async function start() {
        try {
            server = await listen(wantedPort);
        } catch (error) {
            if (error.code !== 'EADDRINUSE') throw error;
            log.warn(`Web dashboard: port ${wantedPort} is taken, using a free one`);
            server = await listen(0);
        }
        port = server.address().port;
        log.info(`Web dashboard on http://127.0.0.1:${port}`);
        return { port };
    }

    const stop = () => new Promise((resolve) => (server ? server.close(() => resolve()) : resolve()));

    const phoneUrl = () => {
        const tailnet = tailnetHost();
        // after "#": a browser never sends that part to any server, so the key stays out of requests and logs
        return tailnet ? `https://${tailnet}:${TAILNET_PORT}/#key=${key}` : null;
    };

    // the PC link carries the key after "#" too, so it stays out of the browser's history of requested pages
    return { start, stop, url: () => `http://127.0.0.1:${port}/#key=${key}`, phoneUrl, rotateKey, port: () => port };
};
