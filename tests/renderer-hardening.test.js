const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const security = require('../libs/window-security');

const root = path.join(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');
const indexFile = pathToFileURL(path.join(root, 'index.html')).href;

function setup({ main = true, env } = {}) {
    const handlers = {};
    const app = { on: (name, fn) => (handlers[name] = fn) };
    const shell = { openExternal: jest.fn() };
    const log = { warn: jest.fn() };
    const contents = { listeners: {}, type: 'window' };
    contents.getType = () => contents.type;
    contents.on = (name, fn) => (contents.listeners[name] = fn);
    contents.setWindowOpenHandler = (fn) => (contents.open = fn);
    security.guardWebContents({
        app,
        shell,
        log,
        getMainWindow: () => (main ? { webContents: contents } : null),
        appFileUrl: indexFile,
        hosts: security.webviewHosts(env || {})
    });
    handlers['web-contents-created']({}, contents);
    return { contents, shell, log };
}

describe('main window hardening', () => {
    test('webPreferences have no Node access, are isolated and sandboxed', () => {
        const prefs = security.mainWindowPreferences('/x/preload.js');
        expect(prefs).toEqual({
            preload: '/x/preload.js',
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            webviewTag: true
        });
        expect(read('main.js')).toContain('windowSecurity.mainWindowPreferences(');
        expect(read('main.js')).not.toMatch(/nodeIntegration:\s*true/);
    });

    test('will-attach-webview strips preload and Node access, and allows the launcher hosts', () => {
        const { contents } = setup();
        const prefs = { preload: 'a.js', preloadURL: 'file:///a.js', nodeIntegration: true, nodeIntegrationInSubFrames: true };
        const event = { preventDefault: jest.fn() };
        contents.listeners['will-attach-webview'](event, prefs, { src: 'https://dashboard.microbot.cloud/dashboard/' });
        expect(event.preventDefault).not.toHaveBeenCalled();
        expect(prefs.preload).toBeUndefined();
        expect(prefs.preloadURL).toBeUndefined();
        expect(prefs.nodeIntegration).toBe(false);
        expect(prefs.nodeIntegrationInSubFrames).toBe(false);
    });

    test('will-attach-webview allows the empty initial src from index.html', () => {
        const { contents } = setup();
        const event = { preventDefault: jest.fn() };
        contents.listeners['will-attach-webview'](event, {}, { src: '' });
        expect(event.preventDefault).not.toHaveBeenCalled();
    });

    test.each([
        'https://evil.example/',
        'http://www.themicrobot.com/',
        'https://www.themicrobot.com.evil.example/',
        'file:///C:/Windows/win.ini',
        'not a url'
    ])('will-attach-webview rejects %s', (src) => {
        const { contents, log } = setup();
        const prefs = { preload: 'a.js', nodeIntegration: true };
        const event = { preventDefault: jest.fn() };
        contents.listeners['will-attach-webview'](event, prefs, { src });
        expect(event.preventDefault).toHaveBeenCalled();
        expect(prefs.preload).toBeUndefined();
        expect(prefs.nodeIntegration).toBe(false);
        expect(log.warn).toHaveBeenCalled();
    });

    test('a dashboard override host is allowed only when the env sets it', () => {
        const { contents } = setup({ env: { MICROBOT_DASHBOARD_URL: 'https://dash.example.test' } });
        const event = { preventDefault: jest.fn() };
        contents.listeners['will-attach-webview'](event, {}, { src: 'https://dash.example.test/dashboard/' });
        expect(event.preventDefault).not.toHaveBeenCalled();
    });

    test('will-navigate blocks anything but the app file on the main window', () => {
        const { contents } = setup();
        const blocked = { preventDefault: jest.fn() };
        contents.listeners['will-navigate'](blocked, 'https://evil.example/');
        expect(blocked.preventDefault).toHaveBeenCalled();
        const other = { preventDefault: jest.fn() };
        contents.listeners['will-navigate'](other, 'file:///C:/other.html');
        expect(other.preventDefault).toHaveBeenCalled();
        const reload = { preventDefault: jest.fn() };
        contents.listeners['will-navigate'](reload, indexFile + '#top');
        expect(reload.preventDefault).not.toHaveBeenCalled();
    });

    test('will-navigate does not touch other windows', () => {
        const { contents } = setup({ main: false });
        const event = { preventDefault: jest.fn() };
        contents.listeners['will-navigate'](event, 'https://example.com/');
        expect(event.preventDefault).not.toHaveBeenCalled();
    });

    test('webview popups open externally only over https', () => {
        const { contents, shell } = setup();
        contents.type = 'webview';
        // re-run creation for a webview contents
        const handlers = {};
        const app = { on: (n, f) => (handlers[n] = f) };
        security.guardWebContents({ app, shell, log: {}, getMainWindow: () => null, appFileUrl: indexFile });
        handlers['web-contents-created']({}, contents);
        expect(contents.open({ url: 'https://example.com/a' })).toEqual({ action: 'deny' });
        expect(shell.openExternal).toHaveBeenCalledWith('https://example.com/a');
        shell.openExternal.mockClear();
        for (const url of ['http://example.com/', 'file:///C:/x', 'javascript:alert(1)', 'ms-msdt:foo']) {
            expect(contents.open({ url })).toEqual({ action: 'deny' });
        }
        expect(shell.openExternal).not.toHaveBeenCalled();
    });
});

describe('renderer page', () => {
    const html = read('index.html');
    const csp = (html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/) || [])[1];

    test('index.html has a CSP without unsafe-eval or unsafe-inline scripts', () => {
        expect(csp).toBeDefined();
        expect(csp).not.toMatch(/unsafe-eval/);
        const script = csp.split(';').map((s) => s.trim()).find((s) => s.startsWith('script-src'));
        expect(script).toBe("script-src 'self'");
        expect(csp).toMatch(/object-src 'none'/);
    });

    test('index.html has no inline scripts or handlers', () => {
        expect(html).not.toMatch(/<script(?![^>]*\ssrc=)[^>]*>/);
        expect(html).not.toMatch(/\son[a-z]+\s*=/i);
        expect(html).not.toMatch(/\sstyle\s*=/i);
    });

    test('renderer-side files do not call require( outside the CommonJS fallback', () => {
        const files = [];
        for (const m of html.matchAll(/<script[^>]*\ssrc="([^"?]+)/g)) files.push(m[1]);
        expect(files).toEqual(expect.arrayContaining(['renderer.js', 'libs/custom-theme.js']));
        for (const file of files) {
            const offenders = read(file)
                .split('\n')
                .filter((line) => /\brequire\(|\bprocess\.|__dirname|ipcRenderer/.test(line))
                // theme-apply/editor: `window.CustomTheme || require(...)` only runs under Jest
                .filter((line) => !/window\.CustomTheme\)\s*\|\|\s*require\('\.\/custom-theme'\)/.test(line));
            expect({ file, offenders }).toEqual({ file, offenders: [] });
        }
    });

    test('preload only requires electron', () => {
        const required = [...read('preload.js').matchAll(/require\(['"]([^'"]+)/g)].map((m) => m[1]);
        expect(required).toEqual(['electron']);
    });
});
