const { app, BrowserWindow, dialog, shell, nativeImage, clipboard, safeStorage, session, Tray, Menu, Notification } = require('electron');
const path = require('path');
const fs = require('fs');
const axios = require('axios');
const https = require('https');
const { autoUpdater } = require('electron-updater');
const log = require('electron-log');
const { ipcMain } = require('electron');
const AdmZip = require('adm-zip');
const packageJson = require(path.join(__dirname, 'package.json'));
const { spawn } = require('child_process');
const { microbotDir, openLocation } = require(path.join(
    __dirname,
    'libs',
    'dir-module.js'
));

process.on('uncaughtException', (error) => {
    log.error('Uncaught Exception:', error);
});

let mainWindow = null;
let remoteStart = null;
let clientManager = null; // set in loadLibraries; the quit notice reads it

// Ensure the .microbot directory exists
if (!fs.existsSync(microbotDir)) {
    fs.mkdirSync(microbotDir);
}

const background = require(path.join(__dirname, 'libs', 'background-mode.js'))({
    app,
    ipcMain,
    Tray,
    Menu,
    nativeImage,
    Notification,
    log,
    fs,
    settingsFile: path.join(microbotDir, 'launcher-settings.json'),
    iconPath: path.join(__dirname, 'images', 'microbot_transparent.png'),
    getWindow: () => mainWindow
});

