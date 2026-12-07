const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSecretFile } = require('../libs/secret-file.js');
const { createAccountStore } = require('../libs/account-store.js');
const { createProxyVault, proxyVaultFor } = require('../libs/proxy-vault.js');
const setupAccounts = require('../libs/accounts-loader.js');
const setupProperties = require('../libs/properties.js');

const fakeStorage = (overrides = {}) => ({
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (value) => Buffer.from(value).reverse(),
    decryptString: (buffer) => Buffer.from(buffer).reverse().toString(),
    ...overrides
});

const ACCOUNTS = [
    { accountId: '1001', displayName: 'Zezima', sessionId: 'session-zezima', createdOn: '2026-01-02T00:00:00.000Z', proxyIp: '10.0.0.1:1080:bob:hunter2' },
    { accountId: '1002', displayName: 'Lynx', sessionId: 'session-lynx', createdOn: '2026-01-01T00:00:00.000Z', profile: 'Alt' }
];

const makeLog = () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() });
const allLogged = (log) => JSON.stringify([log.info.mock.calls, log.warn.mock.calls, log.error.mock.calls]);

class FakeIpcMain {
    constructor() {
        this.handlers = {};
    }

    handle(channel, fn) {
        this.handlers[channel] = fn;
    }
}

describe('secret storage', () => {
    let dir;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secret-storage-'));
    });

    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const plain = () => path.join(dir, 'accounts.json');
    const enc = () => path.join(dir, 'accounts.enc');
    const seedPlain = () => fs.writeFileSync(plain(), JSON.stringify(ACCOUNTS, null, 2));

    describe('secret-file', () => {
        test('round-trips a value, and a missing file reads as null', () => {
            const secret = createSecretFile({ safeStorage: fakeStorage() });
            const file = path.join(dir, 'x.enc');
            expect(secret.read(file)).toBeNull();
            secret.write(file, { token: 'abc' });
            expect(fs.readFileSync(file, 'utf8')).not.toContain('token');
            expect(secret.read(file)).toEqual({ token: 'abc' });
        });

        test('refuses to write when encryption is unavailable or plain text only', () => {
            const file = path.join(dir, 'x.enc');
            for (const safeStorage of [
                fakeStorage({ isEncryptionAvailable: () => false }),
                fakeStorage({ getSelectedStorageBackend: () => 'basic_text' }),
                undefined
            ]) {
                const secret = createSecretFile({ safeStorage });
                expect(secret.available()).toBe(false);
                expect(() => secret.write(file, { a: 1 })).toThrow(/not available/);
                expect(fs.existsSync(file)).toBe(false);
            }
        });
    });

    describe('account store', () => {
        const store = (safeStorage = fakeStorage(), log = makeLog()) => createAccountStore({ fs, microbotDir: dir, safeStorage, log });

        test('migration keeps every account and removes the plaintext file', () => {
            seedPlain();
            expect(store().read()).toEqual(ACCOUNTS);
            expect(fs.existsSync(plain())).toBe(false);
            expect(fs.readFileSync(enc(), 'utf8')).not.toContain('session-zezima');
            expect(store().read()).toEqual(ACCOUNTS);
        });

        test('a second instance reads what the first one wrote', () => {
            store().write(ACCOUNTS);
            const second = store();
            expect(second.read()).toEqual(ACCOUNTS);
            second.write([ACCOUNTS[1]]);
            expect(store().read()).toEqual([ACCOUNTS[1]]);
        });

        test('a failed encrypted write leaves the plaintext file untouched', () => {
            seedPlain();
            const before = fs.readFileSync(plain(), 'utf8');
            const log = makeLog();
            const broken = fakeStorage({ encryptString: () => { throw new Error('keychain locked'); } });
            expect(store(broken, log).read()).toEqual(ACCOUNTS);
            expect(fs.readFileSync(plain(), 'utf8')).toBe(before);
            expect(fs.existsSync(enc())).toBe(false);
            expect(fs.readdirSync(dir)).toEqual(['accounts.json']);
            expect(allLogged(log)).not.toContain('session-');
        });

        test('a migration whose copy does not read back equal keeps the plaintext file', () => {
            seedPlain();
            const lossy = fakeStorage({ decryptString: () => '[]' });
            expect(store(lossy).read()).toEqual(ACCOUNTS);
            expect(fs.existsSync(plain())).toBe(true);
            expect(fs.existsSync(enc())).toBe(false);
        });

        test('a failed write over an encrypted file keeps the old accounts', () => {
            const good = store();
            good.write(ACCOUNTS);
            const broken = fakeStorage({ encryptString: () => { throw new Error('keychain locked'); } });
            expect(() => store(broken).write([])).toThrow('keychain locked');
            expect(good.read()).toEqual(ACCOUNTS);
        });

        test('encrypted accounts are never hidden or overwritten while encryption is unavailable', () => {
            store().write(ACCOUNTS);
            const locked = store(fakeStorage({ isEncryptionAvailable: () => false }));
            expect(() => locked.read()).toThrow(/secure storage is not available/i);
            expect(() => locked.write([{ accountId: '9' }])).toThrow(/secure storage is not available/i);
            expect(() => locked.remove()).toThrow(/secure storage is not available/i);
            expect(fs.existsSync(plain())).toBe(false);
            expect(store().read()).toEqual(ACCOUNTS);
        });

        test('both files present: merged by accountId, encrypted copy wins, plaintext removed', () => {
            store().write([{ ...ACCOUNTS[0], displayName: 'Encrypted' }]);
            fs.writeFileSync(plain(), JSON.stringify([{ ...ACCOUNTS[0], displayName: 'Plain' }, ACCOUNTS[1]]));
            const merged = store().read();
            expect(merged.map((a) => `${a.accountId}:${a.displayName}`)).toEqual(['1001:Encrypted', '1002:Lynx']);
            expect(fs.existsSync(plain())).toBe(false);
            expect(store().read()).toEqual(merged);
        });

        test('a plaintext file that cannot be removed still returns the accounts', () => {
            seedPlain();
            const log = makeLog();
            const stuck = { ...fs, unlinkSync: () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); } };
            const result = createAccountStore({ fs: stuck, microbotDir: dir, safeStorage: fakeStorage(), log }).read();
            expect(result).toEqual(ACCOUNTS);
            expect(fs.existsSync(enc())).toBe(true);
            expect(log.warn).toHaveBeenCalledTimes(1);
            expect(allLogged(log)).not.toContain('session-');
            expect(store().read()).toEqual(ACCOUNTS);
            expect(fs.existsSync(plain())).toBe(false);
        });

        test('remove sets an undecryptable file aside and deletes a readable one', () => {
            store().write(ACCOUNTS);
            fs.writeFileSync(enc(), 'not encrypted data');
            fs.writeFileSync(`${enc()}.bad`, 'older');
            store().remove();
            expect(fs.existsSync(enc())).toBe(false);
            expect(fs.readFileSync(`${enc()}.bad`, 'utf8')).toBe('not encrypted data');
            store().write(ACCOUNTS);
            store().remove();
            expect(fs.existsSync(enc())).toBe(false);
            expect(fs.readFileSync(`${enc()}.bad`, 'utf8')).toBe('not encrypted data');
        });

        test('without encryption the plaintext file keeps working and nothing is lost', () => {
            seedPlain();
            const log = makeLog();
            const unavailable = store(fakeStorage({ isEncryptionAvailable: () => false }), log);
            expect(unavailable.read()).toEqual(ACCOUNTS);
            unavailable.write([...ACCOUNTS, { accountId: '1003', sessionId: 'session-new' }]);
            expect(unavailable.read()).toHaveLength(3);
            expect(fs.existsSync(enc())).toBe(false);
            expect(log.warn).toHaveBeenCalledTimes(1);
            expect(allLogged(log)).not.toContain('session-');
        });
    });

    describe('what the renderer is given', () => {
        const setup = async (safeStorage = fakeStorage()) => {
            const ipcMain = new FakeIpcMain();
            await setupAccounts({ fs, path, microbotDir: dir, ipcMain, log: makeLog(), safeStorage });
            return ipcMain.handlers;
        };

        test.each([
            ['encrypted', fakeStorage()],
            ['plaintext fallback', fakeStorage({ isEncryptionAvailable: () => false })]
        ])('read-accounts has no sessionId and no proxy password (%s)', async (name, safeStorage) => {
            seedPlain();
            const accounts = await (await setup(safeStorage))['read-accounts']();
            expect(accounts.map((account) => account.accountId).sort()).toEqual(['1001', '1002']);
            accounts.forEach((account) => expect(account).not.toHaveProperty('sessionId'));
            const text = JSON.stringify(accounts);
            expect(text).not.toContain('session-');
            expect(text).not.toContain('hunter2');
            expect(text).not.toContain('bob');
            expect(accounts.find((account) => account.accountId === '1001').proxyIp).toMatch(/@10\.0\.0\.1:1080$/);
        });

        test('set-profile and delete keep the encrypted store and its sessions', async () => {
            seedPlain();
            const handlers = await setup();
            await handlers['set-profile-jagex']({}, '1002', 'Main');
            await handlers['delete-account']({}, '1001');
            const kept = createAccountStore({ fs, microbotDir: dir, safeStorage: fakeStorage(), log: makeLog() }).read();
            expect(kept).toEqual([{ ...ACCOUNTS[1], profile: 'Main' }]);
            expect(fs.existsSync(plain())).toBe(false);
        });
    });

    describe('saved proxies', () => {
        const FULL = '10.0.0.9:1080:alice:s3cret';

        const vaultAt = (safeStorage = fakeStorage()) => createProxyVault({ fs, microbotDir: dir, safeStorage, log: makeLog() });

        test('a placeholder hides the login and resolves back to it, also in a later vault', () => {
            const first = vaultAt();
            const placeholder = first.forFile({ proxyip: FULL }).proxyip;
            expect(placeholder).toMatch(/^socks5:\/\/saved-[0-9a-f]{12}:redacted-by-launcher@10\.0\.0\.9:1080$/);
            expect(placeholder).not.toContain('s3cret');
            expect(vaultAt().resolve(placeholder)).toBe(FULL);
        });

        test('two vaults on one file each keep the other\'s entries', () => {
            const one = vaultAt();
            const two = vaultAt();
            const a = one.forFile({ proxyip: FULL }).proxyip;
            const b = two.forFile({ proxyip: '10.0.0.8:1080:carol:pw2' }).proxyip;
            const fresh = vaultAt();
            expect(fresh.resolve(a)).toBe(FULL);
            expect(fresh.resolve(b)).toBe('10.0.0.8:1080:carol:pw2');
            expect(one.resolve(b)).toBe('10.0.0.8:1080:carol:pw2');
        });

        test('an unreadable vault file is never overwritten', () => {
            fs.writeFileSync(path.join(dir, 'proxies.enc'), 'garbage');
            const vault = vaultAt();
            const written = vault.forFile({ proxyip: FULL });
            expect(written.proxyip).toBe(FULL);
            expect(fs.readFileSync(path.join(dir, 'proxies.enc'), 'utf8')).toBe('garbage');
        });

        test('a username that looks like an old placeholder is an ordinary proxy', () => {
            const lookalike = 'socks5://saved-0123456789ab:hidden@10.0.0.7:1080';
            const vault = vaultAt();
            expect(vault.resolve(lookalike)).toBe(lookalike);
            const hidden = vault.forFile({ proxyip: lookalike }).proxyip;
            expect(hidden).not.toBe(lookalike);
            expect(vault.resolve(hidden)).toBe(lookalike);
        });

        test('a placeholder whose login is gone is refused, not passed on', () => {
            expect(() => vaultAt().resolve('socks5://saved-0123456789ab:redacted-by-launcher@10.0.0.7:1080')).toThrow(/no longer available/);
        });

        test('a proxy without a login is left as it is', () => {
            expect(vaultAt().redact('10.0.0.9:1080')).toBe('10.0.0.9:1080');
        });

        test('write-properties and read-properties keep the password out of the file and the renderer', async () => {
            const ipcMain = new FakeIpcMain();
            const log = makeLog();
            await setupProperties({ fs, path, microbotDir: dir, ipcMain, log, safeStorage: fakeStorage() });
            await ipcMain.handlers['write-properties']({}, { client: '1.0.0', proxyip: FULL, proxies: [{ name: 'a', address: FULL }] });
            const file = fs.readFileSync(path.join(dir, 'resource_versions.json'), 'utf8');
            expect(file).not.toContain('s3cret');
            expect(fs.existsSync(path.join(dir, 'proxies.enc'))).toBe(true);
            const read = await ipcMain.handlers['read-properties']();
            expect(JSON.stringify(read)).not.toContain('s3cret');
            expect(read.proxies[0].address).toBe(read.proxyip);
            // The renderer sends the placeholder back unchanged; the file keeps the same one.
            await ipcMain.handlers['write-properties']({}, read);
            expect(JSON.parse(fs.readFileSync(path.join(dir, 'resource_versions.json'), 'utf8')).proxyip).toBe(read.proxyip);
            expect(vaultAt().resolve(read.proxyip)).toBe(FULL);
        });

        test('a proxy login saved in plain text by an older launcher is moved into the vault on read', async () => {
            fs.writeFileSync(path.join(dir, 'resource_versions.json'), JSON.stringify({ proxyip: FULL, proxies: [{ name: '', address: FULL }] }));
            const ipcMain = new FakeIpcMain();
            await setupProperties({ fs, path, microbotDir: dir, ipcMain, log: makeLog(), safeStorage: fakeStorage() });
            const read = await ipcMain.handlers['read-properties']();
            expect(JSON.stringify(read)).not.toContain('s3cret');
            expect(fs.readFileSync(path.join(dir, 'resource_versions.json'), 'utf8')).not.toContain('s3cret');
            expect(vaultAt().resolve(read.proxyip)).toBe(FULL);
        });

        test('without encryption the file keeps the address, and the renderer still gets a placeholder', async () => {
            const ipcMain = new FakeIpcMain();
            const safeStorage = fakeStorage({ isEncryptionAvailable: () => false });
            await setupProperties({ fs, path, microbotDir: dir, ipcMain, log: makeLog(), safeStorage });
            await ipcMain.handlers['write-properties']({}, { proxyip: FULL, proxies: [{ name: '', address: FULL }] });
            expect(fs.readFileSync(path.join(dir, 'resource_versions.json'), 'utf8')).toContain('s3cret');
            expect(fs.existsSync(path.join(dir, 'proxies.enc'))).toBe(false);
            const read = await ipcMain.handlers['read-properties']();
            expect(JSON.stringify(read)).not.toContain('s3cret');
            await ipcMain.handlers['write-properties']({}, read);
            expect(JSON.parse(fs.readFileSync(path.join(dir, 'resource_versions.json'), 'utf8')).proxyip).toBe(FULL);
        });
    });

    describe('open-client by account id', () => {
        const fakeProcess = () => {
            const child = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.stderr.destroy = jest.fn();
            child.unref = jest.fn();
            child.kill = jest.fn();
            return child;
        };

        test('main looks the session and proxy login up itself', async () => {
            const safeStorage = fakeStorage();
            createAccountStore({ fs, microbotDir: dir, safeStorage, log: makeLog() }).write(ACCOUNTS);
            const launches = [];
            const handlers = {};
            const spawn = jest.fn((command, args, options) => {
                const child = fakeProcess();
                if (args.includes('-version')) {
                    setImmediate(() => {
                        child.stdout.emit('data', 'openjdk version "17.0.12"\n    java.version = 17.0.12\n    sun.arch.data.model = 64\n');
                        child.emit('close', 0);
                    });
                } else {
                    launches.push({ args, options });
                }
                return child;
            });
            await require('../libs/jar-executor')({
                spawn,
                path,
                fs,
                log: makeLog(),
                microbotDir: dir,
                safeStorage,
                startupWindowMs: 5,
                packageJson: { version: '3.2.27-test' },
                ipcMain: { handle: (name, fn) => { handlers[name] = fn; } },
                shell: { openExternal: jest.fn() },
                dialog: { showMessageBox: jest.fn(() => Promise.resolve({ response: 0 })) },
                writeCredentials: jest.fn()
            });
            const proxyPlaceholder = proxyVaultFor({ fs, microbotDir: dir, safeStorage, log: makeLog() }).redact(ACCOUNTS[0].proxyIp);

            expect(await handlers['open-client']({}, '9.9.9', { proxyIp: proxyPlaceholder }, '1001', '')).toEqual({ success: true });
            for (let i = 0; i < 200 && launches.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));

            expect(launches).toHaveLength(1);
            expect(launches[0].options.env.JX_SESSION_ID).toBe('session-zezima');
            expect(launches[0].options.env.JX_CHARACTER_ID).toBe('1001');
            // 9.9.9 is new enough to read the proxy from the environment, so it never reaches the command line.
            expect(launches[0].args.some((arg) => arg.startsWith('-proxy='))).toBe(false);
            expect(launches[0].options.env.MICROBOT_PROXY).toContain('bob:hunter2@10.0.0.1:1080');
            const dead = 'socks5://saved-0123456789ab:redacted-by-launcher@10.0.0.1:1080';
            expect(await handlers['open-client']({}, '9.9.9', { proxyIp: dead }, '1001', '')).toEqual({ error: expect.stringMatching(/no longer available/) });
            expect(launches).toHaveLength(1);
            expect(await handlers['open-client']({}, '9.9.9', null, 'nobody', '')).toEqual({ error: expect.stringMatching(/no longer saved/) });
            expect(await handlers['open-client']({}, '9.9.9', null, { accountId: '1001', sessionId: 'forged' }, '')).toEqual({ error: expect.stringMatching(/no longer saved/) });
        });
    });
});
