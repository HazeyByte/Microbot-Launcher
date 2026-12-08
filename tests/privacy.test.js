const createPrivacy = require('../libs/privacy');

function memoryFs(initial) {
    const files = { ...initial };
    return { files, readFileSync: (f) => { if (!(f in files)) throw new Error('missing'); return files[f]; }, writeFileSync: (f, text) => { files[f] = text; } };
}

const clients = [{ id: '3', name: 'Brassbot', profile: 'Mainbot#', version: '2.6.70', status: { loggedIn: true, profile: 'Mainbot#', world: 407, player: { name: 'Brassbot', position: { x: 1, y: 2 } } } }];

describe('privacy mode', () => {
    test('off: everything passes through unchanged', () => {
        const privacy = createPrivacy({ file: 'p.json', fs: memoryFs() });
        expect(privacy.on()).toBe(false);
        expect(privacy.clients(clients)).toBe(clients);
    });

    test('on: no name or profile is left anywhere in what the pages get, and the rest is kept', () => {
        const fs = memoryFs();
        const privacy = createPrivacy({ file: 'p.json', fs });
        expect(privacy.set(true)).toBe(true);
        const shown = privacy.clients(clients);
        expect(JSON.stringify(shown)).not.toMatch(/Brassbot|Mainbot/);
        expect(shown[0]).toMatchObject({ id: '3', name: 'Account 3', version: '2.6.70', status: { loggedIn: true, world: 407, player: { position: { x: 1, y: 2 } } } });
        expect(clients[0].name).toBe('Brassbot');
        expect(JSON.stringify(privacy.history([{ runId: 'r', account: 'Brassbot', result: 'DONE' }]))).not.toMatch(/Brassbot/);
        const choices = privacy.choices({ accounts: [{ accountId: '42', name: 'Brassbot', profile: 'Mainbot#' }], versions: ['2.6.70'] });
        expect(choices).toEqual({ accounts: [{ accountId: '42', name: 'Account 1', profile: '' }], versions: ['2.6.70'] });
        // remembered by the next launcher
        expect(createPrivacy({ file: 'p.json', fs }).on()).toBe(true);
    });
});