async function loadLibraries() {
    log.info('Loading libraries...');

    const ipcHandlersPath = path.join(__dirname, 'libs', 'ipc-handlers.js');

    try {
        log.info('Requiring ipc-handlers...');
        const handler = require(ipcHandlersPath);
        const deps = {
            AdmZip: AdmZip,
            axios: axios,
            ipcMain: ipcMain,
            microbotDir: microbotDir,
            packageJson: packageJson,
            path: path,
            log: log,
            spawn: spawn,
            dialog: dialog,
            shell: shell,
            clipboard: clipboard,
            projectDir: __dirname,
            fs: fs,
            app: app,
            mainWindow: mainWindow,
            launchQueue: require(path.join(__dirname, 'libs', 'launch-queue.js'))()
        };
        let apiAuth = null;
        try {
            const useMockAuth = process.env.MOCK_AUTH === '1' || process.env.MOCK_AUTH === 'true';
            if (useMockAuth) {
                require(path.join(__dirname, 'libs', 'mock-auth.js'))({ ipcMain, log });
            } else {
                apiAuth = require(path.join(__dirname, 'libs', 'api-auth.js'))({
                    ipcMain,
                    log,
                    axios,
                    fs,
                    safeStorage,
                    sessionFile: path.join(microbotDir, 'session.dat'),
                    captcha: require(path.join(__dirname, 'libs', 'captcha-window.js'))({
                        BrowserWindow,
                        shell,
                        getParent: () => mainWindow,
                        log,
                        openInBrowser: require(path.join(__dirname, 'libs', 'captcha-browser.js'))({
                            http: require('http'),
                            shell,
                            log
                        })
                    })
                });
            }
        } catch (authError) {
            log.error('Error setting up auth:', authError);
        }
        if (apiAuth) {
            try {
                require(path.join(__dirname, 'libs', 'dashboard-session.js'))({
                    ipcMain,
                    log,
                    session,
                    auth: apiAuth,
                    getWindow: () => mainWindow
                });
            } catch (dashboardError) {
                log.error('Error setting up the dashboard session:', dashboardError);
            }
            try {
                require(path.join(__dirname, 'libs', 'plan-proxies.js'))({ ipcMain, log, auth: apiAuth });
            } catch (planProxiesError) {
                log.error('Error setting up plan proxy IPs:', planProxiesError);
            }
        }
        try {
            const openClients = () => {
                background.showWindow();
                if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('client-manager:open');
            };
            const trayItems = (running) => [
                { label: 'Sessions', click: openClients },
                ...running.map((client) => ({
                    label: `Show ${privacy.on() ? `Account ${client.id}` : client.name}`,
                    click: () => deps.clientManager.control(client.id, 'show')
                }))
            ];
            // running clients survive a launcher restart; the file holds their tokens, so it is encrypted
            // Linux can fall back to a plaintext "basic_text" backend: tokens are then not kept at all
            const realEncryption = safeStorage.isEncryptionAvailable()
                && safeStorage.getSelectedStorageBackend?.() !== 'basic_text';
            const createClientManager = require(path.join(__dirname, 'libs', 'client-manager.js'));
            const clientStore = realEncryption
                ? createClientManager.fileStore({
                    file: path.join(microbotDir, 'managed-clients.dat'),
                    encrypt: (text) => safeStorage.encryptString(text),
                    decrypt: (buffer) => safeStorage.decryptString(buffer)
                })
                : null;
            const queueStore = require(path.join(__dirname, 'libs', 'queue-store.js'))({
                fs,
                path,
                crypto: require('crypto'),
                log,
                file: path.join(app.getPath('userData'), 'queue-recipes.json'),
                historyFile: path.join(app.getPath('userData'), 'queue-history.json')
            });
            deps.queueStore = queueStore;
            const privacy = require(path.join(__dirname, 'libs', 'privacy.js'))({ file: path.join(app.getPath('userData'), 'privacy.json'), log });
            ipcMain.handle('privacy:get', () => privacy.on());
            ipcMain.handle('privacy:set', (_event, on) => privacy.set(on === true));
            deps.clientManager = createClientManager({
                ipcMain,
                present: (list) => privacy.clients(list),
                log,
                store: clientStore,
                onOpenRequest: openClients,
                onClientsChanged: (running) => background.setTrayItems(trayItems(running))
            });
            background.setTrayItems(trayItems([]));
            clientManager = deps.clientManager;
            clientManager.setQueueStore(queueStore);
            // the same sessions as a local web page (127.0.0.1 only, keyed); a dashboard that fails to start never blocks the launcher
            try {
                // a phone on the same tailnet reaches the dashboard through Tailscale Serve; checked now and every minute
                const tailscale = require(path.join(__dirname, 'libs', 'tailscale.js'))({ log });
                tailscale.status().catch(() => {});
                setInterval(() => tailscale.status().catch(() => {}), 60000).unref?.();
                const webDashboard = require(path.join(__dirname, 'libs', 'web-dashboard.js'))({
                    clientManager: deps.clientManager,
                    log,
                    keyFile: path.join(app.getPath('userData'), 'web-dashboard.json'),
                    readTheme: () => require(path.join(__dirname, 'libs', 'theme-settings.js')).read(),
                    privacy,
                    tailnetHost: () => tailscale.host(),
                    queueStore: () => deps.queueStore,
                    launcher: () => deps.launcher || null
                });
                const ready = webDashboard.start();
                ready.catch((error) => log.error('Web dashboard did not start:', error));
                ipcMain.handle('web-dashboard:open', async () => {
                    await ready;
                    await shell.openExternal(webDashboard.url());
                    return { ok: true };
                });
                // phone access is remembered; Tailscale shares the dashboard only while the launcher runs
                const phoneFile = path.join(app.getPath('userData'), 'phone-access.json');
                const phoneOn = () => {
                    try { return JSON.parse(fs.readFileSync(phoneFile, 'utf8')).on === true; } catch { return false; }
                };
                const setPhoneOn = (on) => {
                    try { fs.writeFileSync(phoneFile, JSON.stringify({ on })); } catch (error) { log.warn(`Phone access setting not saved: ${error.message}`); }
                };
                ready.then(async () => {
                    // a crash skips will-quit, so sharing left on by a crashed run is switched off here
                    if (!phoneOn()) return tailscale.serveOff();
                    const status = await tailscale.status();
                    if (status.state === 'running' && status.https) await tailscale.serve(webDashboard.port());
                }).catch(() => {});
                // the sharing must not outlive the launcher: another program could take the port later
                app.on('will-quit', () => { if (phoneOn()) tailscale.serveOffNow(); });
                // 'check' says where Tailscale stands; 'setup' shares and copies the phone link; 'stop' stops sharing
                // and replaces the key, so links handed out before stop working
                ipcMain.handle('web-dashboard:phone', async (_event, action) => {
                    await ready;
                    if (action === 'stop') {
                        await tailscale.serveOff();
                        setPhoneOn(false);
                        webDashboard.rotateKey();
                        return { state: 'stopped' };
                    }
                    const status = await tailscale.status();
                    if (status.state !== 'running' || !status.host) return { state: status.state, on: phoneOn() };
                    if (!status.https) return { state: 'no-https', host: status.host, on: phoneOn() };
                    if (action !== 'setup') return { state: 'ready', host: status.host, on: phoneOn() };
                    const served = await tailscale.serve(webDashboard.port());
                    if (!served.ok) return { state: 'serve-failed', error: served.error };
                    // the name could have changed while sharing was switched on: copy the link for the name it has now
                    const link = webDashboard.phoneUrl();
                    if (!link) return { state: 'serve-failed', error: 'Tailscale disconnected while setting up. Try again.' };
                    setPhoneOn(true);
                    clipboard.writeText(link);
                    await shell.openExternal(`${webDashboard.url()}&phone`);
                    return { state: 'done', host: status.host };
                });
            } catch (dashboardError) {
                log.error('Error setting up the web dashboard:', dashboardError);
            }
            // development: MICROBOT_MANAGER_ADOPT=port:token,port:token lists clients that are already running
            if (process.env.DEBUG && process.env.MICROBOT_MANAGER_ADOPT) {
                process.env.MICROBOT_MANAGER_ADOPT.split(',').forEach((pair, index) => {
                    const [port, token] = pair.split(':');
                    deps.clientManager.adopt({ port, token, name: `Test client ${index + 1}` });
                });
            }
        } catch (managerError) {
            log.error('Error setting up the Clients view:', managerError);
        }
        try {
            deps.alerts = require(path.join(__dirname, 'libs', 'client-alerts.js'))({
                ipcMain,
                log,
                fs,
                safeStorage,
                auth: apiAuth,
                linksFile: path.join(microbotDir, 'alert-links.dat'),
                settingsFile: path.join(microbotDir, 'alert-profiles.json'),
                accountsFile: path.join(microbotDir, 'accounts.json')
            });
        } catch (alertsError) {
            log.error('Error setting up bot alerts:', alertsError);
        }
        if (apiAuth) {
            try {
                const loaderHome = path.join(require('os').homedir(), '.microbot', 'loader');
                const runelite = require(path.join(__dirname, 'libs', 'runelite-loader.js'))({
                    ipcMain,
                    log,
                    fs,
                    spawn,
                    axios,
                    auth: apiAuth,
                    alerts: deps.alerts,
                    microbotDir,
                    downloadsDir: path.join(loaderHome, 'downloads'),
                    agentJar: path.join(loaderHome, 'agent.jar'),
                    settingsFile: path.join(microbotDir, 'launcher-settings.json'),
                    launchQueue: deps.launchQueue,
                    dialog,
                    getWindow: () => mainWindow
                });
                require(path.join(__dirname, 'libs', 'session-recorder.js'))({
                    ipcMain,
                    log,
                    fs,
                    spawn,
                    auth: apiAuth,
                    runelite,
                    directory: loaderHome,
                    getWindow: () => mainWindow
                });
            } catch (loaderError) {
                log.error('Error setting up Microbot in RuneLite:', loaderError);
            }
        }
        if (typeof handler === 'function') {
            const launcher = await handler(deps);
            if (launcher) {
                // Restart, crash relaunch and the web page's Launch start clients through the launcher's own checks
                deps.launcher = launcher;
                if (deps.clientManager) deps.clientManager.setLauncher(launcher);
            }
            if (apiAuth && launcher) {
                try {
                    remoteStart = require(path.join(__dirname, 'libs', 'remote-start.js'))({
                        ipcMain,
                        log,
                        fs,
                        safeStorage,
                        axios,
                        auth: apiAuth,
                        alerts: deps.alerts,
                        background,
                        launchProfile: launcher.launchProfile,
                        launchAccount: launcher.launchAccount,
                        launchOptions: launcher.launchOptions,
                        listProxies: launcher.listProxies,
                        startOptions: launcher.startOptions,
                        settingsFile: path.join(microbotDir, 'launcher-settings.json'),
                        launcherFile: path.join(microbotDir, 'launcher-link.dat'),
                        launcherName: require('os').hostname(),
                        version: packageJson.version,
                        notify: (title, body) => {
                            if (Notification.isSupported()) new Notification({ title, body }).show();
                        }
                    });
                } catch (remoteStartError) {
                    log.error('Error setting up dashboard starts:', remoteStartError);
                }
            }
        } else {
            log.error('ipcHandlers does not export a function');
        }
        log.info('Done requiring ipcHandlers...');
    } catch (error) {
        log.error('Error requiring ipcHandlers:', error);
    }
}

