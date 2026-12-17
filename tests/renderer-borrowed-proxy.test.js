const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ALICE = { accountId: 'a1', sessionId: 's1', displayName: 'Alice', proxyIp: '1.2.3.4:1080' };
const ALICE_ALT = { accountId: 'a2', sessionId: 's1', displayName: 'AliceAlt', proxyIp: '' };
const BOB = { accountId: 'b1', sessionId: 's2', displayName: 'Bob', proxyIp: '' };
const CARL = { accountId: 'c1', sessionId: 's3', displayName: 'Carl', proxyIp: '9.9.9.9:1080' };

describe('starting an account through another account\'s proxy', () => {
    let context;
    let electron;

    beforeEach(() => {
        const noop = () => {};
        electron = {
            ipcRenderer: { receive: noop },
            logError: noop,
            readProperties: async () => ({
                proxies: [{ name: 'Home DE', address: 'user:secret@1.2.3.4:1080' }, { name: '', address: '1.2.3.4:1080' }]
            }),
            showConfirmationDialog: jest.fn().mockResolvedValue(true)
        };
        context = vm.createContext({
            window: { electron, addEventListener: noop },
            document: {
                getElementById: () => null,
                createElement: () => ({}),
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
        context.__setAccounts = vm.runInContext('(list) => { accounts = list; }', context);
        context.__setAccounts([ALICE, ALICE_ALT, BOB, CARL]);
    });

    test('asks before starting an account without a proxy through another account\'s proxy', async () => {
        const ok = await context.confirmBorrowedProxy(BOB, ' 1.2.3.4:1080 ');
        expect(ok).toBe(true);
        expect(electron.showConfirmationDialog).toHaveBeenCalledTimes(1);
        const [message, detail, , noButton, yesButton] = electron.showConfirmationDialog.mock.calls[0];
        expect(message).toBe("Start Bob through Alice's proxy?");
        expect(detail).toContain('1.2.3.4:1080');
        expect(detail).not.toContain('secret');
        expect(noButton).toBe('Cancel');
        expect(yesButton).toBe('Start anyway');
    });

    test('uses the saved proxy name when the address matches exactly', async () => {
        context.__setAccounts([{ ...ALICE, proxyIp: 'user:secret@1.2.3.4:1080' }, BOB]);
        await context.confirmBorrowedProxy(BOB, 'user:secret@1.2.3.4:1080');
        const [, detail] = electron.showConfirmationDialog.mock.calls[0];
        expect(detail).toContain('Home DE');
        expect(detail).not.toContain('secret');
    });

    test('Cancel, or a dialog that fails, does not start the client', async () => {
        electron.showConfirmationDialog.mockResolvedValueOnce(false);
        expect(await context.confirmBorrowedProxy(BOB, '1.2.3.4:1080')).toBe(false);
        electron.showConfirmationDialog.mockResolvedValueOnce({ error: 'no window' });
        expect(await context.confirmBorrowedProxy(BOB, '1.2.3.4:1080')).toBe(false);
    });

    test('no question for the account\'s own proxy, a plain saved proxy, no proxy, or the same Jagex login', async () => {
        expect(await context.confirmBorrowedProxy(ALICE, '1.2.3.4:1080')).toBe(true);
        expect(await context.confirmBorrowedProxy(CARL, '1.2.3.4:1080')).toBe(true);
        expect(await context.confirmBorrowedProxy(BOB, '5.5.5.5:1080')).toBe(true);
        expect(await context.confirmBorrowedProxy(BOB, '')).toBe(true);
        expect(await context.confirmBorrowedProxy(ALICE_ALT, '1.2.3.4:1080')).toBe(true);
        expect(electron.showConfirmationDialog).not.toHaveBeenCalled();
    });

    test('accounts without a session id are still compared', async () => {
        context.__setAccounts([{ ...ALICE, sessionId: undefined }, { ...BOB, sessionId: undefined }]);
        await context.confirmBorrowedProxy({ ...BOB, sessionId: undefined }, '1.2.3.4:1080');
        expect(electron.showConfirmationDialog).toHaveBeenCalledTimes(1);
    });

    test('Play stops before starting the client when the player cancels', async () => {
        const elements = {
            'proxy-ip': { value: '1.2.3.4:1080' },
            character: { value: 'b1' },
            'loader-container': { style: {} }
        };
        context.document.getElementById = (id) => elements[id] || null;
        context.resolveLaunchVersion = async () => '2.6.28';
        context.recordClientUse = jest.fn().mockResolvedValue(undefined);
        electron.openClient = jest.fn().mockResolvedValue({ success: true });

        electron.showConfirmationDialog.mockResolvedValueOnce(false);
        await context.openClient();
        expect(electron.openClient).not.toHaveBeenCalled();

        await context.openClient();
        expect(electron.openClient).toHaveBeenCalledTimes(1);
        expect(electron.openClient.mock.calls[0][1]).toEqual({ proxyIp: '1.2.3.4:1080' });
    });
});
