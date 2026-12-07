const fs = require('fs');
const path = require('path');

describe('preload surface', () => {
    const preload = fs.readFileSync(path.join(__dirname, '..', 'preload.js'), 'utf8');

    test('has no generic channel passthrough', () => {
        expect(preload).not.toMatch(/ipcRenderer\s*:\s*\{/);
        expect(preload).not.toMatch(/\(channel[,)]/);
    });

    test('launches an account by id, not by account object', () => {
        expect(preload).toContain('openClient: (version, proxy, accountId,');
    });
});