async function createWindow() {
    // Create the main window, but don't show it yet
    mainWindow = new BrowserWindow({
        width: 1280,
        height: process.env.DEBUG !== 'true' ? 750 : 800,
        minWidth: 900,
        show: false, // Don't show the main window immediately
        title: 'Microbot Launcher',
        autoHideMenuBar: process.env.DEBUG !== 'true',
        icon: path.join(__dirname, 'images/microbot_transparent.ico'),
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            nodeIntegration: true,
            contextIsolation: true,
            webviewTag: true
        },
        titleBarStyle: process.env.DEBUG !== 'true' ? 'hidden' : '',
        frame: process.env.DEBUG === 'true'
    });
    background.attachWindow(mainWindow);

    if (process.platform === 'darwin') {
        mainWindow.setWindowButtonVisibility(false);
    }

    require(path.join(__dirname, 'libs', 'theme-settings.js')).register(ipcMain, log);
    require(path.join(__dirname, 'libs', 'theme-library.js')).register(ipcMain, shell, log, dialog, undefined, BrowserWindow);

    try {
        const extraHandlers = require(path.join(
            __dirname,
            'libs',
            'extra-ipc-handlers.js'
        ));
        if (typeof extraHandlers === 'function') {
            await extraHandlers(
                app,
                ipcMain,
                mainWindow,
                log,
                openLocation,
                (url) => shell.openExternal(url),
                () => background.close()
            );
        } else {
            log.error('extra-ipc-handlers does not export a function');
        }
    } catch (e) {
        log.error('Failed to load extra-ipc-handlers:', e);
    }

    await mainWindow.loadFile(path.join(__dirname, 'index.html'));
}

