const createTailscale = require('../libs/tailscale.js');
const { parseStatus, serveArgs, SERVE_OFF } = createTailscale;

describe('Tailscale status', () => {
    test("a connected PC gives its tailnet name, without the trailing dot", () => {
        expect(parseStatus(JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'gaming-pc.tail1234.ts.net.' }, CertDomains: ['gaming-pc.tail1234.ts.net'] })))
            .toEqual({ state: 'running', host: 'gaming-pc.tail1234.ts.net', https: true });
    });

    test('a PC that is signed out or stopped says so, with no name to trust', () => {
        expect(parseStatus(JSON.stringify({ BackendState: 'NeedsLogin', Self: { DNSName: '' } }))).toEqual({ state: 'stopped', host: null, https: false });
        expect(parseStatus(JSON.stringify({ BackendState: 'Stopped' }))).toEqual({ state: 'stopped', host: null, https: false });
    });

    test('only a plain ts.net name is ever trusted', () => {
        expect(parseStatus(JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'evil.example.com.' } })).host).toBeNull();
        expect(parseStatus(JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'a b.tail1.ts.net.' } })).host).toBeNull();
        expect(parseStatus('not json')).toEqual({ state: 'unknown', host: null, https: false });
    });

    test('HTTPS needs the tailnet to hand out a certificate for this name', () => {
        expect(parseStatus(JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'pc.tail1.ts.net.' }, CertDomains: [] })).https).toBe(false);
    });

    test('serve points the tailnet HTTPS address at the local dashboard only', () => {
        expect(serveArgs(8765)).toEqual(['serve', '--bg', '--https=8443', 'http://127.0.0.1:8765']);
        expect(() => serveArgs('8765; rm -rf /')).toThrow();
    });

    test('on Windows only the installed copy is run, never a "tailscale" found on PATH', async () => {
        const calls = [];
        const execFile = (file, args, options, done) => { calls.push([file, args]); done(null, args[0] === 'status' ? JSON.stringify({ BackendState: 'Stopped' }) : '1.80.0', ''); };
        const fs = { existsSync: (file) => file === 'C:\\Program Files\\Tailscale\\tailscale.exe' };
        const ts = createTailscale({ execFile, fs, env: { ProgramFiles: 'C:\\Program Files' }, platform: 'win32' });
        expect(await ts.status()).toEqual({ state: 'stopped', host: null, https: false });
        expect(calls.every(([file]) => file === 'C:\\Program Files\\Tailscale\\tailscale.exe')).toBe(true);
        const missing = createTailscale({ execFile, fs: { existsSync: () => false }, env: {}, platform: 'win32' });
        expect(await missing.status()).toEqual({ state: 'missing', host: null, https: false });
    });

    test('stopping turns the shared HTTPS address off', async () => {
        const calls = [];
        const execFile = (file, args, options, done) => { calls.push(args); done(null, '', ''); };
        const ts = createTailscale({ execFile, fs: { existsSync: () => true }, env: {}, platform: 'win32' });
        expect(await ts.serveOff()).toEqual({ ok: true });
        expect(calls[calls.length - 1]).toEqual(SERVE_OFF);
        expect(SERVE_OFF).toEqual(['serve', '--https=8443', 'off']);
    });
});
