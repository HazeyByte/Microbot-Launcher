const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PROBE_OUTPUT = 'openjdk version "17.0.12"\n    java.version = 17.0.12\n    sun.arch.data.model = 64\n';

const fakeProcess = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stderr.destroy = jest.fn();
    child.unref = jest.fn();
    child.kill = jest.fn();
    return child;
};

const waitFor = async (predicate) => {
    for (let i = 0; i < 200 && !predicate(); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
};

// jar-executor with a fake spawn: Java probes answer 17, jar launches are recorded and never run.
async function createLaunchHarness() {
    const handlers = {};
    const launches = [];
    const microbotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-harness-'));
    const spawn = jest.fn((command, args, options) => {
        const child = fakeProcess();
        if (args.includes('-version')) {
            setImmediate(() => {
                child.stdout.emit('data', PROBE_OUTPUT);
                child.emit('close', 0);
            });
        } else {
            launches.push({ command, args, options });
        }
        return child;
    });
    const log = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const dialogs = [];
    const deps = {
        spawn,
        path,
        fs,
        log,
        microbotDir,
        startupWindowMs: 5,
        packageJson: { version: '3.2.27-test' },
        ipcMain: { handle: (name, fn) => { handlers[name] = fn; } },
        shell: { openExternal: jest.fn() },
        dialog: { showMessageBox: jest.fn((options) => { dialogs.push(options); return Promise.resolve({ response: 0 }); }) },
        writeCredentials: jest.fn()
    };
    await require('../../libs/jar-executor')(deps);
    const write = (name, content) => fs.writeFileSync(path.join(microbotDir, name), content);
    const account = { accountId: '1', sessionId: 'session', profile: 'Main', displayName: 'Zezima' };
    write('accounts.json', JSON.stringify([account]));
    const open = async (version, proxy = null, { ram = '', hwidSpoof } = {}) => {
        const result = await handlers['open-client']({}, version, proxy, account.accountId, ram, hwidSpoof);
        return result;
    };
    const opened = async (count) => {
        await waitFor(() => launches.length > count || dialogs.length > 0 || log.error.mock.calls.length > 0);
        return launches[count];
    };
    return { deps, handlers, launches, dialogs, log, microbotDir, write, open, opened, cleanup: () => fs.rmSync(microbotDir, { recursive: true, force: true }) };
}

module.exports = { createLaunchHarness, waitFor };
