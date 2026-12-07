// Hardening for the main window and the embedded <webview>. Hosts are the ones the launcher already shows:
// the landing page (renderer.js LANDING_PAGE_URL) and the dashboard (dashboard-session.js DEFAULT_DASHBOARD_URL).
const DEFAULT_WEBVIEW_HOSTS = ['www.themicrobot.com', 'dashboard.microbot.cloud'];

function webviewHosts(env = process.env) {
    const hosts = [...DEFAULT_WEBVIEW_HOSTS];
    // dashboard-session.js lets this override the dashboard origin, so the webview must be able to show it
    try {
        if (env.MICROBOT_DASHBOARD_URL) hosts.push(new URL(env.MICROBOT_DASHBOARD_URL).hostname);
    } catch {
        // an unparsable override is ignored by the allowlist; dashboard-session fails on it separately
    }
    return hosts;
}

function mainWindowPreferences(preloadPath) {
    return {
        preload: preloadPath,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webviewTag: true
    };
}

function isAllowedWebviewUrl(url, hosts) {
    try {
        const parsed = new URL(url);
        return parsed.protocol === 'https:' && hosts.includes(parsed.hostname);
    } catch {
        return false;
    }
}

function isHttps(url) {
    try {
        return new URL(url).protocol === 'https:';
    } catch {
        return false;
    }
}

/**
 * @param {{app: object, shell: object, log: object, getMainWindow: () => object, appFileUrl: string, hosts?: string[]}} deps
 * appFileUrl: the file URL of index.html, the only page the main window may show.
 */
function guardWebContents({ app, shell, log, getMainWindow, appFileUrl, hosts = webviewHosts() }) {
    app.on('web-contents-created', (_event, contents) => {
        const type = contents.getType();
        if (type === 'window') {
            // the main window does not exist yet when its web contents is created, so look it up on use
            contents.on('will-navigate', (event, url) => {
                if (getMainWindow()?.webContents !== contents) return;
                // the page may reload itself, nothing else
                let target = '';
                try {
                    const parsed = new URL(url);
                    parsed.hash = '';
                    target = parsed.href;
                } catch {
                    // unparsable: blocked below
                }
                if (target !== appFileUrl) event.preventDefault();
            });
            contents.on('will-attach-webview', (event, webPreferences, params) => {
                delete webPreferences.preload;
                delete webPreferences.preloadURL;
                webPreferences.nodeIntegration = false;
                webPreferences.nodeIntegrationInSubFrames = false;
                webPreferences.contextIsolation = true;
                webPreferences.webSecurity = true;
                // index.html declares the webview with an empty src and sets the real one later
                const src = params.src || '';
                if (src && src !== 'about:blank' && !isAllowedWebviewUrl(src, hosts)) {
                    event.preventDefault();
                    log.warn(`Blocked a webview from loading ${src}`);
                }
            });
            return;
        }
        if (type !== 'webview') return;
        contents.setWindowOpenHandler(({ url }) => {
            if (isHttps(url)) shell.openExternal(url);
            return { action: 'deny' };
        });
    });
}

module.exports = { DEFAULT_WEBVIEW_HOSTS, webviewHosts, mainWindowPreferences, isAllowedWebviewUrl, isHttps, guardWebContents };
