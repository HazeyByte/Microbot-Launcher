/* The web dashboard's Queue, Recipes and History tabs (Plugin Queue part 3), plus Launch, Log in, Close client,
   Restart, Close all and Open log. Pure helpers come first and are exported for Jest; the page part runs only in
   the browser, after app.js, and borrows its helpers through window.MicrobotDashboard. */
(function () {
    'use strict';

    const KINDS = ['PLUGIN', 'LOGIN', 'LOGOUT', 'BREAK', 'HOP', 'REPEAT'];
    const KIND_NAMES = { PLUGIN: 'Plugin', LOGIN: 'Log in', LOGOUT: 'Log out', BREAK: 'Break', HOP: 'Hop world', REPEAT: 'Repeat' };
    const WORLD_NAMES = { PROFILE: 'Profile world', RANDOM_MEMBERS: 'Random members', RANDOM_F2P: 'Random free', SPECIFIC: 'World' };
    const WHERE_NAMES = { INVENTORY: 'inventory', BANK: 'bank', BOTH: 'inventory + bank' };
    const FINISH_NAMES = { LOG_OUT: 'Log out', STAY_IN: 'Stay in', FALLBACK_PLUGIN: 'Fallback plugin', CLOSE_CLIENT: 'Close client' };
    const SKILLS = ['ATTACK', 'DEFENCE', 'STRENGTH', 'HITPOINTS', 'RANGED', 'PRAYER', 'MAGIC', 'COOKING', 'WOODCUTTING',
        'FLETCHING', 'FISHING', 'FIREMAKING', 'CRAFTING', 'SMITHING', 'MINING', 'HERBLORE', 'AGILITY', 'THIEVING', 'SLAYER',
        'FARMING', 'RUNECRAFT', 'HUNTER', 'CONSTRUCTION', 'SAILING'];
    const RANGE_PRESETS = [[15, 30], [45, 70], [60, 120], [120, 180]];
    const LIVE_STATES = new Set(['RUNNING', 'HOLDING']);

    const pretty = (word) => String(word || '').charAt(0) + String(word || '').slice(1).toLowerCase();
    const shortName = (className) => String(className || '').slice(String(className || '').lastIndexOf('.') + 1).replace(/Plugin$/, '');

    // the user's list (spec 1.5): these plus every [irk] plugin start from a logged-in character and stop cleanly
    // shortcut: matched by name until the Hub's plugins.json carries a queueReady field
    const isQueueReady = (name) => /^\s*\[irk\]/i.test(name || '') || /anvil ?smither|herbi ?hunter|motherlode ?mine/i.test(name || '');

    function rangeText(min, max) {
        if (min % 60 === 0 && max % 60 === 0) return min === max ? `${min / 60} h` : `${min / 60}–${max / 60} h`;
        return min === max ? `${min} min` : `${min}–${max} min`;
    }

    function goalText(goal) {
        switch (goal.kind) {
            case 'SKILL_LEVEL': return `Until ${goal.level} ${pretty(goal.skill)}`;
            case 'XP_GAINED': return `+${Number(goal.xp).toLocaleString('en-GB')} ${pretty(goal.skill)} XP`;
            case 'ITEM_COUNT': return `${Number(goal.count).toLocaleString('en-GB')} ${goal.itemName || `item ${goal.itemId}`} (${WHERE_NAMES[goal.where] || 'inventory'})`;
            case 'TIME': return rangeText(goal.minMinutes, goal.maxMinutes);
            default: return 'Goal';
        }
    }

    function worldText(step) {
        return step.world === 'SPECIFIC' ? `World ${step.worldId}` : WORLD_NAMES[step.world] || 'Profile world';
    }

    function stepTitle(step) {
        return step.kind === 'PLUGIN' ? step.displayName || shortName(step.className) : KIND_NAMES[step.kind] || 'Step';
    }

    /** The small facts under a step's title, in the order the mockup shows them. */
    function stepChips(step) {
        switch (step.kind) {
            case 'PLUGIN': return step.goals && step.goals.length ? step.goals.map(goalText) : ['Until it stops itself'];
            case 'LOGIN': return [worldText(step), step.avoidCrowded ? 'Avoid crowded' : null].filter(Boolean);
            case 'HOP': return [worldText(step)];
            case 'LOGOUT': return [step.waitOutOfCombat === false ? 'Right away' : 'Wait out of combat'];
            case 'BREAK': return [rangeText(step.minMinutes, step.maxMinutes), step.offline === false ? 'Stay logged in' : 'Logged out'];
            case 'REPEAT': return [`Back to step ${step.fromStep + 1}`, `${step.times}×`];
            default: return [];
        }
    }

    function newStep(kind, at) {
        switch (kind) {
            case 'PLUGIN': return { kind, className: '', goals: [] };
            case 'LOGIN': return { kind, world: 'PROFILE' };
            case 'HOP': return { kind, world: 'RANDOM_MEMBERS' };
            case 'LOGOUT': return { kind, waitOutOfCombat: true };
            case 'BREAK': return { kind, minMinutes: 45, maxMinutes: 70, offline: true };
            case 'REPEAT': return { kind, fromStep: 0, times: 2, ...(at === 0 ? { invalid: true } : {}) };
            default: return null;
        }
    }

    /**
     * The steps in a new order (old indices, any left out are removed). A Repeat keeps pointing at the same step,
     * or the next one kept when its own was removed; one that would point forwards refuses the whole change.
     */
    function reorder(steps, order) {
        const pos = new Map(order.map((old, i) => [old, i]));
        const out = [];
        for (let i = 0; i < order.length; i++) {
            const step = steps[order[i]];
            if (step.kind !== 'REPEAT') {
                out.push(step);
                continue;
            }
            let from = step.fromStep;
            while (from < steps.length && !pos.has(from)) from++;
            const to = pos.has(from) ? pos.get(from) : -1;
            if (to < 0 || to >= i) return { error: 'A Repeat has to go back to an earlier step. Move or remove the Repeat first.' };
            out.push({ ...step, fromStep: to });
        }
        return { steps: out };
    }

    /** Move one step; steps before `locked` (done or running) can't move and nothing moves above them. */
    function moveStep(steps, from, to, locked = 0) {
        if (from === to || to < 0 || to >= steps.length) return { error: 'It is already there.' };
        if (from < locked || to < locked) return { error: "Steps that ran or are running can't move." };
        const order = steps.map((_, i) => i);
        order.splice(to, 0, order.splice(from, 1)[0]);
        return reorder(steps, order);
    }

    function removeStep(steps, index, locked = 0) {
        if (index < locked) return { error: "A step that ran or is running can't be removed." };
        return reorder(steps, steps.map((_, i) => i).filter((i) => i !== index));
    }

    /** Minutes a step should take, or null when nobody can say (a plugin with no time goal). */
    function stepMinutes(step, index, rolled = {}) {
        if (rolled[`step:${index}`] !== undefined) return rolled[`step:${index}`];
        if (step.kind === 'BREAK') return (step.minMinutes + step.maxMinutes) / 2;
        if (step.kind === 'PLUGIN') {
            const times = (step.goals || []).map((goal, g) => (goal.kind === 'TIME' ? (rolled[`goal:${index}:${g}`] ?? (goal.minMinutes + goal.maxMinutes) / 2) : null)).filter((m) => m !== null);
            return times.length ? Math.min(...times) : null;
        }
        if (step.kind === 'REPEAT') return null;
        return 1;
    }

    /** Estimated start times (ms) from `from` on; null once an estimate is impossible (an open goal or a Repeat). */
    function estimateStarts(steps, from, startMs, rolled = {}, currentLeftMs = null) {
        const out = steps.map(() => null);
        let at = startMs;
        for (let i = from; i < steps.length; i++) {
            out[i] = at;
            const minutes = i === from && currentLeftMs !== null ? currentLeftMs / 60000 : stepMinutes(steps[i], i, rolled);
            if (minutes === null) break;
            at += minutes * 60000;
        }
        return out;
    }

    const minutesText = (ms) => {
        const m = Math.max(0, Math.round(ms / 60000));
        return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`;
    };

    /** One sentence for screen readers; spoken only when the step or the 10% band changes (announceKey). */
    function progressSentence(status) {
        if (!status) return '';
        if (status.state === 'HOLDING' && status.waitingForUser) return `The queue is waiting for you: ${status.holdReason || 'a plugin stopped'}. Resume, Skip or Stop.`;
        if (status.state === 'HOLDING') return `${status.label || 'The queue'} is waiting: ${status.holdReason || 'paused'}.`;
        if (status.state === 'FAILED' || status.state === 'STOPPED') return `The queue stopped: ${status.failure || 'it failed'}.`;
        if (status.state === 'DONE') return 'The queue finished.';
        if (status.state !== 'RUNNING') return '';
        const goal = (status.goals || []).slice().sort((a, b) => (b.percent || 0) - (a.percent || 0))[0];
        const parts = [`${status.label || 'Step'}, step ${(status.stepIndex || 0) + 1} of ${status.stepCount || 0}`];
        if (goal) parts.push(`${goal.percent || 0}% to ${goal.label}`);
        if (typeof status.etaMs === 'number') parts.push(`${minutesText(status.etaMs)} left`);
        return `${parts.join(', ')}.`;
    }

    function announceKey(status) {
        if (!status) return '';
        const best = Math.max(0, ...(status.goals || []).map((g) => g.percent || 0));
        return [status.state, status.runId, status.stepIndex, Math.floor(best / 10), status.holdReason || ''].join('|');
    }

    /** What to check before starting: [{ ok, warn, title, detail }]. */
    function preflight(recipe, scripts) {
        const checks = [];
        const plugins = (recipe.steps || []).filter((s) => s.kind === 'PLUGIN');
        if (recipe.whenFinished && recipe.whenFinished.kind === 'FALLBACK_PLUGIN') {
            if (recipe.whenFinished.fallbackClassName) plugins.push({ className: recipe.whenFinished.fallbackClassName });
            else checks.push({ ok: false, title: 'No fallback plugin picked', detail: 'Pick one under When finished, or choose another ending.' });
        }
        const known = Array.isArray(scripts);
        const byId = new Map((scripts || []).map((s) => [s.id, s]));
        const unpicked = plugins.filter((p) => !p.className);
        const missing = known ? plugins.filter((p) => p.className && !byId.has(p.className)) : [];
        if (unpicked.length) checks.push({ ok: false, title: 'A plugin step has no plugin', detail: 'Open it and pick one.' });
        if (!known) checks.push({ ok: true, warn: true, title: "Couldn't list this client's plugins", detail: 'The client checks them when the queue starts.' });
        else if (missing.length) checks.push({ ok: false, title: `${missing.length === 1 ? 'A plugin is' : 'Some plugins are'} not installed`, detail: missing.map((p) => shortName(p.className)).join(', ') });
        else if (plugins.length) checks.push({ ok: true, title: 'All plugins installed', detail: plugins.map((p) => byId.get(p.className)?.name || shortName(p.className)).filter((v, i, a) => a.indexOf(v) === i).join(' · ') });
        const untested = known ? plugins.filter((p) => byId.has(p.className) && !isQueueReady(byId.get(p.className).name)) : [];
        if (untested.length) checks.push({ ok: true, warn: true, title: `${untested.map((p) => byId.get(p.className).name).filter((v, i, a) => a.indexOf(v) === i).join(', ')} ${untested.length === 1 ? 'is' : 'are'} untested`, detail: 'The queue logs in and clears the welcome screen before each plugin.' });
        if (recipe.steps && recipe.steps.some((s) => s.invalid)) checks.push({ ok: false, title: 'A Repeat has nothing to go back to', detail: 'Put it after the steps it repeats.' });
        const goalless = plugins.filter((p) => p.className && Array.isArray(p.goals) && p.goals.length === 0);
        if (goalless.length) {
            checks.push({ ok: true, warn: true, title: `${goalless.map((p) => (byId.get(p.className) || {}).name || shortName(p.className)).filter((v, i, a) => a.indexOf(v) === i).join(', ')} ${goalless.length === 1 ? 'has' : 'have'} no goal`,
                detail: "It runs until it reports it's done. If it just stops, the queue waits for you. Add a level, item or time goal to move on by itself." });
        }
        if (plugins.length) checks.push({ ok: true, title: 'Break Handler paused', detail: "The queue's breaks take over, and it comes back on afterwards." });
        return checks;
    }

    /**
     * Why a live edit opened on `opened` ({runId, from}) can't be sent now, or null. The client replaces the steps
     * from `from` on, so once its queue reaches them, or another run is shown, the edit would land in the wrong place.
     */
    function staleEdit(opened, status) {
        if (!opened || !opened.runId) return null;
        if (!status || !LIVE_STATES.has(status.state) || status.runId !== opened.runId) return 'The queue changed while you were editing. Nothing was sent; look again and redo it.';
        if ((status.stepIndex || 0) >= opened.from) return 'That part of the queue has started. Nothing was sent.';
        return null;
    }

    /** What the Queue tab shows, as one string: the 2 s poll redraws only when this changes (and the time left by the minute). */
    function pageSignature(status, statusFor, scriptsLoaded, views) {
        const shown = status ? { ...status, etaMs: typeof status.etaMs === 'number' ? Math.round(status.etaMs / 60000) : null } : null;
        return JSON.stringify([shown, statusFor, Boolean(scriptsLoaded), (views || []).map((v) => [v.id, v.name, v.state])]);
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { pageSignature, staleEdit, isQueueReady, rangeText, goalText, stepTitle, stepChips, newStep, reorder, moveStep, removeStep, stepMinutes, estimateStarts, progressSentence, announceKey, preflight, KINDS };
    }
    if (typeof document === 'undefined' || !window.MICROBOT_WEB_APP || !window.MicrobotDashboard) return;

    // ---------- the page ----------
    const D = window.MicrobotDashboard;
    const { el, button, toast, confirmAction, api, post, Forbidden, $, store } = D;
    const enc = encodeURIComponent;
    const POLL_MS = 2000;
    const UNDO_MS = 8000;
    const reduceMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const q = {
        view: 'sessions',
        clientId: store.get('queue-client', null),
        status: null,
        statusFor: null,
        draft: store.get('queue-draft', { name: 'My queue', steps: [], whenFinished: { kind: 'LOG_OUT' }, freshRandomEachRun: true }),
        scripts: new Map(),
        recipes: [],
        history: [],
        announced: '',
        timer: null,
        busy: false,
        undo: null
    };

    const views = () => D.views().filter((v) => v.state !== 'offline');
    const selected = () => views().find((v) => v.id === q.clientId) || views()[0] || null;
    const live = () => Boolean(q.status && q.statusFor === (selected() || {}).id && LIVE_STATES.has(q.status.state) && q.status.recipe);
    // a running queue shows its own steps; otherwise the draft this browser keeps
    const recipeShown = () => (live() ? q.status.recipe : q.draft);
    const lockedBefore = () => (live() ? (q.status.stepIndex || 0) + 1 : 0);
    // what an edit is based on: a draft, or a run of one client from one step on
    const snapshot = () => (live() ? { runId: q.status.runId, from: lockedBefore(), clientId: selected().id } : { runId: null, from: 0 });
    const saveDraft = () => store.set('queue-draft', q.draft);
    const say = (text) => { $('queue-announce').textContent = ''; requestAnimationFrame(() => { $('queue-announce').textContent = text; }); };
    const errorText = (error, fallback) => (error instanceof Forbidden ? error.message : fallback);

    // like app.js's post, but a 4xx with an error sentence comes back as { ok: false, error } to show as it is
    const send = async (path, body) => {
        const res = await D.raw(path, body === undefined ? { method: 'POST' } : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        if (res.status === 403) throw new Forbidden('This page has lost its key.');
        let reply = null;
        try { reply = await res.json(); } catch { /* not JSON */ }
        if (!res.ok && reply && typeof reply.error === 'string') return { ...reply, ok: false };
        if (!res.ok) throw new Error(`The launcher answered ${res.status}.`);
        return reply;
    };
    const http = {
        queue: (id) => api(`/api/clients/${enc(id)}/queue`),
        start: (id, recipe) => send(`/api/clients/${enc(id)}/queue`, { recipe }),
        control: (id, action, minutes) => post(`/api/clients/${enc(id)}/queuecontrol`, minutes ? { action, minutes } : { action }),
        steps: (id, fromIndex, steps) => post(`/api/clients/${enc(id)}/queuesteps`, { fromIndex, steps }),
        scripts: async (id) => (await api(`/api/clients/${enc(id)}/scripts`)).scripts,
        recipes: async () => (await api('/api/recipes')).recipes,
        saveRecipe: (recipe) => send('/api/recipes', { recipe }),
        deleteRecipe: (id) => post('/api/recipes/delete', { id }),
        history: async () => (await api('/api/history')).history,
        choices: () => api('/api/launchchoices'),
        launch: (accountId, version) => post('/api/launch', { accountId, version }),
        session: (id, action, body) => post(`/api/clients/${enc(id)}/${action}`, body),
        log: async (id) => (await api(`/api/clients/${enc(id)}/log?lines=200`)).lines,
        closeAll: () => post('/api/closeall')
    };

    // ---------- tabs ----------
    const TABS = [['sessions', 'Sessions'], ['queue', 'Queue'], ['recipes', 'Recipes'], ['history', 'History'], ['help', 'Guide']];
    const drawTabs = () => {
        $('views').replaceChildren(...TABS.map(([name, label]) => {
            const a = el('a', `view-tab${q.view === name ? ' is-on' : ''}`, label);
            a.href = `#${name}`;
            if (q.view === name) a.setAttribute('aria-current', 'page');
            return a;
        }));
    };
    const route = () => {
        const name = location.hash.slice(1);
        q.view = TABS.some(([n]) => n === name) ? name : 'sessions';
        document.body.dataset.view = q.view;
        $('brand-title').textContent = TABS.find(([n]) => n === q.view)[1];
        drawTabs();
        clearTimeout(q.timer);
        if (q.view === 'queue') { poll(); pollLog(); }
        if (q.view === 'recipes') loadRecipes();
        if (q.view === 'history') loadHistory();
    };

    // ---------- live status ----------
    // Buttons and account switches call this too: only the newest call applies its answer and schedules the next one.
    let pollSeq = 0;
    const poll = async () => {
        clearTimeout(q.timer);
        const mine = ++pollSeq;
        if (q.view !== 'queue') return;
        const view = selected();
        if (view) {
            try {
                const status = await http.queue(view.id);
                if (mine !== pollSeq) return;
                // the account was switched while this was on its way: it belongs to the other one
                if ((selected() || {}).id !== view.id) return poll();
                // no answer (null) keeps what was last seen: a blip must not turn a running queue into the draft
                if (status && status.queue) {
                    q.status = status.queue;
                    q.statusFor = view.id;
                }
                const key = announceKey(q.status);
                if (key !== q.announced) {
                    q.announced = key;
                    const sentence = progressSentence(q.status);
                    if (sentence) $('queue-status').textContent = sentence;
                }
            } catch {
                /* keep the last status; the Sessions header shows the launcher is not answering */
                if (mine !== pollSeq) return;
            }
            if (!q.scripts.has(view.id)) {
                http.scripts(view.id).then((list) => { q.scripts.set(view.id, list || null); drawQueue(); }).catch(() => q.scripts.set(view.id, null));
            }
        } else {
            q.status = null;
        }
        drawIfChanged();
        q.timer = setTimeout(poll, document.hidden ? 10000 : POLL_MS);
    };

    // ---------- the queue tab ----------
    const pill = (state) => {
        const map = { RUNNING: ['is-running', 'Running'], HOLDING: ['is-paused', 'Waiting'], WAITING_FOR_USER: ['is-error', 'Waiting for you'], FAILED: ['is-error', 'Failed'], STOPPED: ['is-paused', 'Stopped'], DONE: ['is-idle', 'Done'], IDLE: ['is-idle', 'Idle'] };
        const [cls, word] = map[state] || map.IDLE;
        return el('span', `pill ${cls}`, word);
    };
    const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

    const drawAccounts = () => {
        const list = views();
        const box = $('queue-accounts');
        if (!list.length) {
            box.replaceChildren();
            return;
        }
        const current = selected();
        box.replaceChildren(...list.map((view) => {
            const chip = el('button', `chip${current && current.id === view.id ? ' is-on' : ''}`);
            chip.type = 'button';
            chip.setAttribute('aria-pressed', String(Boolean(current && current.id === view.id)));
            chip.dataset.key = `acct-${view.id}`;
            chip.append(el('span', 'avatar', view.name.slice(0, 2).toUpperCase()), el('span', 'chip-label', view.name));
            chip.addEventListener('click', () => {
                q.clientId = view.id;
                store.set('queue-client', view.id);
                q.status = null;
                q.statusFor = null;
                q.announced = '';
                logPanel.lines = [];
                logPanel.for = null;
                drawLog();
                poll();
                pollLog();
            });
            return chip;
        }));
    };

    const drawNow = () => {
        const box = $('queue-now');
        const s = q.status;
        const view = selected();
        if (!view || !s || s.state === 'IDLE') {
            box.hidden = true;
            return;
        }
        box.hidden = false;
        const head = el('div', 'now-head');
        const title = el('div', 'now-title');
        const h = el('h2', '', s.label || s.recipeName || 'Queue');
        title.append(h, pill(s.waitingForUser ? 'WAITING_FOR_USER' : s.state));
        const sub = s.state === 'HOLDING' ? s.holdReason || 'Waiting'
            : s.state === 'FAILED' || s.state === 'STOPPED' ? s.failure || 'Stopped'
                : s.state === 'DONE' ? `${s.recipeName || 'The queue'} finished`
                    : `Step ${(s.stepIndex || 0) + 1} of ${s.stepCount || 0}${s.recipeName ? ` · ${s.recipeName}` : ''}`;
        const left = el('div', 'now-left');
        left.append(title, el('p', 'muted', sub));
        head.append(left);
        if (typeof s.etaMs === 'number' && s.state === 'RUNNING') {
            const eta = el('div', 'now-eta');
            eta.append(el('strong', '', minutesText(s.etaMs)), el('span', 'muted', 'left in this step'));
            head.append(eta);
        }
        const goals = el('div', 'now-goals');
        (s.goals || []).forEach((goal, i) => {
            if (i) goals.append(el('span', 'or', 'or'));
            const g = el('div', 'goal');
            const line = el('div', 'goal-line');
            line.append(el('span', '', goal.live === false ? `${goal.label} · bank not seen yet` : goal.label), el('strong', '', `${goal.percent || 0}%`));
            const bar = el('div', 'bar');
            bar.setAttribute('role', 'progressbar');
            bar.setAttribute('aria-label', goal.label || 'Goal');
            bar.setAttribute('aria-valuemin', '0');
            bar.setAttribute('aria-valuemax', '100');
            bar.setAttribute('aria-valuenow', String(goal.percent || 0));
            const fill = el('div', 'bar-fill');
            fill.style.width = `${Math.min(100, goal.percent || 0)}%`;
            bar.append(fill);
            g.append(line, bar);
            goals.append(g);
        });
        const actions = el('div', 'row');
        if (LIVE_STATES.has(s.state)) {
            const paused = s.state === 'HOLDING' && (s.waitingForUser || /pause/i.test(s.holdReason || ''));
            const pause = button(s.waitingForUser ? 'is-primary' : 'is-quiet', s.waitingForUser ? 'Resume step' : paused ? 'Resume' : 'Pause', paused ? 'play' : 'pause');
            pause.addEventListener('click', () => queueControl(paused ? 'resume' : 'pause'));
            const skip = button('is-quiet', 'Skip step');
            skip.addEventListener('click', () => queueControl('skip'));
            const more = button('is-quiet', '+30 min');
            more.addEventListener('click', () => queueControl('extend', 30));
            const stop = button('is-danger', 'Stop', 'stop');
            stop.addEventListener('click', async () => {
                if (await confirmAction('Stop the queue?', `${view.name}'s queue ends here: its plugin stops and the account stays logged in. It won't continue on its own.`, 'Stop queue')) queueControl('stop');
            });
            pause.title = s.waitingForUser ? "Start this step's plugin again" : paused ? 'Resume a pause set here' : 'Hold the queue (same as the client pause button)';
            skip.title = 'Stop this step now and go to the next one';
            more.title = "Add 30 minutes to this step's time goal or break";
            stop.title = 'End the queue for good';
            pause.dataset.key = 'now-pause';
            skip.dataset.key = 'now-skip';
            more.dataset.key = 'now-more';
            stop.dataset.key = 'now-stop';
            actions.append(pause, skip, more, stop);
        }
        const notes = [];
        if (LIVE_STATES.has(s.state) && q.status.recipe) {
            const steps = q.status.recipe.steps || [];
            const starts = estimateStarts(steps, s.stepIndex || 0, Date.now(), s.rolledMinutes, typeof s.etaMs === 'number' ? s.etaMs : null);
            const last = steps.length ? stepMinutes(steps[steps.length - 1], steps.length - 1, s.rolledMinutes || {}) : null;
            const end = steps.length && starts[steps.length - 1] !== null && last !== null ? starts[steps.length - 1] + last * 60000 : null;
            if (end) notes.push(el('p', 'muted', `Queue should end about ${clock(end)}`));
        }
        if (s.waitingForUser) {
            notes.push(el('p', 'hint', "The queue touches nothing until you choose: Resume step starts the plugin again (time and goal progress are kept), Skip step moves on, Stop ends the queue. You can also choose in the Microbot side panel."));
        } else if (s.state === 'HOLDING' && /pause/i.test(s.holdReason || '')) {
            notes.push(el('p', 'hint', 'Resume clears a pause set here. A pause from the pause button in the client is resumed there.'));
        }
        box.replaceChildren(head, goals, actions, ...notes);
    };

    const queueControl = async (action, minutes) => {
        const view = selected();
        if (!view) return;
        try {
            const result = await http.control(view.id, action, minutes);
            if (!result || !result.ok) toast(result && result.error ? result.error : `${view.name} didn't answer.`, 'is-bad');
        } catch (error) {
            toast(errorText(error, `${view.name} didn't answer. Try again in a moment.`), 'is-bad');
        }
        poll();
    };

    // change the steps: the draft at once; a running queue's steps after the current one go to the client
    const changeSteps = async (steps, message, opened = snapshot()) => {
        if (!opened.runId) {
            q.draft.steps = steps;
            saveDraft();
            drawQueue();
            if (message) say(message);
            return true;
        }
        const stale = q.statusFor !== opened.clientId ? 'You switched account. Nothing was sent.' : staleEdit(opened, q.status);
        if (stale) {
            toast(stale, 'is-bad');
            drawQueue();
            return false;
        }
        q.busy = true;
        try {
            const result = await http.steps(opened.clientId, opened.from, steps.slice(opened.from));
            if (!result || !result.ok) {
                toast(result && result.error ? result.error : "The client didn't take that change.", 'is-bad');
                return false;
            }
            q.status.recipe = { ...q.status.recipe, steps };
            if (message) say(message);
            return true;
        } catch (error) {
            toast(errorText(error, "The client didn't answer. Try again in a moment."), 'is-bad');
            return false;
        } finally {
            q.busy = false;
            drawQueue();
        }
    };

    const waitTurn = () => {
        if (!q.busy) return false;
        say('Wait a moment: the last change is still being sent.');
        return true;
    };
    const doMove = async (from, to, focusUp) => {
        if (waitTurn()) return;
        const steps = recipeShown().steps;
        const result = moveStep(steps, from, to, lockedBefore());
        if (result.error) return say(result.error);
        const ok = await changeSteps(result.steps, `${stepTitle(steps[from])} moved to step ${to + 1} of ${steps.length}.`);
        if (ok && focusUp !== undefined) {
            const card = `#queue-steps [data-index="${to}"]`;
            const target = document.querySelector(`${card} [data-move="${focusUp ? 'up' : 'down'}"]:not(:disabled)`)
                || document.querySelector(`${card} [data-move]:not(:disabled)`) || document.querySelector(`${card} .step-body`);
            if (target) target.focus();
        }
    };

    const doRemove = async (index) => {
        if (waitTurn()) return;
        const steps = recipeShown().steps;
        const result = removeStep(steps, index, lockedBefore());
        if (result.error) return toast(result.error, 'is-bad');
        const before = steps.slice();
        const opened = snapshot();
        if (!(await changeSteps(result.steps, `${stepTitle(steps[index])} removed.`, opened))) return;
        undoToast(`${stepTitle(steps[index])} removed.`, () => changeSteps(before, 'Step put back.', opened));
    };

    const undoToast = (text, undo) => {
        if (q.undo) q.undo.remove();
        const node = el('div', 'toast is-undo');
        const again = button('is-quiet', 'Undo');
        node.append(el('span', '', text), again);
        let done = false;
        again.addEventListener('click', () => { if (done) return; done = true; node.remove(); undo(); });
        D.toastBox().append(node);
        q.undo = node;
        setTimeout(() => { if (!done) { done = true; node.classList.add('is-leaving'); setTimeout(() => node.remove(), 400); } }, UNDO_MS);
    };

    const STEP_ICONS = {
        PLUGIN: null,
        LOGIN: '<path d="M9 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h3"/><path d="M14 17l5-5-5-5"/><path d="M19 12H8"/>',
        LOGOUT: '<path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3"/><path d="M10 17l-5-5 5-5"/><path d="M5 12h11"/>',
        BREAK: '<circle cx="12" cy="12" r="8"/><path d="M12 8v4l3 2"/>',
        HOP: '<circle cx="12" cy="12" r="8"/><path d="M4 12h16M12 4c3 3 3 13 0 16M12 4c-3 3-3 13 0 16"/>',
        REPEAT: '<path d="M17 2l3 3-3 3"/><path d="M4 11V9a4 4 0 0 1 4-4h12"/><path d="M7 22l-3-3 3-3"/><path d="M20 13v2a4 4 0 0 1-4 4H4"/>'
    };
    const stepBadge = (step) => {
        const badge = el('span', 'step-badge');
        badge.setAttribute('aria-hidden', 'true');
        if (step.kind === 'PLUGIN') badge.textContent = stepTitle(step).replace(/[^A-Za-z ]/g, '').split(/\s+/).filter(Boolean).map((w) => w[0]).join('').slice(0, 2).toUpperCase() || 'P';
        else badge.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">${STEP_ICONS[step.kind]}</svg>`;
        return badge;
    };

    const drawSteps = () => {
        const recipe = recipeShown();
        const list = $('queue-steps');
        const steps = recipe.steps || [];
        const locked = lockedBefore();
        const current = live() ? q.status.stepIndex || 0 : -1;
        const scripts = selected() ? q.scripts.get(selected().id) : null;
        const starts = live()
            ? estimateStarts(steps, current, Date.now(), q.status.rolledMinutes, typeof q.status.etaMs === 'number' ? q.status.etaMs : null)
            : estimateStarts(steps, 0, Date.now());
        $('queue-name').textContent = live() ? q.status.recipeName || recipe.name : recipe.name;
        $('queue-empty').hidden = steps.length > 0;
        list.replaceChildren(...steps.map((step, i) => {
            const item = el('li', `step${i < current ? ' is-done' : ''}${i === current ? ' is-now' : ''}`);
            item.dataset.index = String(i);
            const grip = el('button', 'step-grip');
            grip.type = 'button';
            grip.setAttribute('aria-label', `Drag to move ${stepTitle(step)}`);
            grip.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="9" cy="6" r="1.5"/><circle cx="15" cy="6" r="1.5"/><circle cx="9" cy="12" r="1.5"/><circle cx="15" cy="12" r="1.5"/><circle cx="9" cy="18" r="1.5"/><circle cx="15" cy="18" r="1.5"/></svg>';
            grip.disabled = i < locked;
            grip.tabIndex = -1; // keyboard users have Move up / Move down
            grip.addEventListener('pointerdown', (e) => startDrag(e, item, i));
            const body = el('button', 'step-body');
            body.type = 'button';
            body.disabled = i < locked;
            const title = el('div', 'step-title');
            title.append(el('strong', '', `${i + 1}. ${stepTitle(step)}`));
            if (step.kind === 'PLUGIN' && step.className) {
                const script = scripts && scripts.find((s) => s.id === step.className);
                const ready = isQueueReady(script ? script.name : stepTitle(step));
                title.append(el('span', `tag${ready ? ' is-good' : ''}`, ready ? 'Queue-ready' : 'Untested'));
            }
            if (i === current) title.append(el('span', 'tag is-draft', 'Now'));
            else if (i < current) title.append(el('span', 'tag', 'Done'));
            const chips = el('div', 'step-chips');
            stepChips(step).forEach((text, c) => {
                if (step.kind === 'PLUGIN' && c > 0 && step.goals && step.goals.length) chips.append(el('span', 'or', 'or'));
                chips.append(el('span', 'fact-chip', text));
            });
            body.append(title, chips);
            const tags = [...title.querySelectorAll('.tag')].map((t) => t.textContent);
            body.setAttribute('aria-label', `Step ${i + 1}: ${stepTitle(step)}${tags.length ? ` (${tags.join(', ')})` : ''}, ${stepChips(step).join(', ')}. Edit`);
            body.dataset.key = `step-${i}`;
            body.addEventListener('click', () => openEditor(step.kind, i));
            const side = el('div', 'step-side');
            if (starts[i] !== null && i >= Math.max(current, 0)) side.append(el('span', 'muted step-when', i === current ? 'now' : `~${clock(starts[i])}`));
            const moves = el('div', 'step-moves');
            const up = button('is-quiet is-icon is-small', '', null, 'Move up');
            up.innerHTML = '<span class="icon"><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M6 15l6-6 6 6"/></svg></span>';
            up.setAttribute('aria-label', `Move ${stepTitle(step)} up`);
            up.dataset.move = 'up';
            up.dataset.key = `up-${i}`;
            up.disabled = i <= locked;
            up.addEventListener('click', () => doMove(i, i - 1, true));
            const down = button('is-quiet is-icon is-small', '', null, 'Move down');
            down.innerHTML = '<span class="icon"><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M6 9l6 6 6-6"/></svg></span>';
            down.setAttribute('aria-label', `Move ${stepTitle(step)} down`);
            down.dataset.move = 'down';
            down.dataset.key = `down-${i}`;
            down.disabled = i < locked || i === steps.length - 1;
            down.addEventListener('click', () => doMove(i, i + 1, false));
            const remove = button('is-quiet is-icon is-small', '', null, 'Remove');
            remove.innerHTML = '<span class="icon"><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M6 6l12 12M18 6L6 18"/></svg></span>';
            remove.setAttribute('aria-label', `Remove ${stepTitle(step)}`);
            remove.disabled = i < locked;
            remove.dataset.key = `rm-${i}`;
            remove.addEventListener('click', () => doRemove(i));
            moves.append(up, down, remove);
            side.append(moves);
            item.append(grip, stepBadge(step), body, side);
            return item;
        }));
    };

    const drawFinish = () => {
        const recipe = recipeShown();
        const box = $('queue-finish');
        const name = 'when-finished';
        const group = el('fieldset', 'seg');
        group.append(el('legend', 'section-title', 'When finished'));
        group.disabled = Boolean(live());
        Object.entries(FINISH_NAMES).forEach(([kind, label]) => {
            const lab = el('label', 'seg-option');
            const input = el('input');
            input.type = 'radio';
            input.name = name;
            input.value = kind;
            input.checked = (recipe.whenFinished || {}).kind === kind;
            input.dataset.key = `finish-${kind}`;
            input.addEventListener('change', () => {
                // keep a picked fallback when coming back to it; the Pick button below chooses one
                q.draft.whenFinished = kind === 'FALLBACK_PLUGIN' && q.draft.whenFinished.fallbackClassName ? { ...q.draft.whenFinished, kind } : { kind };
                saveDraft();
                drawQueue();
            });
            lab.append(input, el('span', '', kind === 'FALLBACK_PLUGIN' && input.checked && recipe.whenFinished.fallbackName ? `Then ${recipe.whenFinished.fallbackName}` : label));
            group.append(lab);
        });
        box.replaceChildren(group);
        if (!live() && (recipe.whenFinished || {}).kind === 'FALLBACK_PLUGIN') {
            const pick = button(recipe.whenFinished.fallbackClassName ? 'is-quiet' : 'is-primary', recipe.whenFinished.fallbackClassName ? 'Change fallback plugin' : 'Pick the fallback plugin');
            pick.dataset.key = 'finish-pick';
            pick.addEventListener('click', () => pickPlugin((script) => {
                q.draft.whenFinished = { kind: 'FALLBACK_PLUGIN', fallbackClassName: script.id, fallbackName: script.name };
                saveDraft();
                drawQueue();
            }));
            box.append(pick);
        }
        if (live()) box.append(el('p', 'hint', 'Set when the queue starts. Stop it to change this.'));
    };

    const drawPreflight = () => {
        const recipe = recipeShown();
        const view = selected();
        const checks = preflight(recipe, view ? q.scripts.get(view.id) : undefined);
        const list = el('ul', 'checks');
        checks.forEach((check) => {
            const li = el('li', `check${check.ok ? (check.warn ? ' is-warn' : ' is-ok') : ' is-bad'}`);
            li.append(el('span', 'check-mark', check.ok ? (check.warn ? '!' : '✓') : '✕'), el('strong', '', check.title), el('span', 'muted', check.detail));
            li.firstChild.setAttribute('aria-hidden', 'true');
            list.append(li);
        });
        if (!checks.length) list.append(el('li', 'hint', 'Add a step to see what the queue will check.'));
        $('queue-preflight').replaceChildren(el('h2', 'section-title', 'Pre-flight'), list);
        return checks.every((c) => c.ok);
    };

    const drawActions = (ready) => {
        const box = $('queue-actions');
        const view = selected();
        const nodes = [];
        if (!live()) {
            const startBtn = button('is-primary', view ? `Start on ${view.name}` : 'Start', 'play');
            startBtn.disabled = !view || !q.draft.steps.length || !ready;
            startBtn.dataset.key = 'act-start';
            startBtn.addEventListener('click', startQueue);
            nodes.push(startBtn);
        }
        const save = button('is-quiet', 'Save as recipe');
        save.disabled = !(recipeShown().steps || []).length;
        save.dataset.key = 'act-save';
        save.addEventListener('click', saveAsRecipe);
        nodes.push(save);
        if (!live() && q.draft.steps.length) {
            const clear = button('is-quiet', 'Clear');
            clear.addEventListener('click', () => {
                const before = JSON.parse(JSON.stringify(q.draft));
                q.draft = { ...q.draft, steps: [] };
                saveDraft();
                drawQueue();
                undoToast('Queue cleared.', () => { q.draft = before; saveDraft(); drawQueue(); });
            });
            nodes.push(clear);
        }
        box.replaceChildren(...nodes);
    };

    // redraw when something shown changed, never under a dialog, a drag or a request; focus comes back to the same control
    let drawnAs = '';
    const drawIfChanged = () => {
        if (q.view !== 'queue' || q.busy || dragging || document.querySelector('dialog[open]')) return;
        const view = selected();
        if (pageSignature(q.status, q.statusFor, view && q.scripts.get(view.id), views()) + recipeShownKey() === drawnAs) return;
        drawQueue();
    };
    const recipeShownKey = () => JSON.stringify(live() ? null : q.draft);
    const keepFocus = (draw) => {
        const key = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.key : undefined;
        draw();
        if (!key) return;
        const again = [...document.querySelectorAll('[data-key]')].find((n) => n.dataset.key === key && !n.disabled);
        if (again) again.focus({ preventScroll: true });
    };
    const drawQueue = () => keepFocus(drawQueueNow);
    const drawQueueNow = () => {
        if (q.view !== 'queue') return;
        const shownView = selected();
        drawnAs = pageSignature(q.status, q.statusFor, shownView && q.scripts.get(shownView.id), views()) + recipeShownKey();
        drawAccounts();
        const has = views().length > 0;
        $('queue-noclient').hidden = has;
        $('queue-main').hidden = !has;
        if (!has) return;
        drawNow();
        drawSteps();
        drawFinish();
        drawActions(drawPreflight());
        $('queue-add').querySelectorAll('button').forEach((b) => { b.disabled = false; });
    };

    const startQueue = async () => {
        const view = selected();
        if (!view) return;
        const recipe = { ...q.draft, whenFinished: { kind: q.draft.whenFinished.kind, ...(q.draft.whenFinished.fallbackClassName ? { fallbackClassName: q.draft.whenFinished.fallbackClassName } : {}) } };
        try {
            const result = await http.start(view.id, recipe);
            if (!result || !result.ok) return toast(result && result.error ? result.error : `${view.name} didn't start the queue.`, 'is-bad');
            toast(`Queue started on ${view.name}.`, 'is-good');
        } catch (error) {
            toast(errorText(error, `${view.name} didn't answer. Try again in a moment.`), 'is-bad');
        }
        poll();
    };

    const saveAsRecipe = async () => {
        const recipe = recipeShown();
        const name = await askText('Save as recipe', 'Name', live() ? q.status.recipeName || recipe.name : recipe.name);
        if (!name) return;
        try {
            const result = await http.saveRecipe({ ...recipe, id: undefined, name, whenFinished: { kind: recipe.whenFinished.kind, ...(recipe.whenFinished.fallbackClassName ? { fallbackClassName: recipe.whenFinished.fallbackClassName } : {}) } });
            if (!result || !result.ok) return toast(result && result.error ? result.error : "The recipe wasn't saved.", 'is-bad');
            if (!live()) { q.draft.name = name; saveDraft(); drawQueue(); }
            toast(`Saved "${name}".`, 'is-good');
        } catch (error) {
            toast(errorText(error, "The recipe wasn't saved. Try again in a moment."), 'is-bad');
        }
    };

    // ---------- reorder by drag (pointer capture on the handle; the real item moves, once, on release) ----------
    let dragging = null;
    const startDrag = (event, item, index) => {
        if (event.button !== 0 || dragging || index < lockedBefore()) return;
        event.preventDefault();
        const handle = event.currentTarget;
        handle.setPointerCapture(event.pointerId);
        const list = $('queue-steps');
        dragging = { pointerId: event.pointerId, index, to: index, startY: event.clientY, item, handle };
        item.classList.add('is-lifted');
        const marker = el('li', 'drop-marker');
        marker.setAttribute('aria-hidden', 'true');
        dragging.marker = marker;
        const move = (e) => {
            if (e.pointerId !== dragging.pointerId) return;
            item.style.transform = `translateY(${e.clientY - dragging.startY}px)`;
            const others = [...list.children].filter((n) => n !== item && n !== marker);
            let to = others.length;
            for (let k = 0; k < others.length; k++) {
                const r = others[k].getBoundingClientRect();
                if (e.clientY < r.top + r.height / 2) { to = k; break; }
            }
            to = Math.max(to, lockedBefore());
            dragging.to = to;
            const ref = others[to] || null;
            if (marker.nextSibling !== ref || !marker.isConnected) list.insertBefore(marker, ref);
            // scroll the page when the pointer nears the edge
            if (e.clientY < 60) window.scrollBy(0, -12);
            else if (e.clientY > window.innerHeight - 60) window.scrollBy(0, 12);
        };
        const end = (cancel) => {
            handle.removeEventListener('pointermove', move);
            handle.removeEventListener('pointerup', up);
            handle.removeEventListener('pointercancel', cancelled);
            handle.removeEventListener('lostpointercapture', cancelled);
            document.removeEventListener('keydown', escape);
            item.classList.remove('is-lifted');
            item.style.transform = '';
            marker.remove();
            const { to } = dragging;
            dragging = null;
            if (!cancel && to !== index) {
                const first = item.getBoundingClientRect().top;
                doMove(index, to).then(() => {
                    if (reduceMotion()) return;
                    const moved = document.querySelector(`#queue-steps [data-index="${to}"]`);
                    if (!moved) return;
                    const dy = first - moved.getBoundingClientRect().top;
                    moved.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }], { duration: 180, easing: 'ease-out' });
                });
            } else {
                drawQueue();
            }
        };
        const up = (e) => { if (dragging && e.pointerId === dragging.pointerId) end(false); };
        // lost capture fires after pointerup as well: only a drag still running is cancelled
        const cancelled = () => { if (dragging) end(true); };
        const escape = (e) => { if (e.key === 'Escape') end(true); };
        handle.addEventListener('pointermove', move);
        handle.addEventListener('pointerup', up);
        handle.addEventListener('pointercancel', cancelled);
        handle.addEventListener('lostpointercapture', cancelled);
        document.addEventListener('keydown', escape);
    };

    // ---------- the step editor ----------
    // fields in a goal carry its number in their focus key, so two goals' "Level" fields stay apart
    let scope = '';
    let fieldIds = 0;
    const numberField = (label, value, { min, max, step = 1, onChange }) => {
        // the label names the input only (wrapping the steppers too would make a label click press "−")
        const wrap = el('div', 'num');
        const input = el('input', 'input');
        input.id = `qf-${++fieldIds}`;
        const name = el('label', 'field-label', label);
        name.htmlFor = input.id;
        wrap.append(name);
        const row = el('div', 'num-row');
        input.dataset.key = `${scope}num-${label}`;
        input.type = 'number';
        input.inputMode = 'numeric';
        input.min = String(min);
        input.max = String(max);
        input.step = String(step);
        input.value = String(value);
        const set = (v) => {
            const n = Math.min(max, Math.max(min, Math.round(Number(v) || min)));
            input.value = String(n);
            onChange(n);
        };
        input.addEventListener('change', () => set(input.value));
        const minus = button('is-quiet is-icon', '−');
        minus.setAttribute('aria-label', `Less ${label.toLowerCase()}`);
        minus.dataset.key = `${scope}num-${label}-minus`;
        minus.addEventListener('click', () => set(Number(input.value) - step));
        const plus = button('is-quiet is-icon', '+');
        plus.setAttribute('aria-label', `More ${label.toLowerCase()}`);
        plus.dataset.key = `${scope}num-${label}-plus`;
        plus.addEventListener('click', () => set(Number(input.value) + step));
        row.append(minus, input, plus);
        wrap.append(row);
        return wrap;
    };

    const segmented = (legend, options, value, onChange) => {
        const group = el('fieldset', 'seg');
        group.append(el('legend', 'field-label', legend));
        const name = `seg-${Math.random().toString(36).slice(2)}`;
        options.forEach(([v, label]) => {
            const lab = el('label', 'seg-option');
            const input = el('input');
            input.type = 'radio';
            input.name = name;
            input.value = v;
            input.checked = v === value;
            input.dataset.key = `${scope}seg-${legend}-${v}`;
            input.addEventListener('change', () => onChange(v));
            lab.append(input, el('span', '', label));
            group.append(lab);
        });
        return group;
    };

    const toggle = (label, on, onChange) => {
        const lab = el('label', 'toggle-row');
        const input = el('input', 'switch');
        input.type = 'checkbox';
        input.setAttribute('role', 'switch');
        input.checked = on;
        input.addEventListener('change', () => onChange(input.checked));
        lab.append(el('span', 'field-label', label), input);
        return lab;
    };

    const rangeFields = (label, target, redraw) => {
        const box = el('div', 'range');
        box.append(el('span', 'field-label', label));
        const row = el('div', 'range-row');
        row.append(
            numberField('Shortest (min)', target.minMinutes, { min: 1, max: 1440, onChange: (n) => { target.minMinutes = n; if (target.maxMinutes < n) { target.maxMinutes = n; redraw(); } } }),
            numberField('Longest (min)', target.maxMinutes, { min: 1, max: 1440, onChange: (n) => { target.maxMinutes = n; if (target.minMinutes > n) { target.minMinutes = n; redraw(); } } })
        );
        const presets = el('div', 'chips');
        RANGE_PRESETS.forEach(([a, b]) => {
            const chip = el('button', `chip${target.minMinutes === a && target.maxMinutes === b ? ' is-on' : ''}`, rangeText(a, b));
            chip.type = 'button';
            chip.dataset.key = `${scope}preset-${a}-${b}`;
            chip.addEventListener('click', () => { target.minMinutes = a; target.maxMinutes = b; redraw(); });
            presets.append(chip);
        });
        box.append(row, presets, el('p', 'hint', 'A fresh random time in this range each run.'));
        return box;
    };

    const worldFields = (step, kinds, redraw) => {
        const nodes = [segmented('World', kinds.map((k) => [k, WORLD_NAMES[k]]), step.world, (v) => { step.world = v; if (v === 'SPECIFIC' && !step.worldId) step.worldId = 330; redraw(); })];
        if (step.world === 'SPECIFIC') nodes.push(numberField('World number', step.worldId || 330, { min: 300, max: 700, onChange: (n) => { step.worldId = n; } }));
        return nodes;
    };

    const goalEditor = (goal, g, onRemove, redraw) => {
        scope = `g${g}-`;
        try {
            return goalFields(goal, onRemove, redraw);
        } finally {
            scope = '';
        }
    };
    const goalFields = (goal, onRemove, redraw) => {
        const box = el('div', 'goal-edit');
        const head = el('div', 'row');
        head.append(el('strong', '', goalText(goal)));
        const remove = button('is-quiet is-small', 'Remove goal');
        remove.dataset.key = `${scope}remove`;
        remove.addEventListener('click', onRemove);
        head.append(remove);
        box.append(head);
        if (goal.kind === 'SKILL_LEVEL' || goal.kind === 'XP_GAINED') {
            const skills = el('fieldset', 'skill-grid');
            skills.append(el('legend', 'field-label', 'Skill'));
            const name = `skill-${Math.random().toString(36).slice(2)}`;
            SKILLS.forEach((skill) => {
                const lab = el('label', 'seg-option is-small');
                const input = el('input');
                input.type = 'radio';
                input.name = name;
                input.checked = goal.skill === skill;
                input.dataset.key = `${scope}skill-${skill}`;
                input.addEventListener('change', () => { goal.skill = skill; redraw(); });
                lab.append(input, el('span', '', pretty(skill)));
                skills.append(lab);
            });
            box.append(skills);
            if (goal.kind === 'SKILL_LEVEL') box.append(numberField('Level', goal.level, { min: 2, max: 99, onChange: (n) => { goal.level = n; } }));
            else box.append(numberField('XP to gain', goal.xp, { min: 1, max: 200000000, step: 500, onChange: (n) => { goal.xp = n; } }));
        } else if (goal.kind === 'ITEM_COUNT') {
            // shortcut: item by id and a typed name; a search over the client's item names needs a new client route
            const nameField = el('label', 'num');
            const nameInput = el('input', 'input');
            nameInput.value = goal.itemName || '';
            nameInput.placeholder = 'e.g. Adamantite bar';
            nameInput.addEventListener('change', () => { goal.itemName = nameInput.value.trim().slice(0, 100) || undefined; });
            nameField.append(el('span', 'field-label', 'Item name'), nameInput);
            box.append(nameField,
                numberField('Item id', goal.itemId, { min: 1, max: 1000000, onChange: (n) => { goal.itemId = n; } }),
                numberField('How many', goal.count, { min: 1, max: 2147483647, step: 100, onChange: (n) => { goal.count = n; } }),
                segmented('Count in', Object.entries({ INVENTORY: 'Inventory', BANK: 'Bank', BOTH: 'Both' }), goal.where, (v) => { goal.where = v; }));
        } else {
            box.append(rangeFields('Run for', goal, redraw));
        }
        return box;
    };

    const openEditor = (kind, index) => {
        if (waitTurn()) return;
        const recipe = recipeShown();
        const opened = snapshot();
        const adding = index === undefined;
        const at = adding ? (recipe.steps || []).length : index;
        const step = adding ? newStep(kind, at) : JSON.parse(JSON.stringify(recipe.steps[index]));
        delete step.invalid;
        const dialog = $('step-editor');
        const body = $('step-editor-body');
        $('step-editor-title').textContent = `${adding ? 'Add' : 'Edit'} ${KIND_NAMES[step.kind].toLowerCase()}`;
        const redraw = () => keepFocus(redrawNow);
        const redrawNow = () => {
            const nodes = [];
            if (step.kind === 'PLUGIN') {
                const pick = el('div', 'picked');
                pick.append(el('strong', '', step.className ? stepTitle(step) : 'No plugin picked'));
                const change = button(step.className ? 'is-quiet' : 'is-primary', step.className ? 'Change' : 'Pick a plugin');
                change.dataset.key = 'pick';
                change.addEventListener('click', () => pickPlugin((script) => { step.className = script.id; step.displayName = script.name; redraw(); }));
                pick.append(change);
                nodes.push(pick, el('h3', 'section-title', 'Stop when (whichever comes first)'));
                step.goals = step.goals || [];
                step.goals.forEach((goal, g) => nodes.push(goalEditor(goal, g, () => { step.goals.splice(g, 1); redraw(); }, redraw)));
                if (!step.goals.length) nodes.push(el('p', 'hint', "No goal: it runs until the plugin reports it's done. If it just stops, the queue waits for you."));
                const adds = el('div', 'chips');
                [['SKILL_LEVEL', 'Level', { skill: 'SMITHING', level: 50 }], ['XP_GAINED', 'XP', { skill: 'SMITHING', xp: 10000 }],
                    ['ITEM_COUNT', 'Items', { itemId: 1, count: 1000, where: 'INVENTORY' }], ['TIME', 'Time', { minMinutes: 120, maxMinutes: 180 }]].forEach(([gk, label, extra]) => {
                    const chip = el('button', 'chip', `+ ${label}`);
                    chip.type = 'button';
                    chip.dataset.key = `addgoal-${gk}`;
                    chip.disabled = step.goals.length >= 10;
                    chip.addEventListener('click', () => { step.goals.push({ kind: gk, ...extra }); redraw(); });
                    adds.append(chip);
                });
                nodes.push(adds);
            } else if (step.kind === 'LOGIN') {
                nodes.push(...worldFields(step, ['PROFILE', 'RANDOM_MEMBERS', 'RANDOM_F2P', 'SPECIFIC'], redraw));
                nodes.push(toggle('Avoid crowded worlds', Boolean(step.avoidCrowded), (on) => { step.avoidCrowded = on; }));
            } else if (step.kind === 'HOP') {
                nodes.push(...worldFields(step, ['RANDOM_MEMBERS', 'RANDOM_F2P', 'SPECIFIC'], redraw));
            } else if (step.kind === 'LOGOUT') {
                nodes.push(toggle('Wait until out of combat', step.waitOutOfCombat !== false, (on) => { step.waitOutOfCombat = on; }));
            } else if (step.kind === 'BREAK') {
                nodes.push(rangeFields('Break for', step, redraw));
                nodes.push(toggle('Log out for the break', step.offline !== false, (on) => { step.offline = on; }));
            } else if (step.kind === 'REPEAT') {
                if (at === 0) nodes.push(el('p', 'hint is-warn', 'Add the steps to repeat first: a Repeat goes back to an earlier step.'));
                else {
                    const options = recipe.steps.slice(0, at).map((s, i) => [String(i), `${i + 1}. ${stepTitle(s)}`]);
                    nodes.push(segmented('Go back to', options, String(Math.min(step.fromStep, at - 1)), (v) => { step.fromStep = Number(v); }));
                    step.fromStep = Math.min(step.fromStep, at - 1);
                    nodes.push(numberField('Times', step.times, { min: 1, max: 20, onChange: (n) => { step.times = n; } }));
                }
            }
            body.replaceChildren(...nodes);
        };
        redraw();
        const save = $('step-editor-save');
        save.textContent = adding ? 'Add step' : 'Save step';
        const onClose = async () => {
            dialog.removeEventListener('close', onClose);
            if (dialog.returnValue !== 'save') return;
            if (step.kind === 'PLUGIN' && !step.className) return toast('Pick a plugin for that step.', 'is-bad');
            if (step.kind === 'REPEAT' && at === 0) return;
            // built on the steps the editor opened on; a queue that moved on since is caught in changeSteps
            const steps = (recipe.steps || []).slice();
            if (adding) steps.push(step);
            else steps[index] = step;
            await changeSteps(steps, adding ? `${stepTitle(step)} added as step ${steps.length}.` : `${stepTitle(step)} saved.`, opened);
        };
        dialog.returnValue = '';
        dialog.addEventListener('close', onClose);
        dialog.showModal();
        // the first field, not the Close button
        const first = body.querySelector('input, button');
        if (first) first.focus();
    };

    // ---------- plugin picker ----------
    let pickerOpen = 0;
    const pickPlugin = async (onPick, onCancel) => {
        const mine = ++pickerOpen;
        const view = selected();
        const dialog = $('plugin-picker');
        const search = $('plugin-search');
        const list = $('plugin-list');
        let filter = 'all';
        let scripts = view ? q.scripts.get(view.id) : null;
        const draw = () => {
            if (mine !== pickerOpen) return; // a later open owns the list
            const term = search.value.trim().toLowerCase();
            if (!scripts) return list.replaceChildren(el('li', 'hint', view ? 'Loading plugins…' : 'Pick a client first.'));
            const shown = scripts.filter((s) => (filter === 'all' || isQueueReady(s.name)) && (!term || s.name.toLowerCase().includes(term)));
            if (!shown.length) return list.replaceChildren(el('li', 'hint', 'No plugin matches.'));
            list.replaceChildren(...shown.slice(0, 200).map((s) => {
                const li = el('li');
                const b = el('button', 'plugin-row');
                b.type = 'button';
                b.append(el('strong', '', s.name), el('span', `tag${isQueueReady(s.name) ? ' is-good' : ''}`, isQueueReady(s.name) ? 'Queue-ready' : 'Untested'));
                if (s.version) b.append(el('span', 'muted', s.version));
                b.addEventListener('click', () => { picked = s; dialog.close('pick'); });
                li.append(b);
                return li;
            }));
        };
        let picked = null;
        const chips = $('plugin-filters');
        chips.replaceChildren(...[['all', 'All'], ['ready', 'Queue-ready']].map(([f, label]) => {
            const chip = el('button', `chip${filter === f ? ' is-on' : ''}`, label);
            chip.type = 'button';
            chip.setAttribute('aria-pressed', String(filter === f));
            chip.addEventListener('click', () => {
                filter = f;
                chips.querySelectorAll('.chip').forEach((c) => { const on = c === chip; c.classList.toggle('is-on', on); c.setAttribute('aria-pressed', String(on)); });
                draw();
            });
            return chip;
        }));
        search.value = '';
        search.oninput = draw;
        const onClose = () => {
            dialog.removeEventListener('close', onClose);
            if (picked) onPick(picked);
            else if (onCancel) onCancel();
        };
        dialog.addEventListener('close', onClose);
        draw();
        dialog.showModal();
        if (!scripts && view) {
            try {
                scripts = (await http.scripts(view.id)) || [];
                q.scripts.set(view.id, scripts);
            } catch { scripts = []; }
            draw();
        }
    };

    // ---------- log panel (Queue tab) ----------
    const LOG_MS = 5000;
    const logPanel = { filter: store.get('queue-log-filter', 'queue'), timer: null, lines: [], for: null };
    const drawLogFilter = () => {
        $('queue-log-filter').replaceChildren(...[['queue', 'Activity'], ['all', 'Full log']].map(([f, label]) => {
            const chip = el('button', `chip${logPanel.filter === f ? ' is-on' : ''}`, label);
            chip.type = 'button';
            chip.setAttribute('aria-pressed', String(logPanel.filter === f));
            chip.addEventListener('click', () => { logPanel.filter = f; store.set('queue-log-filter', f); drawLogFilter(); drawLog(); });
            return chip;
        }));
    };
    const drawLog = () => {
        const pre = $('queue-log');
        // Activity is the queue's own story from its status; Full log is the client's raw lines
        const events = q.status && q.statusFor === logPanel.for && Array.isArray(q.status.events) ? q.status.events : [];
        const shown = logPanel.filter === 'queue'
            ? events.map((e) => `${clock(e.at)}  ${e.text}`)
            : logPanel.lines;
        const atEnd = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 24;
        pre.textContent = shown.length ? shown.slice(-60).join('\n') : (logPanel.for ? (logPanel.filter === 'queue' ? 'No queue activity yet.' : 'Nothing to show yet.') : 'Pick a client.');
        if (atEnd) pre.scrollTop = pre.scrollHeight; // follow new lines unless you scrolled up to read
    };
    let logSeq = 0;
    const pollLog = async () => {
        clearTimeout(logPanel.timer);
        const mine = ++logSeq;
        if (q.view !== 'queue') return;
        const view = selected();
        if (view && !document.hidden) {
            try {
                const lines = await http.log(view.id);
                if (mine !== logSeq) return;
                if ((selected() || {}).id === view.id) {
                    logPanel.lines = Array.isArray(lines) ? lines : [];
                    logPanel.for = view.id;
                    drawLog();
                }
            } catch { /* the next try may work; the header shows when the launcher is not answering */ }
            if (mine !== logSeq) return;
        }
        logPanel.timer = setTimeout(pollLog, document.hidden ? 15000 : LOG_MS);
    };

    // ---------- small text prompt ----------
    const askText = (title, label, value) => new Promise((resolve) => {
        const dialog = $('ask');
        $('ask-title').textContent = title;
        $('ask-label').textContent = label;
        const input = $('ask-input');
        input.value = value || '';
        dialog.returnValue = '';
        const done = () => {
            dialog.removeEventListener('close', done);
            resolve(dialog.returnValue === 'ok' ? input.value.trim().slice(0, 200) : '');
        };
        dialog.addEventListener('close', done);
        dialog.showModal();
        input.select();
    });

    // ---------- recipes ----------
    const loadRecipes = async () => {
        try {
            q.recipes = await http.recipes();
        } catch (error) {
            toast(errorText(error, "Couldn't load the recipes."), 'is-bad');
        }
        drawRecipes();
    };
    const drawRecipes = () => {
        const box = $('recipes-list');
        $('recipes-empty').hidden = q.recipes.length > 0;
        box.replaceChildren(...q.recipes.map((recipe) => {
            const card = el('li', 'recipe');
            const head = el('div', 'recipe-head');
            head.append(el('h2', '', recipe.name), el('span', 'muted', `${recipe.steps.length} step${recipe.steps.length === 1 ? '' : 's'} · then ${FINISH_NAMES[recipe.whenFinished.kind].toLowerCase()}`));
            const steps = el('ol', 'recipe-steps');
            recipe.steps.slice(0, 8).forEach((s) => steps.append(el('li', '', `${stepTitle(s)} · ${stepChips(s).join(', ')}`)));
            if (recipe.steps.length > 8) steps.append(el('li', 'muted', `and ${recipe.steps.length - 8} more`));
            const use = el('div', 'row is-wrap');
            const edit = button('is-primary', 'Open in Queue');
            edit.addEventListener('click', () => {
                q.draft = { name: recipe.name, steps: recipe.steps, whenFinished: recipe.whenFinished, freshRandomEachRun: recipe.freshRandomEachRun !== false };
                saveDraft();
                location.hash = '#queue';
            });
            const dup = button('is-quiet', 'Duplicate');
            dup.addEventListener('click', async () => {
                try {
                    const result = await http.saveRecipe({ ...recipe, id: undefined, name: `${recipe.name} (copy)`.slice(0, 200) });
                    if (!result || !result.ok) toast(result && result.error ? result.error : "Couldn't duplicate it.", 'is-bad');
                } catch (error) { toast(errorText(error, "Couldn't duplicate it."), 'is-bad'); }
                loadRecipes();
            });
            const del = button('is-danger', 'Delete');
            del.addEventListener('click', async () => {
                if (!(await confirmAction(`Delete "${recipe.name}"?`, 'The saved recipe is removed. Queues already running keep going.', 'Delete recipe'))) return;
                try { await http.deleteRecipe(recipe.id); } catch (error) { toast(errorText(error, "Couldn't delete it."), 'is-bad'); }
                loadRecipes();
            });
            use.append(edit, dup, del);
            const on = el('div', 'chips');
            views().forEach((view) => {
                const chip = el('button', 'chip', `Start on ${view.name}`);
                chip.type = 'button';
                chip.addEventListener('click', async () => {
                    try {
                        const result = await send(`/api/clients/${enc(view.id)}/queue`, { recipeId: recipe.id });
                        if (!result || !result.ok) return toast(result && result.error ? result.error : `${view.name} didn't start it.`, 'is-bad');
                        toast(`"${recipe.name}" started on ${view.name}.`, 'is-good');
                    } catch (error) { toast(errorText(error, `${view.name} didn't answer.`), 'is-bad'); }
                });
                on.append(chip);
            });
            card.append(head, steps, use);
            if (on.childNodes.length) card.append(on);
            return card;
        }));
    };

    // ---------- history ----------
    const loadHistory = async () => {
        try {
            q.history = await http.history();
        } catch (error) {
            toast(errorText(error, "Couldn't load the history."), 'is-bad');
        }
        const box = $('history-list');
        // runs still going are listed first; a run is saved to History when it ends
        const running = D.views().map((view) => ({ view, queue: (D.rawOf(view.id).status || {}).queue }))
            .filter(({ queue }) => queue && LIVE_STATES.has(queue.state))
            .map(({ view, queue }) => {
                const li = el('li', 'run');
                li.append(el('span', `pill ${queue.state === 'RUNNING' ? 'is-running' : queue.waitingForUser ? 'is-error' : 'is-paused'}`, queue.state === 'RUNNING' ? 'Running now' : queue.waitingForUser ? 'Waiting for you' : 'Waiting'),
                    el('strong', '', queue.recipeName || 'Queue'),
                    el('span', 'muted', `${view.name} · step ${(queue.stepIndex || 0) + 1} of ${queue.stepCount || 0}${queue.label ? ` · ${queue.label}` : ''}`));
                return li;
            });
        $('history-empty').hidden = q.history.length + running.length > 0;
        box.replaceChildren(...running, ...q.history.map((run) => {
            const li = el('li', 'run');
            const ok = run.result === 'DONE';
            li.append(el('span', `pill ${ok ? 'is-idle' : run.result === 'ENDED' || run.result === 'STOPPED' ? 'is-paused' : 'is-error'}`, ok ? 'Done' : run.result === 'FAILED' ? 'Failed' : pretty(run.result || 'Ended')),
                el('strong', '', run.recipeName || 'Queue'), el('span', 'muted', `${run.account || 'Client'} · ${run.endedAt ? new Date(run.endedAt).toLocaleString() : ''}`));
            if (run.failure) li.append(el('span', run.result === 'FAILED' ? 'run-why' : 'muted run-note', run.failure));
            return li;
        }));
    };

    // ---------- session controls (Sessions page drawer and Queue page) ----------
    const sessionAction = async (view, action) => {
        const queueNow = ((D.rawOf(view.id).status || {}).queue || {}).state;
        const queueLine = LIVE_STATES.has(queueNow) ? ' Its queue will stop.' : '';
        const ask = {
            quit: [`Close ${view.name}'s client?`, `It logs out safely and closes.${queueLine} It won't close while you're playing on it.`, 'Close client'],
            restart: [`Restart ${view.name}'s client?`, 'It closes and opens again with the same settings. A running queue carries on from its step.', 'Restart']
        }[action];
        if (ask && !(await confirmAction(...ask))) return;
        try {
            const result = await http.session(view.id, action, action === 'login' ? {} : undefined);
            if (!result || result.ok === false) return toast(result && (result.error || result.message) ? result.error || result.message : `${view.name} didn't answer.`, 'is-bad');
            toast({ quit: `${view.name} is closing.`, restart: `${view.name} is restarting.`, login: result.message || `${view.name} is logging in.` }[action], 'is-good');
        } catch (error) {
            toast(errorText(error, `${view.name} didn't answer. Try again in a moment.`), 'is-bad');
        }
    };

    let logOpen = 0;
    const openLog = async (view) => {
        const mine = ++logOpen;
        const dialog = $('log');
        $('log-title').textContent = `${view.name} · log`;
        const pre = $('log-lines');
        pre.textContent = 'Loading…';
        dialog.showModal();
        try {
            const lines = await http.log(view.id);
            if (mine !== logOpen) return;
            pre.textContent = lines && lines.length ? lines.join('\n') : 'Nothing logged yet.';
            pre.scrollTop = pre.scrollHeight;
        } catch (error) {
            if (mine !== logOpen) return;
            pre.textContent = errorText(error, "Couldn't read the log. The client may be starting.");
        }
    };

    const closeAll = async () => {
        const names = views().map((v) => v.name);
        if (!names.length) return toast('No clients to close.');
        if (!(await confirmAction('Close every client?', `${names.join(', ')} log out and close. Any running queues stop.`, `Close ${names.length}`))) return;
        try {
            const { results } = await http.closeAll();
            const failed = (results || []).filter((r) => !r.ok);
            if (failed.length) toast(`${failed.map((r) => r.name || 'A client').join(', ')} didn't close.`, 'is-bad');
            else toast('Closing every client.', 'is-good');
        } catch (error) {
            toast(errorText(error, "The launcher didn't answer."), 'is-bad');
        }
    };

    const openLaunch = async () => {
        const dialog = $('launch');
        const body = $('launch-body');
        const go = $('launch-go');
        body.replaceChildren(el('p', 'hint', 'Loading accounts…'));
        go.disabled = true;
        dialog.showModal();
        let choices;
        try { choices = await http.choices(); } catch (error) {
            body.replaceChildren(el('p', 'hint is-warn', errorText(error, "The launcher didn't answer.")));
            return;
        }
        const pick = { accountId: (choices.accounts[0] || {}).accountId, version: store.get('queue-launch-version', choices.versions[0]) };
        if (!choices.versions.includes(pick.version)) pick.version = choices.versions[0];
        if (!choices.accounts.length) return body.replaceChildren(el('p', 'hint is-warn', 'Sign in to a Jagex account in the launcher first.'));
        body.replaceChildren(
            segmented('Account', choices.accounts.map((a) => [a.accountId, a.profile ? `${a.name} · ${a.profile}` : a.name]), pick.accountId, (v) => { pick.accountId = v; }),
            segmented('Client', choices.versions.slice(0, 12).map((v) => [v, v]), pick.version, (v) => { pick.version = v; })
        );
        go.disabled = false;
        go.onclick = async () => {
            go.disabled = true;
            store.set('queue-launch-version', pick.version);
            try {
                const result = await http.launch(pick.accountId, pick.version);
                if (!result || !result.ok) toast(result && result.error ? result.error : "The client didn't start.", 'is-bad');
                else toast('Starting the client. It shows up in Sessions in a moment.', 'is-good');
            } catch (error) {
                toast(errorText(error, "The launcher didn't answer."), 'is-bad');
            }
            dialog.close();
        };
    };

    // ---------- start ----------
    const boot = () => {
        $('queue-add').replaceChildren(...KINDS.map((kind) => {
            const b = button('is-quiet', `+ ${KIND_NAMES[kind]}`);
            b.addEventListener('click', () => openEditor(kind));
            return b;
        }));
        ['step-editor', 'plugin-picker', 'log', 'launch', 'ask'].forEach((id) => D.closeLightly($(id)));
        // Enter in a field would press the form's first button (Close); keep it in the field, and let it save the name
        $('step-editor-body').addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.tagName === 'INPUT') e.preventDefault(); });
        $('ask-input').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); $('ask').close('ok'); } });
        document.querySelectorAll('[data-launch]').forEach((b) => b.addEventListener('click', openLaunch));
        $('close-all').addEventListener('click', closeAll);
        // Enter on an account or client choice launches (the form's only submit button is Cancel)
        $('launch').addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && e.target.tagName === 'INPUT' && !$('launch-go').disabled) { e.preventDefault(); $('launch-go').click(); }
        });
        window.addEventListener('hashchange', route);
        document.addEventListener('visibilitychange', () => { if (!document.hidden && q.view === 'queue') { poll(); pollLog(); } });
        drawLogFilter();
        drawLog();
        $('queue-log-open').addEventListener('click', () => { const view = selected(); if (view) openLog(view); });
        D.onRefresh(drawIfChanged);
        route();
    };
    window.MicrobotQueue = { sessionAction, openLog, openLaunch };
    boot();
})();
