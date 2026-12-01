const fs = require('fs');
const path = require('path');
const vm = require('vm');

const css = fs.readFileSync(path.join(__dirname, '..', 'css', 'styles.css'), 'utf8');
const rule = (selector) => css.slice(css.indexOf(`${selector} {`), css.indexOf('}', css.indexOf(`${selector} {`)));

function loadRenderer() {
    const noop = () => {};
    const context = vm.createContext({
        window: { electron: { ipcRenderer: { receive: noop }, logError: noop }, addEventListener: noop },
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
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'renderer.js'), 'utf8'), context);
    return context;
}

describe('the account picker shows each account\'s profile', () => {
    const { accountProfileHint, accountMatchesFilter, accountOptionName } = loadRenderer();

    test('names a profile only when it is not the default', () => {
        expect(accountProfileHint({ profile: 'Slayer' })).toBe('Slayer');
        expect(accountProfileHint({ profile: '  pvm ' })).toBe('pvm');
        expect(accountProfileHint({ profile: 'default' })).toBe('');
        expect(accountProfileHint({ profile: 'Default' })).toBe('');
        expect(accountProfileHint({})).toBe('');
        expect(accountProfileHint({ profile: 42 })).toBe('');
        expect(accountProfileHint({ displayName: 'Eliholt', profile: 'eliholt' })).toBe('');
        expect(accountProfileHint({ displayName: 'Brassbot', profile: 'Mainbot#' })).toBe('Mainbot#');
    });

    test('a row with a profile is announced as name, then profile', () => {
        expect(accountOptionName('Zezima', 'Slayer')).toBe('Select Zezima, profile Slayer');
        expect(accountOptionName('Zezima', '')).toBe('Select Zezima');
    });

    test('search matches the name or the profile', () => {
        const account = { displayName: 'Zezima', profile: 'Slayer' };
        expect(accountMatchesFilter(account, '')).toBe(true);
        expect(accountMatchesFilter(account, 'zez')).toBe(true);
        expect(accountMatchesFilter(account, 'slay')).toBe(true);
        expect(accountMatchesFilter(account, 'pvm')).toBe(false);
        expect(accountMatchesFilter({ displayName: 'Bob', profile: 'default' }, 'default')).toBe(false);
    });

    test('the profile line is small, muted and cut short like the name', () => {
        const meta = rule('.account-option-meta');
        expect(meta).toMatch(/color:\s*var\(--muted\)/);
        expect(meta).toMatch(/text-overflow:\s*ellipsis/);
        expect(meta).toMatch(/white-space:\s*nowrap/);
        expect(meta).not.toMatch(/#[0-9a-f]{3,6}/i);
    });
});
