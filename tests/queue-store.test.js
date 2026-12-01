const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const createQueueStore = require('../libs/queue-store.js');
const { sanitizeRecipe, encodeProfile, journalFile, resumeEnv } = createQueueStore;

const ANVIL = 'net.runelite.client.plugins.microbot.anvilsmither.AnvilSmitherPlugin';

function tmpStore() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-store-'));
    let clock = 1000;
    const store = createQueueStore({
        fs,
        path,
        crypto,
        file: path.join(dir, 'queue-recipes.json'),
        historyFile: path.join(dir, 'queue-history.json'),
        now: () => clock++
    });
    return { store, dir };
}

const recipe = (extra = {}) => ({
    name: 'Smithing day',
    steps: [
        { kind: 'LOGIN', world: 'PROFILE' },
        { kind: 'PLUGIN', className: ANVIL, displayName: 'Anvil Smither', goals: [{ kind: 'XP_GAINED', skill: 'SMITHING', xp: 500 }, { kind: 'TIME', minMinutes: 120, maxMinutes: 180 }] },
        { kind: 'BREAK', minMinutes: 45, maxMinutes: 70, offline: true },
        { kind: 'REPEAT', fromStep: 0, times: 2 }
    ],
    whenFinished: { kind: 'LOG_OUT' },
    freshRandomEachRun: true,
    ...extra
});

