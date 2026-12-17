const { isQueueReady, rangeText, goalText, stepChips, newStep, moveStep, removeStep, estimateStarts, progressSentence, announceKey, preflight, staleEdit, pageSignature } = require('../libs/web-dashboard-queue.js');

const plugin = (className, goals = []) => ({ kind: 'PLUGIN', className, goals });
const brk = (min, max) => ({ kind: 'BREAK', minMinutes: min, maxMinutes: max, offline: true });
const ANVIL = 'net.irk.AnvilSmitherPlugin';

describe('queue page helpers', () => {
    test('queue-ready is the user list plus every [irk] plugin', () => {
        expect(isQueueReady('Anvil Smither')).toBe(true);
        expect(isQueueReady('Herbi Hunter')).toBe(true);
        expect(isQueueReady('Motherlode Mine')).toBe(true);
        expect(isQueueReady('[irk] Tempoross')).toBe(true);
        expect(isQueueReady('Blast Furnace')).toBe(false);
        expect(isQueueReady(undefined)).toBe(false);
    });

    test('ranges and goals read like the mockup', () => {
        expect(rangeText(45, 70)).toBe('45–70 min');
        expect(rangeText(120, 180)).toBe('2–3 h');
        expect(rangeText(30, 30)).toBe('30 min');
        expect(goalText({ kind: 'SKILL_LEVEL', skill: 'SMITHING', level: 85 })).toBe('Until 85 Smithing');
        expect(goalText({ kind: 'XP_GAINED', skill: 'MINING', xp: 10000 })).toBe('+10,000 Mining XP');
        expect(goalText({ kind: 'ITEM_COUNT', itemId: 2361, itemName: 'Adamantite bar', count: 5000, where: 'BANK' })).toBe('5,000 Adamantite bar (bank)');
        expect(stepChips({ kind: 'LOGIN', world: 'RANDOM_MEMBERS', avoidCrowded: true })).toEqual(['Random members', 'Avoid crowded']);
        expect(stepChips({ kind: 'HOP', world: 'SPECIFIC', worldId: 330 })).toEqual(['World 330']);
        expect(stepChips(plugin(ANVIL))).toEqual(['Until it stops itself']);
        expect(stepChips({ kind: 'REPEAT', fromStep: 1, times: 2 })).toEqual(['Back to step 2', '2×']);
    });

    test('a new Repeat as the first step is marked invalid', () => {
        expect(newStep('REPEAT', 0).invalid).toBe(true);
        expect(newStep('REPEAT', 2).invalid).toBeUndefined();
        expect(newStep('NOPE')).toBeNull();
    });

    test('moves keep each Repeat pointing at the same step', () => {
        const steps = [{ kind: 'LOGIN', world: 'PROFILE' }, plugin(ANVIL), brk(5, 9), { kind: 'REPEAT', fromStep: 1, times: 2 }];
        const moved = moveStep(steps, 2, 0);
        expect(moved.steps.map((s) => s.kind)).toEqual(['BREAK', 'LOGIN', 'PLUGIN', 'REPEAT']);
        expect(moved.steps[3].fromStep).toBe(2);
        // a Repeat can't end up before the step it goes back to
        expect(moveStep(steps, 3, 1).error).toMatch(/earlier step/);
        expect(moveStep(steps, 0, 0).error).toBeTruthy();
        expect(moveStep(steps, 0, 9).error).toBeTruthy();
    });

    test('steps that ran or are running cannot move, and nothing moves above them', () => {
        const steps = [plugin(ANVIL), brk(5, 9), { kind: 'LOGOUT' }];
        expect(moveStep(steps, 0, 1, 1).error).toMatch(/can't move/);
        expect(moveStep(steps, 2, 0, 1).error).toMatch(/can't move/);
        expect(moveStep(steps, 2, 1, 1).steps.map((s) => s.kind)).toEqual(['PLUGIN', 'LOGOUT', 'BREAK']);
    });

    test('removing the step a Repeat points at moves it to the next one; removing a locked step is refused', () => {
        const steps = [{ kind: 'LOGIN', world: 'PROFILE' }, plugin(ANVIL), brk(5, 9), { kind: 'REPEAT', fromStep: 1, times: 2 }];
        expect(removeStep(steps, 1).steps[2]).toEqual({ kind: 'REPEAT', fromStep: 1, times: 2 });
        expect(removeStep(steps, 0).steps[2].fromStep).toBe(0);
        expect(removeStep([plugin(ANVIL), { kind: 'REPEAT', fromStep: 0, times: 2 }], 0).error).toMatch(/earlier step/);
        expect(removeStep(steps, 0, 2).error).toMatch(/can't be removed/);
    });

    test('estimated starts add up known durations and stop at an open goal', () => {
        const steps = [{ kind: 'LOGIN', world: 'PROFILE' }, plugin(ANVIL, [{ kind: 'TIME', minMinutes: 60, maxMinutes: 120 }]), brk(10, 20), plugin(ANVIL), { kind: 'LOGOUT' }];
        const starts = estimateStarts(steps, 0, 0);
        expect(starts.slice(0, 4)).toEqual([0, 60000, 60000 + 90 * 60000, 60000 + 105 * 60000]);
        expect(starts[4]).toBeNull();
        // rolled times from the client win, and the current step uses its time left
        expect(estimateStarts(steps, 1, 0, { 'step:2': 12 }, 30 * 60000).slice(1, 4)).toEqual([0, 30 * 60000, 42 * 60000]);
    });

    test('progress is spoken as one sentence, only when the step or the 10% band changes', () => {
        const status = { state: 'RUNNING', runId: 'r', label: 'Anvil Smither', stepIndex: 1, stepCount: 7, goals: [{ label: 'Smithing 85', percent: 62 }], etaMs: 41 * 60000 };
        expect(progressSentence(status)).toBe('Anvil Smither, step 2 of 7, 62% to Smithing 85, 41 min left.');
        expect(announceKey(status)).toBe(announceKey({ ...status, goals: [{ label: 'Smithing 85', percent: 68 }] }));
        expect(announceKey(status)).not.toBe(announceKey({ ...status, goals: [{ label: 'Smithing 85', percent: 71 }] }));
        expect(progressSentence({ state: 'HOLDING', label: 'Anvil Smither', holdReason: "You're playing - the queue is waiting" })).toMatch(/waiting/);
        expect(progressSentence({ state: 'IDLE' })).toBe('');
    });

    test('pre-flight names missing and untested plugins and a Repeat with nothing behind it', () => {
        const scripts = [{ id: ANVIL, name: 'Anvil Smither' }, { id: 'a.b.BlastFurnace', name: 'Blast Furnace' }];
        const ok = preflight({ steps: [plugin(ANVIL)] }, scripts);
        expect(ok.every((c) => c.ok)).toBe(true);
        expect(ok[0].title).toBe('All plugins installed');
        const untested = preflight({ steps: [plugin('a.b.BlastFurnace')] }, scripts);
        expect(untested.some((c) => c.warn && /Blast Furnace is untested/.test(c.title))).toBe(true);
        const missing = preflight({ steps: [plugin('a.b.Gone')] }, scripts);
        expect(missing.some((c) => !c.ok && /not installed/.test(c.title))).toBe(true);
        expect(preflight({ steps: [plugin('')] }, scripts).some((c) => !c.ok)).toBe(true);
        expect(preflight({ steps: [{ ...newStep('REPEAT', 0) }] }, scripts).some((c) => !c.ok)).toBe(true);
        // a fallback plugin is checked too
        expect(preflight({ steps: [brk(5, 9)], whenFinished: { kind: 'FALLBACK_PLUGIN', fallbackClassName: 'a.b.Gone' } }, scripts).some((c) => !c.ok)).toBe(true);
        // plugins not listed yet: the client checks at start
        expect(preflight({ steps: [plugin(ANVIL)] }, undefined).every((c) => c.ok)).toBe(true);
    });

    test('an edit made on an older view of a running queue is refused, not applied somewhere else', () => {
        const opened = { runId: 'r1', from: 3 };
        expect(staleEdit(opened, { state: 'RUNNING', runId: 'r1', stepIndex: 2 })).toBeNull();
        // the queue reached the edited part while the editor was open
        expect(staleEdit(opened, { state: 'RUNNING', runId: 'r1', stepIndex: 3 })).toMatch(/started/);
        // another run (or another account) now
        expect(staleEdit(opened, { state: 'RUNNING', runId: 'r2', stepIndex: 0 })).toMatch(/changed/);
        expect(staleEdit(opened, { state: 'DONE', runId: 'r1', stepIndex: 2 })).toMatch(/changed/);
        // a draft edit is never stale
        expect(staleEdit({ runId: null, from: 0 }, null)).toBeNull();
    });

    test('the page redraws only when what it shows changed', () => {
        const status = { state: 'RUNNING', runId: 'r', stepIndex: 1, goals: [{ label: 'x', percent: 40 }], etaMs: 600000, recipe: { steps: [] } };
        const views = [{ id: 'c1', name: 'A', state: 'running' }];
        const a = pageSignature(status, 'c1', true, views);
        expect(pageSignature({ ...status }, 'c1', true, [...views])).toBe(a);
        expect(pageSignature({ ...status, goals: [{ label: 'x', percent: 41 }] }, 'c1', true, views)).not.toBe(a);
        expect(pageSignature(status, 'c1', false, views)).not.toBe(a);
        expect(pageSignature(status, 'c1', true, [...views, { id: 'c2', name: 'B', state: 'idle' }])).not.toBe(a);
        // the time left ticks every poll; it is redrawn by the minute, not by the millisecond
        expect(pageSignature({ ...status, etaMs: 590000 }, 'c1', true, views)).toBe(a);
    });

    test('a stopped queue is spoken with its reason', () => {
        expect(progressSentence({ state: 'STOPPED', failure: 'Stopped by you' })).toBe('The queue stopped: Stopped by you.');
    });

    test('waiting for you is spoken with the reason and what to do', () => {
        expect(progressSentence({ state: 'HOLDING', waitingForUser: true, holdReason: 'Out of mithril bars' }))
            .toBe('The queue is waiting for you: Out of mithril bars. Resume, Skip or Stop.');
    });

    test('pre-flight says what happens to a plugin step with no goal', () => {
        const scripts = [{ id: ANVIL, name: 'Anvil Smither' }];
        const checks = preflight({ steps: [plugin(ANVIL)] }, scripts);
        expect(checks.some((c) => c.warn && /no goal/i.test(c.title) && /waits for you/i.test(c.detail))).toBe(true);
        expect(preflight({ steps: [plugin(ANVIL, [{ kind: 'TIME', minMinutes: 5, maxMinutes: 9 }])] }, scripts).some((c) => /no goal/i.test(c.title))).toBe(false);
    });
});
