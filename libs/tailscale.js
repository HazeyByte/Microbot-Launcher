/**
 * Tailscale, for opening the web dashboard on a phone: reads whether this PC is on a tailnet and its name there,
 * and turns on Tailscale Serve so https://<this-pc>.<tailnet>.ts.net reaches the dashboard on 127.0.0.1.
 * Only devices signed in to the same tailnet can reach that address; the dashboard still needs its key.
 */
const path = require('path');

// a device name Tailscale hands out; nothing else is ever trusted as a host
const TS_NAME = /^[a-z0-9](?:[a-z0-9-]{0,62})(?:\.[a-z0-9](?:[a-z0-9-]{0,62}))*\.ts\.net$/i;

/** `tailscale status --json` in short: whether it is connected, this PC's name, and whether HTTPS certificates are on. */
function parseStatus(text) {
    let status;
    try {
        status = JSON.parse(text);
    } catch {
        return { state: 'unknown', host: null, https: false };
    }
    if (!status || status.BackendState !== 'Running') return { state: 'stopped', host: null, https: false };
    const name = String((status.Self && status.Self.DNSName) || '').replace(/\.$/, '');
    const host = TS_NAME.test(name) ? name.toLowerCase() : null;
    const https = Boolean(host) && Array.isArray(status.CertDomains) && status.CertDomains.some((domain) => String(domain).toLowerCase() === host);
    return { state: 'running', host, https };
}

// a port of its own: 443 is where people share their other things, and serving or switching it off would replace those
const TAILNET_PORT = 8443;
const SERVE_OFF = ['serve', `--https=${TAILNET_PORT}`, 'off'];

/** The serve command: the tailnet's HTTPS address in front of the dashboard on this PC, nothing else. */
function serveArgs(port) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Not a port');
    return ['serve', '--bg', `--https=${TAILNET_PORT}`, `http://127.0.0.1:${port}`];
}

function createTailscale({ log, execFile = require('child_process').execFile, fs = require('fs'), env = process.env, platform = process.platform } = {}) {
    let last = { state: 'unknown', host: null, https: false };

    // where Tailscale installs its command line; a bare name from PATH comes last and never on Windows, where any
    // folder earlier on PATH could hold a different "tailscale"
    const candidates = () => {
        if (platform === 'win32') return [path.join(env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe')];
        if (platform === 'darwin') return ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale'];
        return ['/usr/bin/tailscale', '/usr/local/bin/tailscale', 'tailscale'];
    };
    const run = (file, args) => new Promise((resolve) => {
        execFile(file, args, { timeout: 8000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
            resolve({ error, code: error ? (typeof error.code === 'number' ? error.code : -1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') });
        });
    });
    let exe = null;
    const find = async () => {
        if (exe) return exe;
        for (const file of candidates()) {
            if (file !== 'tailscale' && !fs.existsSync(file)) continue;
            const probe = await run(file, ['version']);
            if (!probe.error) {
                exe = file;
                return exe;
            }
        }
        return null;
    };

    /** Whether Tailscale is here and connected, and this PC's tailnet name. */
    async function status() {
        const file = await find();
        if (!file) {
            last = { state: 'missing', host: null, https: false };
            return last;
        }
        const result = await run(file, ['status', '--json']);
        last = parseStatus(result.stdout);
        return last;
    }

    /** Puts the tailnet's HTTPS address in front of the dashboard. Safe to run again. */
    async function serve(port) {
        const file = await find();
        if (!file) return { ok: false, error: 'Tailscale is not installed on this PC.' };
        const result = await run(file, serveArgs(port));
        if (result.code === 0) return { ok: true };
        const said = `${result.stderr}\n${result.stdout}`.trim();
        log && log.warn(`Tailscale serve failed: ${said}`);
        // Tailscale prints the admin page to visit when HTTPS or Serve isn't switched on for the tailnet
        const link = said.match(/https:\/\/login\.tailscale\.com\/\S+/);
        return { ok: false, error: link ? `Tailscale needs Serve switched on for your tailnet first: ${link[0]}` : 'Tailscale could not share the dashboard. Open the launcher logs for details.' };
    }

    /** Stops sharing the dashboard on the tailnet. */
    async function serveOff() {
        const file = await find();
        if (!file) return { ok: true };
        const result = await run(file, SERVE_OFF);
        return { ok: result.code === 0 };
    }

    /** The same, while the launcher quits: it can't wait for a promise there. */
    function serveOffNow(execFileSync = require('child_process').execFileSync) {
        if (!exe) return;
        try {
            execFileSync(exe, SERVE_OFF, { timeout: 4000, windowsHide: true, stdio: 'ignore' });
        } catch (error) {
            log && log.warn(`Could not stop sharing the dashboard on Tailscale: ${error.message}`);
        }
    }

    // the name to trust: only while connected
    const host = () => (last.state === 'running' ? last.host : null);

    return { status, serve, serveOff, serveOffNow, host };
}

module.exports = createTailscale;
module.exports.parseStatus = parseStatus;
module.exports.serveArgs = serveArgs;
module.exports.SERVE_OFF = SERVE_OFF;
module.exports.TAILNET_PORT = TAILNET_PORT;