describe('queue store', () => {
    test('saves, lists and deletes recipes atomically', () => {
        const { store, dir } = tmpStore();
        const saved = store.saveRecipe(recipe());
        expect(saved.ok).toBe(true);
        expect(saved.recipe.id).toMatch(/^[a-f0-9-]{36}$/);
        expect(store.listRecipes()).toHaveLength(1);
        const updated = store.saveRecipe({ ...saved.recipe, name: 'Renamed' });
        expect(updated.recipe.id).toBe(saved.recipe.id);
        expect(store.listRecipes().map((r) => r.name)).toEqual(['Renamed']);
        expect(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
        expect(store.deleteRecipe(saved.recipe.id)).toBe(true);
        expect(store.deleteRecipe('nope')).toBe(false);
        expect(store.listRecipes()).toEqual([]);
    });

    test('a recipes or history file that cannot be read is never written over', () => {
        const { store, dir } = tmpStore();
        const recipes = path.join(dir, 'queue-recipes.json');
        const history = path.join(dir, 'queue-history.json');
        // a half-written or locked file reads as an error, not as "no recipes yet"
        fs.writeFileSync(recipes, '[{"id":"a", "name":');
        fs.writeFileSync(history, '{oops');
        expect(store.saveRecipe(recipe())).toEqual({ ok: false, error: expect.stringMatching(/could not be read/) });
        expect(() => store.deleteRecipe('a')).toThrow();
        store.addHistory({ runId: 'r1', result: 'DONE' });
        expect(fs.readFileSync(recipes, 'utf8')).toBe('[{"id":"a", "name":');
        expect(fs.readFileSync(history, 'utf8')).toBe('{oops');
    });

    test('a stored entry that today\'s rules reject stays in the file when another is saved', () => {
        const { store, dir } = tmpStore();
        const recipes = path.join(dir, 'queue-recipes.json');
        fs.writeFileSync(recipes, JSON.stringify([{ id: 'old', name: 'Old', steps: [{ kind: 'FUTURE_KIND' }] }]));
        expect(store.listRecipes()).toEqual([]);
        expect(store.saveRecipe(recipe()).ok).toBe(true);
        expect(JSON.parse(fs.readFileSync(recipes, 'utf8')).map((r) => r.id)).toContain('old');
    });

    test('a bad recipe is not saved', () => {
        const { store } = tmpStore();
        const result = store.saveRecipe({ name: 'x', steps: [] });
        expect(result.ok).toBe(false);
        expect(result.error).toBeTruthy();
    });

    test('a corrupt recipe file reads as empty', () => {
        const { store, dir } = tmpStore();
        fs.writeFileSync(path.join(dir, 'queue-recipes.json'), '{not json');
        expect(store.listRecipes()).toEqual([]);
    });

    test('history keeps the last 200, newest first', () => {
        const { store } = tmpStore();
        for (let i = 0; i < 205; i++) store.addHistory({ runId: `r${i}`, account: 'Brassbot', recipeName: 'x', result: 'DONE' });
        const history = store.listHistory();
        expect(history).toHaveLength(200);
        expect(history[0].runId).toBe('r204');
        expect(history[0].endedAt).toBeGreaterThan(0);
    });

    test('the sanitiser drops unknown and prototype keys', () => {
        const raw = JSON.parse(JSON.stringify(recipe()));
        raw.evil = 'x';
        raw.steps[1].shell = 'rm -rf';
        raw.steps[1].goals[0].extra = 1;
        const polluted = JSON.parse('{"__proto__": {"polluted": true}, "name": "p", "steps": [{"kind": "LOGIN", "world": "PROFILE"}], "whenFinished": {"kind": "STAY_IN"}}');
        const clean = sanitizeRecipe(raw).recipe;
        expect(clean.evil).toBeUndefined();
        expect(clean.steps[1].shell).toBeUndefined();
        expect(clean.steps[1].goals[0].extra).toBeUndefined();
        expect(clean.steps[1].goals[0]).toEqual({ kind: 'XP_GAINED', skill: 'SMITHING', xp: 500 });
        expect(sanitizeRecipe(polluted).recipe.polluted).toBeUndefined();
        expect({}.polluted).toBeUndefined();
    });

    test('the sanitiser rejects bad shapes', () => {
        const bad = (mutate) => {
            const r = JSON.parse(JSON.stringify(recipe()));
            mutate(r);
            return sanitizeRecipe(r).error;
        };
        expect(bad((r) => { r.steps = Array(51).fill({ kind: 'LOGIN', world: 'PROFILE' }); })).toBeTruthy();
        expect(bad((r) => { r.steps[0].kind = 'NUKE'; })).toBeTruthy();
        expect(bad((r) => { r.steps[1].className = 'not a class'; })).toBeTruthy();
        expect(bad((r) => { r.steps[2].minMinutes = 90; })).toBeTruthy();
        expect(bad((r) => { r.steps[3].times = 1.5; })).toBeTruthy();
        expect(bad((r) => { r.steps[1].goals = Array(11).fill({ kind: 'TIME', minMinutes: 1, maxMinutes: 2 }); })).toBeTruthy();
        expect(bad((r) => { r.whenFinished = { kind: 'EXPLODE' }; })).toBeTruthy();
        expect(bad((r) => { r.name = 5; })).toBeTruthy();
        expect(sanitizeRecipe(null).error).toBeTruthy();
    });

    test('profile file names match the client', () => {
        expect(encodeProfile('Mainbot#')).toBe('Mainbot_23');
        expect(encodeProfile('a b')).not.toBe(encodeProfile('a_b'));
        expect(encodeProfile('')).toBe('_');
        expect(encodeProfile('a\u{1F600}')).toBe('a_D83D_DE00'); // UTF-16 units, as Java's chars
        expect(journalFile('/home/u', 'Mainbot#')).toBe(path.join('/home/u', '.runelite', 'microbot-queue', 'Mainbot_23.json'));
    });

    test('only a queue-resume id with a UUID value passes into a launch', () => {
        const id = '0b5f2a8e-1111-4222-8333-944455556666';
        expect(resumeEnv({ MICROBOT_QUEUE_RESUME: id })).toEqual({ MICROBOT_QUEUE_RESUME: id });
        expect(resumeEnv({ MICROBOT_QUEUE_RESUME: 'x; rm -rf /' })).toEqual({});
        expect(resumeEnv({ PATH: 'C:/evil', MICROBOT_QUEUE_RESUME: id })).toEqual({ MICROBOT_QUEUE_RESUME: id });
        expect(resumeEnv(undefined)).toEqual({});
    });

    test('history never holds the same run twice', () => {
        const { store } = tmpStore();
        store.addHistory({ runId: 'r1', result: 'DONE' });
        store.addHistory({ runId: 'r1', result: 'DONE' });
        expect(store.listHistory()).toHaveLength(1);
    });
});
