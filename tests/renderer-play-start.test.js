const fs = require('fs');
const path = require('path');
const vm = require('vm');

const PLAY = 'Play With Jagex Account';

function createElement(extra = {}) {
    const attributes = {};
    return {
        textContent: '',
        get innerText() {
            return this.textContent;
        },
        set innerText(value) {
            this.textContent = value;
        },
        set innerHTML(value) {
            this.textContent = value;
        },
        disabled: false,
        style: {},
        classList: { add() {}, remove() {}, contains: () => false },
        setAttribute: (name, value) => (attributes[name] = String(value)),
        removeAttribute: (name) => delete attributes[name],
        getAttribute: (name) => (name in attributes ? attributes[name] : null),
        addEventListener() {},
        ...extra
    };
}

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

describe('Play button while a client starts', () => {
    let context;
    let play;
    let loader;
    let elements;

    beforeEach(() => {
        play = createElement();
        play.textContent = PLAY;
        loader = createElement();
        elements = {
            play,
            'loader-container': loader,
            character: createElement({ value: 'a1' })
        };
        const noop = () => {};
        context = vm.createContext({
            window: { electron: { ipcRenderer: { receive: noop }, logError: noop }, addEventListener: noop },
            document: {
                getElementById: (id) => elements[id] || null,
                createElement: () => createElement(),
                querySelector: () => null,
                querySelectorAll: () => [],
                addEventListener: noop
            },
            console,
            getComputedStyle: () => ({ getPropertyValue: () => '' }),
            sessionStorage: { getItem: () => null, setItem: noop }
        });
        const source = fs.readFileSync(path.join(__dirname, '..', 'renderer.js'), 'utf8');
        vm.runInContext(source, context);
        vm.runInContext(`accounts = [{ accountId: 'a1', displayName: 'Alice' }];`, context);
        context.checkForOutdatedLaunch = jest.fn().mockResolvedValue(undefined);
    });

    test('shows who is starting, blocks a second click, then restores Play', async () => {
        const launch = deferred();
        context.openClient = jest.fn(() => launch.promise);

        const first = context.playButtonClickHandler();
        await Promise.resolve();
        expect(play.textContent).toBe('Starting Alice…');
        expect(play.disabled).toBe(true);
        expect(play.getAttribute('aria-busy')).toBe('true');

        await context.playButtonClickHandler();
        await Promise.resolve();
        expect(context.openClient).toHaveBeenCalledTimes(1);

        launch.resolve();
        await first;
        expect(play.textContent).toBe(PLAY);
        expect(play.disabled).toBe(false);
        expect(play.getAttribute('aria-busy')).toBeNull();
    });

    test('a failed launch still restores Play and lets the player try again', async () => {
        context.openClient = jest.fn(async () => {
            throw new Error('launch failed');
        });

        await expect(context.playButtonClickHandler()).rejects.toThrow('launch failed');
        expect(play.textContent).toBe(PLAY);
        expect(play.disabled).toBe(false);

        context.openClient = jest.fn().mockResolvedValue(undefined);
        await context.playButtonClickHandler();
        expect(context.openClient).toHaveBeenCalledTimes(1);
    });

    test('a label the account list changed meanwhile is kept', async () => {
        const launch = deferred();
        context.openClient = jest.fn(() => launch.promise);

        const pending = context.playButtonClickHandler();
        await Promise.resolve();
        play.textContent = 'Login Jagex Account';
        launch.resolve();
        await pending;
        expect(play.textContent).toBe('Login Jagex Account');
    });

    test('Play stays disabled after a launch while the version channel is switching', async () => {
        context.openClient = jest.fn(async () => {
            vm.runInContext('channelSwitching = true;', context);
        });
        await context.playButtonClickHandler();
        expect(play.disabled).toBe(true);
    });

    test('a failed client download hides the download box again', async () => {
        const electron = context.window.electron;
        electron.clientExists = jest.fn().mockResolvedValue(false);
        electron.downloadClient = jest.fn().mockResolvedValue({ error: 'offline' });
        electron.errorAlert = jest.fn();

        const result = await context.downloadClientIfNotExist('2.6.28');
        expect(result).toEqual({ exists: false });
        expect(electron.errorAlert).toHaveBeenCalledWith('offline');
        expect(loader.style.display).toBe('none');

        loader.style.display = 'block';
        electron.downloadClient = jest.fn().mockRejectedValue(new Error('ipc gone'));
        expect(await context.downloadClientIfNotExist('2.6.28')).toEqual({ exists: false });
        expect(electron.errorAlert).toHaveBeenLastCalledWith('ipc gone');
        expect(loader.style.display).toBe('none');
    });

    test('the login button is not guarded or relabelled', async () => {
        play.textContent = 'Login Jagex Account';
        context.runJagexLogin = jest.fn().mockResolvedValue(undefined);
        context.openClient = jest.fn();
        await context.playButtonClickHandler();
        expect(context.runJagexLogin).toHaveBeenCalledTimes(1);
        expect(context.openClient).not.toHaveBeenCalled();
        expect(play.textContent).toBe('Login Jagex Account');
    });
});
