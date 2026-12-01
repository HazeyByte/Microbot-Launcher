const { draftValue, draftChanges, groupSettings, filterScripts } = require('../client-manager.js');

describe('script settings drafts', () => {
    test('a typed value becomes the right type, or a plain-English reason it cannot', () => {
        expect(draftValue({ type: 'boolean' }, true)).toEqual({ value: true });
        expect(draftValue({ type: 'int', min: 1, max: 28 }, '5')).toEqual({ value: 5 });
        expect(draftValue({ type: 'int', min: 1, max: 28 }, '29')).toEqual({ error: 'Must be 28 or less.' });
        expect(draftValue({ type: 'int', min: 1, max: 28 }, '0')).toEqual({ error: 'Must be 1 or more.' });
        expect(draftValue({ type: 'int' }, '2.5')).toEqual({ error: 'Must be a whole number.' });
        expect(draftValue({ type: 'int' }, '')).toEqual({ error: 'Must be a whole number.' });
        expect(draftValue({ type: 'int' }, '99999999999999999999')).toEqual({ error: 'Must be a whole number.' });
        expect(draftValue({ type: 'double', min: 0, max: 1 }, '0.25')).toEqual({ value: 0.25 });
        expect(draftValue({ type: 'double' }, 'abc')).toEqual({ error: 'Must be a number.' });
        expect(draftValue({ type: 'enum', options: [{ value: 'FAST' }, { value: 'SLOW' }] }, 'SLOW')).toEqual({ value: 'SLOW' });
        expect(draftValue({ type: 'enum', options: [{ value: 'FAST' }] }, 'NOPE')).toEqual({ error: 'Pick one of the listed options.' });
        expect(draftValue({ type: 'string' }, 'hello')).toEqual({ value: 'hello' });
        expect(draftValue({ type: 'string' }, 'x'.repeat(1001))).toEqual({ error: 'Must be 1000 characters or fewer.' });
        expect(draftValue({ type: 'unsupported' }, 'x')).toEqual({ error: 'Change this one in the client.' });
    });

    test('only settings that differ from what the client has count as changes', () => {
        const items = [{ key: 'bank', value: true }, { key: 'amount', value: 5 }, { key: 'mode', value: 'FAST' }];
        expect(draftChanges(items, {})).toEqual({});
        expect(draftChanges(items, { bank: true, amount: 6, gone: 1 })).toEqual({ amount: 6 });
        expect(draftChanges(items, { mode: 'SLOW', bank: false })).toEqual({ bank: false, mode: 'SLOW' });
    });

    test('settings are grouped by section in the client\'s order, loose ones first', () => {
        const config = {
            sections: [{ key: 'loot', name: 'Looting', position: 2 }, { key: 'combat', name: 'Combat', position: 1, closedByDefault: true }],
            items: [
                { key: 'b', name: 'B', section: 'loot', position: 2 },
                { key: 'a', name: 'A', section: 'loot', position: 1 },
                { key: 'x', name: 'X', section: null, position: 5 },
                { key: 'c', name: 'C', section: 'combat', position: 1 },
                { key: 'o', name: 'Orphan', section: 'missing', position: 0 }
            ]
        };
        expect(groupSettings(config).map((group) => [group.name, group.closed, group.items.map((item) => item.key)])).toEqual([
            ['General', false, ['o', 'x']],
            ['Combat', true, ['c']],
            ['Looting', false, ['a', 'b']]
        ]);
    });

    test('script search matches names, ignoring case and the [M] prefix', () => {
        const list = [{ id: 'a.F', name: '[M] Auto Fisher' }, { id: 'a.W', name: '[M] Auto Woodcutting' }, { id: 'a.T', name: 'Tempoross' }];
        expect(filterScripts(list, '').map((s) => s.id)).toEqual(['a.F', 'a.W', 'a.T']);
        expect(filterScripts(list, 'auto').map((s) => s.id)).toEqual(['a.F', 'a.W']);
        expect(filterScripts(list, 'm] auto f').map((s) => s.id)).toEqual([]);
        expect(filterScripts(list, 'TEMPO').map((s) => s.id)).toEqual(['a.T']);
    });
});