const launcherUpdater = require(path.join(__dirname, 'libs', 'launcher-updater.js')).registerLauncherUpdater({
    autoUpdater,
    ipcMain,
    log,
    send: (status) => mainWindow?.webContents.send('launcher-update', status),
    Notification,
    showWindow: () => background.showWindow(),
    beforeInstall: () => background.allowQuit()
});

app.on('web-contents-created', (_event, contents) => {
    if (contents.getType() !== 'webview') return;
    contents.setWindowOpenHandler(({ url }) => {
        if (/^https?:\/\//i.test(url)) shell.openExternal(url);
        return { action: 'deny' };
    });
    // Under reduced motion the site skips its 3D hero, which redraws every frame on the GPU the clients share.
    try {
        contents.debugger.attach();
        contents.debugger
            .sendCommand('Emulation.setEmulatedMedia', {
                features: [{ name: 'prefers-reduced-motion', value: 'reduce' }]
            })
            .catch((error) => log.warn(`Could not set reduced motion for the embedded site: ${error.message}`));
    } catch (error) {
        log.warn(`Could not set reduced motion for the embedded site: ${error.message}`);
    }
});

app.whenReady().then(async () => {
    log.info('App starting...');
    // Windows shows toasts only for an app with an AppUserModelID; the installer's shortcut uses the appId
    if (process.platform === 'win32') app.setAppUserModelId('com.microbot.launcher');
    if (!background.claimInstance()) {
        app.quit();
        return;
    }

    require(path.join(__dirname, 'libs', 'hwid-agent.js')).settleHwidSpoofChoice({
        fs,
        log,
        microbotDir,
        defaults: require(path.join(__dirname, 'libs', 'properties.js')).defaultProperties
    });
    await loadLibraries();
    await createWindow();
    background.start();
    remoteStart?.start();

    mainWindow.show();
    if (process.env.DEBUG !== 'true') launcherUpdater.watch(mainWindow);
});

// hidden clients keep running when the launcher closes; say where they are instead of letting them vanish.
// The quit waits until Windows has taken the notification (at most 2 s): an app that exits right after show() loses it.
let hiddenNoticeShown = false;
app.on('before-quit', (event) => {
    const hidden = clientManager?.hiddenCount?.() || 0;
    if (hidden === 0 || hiddenNoticeShown || !Notification.isSupported()) return;
    hiddenNoticeShown = true;
    event.preventDefault();
    const notice = new Notification({
        title: 'Microbot',
        body: `${hidden} client${hidden === 1 ? '' : 's'} keep${hidden === 1 ? 's' : ''} running hidden. Find ${hidden === 1 ? 'it' : 'them'} in the system tray, or reopen the launcher.`
    });
    let done = false;
    const finish = () => {
        if (done) return;
        done = true;
        app.quit();
    };
    notice.once('show', () => setTimeout(finish, 300));
    notice.once('failed', finish);
    setTimeout(finish, 2000);
    notice.show();
});

app.on('window-all-closed', function () {
    if (process.platform !== 'darwin') app.quit();
});
