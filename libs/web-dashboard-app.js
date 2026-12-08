/**
 * The web Sessions dashboard: every client at a glance, a drawer per client (overview, scripts and their settings,
 * walking, window), a live viewer, a command palette and alerts. The state, alert and settings rules come from the
 * launcher's own Sessions code (client-manager.js, loaded first in "pure" mode as window.MicrobotSessions).
 */
(() => {
    'use strict';

    // ---------- pure helpers (tested in tests/web-dashboard-app.test.js) ----------

    /** How many clients are in each state; "attention" is an error state or an alert the player hasn't looked at. */
    const fleetSummary = (views, flagged) => {
        const summary = { total: views.length, running: 0, paused: 0, idle: 0, login: 0, offline: 0, attention: 0 };
        views.forEach((view) => {
            if (view.state === 'running') summary.running++;
            else if (view.state === 'paused') summary.paused++;
            else if (view.state === 'idle') summary.idle++;
            else if (view.state === 'waiting') summary.login++;
            else if (view.state === 'offline') summary.offline++;
            if (view.state === 'error' || flagged(view)) summary.attention++;
        });
        return summary;
    };

    /** XP across every client that reports stats: the total gained and the average XP/h per reporting client. */
    const fleetXp = (statsList) => {
        let gained = 0;
        let perHour = 0;
        let reporting = 0;
        statsList.forEach((stats) => {
            const skills = stats && Array.isArray(stats.skills) ? stats.skills : [];
            if (!skills.length) return;
            reporting++;
            skills.forEach((skill) => {
                gained += Number(skill.gained) || 0;
                perHour += Number(skill.perHour) || 0;
            });
        });
        return { gained, average: reporting ? Math.round(perHour / reporting) : 0, reporting };
    };

    const matchesFilter = (view, filter, flagged) => {
        switch (filter) {
            case 'running': return view.state === 'running';
            case 'paused': return view.state === 'paused';
            case 'idle': return view.state === 'idle';
            case 'login': return view.state === 'waiting';
            case 'offline': return view.state === 'offline';
            case 'attention': return view.state === 'error' || flagged(view);
            default: return true;
        }
    };

    /** The one button a card leads with for the client's state. */
    const primaryAction = (view) => {
        const has = (action) => view.controls.script.some(([name]) => name === action);
        if (has('resume')) return { action: 'resume', label: 'Resume' };
        if (has('pause')) return { action: 'pause', label: 'Pause' };
        if (view.state === 'idle') return { action: 'scripts', label: 'Start a script' };
        if (view.state === 'offline' || !view.controls.start) return null;
        return { action: 'viewer', label: 'Show the game' };
    };

    /** An SVG path through the samples, scaled to the box; empty until there are two. */
    const sparklinePath = (samples, width, height) => {
        if (!Array.isArray(samples) || samples.length < 2) return '';
        const times = samples.map((s) => s.t);
        const values = samples.map((s) => s.v);
        const t0 = Math.min(...times);
        const t1 = Math.max(...times);
        const v0 = Math.min(...values);
        const v1 = Math.max(...values);
        return samples.map((s, i) => {
            const x = t1 === t0 ? 0 : ((s.t - t0) / (t1 - t0)) * width;
            const y = v1 === v0 ? height / 2 : height - ((s.v - v0) / (v1 - v0)) * height;
            return `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`;
        }).join(' ');
    };

    /** Every word of the search must appear in order; word starts and runs of letters score higher. 0 is no match. */
    const fuzzyScore = (query, text) => {
        const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
        if (!words.length) return 1;
        const haystack = String(text || '').toLowerCase();
        let total = 0;
        for (const word of words) {
            let at = -1;
            let score = 0;
            let previous = -2;
            for (const letter of word) {
                at = haystack.indexOf(letter, at + 1);
                if (at === -1) return 0;
                score += 1;
                if (at === previous + 1) score += 2;
                if (at === 0 || /[\s\-_.]/.test(haystack[at - 1])) score += 3;
                previous = at;
            }
            total += score;
        }
        return total;
    };

    const paletteSearch = (commands, query, limit = 30) => commands
        .map((command, index) => ({ command, index, score: fuzzyScore(query, `${command.label} ${command.keywords || ''}`) }))
        .filter((entry) => entry.score > 0)
        .sort((a, b) => b.score - a.score || a.index - b.index)
        .slice(0, limit)
        .map((entry) => entry.command);

    const timeAgo = (ms) => {
        if (ms < 5000) return 'just now';
        if (ms < 60000) return `${Math.floor(ms / 1000)}s ago`;
        if (ms < 3600000) return `${Math.floor(ms / 60000)}m ago`;
        return `${Math.floor(ms / 3600000)}h ago`;
    };

    /** Progress along a walk: the furthest distance seen is the start, so a walk that gets longer starts over. */
    const walkProgress = (previous, walk) => {
        if (!walk || !walk.walking) return null;
        const distance = walk.distance;
        if (!Number.isFinite(distance)) return { start: previous ? previous.start : null, percent: null };
        const start = previous && Number.isFinite(previous.start) && distance <= previous.start ? previous.start : distance;
        return { start, percent: start ? Math.round(((start - distance) / start) * 100) : 0 };
    };

    /** "[irk] Anvil Smither" -> tag "irk", title "Anvil Smither": the tag says whose script it is. */
    const scriptTag = (script) => {
        const name = String((script && script.name) || '').trim();
        const match = name.match(/^\[([^\]]*)\]\s*(.*)$/);
        const title = (match ? match[2] : name).trim();
        return { tag: match ? match[1].trim() : '', title: title || String((script && script.id) || '') };
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { fleetSummary, fleetXp, matchesFilter, primaryAction, sparklinePath, fuzzyScore, paletteSearch, timeAgo, walkProgress, scriptTag };
    }
    if (typeof document === 'undefined' || !window.MICROBOT_WEB_APP) return;

    // ---------- the page ----------

    const S = window.MicrobotSessions;
    const LIST_MS = 2500;
    const HIDDEN_LIST_MS = 10000;
    const CARD_THUMB_MS = 1500;
    const VIEWER_MS = 1000;
    const STALE_MS = 8000;
    const SAMPLE_EVERY_MS = 20000;
    const MAX_SAMPLES = 90;

    const $ = (id) => document.getElementById(id);
    const el = (tag, className, text) => {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined && text !== null) node.textContent = text;
        return node;
    };
    const store = {
        get(key, fallback) {
            try { const v = localStorage.getItem(key); return v === null ? fallback : JSON.parse(v); } catch { return fallback; }
        },
        set(key, value) {
            try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private window */ }
        }
    };

    // the key arrives once in the link from the launcher (or the phone's QR code); this browser remembers it, so a
    // bookmark or home-screen icon opens the page again, and it is taken out of the address bar
    const fromHash = new URLSearchParams(location.hash.slice(1));
    const showPhone = fromHash.has('phone');
    const fromUrl = fromHash.get('key') || new URLSearchParams(location.search).get('key');
    if (fromUrl) {
        try { localStorage.setItem('microbot-sessions-key', fromUrl); } catch { /* memory only */ }
    }
    if (fromUrl || showPhone) history.replaceState(null, '', location.pathname);
    let key = fromUrl || '';
    try { key = key || localStorage.getItem('microbot-sessions-key') || ''; } catch { /* no storage */ }

    class Forbidden extends Error {}
    const api = async (path, options = {}) => {
        const res = await fetch(path, { ...options, headers: { ...(options.headers || {}), 'X-Dashboard-Key': key } });
        if (res.status === 403) throw new Forbidden('This page has lost its key.');
        if (!res.ok) throw new Error(`The launcher answered ${res.status}.`);
        return res.json();
    };
    const post = (path, body) => api(path, body === undefined ? { method: 'POST' } : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const enc = encodeURIComponent;
    const client = {
        list: (stats) => api(`/api/clients${stats ? '?stats=1' : ''}`),
        thumbnail: async (id, width) => (await api(`/api/clients/${enc(id)}/thumbnail?width=${width}`)).image,
        control: (id, action) => post(`/api/clients/${enc(id)}/${action}`),
        scripts: async (id) => (await api(`/api/clients/${enc(id)}/scripts`)).scripts,
        scriptConfig: async (id, scriptId) => (await api(`/api/clients/${enc(id)}/config?script=${enc(scriptId)}`)).config,
        startScript: (id, scriptId, config) => post(`/api/clients/${enc(id)}/start?script=${enc(scriptId)}`, config ? { config } : {}),
        applyConfig: (id, scriptId, config) => post(`/api/clients/${enc(id)}/applyconfig?script=${enc(scriptId)}`, { config }),
        walkPresets: async (id) => (await api(`/api/clients/${enc(id)}/walkpresets`)).presets,
        walk: (id, target) => post(`/api/clients/${enc(id)}/walk`, target)
    };

    // ---------- icons (inline SVG, drawn on a 24 grid) ----------
    const ICONS = {
        pause: '<rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/>',
        play: '<path d="M7 5l12 7-12 7z"/>',
        stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
        logout: '<path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3"/><path d="M10 17l-5-5 5-5"/><path d="M5 12h11"/>',
        panel: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M14 4v16"/>',
        eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
        pin: '<path d="M12 21s-7-6.2-7-12a7 7 0 0 1 14 0c0 5.8-7 12-7 12z"/><circle cx="12" cy="9" r="2.5"/>',
        code: '<path d="M8 8l-4 4 4 4"/><path d="M16 8l4 4-4 4"/>',
        window: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18"/>',
        x: '<path d="M6 6l12 12M18 6L6 18"/>',
        search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>',
        bell: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 8 3 8H3s3-1 3-8"/><path d="M10 20a2 2 0 0 0 4 0"/>',
        bellOff: '<path d="M6 8a6 6 0 0 1 9.5-4.9M18 8c0 7 3 8 3 8H9"/><path d="M10 20a2 2 0 0 0 4 0"/><path d="M3 3l18 18"/>',
        spark: '<path d="M3 17l5-6 4 4 8-9"/>',
        command: '<path d="M9 6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3z"/>'
    };
    const icon = (name, label) => {
        const span = el('span', 'icon');
        span.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">${ICONS[name]}</svg>`;
        if (label) span.append(el('span', 'icon-label', label));
        return span;
    };
    const button = (className, label, iconName, title) => {
        const node = el('button', `btn ${className || ''}`.trim());
        node.type = 'button';
        if (iconName) node.append(icon(iconName));
        if (label) node.append(el('span', 'btn-text', label));
        if (title) node.title = title;
        return node;
    };

    // ---------- state ----------
    const state = {
        views: [],
        raw: new Map(),
        filter: 'all',
        search: '',
        stats: store.get('sessions-stats', false),
        notify: store.get('sessions-notify', false),
        lastOk: 0,
        failing: false,
        seen: new Map(Object.entries(store.get('sessions-seen', {}))),
        samples: new Map(),
        walks: new Map(),
        thumbs: new Map(),
        scripts: new Map(),
        presets: new Map(),
        drafts: new Map(),
        openScript: new Map(),
        lastProblem: new Map(),
        primed: false,
        drawer: { id: null, tab: 'overview' },
        cards: new Map()
    };
    // browser storage outlives the tab: keep a short one-way tag of the account, never its name
    const tagOf = (name) => {
        let h = 0x811c9dc5;
        for (const ch of String(name)) h = Math.imul(h ^ ch.codePointAt(0), 0x01000193) >>> 0;
        return h.toString(36);
    };
    const seenKey = (view) => tagOf(view.name);
    const flagged = (view) => {
        if (!view.alertLine) return false;
        const seen = state.seen.get(seenKey(view));
        return !seen || view.alertAt > seen.at || (view.alertAt === seen.at && view.alertSame > seen.same);
    };
    const markSeen = (view) => {
        if (!view || !view.alertLine) return;
        state.seen.set(seenKey(view), { at: view.alertAt, same: view.alertSame });
        store.set('sessions-seen', Object.fromEntries(state.seen));
    };
    const viewOf = (id) => state.views.find((view) => view.id === id);
    const rawOf = (id) => state.raw.get(id) || {};

    // ---------- toasts and confirmation ----------
    // A modal dialog (the session drawer) covers the page and makes the rest inert, so toasts live inside it while it is open.
    // shortcut: picks the last open modal in document order, fine while only one modal is open at a time.
    const toastBox = () => {
        const box = $('toasts');
        const host = [...document.querySelectorAll('dialog[open]')].filter((d) => d.matches(':modal')).pop() || document.body;
        if (box.parentElement !== host) host.append(box);
        return box;
    };
    const toast = (text, tone = '') => {
        const node = el('div', `toast ${tone}`.trim(), text);
        toastBox().append(node);
        const stay = tone === 'is-bad' ? 10000 : 4500; // a refusal carries a reason worth reading
        setTimeout(() => node.classList.add('is-leaving'), stay);
        setTimeout(() => node.remove(), stay + 500);
    };

    const confirmAction = (title, text, okLabel) => new Promise((resolve) => {
        const dialog = $('confirm');
        $('confirm-title').textContent = title;
        $('confirm-text').textContent = text;
        $('confirm-ok').textContent = okLabel;
        dialog.returnValue = '';
        const done = () => {
            dialog.removeEventListener('close', done);
            resolve(dialog.returnValue === 'ok');
            dialog.returnValue = '';
        };
        dialog.addEventListener('close', done);
        dialog.showModal();
    });

    // ---------- actions ----------
    const CONFIRM = {
        stop: (view) => ['Stop the scripts?', `Every script running on ${view.name} stops.`, 'Stop scripts'],
        logout: (view) => ['Log out?', `${view.name}'s scripts stop and it logs out. It stays logged out until you log in again.`, 'Log out']
    };

    const control = async (id, action) => {
        const view = viewOf(id);
        if (!view) return;
        if (CONFIRM[action] && !(await confirmAction(...CONFIRM[action](view)))) return;
        try {
            const result = await client.control(id, action);
            const running = result && result.stillRunning > 0 ? `${result.stillRunning} script${result.stillRunning === 1 ? '' : 's'} didn't stop.` : '';
            if (!result || !result.ok) toast([action === 'logout' ? `${view.name} didn't log out.` : `${view.name} didn't answer.`, running, 'Try again in a moment.'].filter(Boolean).join(' '), 'is-bad');
            else if (running) toast(`${running} Try Stop again.`, 'is-bad');
        } catch (error) {
            toast(error instanceof Forbidden ? error.message : `${view.name} didn't answer. Try again in a moment.`, 'is-bad');
        }
        refresh();
    };

    const bulk = async (action) => {
        const entry = S.bulkActions(state.views).find(([name]) => name === action);
        if (!entry) return;
        const [, label, ids] = entry;
        if (action === 'stop' && !(await confirmAction('Stop every script?', `Scripts stop on ${ids.length} client${ids.length === 1 ? '' : 's'}.`, 'Stop all'))) return;
        let failed = 0;
        let left = 0;
        for (const id of ids) {
            try {
                const result = await client.control(id, action);
                if (!result || !result.ok) failed++;
                else if (result.stillRunning > 0) left += result.stillRunning;
            } catch (error) {
                if (error instanceof Forbidden) return toast(error.message, 'is-bad');
                failed++;
            }
        }
        if (failed || left) toast([failed ? `${failed} of ${ids.length} didn't answer.` : '', left ? `${left} script${left === 1 ? '' : 's'} didn't stop.` : ''].filter(Boolean).join(' '), 'is-bad');
        else toast(`${label} done.`);
        refresh();
    };

    const runPrimary = (id) => {
        const view = viewOf(id);
        const primary = view && primaryAction(view);
        if (!primary) return;
        if (primary.action === 'scripts') return openDrawer(id, 'scripts');
        if (primary.action === 'viewer') return openViewer(id);
        control(id, primary.action);
    };

    // ---------- the list ----------
    let listTimer = null;
    let listSeq = 0;
    // Buttons and tab switches call this too: only the newest call draws and schedules the next one.
    const refresh = async () => {
        clearTimeout(listTimer);
        const mine = ++listSeq;
        try {
            const entries = await client.list(state.stats);
            if (mine !== listSeq) return;
            state.lastOk = Date.now();
            state.failing = false;
            state.raw = new Map(entries.map((entry) => [entry.id, entry]));
            const now = Date.now();
            state.views = entries.map((entry) => {
                try { return S.clientView(entry, now); } catch { return S.clientView({ ...entry, online: false, status: null }, now); }
            });
            noteSamples(now);
            noteWalks();
            noteAlerts();
            state.primed = true;
            render();
        } catch (error) {
            if (mine !== listSeq) return;
            state.failing = true;
            if (error instanceof Forbidden) showProblem('This page has lost its key. Open the web dashboard again from the launcher menu (☰ → Open web dashboard).');
            renderLive();
        }
        listTimer = setTimeout(refresh, document.hidden ? HIDDEN_LIST_MS : LIST_MS);
    };

    // XP gained over time, sampled sparsely, for each card's sparkline
    const noteSamples = (now) => {
        state.views.forEach((view) => {
            const stats = rawOf(view.id).status && rawOf(view.id).status.stats;
            const skills = stats && Array.isArray(stats.skills) ? stats.skills : [];
            if (!skills.length) return;
            const gained = skills.reduce((sum, skill) => sum + (Number(skill.gained) || 0), 0);
            const list = state.samples.get(view.id) || [];
            const last = list[list.length - 1];
            if (!last || now - last.t >= SAMPLE_EVERY_MS || gained < last.v) {
                if (last && gained < last.v) list.length = 0; // a new script: the count started over
                list.push({ t: now, v: gained });
                if (list.length > MAX_SAMPLES) list.shift();
                state.samples.set(view.id, list);
            }
        });
    };
    const noteWalks = () => {
        state.views.forEach((view) => state.walks.set(view.id, walkProgress(state.walks.get(view.id), view.walk)));
    };
    const noteAlerts = () => {
        state.views.forEach((view) => {
            const isNew = flagged(view);
            const keyNow = isNew ? `${view.alertAt}:${view.alertSame}` : '';
            const before = state.lastProblem.get(view.id);
            state.lastProblem.set(view.id, keyNow);
            // the first load only takes note: what is already wrong shows on the cards without a fanfare
            if (!state.primed || !isNew || before === keyNow) return;
            toast(`${view.name}: ${view.alertLine}`, 'is-bad');
            $('announce').textContent = `${view.name}: ${view.alertLine}`;
            if (state.notify && 'Notification' in window && Notification.permission === 'granted' && document.hidden) {
                try { new Notification(`${view.name}: ${view.alertLine}`, { tag: `sessions-${view.id}` }); } catch { /* not allowed here */ }
            }
        });
    };

    const showProblem = (text) => {
        $('problem').textContent = text;
        $('problem').hidden = !text;
    };

    // ---------- rendering ----------
    const refreshListeners = [];
    const render = () => {
        showProblem('');
        renderHeader();
        renderGrid();
        renderLive();
        refreshListeners.forEach((fn) => { try { fn(); } catch { /* the Queue tab redraws on its own poll */ } });
        if (state.drawer.id) renderDrawerLive();
        if (viewerId) renderViewerTitle();
        if ($('palette').open) drawPalette();
    };

    const renderLive = () => {
        const live = $('live');
        const age = state.lastOk ? Date.now() - state.lastOk : Infinity;
        const stale = state.failing || age > STALE_MS;
        if (live.classList.contains('is-stale') !== stale && state.lastOk) {
            $('announce-polite').textContent = stale ? 'The launcher is not answering.' : 'The launcher is answering again.';
        }
        live.classList.toggle('is-stale', stale);
        $('live-text').textContent = !state.lastOk ? 'Connecting…' : stale ? `Launcher not answering · last update ${timeAgo(age)}` : `Live · updated ${timeAgo(age)}`;
    };

    const CHIPS = [
        ['all', 'All', 'total'], ['attention', 'Needs a look', 'attention'], ['running', 'Running', 'running'], ['paused', 'Paused', 'paused'],
        ['idle', 'Idle', 'idle'], ['login', 'At login', 'login'], ['offline', 'Not answering', 'offline']
    ];
    const renderHeader = () => {
        const summary = fleetSummary(state.views, flagged);
        const chips = $('chips');
        const shown = CHIPS.filter(([filter, , count]) => filter === 'all' || filter === state.filter || summary[count] > 0);
        const chipLayout = JSON.stringify([state.filter, shown.map(([filter, , count]) => [filter, summary[count]])]);
        // rebuilt only when something changed, so a focused chip keeps its focus between ticks
        if (chips.dataset.layout !== chipLayout) chips.replaceChildren(...shown.map(([filter, label, count]) => {
            const chip = el('button', `chip is-${filter}${state.filter === filter ? ' is-on' : ''}`);
            chip.type = 'button';
            chip.setAttribute('aria-pressed', String(state.filter === filter));
            chip.append(el('span', 'chip-label', label), el('span', 'chip-count', String(summary[count])));
            chip.addEventListener('click', () => {
                state.filter = state.filter === filter ? 'all' : filter;
                render();
            });
            return chip;
        }));
        chips.dataset.layout = chipLayout;
        renderMetrics(summary);
        document.title = summary.attention ? `(${summary.attention}) Sessions · Microbot` : 'Sessions · Microbot';
        const bulkBar = $('bulk');
        const actions = S.bulkActions(state.views);
        const layout = actions.map(([a]) => a).join(',');
        if (bulkBar.dataset.layout !== layout) {
            bulkBar.dataset.layout = layout;
            bulkBar.replaceChildren(...actions.map(([action, label]) => {
                const node = button(action === 'stop' ? 'is-danger' : 'is-quiet', label, action === 'stop' ? 'stop' : action === 'pause' ? 'pause' : 'play');
                node.addEventListener('click', () => bulk(action));
                return node;
            }));
        }
    };

    // the fleet at a glance above the chips: how many run, what needs a look and why, and the XP
    const renderMetrics = (summary) => {
        const box = $('metrics');
        box.hidden = !summary.total;
        if (!summary.total) return;
        const firstFlag = state.views.find((view) => view.state === 'error' || flagged(view));
        const xp = fleetXp(state.views.map((view) => (rawOf(view.id).status || {}).stats));
        const noStats = state.stats ? 'No client reports XP yet' : 'Turn on Stats to see this';
        const tile = (label, value, sub, tone = '') => {
            const node = el('div', `metric${tone}`);
            node.append(el('span', 'metric-label', label), el('strong', 'metric-value', value), el('span', 'metric-sub', sub));
            return node;
        };
        box.replaceChildren(
            tile('Running', `${summary.running} of ${summary.total}`, summary.paused ? `${summary.paused} paused` : summary.idle ? `${summary.idle} idle` : 'All busy', summary.running ? ' is-good' : ''),
            tile('Needs a look', String(summary.attention), firstFlag ? `${firstFlag.name}: ${flagged(firstFlag) ? firstFlag.alertLine : firstFlag.line}` : 'All good', summary.attention ? ' is-bad' : ''),
            tile('XP this session', xp.reporting ? S.compact(xp.gained) : '–', xp.reporting ? `${xp.reporting} client${xp.reporting === 1 ? '' : 's'}` : noStats),
            tile('Average XP/h', xp.reporting ? S.compact(xp.average) : '–', xp.reporting ? 'per client' : noStats)
        );
    };

    const renderGrid = () => {
        const grid = $('grid');
        const shown = state.views.filter((view) => matchesFilter(view, state.filter, flagged)
            && (!state.search || fuzzyScore(state.search, `${view.name} ${view.line}`) > 0))
            .sort((a, b) => cardRank(a) - cardRank(b));
        const live = new Set(shown.map((view) => view.id));
        [...state.cards.keys()].filter((id) => !live.has(id)).forEach((id) => {
            state.cards.get(id).root.remove();
            state.cards.delete(id);
        });
        shown.forEach((view, index) => {
            let card = state.cards.get(view.id);
            if (!card) {
                card = buildCard(view.id);
                state.cards.set(view.id, card);
            }
            updateCard(card, view);
            if (grid.children[index] !== card.root) grid.insertBefore(card.root, grid.children[index] || null);
        });
        $('empty').hidden = state.views.length > 0;
        $('nomatch').hidden = !(state.views.length > 0 && shown.length === 0);
    };

    // the clients that need a look come first, then the busy ones, the quiet ones last; the sort is stable within a rank
    const RANK = { error: 1, running: 2, paused: 3, idle: 4, waiting: 5, offline: 6 };
    const cardRank = (view) => (flagged(view) ? 0 : RANK[view.state] || 7);

    const PILL = { running: 'Running', paused: 'Paused', idle: 'Idle', waiting: 'At login', error: 'Needs a look', offline: 'Not answering' };

    const buildCard = (id) => {
        const root = el('article', 'card');
        root.dataset.id = id;
        const preview = el('button', 'card-preview');
        preview.type = 'button';
        const img = el('img', 'card-img');
        img.alt = '';
        img.hidden = true;
        const empty = el('span', 'card-noimg', 'No preview yet');
        const pill = el('span', 'pill');
        const meta = el('span', 'card-meta');
        const alert = el('span', 'card-alert');
        preview.append(img, empty, pill, meta, alert);
        preview.addEventListener('click', () => openViewer(id));

        const body = el('div', 'card-body');
        const head = el('div', 'card-head');
        const name = el('h2', 'card-name');
        const profile = el('span', 'card-profile');
        head.append(name, profile);
        const line = el('p', 'card-line');
        const metric = el('div', 'card-metric');
        const metricText = el('div', 'metric-text');
        const bar = el('div', 'bar');
        const barFill = el('span', 'bar-fill');
        bar.append(barFill);
        const spark = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        spark.setAttribute('viewBox', '0 0 120 28');
        spark.setAttribute('class', 'spark');
        spark.setAttribute('aria-hidden', 'true');
        const sparkPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        spark.append(sparkPath);
        metric.append(metricText, bar, spark);
        const walk = el('div', 'card-walk');
        const walkText = el('span', 'walk-text');
        const walkBar = el('div', 'bar is-walk');
        const walkFill = el('span', 'bar-fill');
        walkBar.append(walkFill);
        walk.append(icon('pin'), walkText, walkBar);
        const actions = el('div', 'card-actions');
        const primary = button('is-primary', '');
        primary.addEventListener('click', () => runPrimary(id));
        const stop = button('is-icon is-danger', '', 'stop', 'Stop scripts');
        stop.setAttribute('aria-label', 'Stop scripts');
        stop.addEventListener('click', () => control(id, 'stop'));
        const logout = button('is-icon', '', 'logout', 'Log out');
        logout.setAttribute('aria-label', 'Log out');
        logout.addEventListener('click', () => control(id, 'logout'));
        const more = button('is-quiet', 'Manage', 'panel');
        more.addEventListener('click', () => openDrawer(id, 'overview'));
        actions.append(primary, stop, logout, more);
        body.append(head, line, metric, walk, actions);
        root.append(preview, body);
        return { root, preview, img, empty, pill, meta, alert, name, profile, line, metric, metricText, barFill, sparkPath, walk, walkText, walkFill, primary, stop, logout, more };
    };

    const updateCard = (card, view) => {
        const raw = rawOf(view.id);
        const status = raw.status || {};
        const flag = flagged(view);
        card.root.className = `card state-${view.state}${flag ? ' is-flagged' : ''}`;
        card.preview.setAttribute('aria-label', `${view.name}: ${flag ? view.alertLine : view.line}. Open the live view.`);
        card.pill.textContent = flag && view.state !== 'error' ? 'Needs a look' : PILL[view.state] || view.state;
        card.pill.className = `pill is-${flag ? 'error' : view.state}`;
        card.meta.textContent = [status.world && view.state !== 'waiting' ? `W${status.world}` : '', view.runtime].filter(Boolean).join(' · ');
        card.alert.textContent = flag ? view.alertLine : '';
        card.alert.hidden = !flag;
        const thumb = state.thumbs.get(view.id);
        if (thumb && view.state !== 'offline') {
            if (card.img.src !== thumb) card.img.src = thumb;
            card.img.hidden = false;
            card.empty.hidden = true;
        } else {
            card.img.hidden = true;
            card.empty.hidden = false;
            card.empty.textContent = view.state === 'offline' ? 'Not answering' : 'No preview yet';
        }
        card.name.textContent = view.name;
        card.profile.textContent = status.profile || raw.profile || '';
        card.profile.hidden = !card.profile.textContent;
        card.line.textContent = flag ? view.alertLine : view.line;
        card.line.classList.toggle('is-bad', flag || view.state === 'error');

        const stats = status.stats;
        const skills = stats && Array.isArray(stats.skills) ? stats.skills.slice().sort((a, b) => (Number(b.perHour) || 0) - (Number(a.perHour) || 0)) : [];
        const top = skills[0];
        card.metric.hidden = !top;
        if (top) {
            card.metricText.replaceChildren(
                el('strong', '', `${top.skill} ${top.level}`),
                el('span', '', `${S.compact(top.perHour)}/hr`),
                el('span', 'muted', top.msToLevel >= 0 ? `${top.level + 1} in ${S.formatSpan(top.msToLevel)}` : '')
            );
            card.barFill.style.width = `${Math.max(0, Math.min(100, Number(top.percent) || 0))}%`;
            card.sparkPath.setAttribute('d', sparklinePath(state.samples.get(view.id), 120, 28));
        }
        const walking = view.walk && view.walk.walking;
        card.walk.hidden = !walking;
        if (walking) {
            card.walkText.textContent = S.walkText(view.walk, state.presets.get(view.id) || []);
            const progress = state.walks.get(view.id);
            card.walkFill.style.width = `${progress && progress.percent !== null ? progress.percent : 0}%`;
        }

        const primary = primaryAction(view);
        card.primary.hidden = !primary;
        // gold only for the action that moves things on; pausing and watching are quiet
        card.primary.className = `btn ${primary && (primary.action === 'scripts' || primary.action === 'resume') ? 'is-primary' : 'is-lead'}`;
        if (primary) {
            card.primary.replaceChildren(icon(primary.action === 'pause' ? 'pause' : primary.action === 'resume' ? 'play' : primary.action === 'scripts' ? 'code' : 'eye'), el('span', 'btn-text', primary.label));
        }
        card.stop.hidden = !view.controls.script.some(([a]) => a === 'stop');
        card.logout.hidden = !view.controls.script.some(([a]) => a === 'logout');
        card.more.disabled = view.state === 'offline' && !view.controls.start;
    };

    // previews: one client at a time, only while the cards are on screen (not another tab, not under the live viewer)
    const cardThumbs = async () => {
        if (!document.hidden && (document.body.dataset.view || 'sessions') === 'sessions' && !$('viewer').open) {
            const online = state.views.filter((view) => view.state !== 'offline' && state.cards.has(view.id));
            if (online.length) {
                const view = online[cardThumbs.next++ % online.length];
                try {
                    const url = await client.thumbnail(view.id, 480);
                    if (url && url.startsWith('data:image/png;base64,')) state.thumbs.set(view.id, url);
                    else state.thumbs.delete(view.id);
                    const card = state.cards.get(view.id);
                    if (card) updateCard(card, viewOf(view.id) || view);
                } catch { /* the list reports problems */ }
            }
        }
        setTimeout(cardThumbs, CARD_THUMB_MS);
    };
    cardThumbs.next = 0;

    // ---------- live viewer ----------
    let viewerId = null;
    let viewerTimer = null;
    let viewerSeq = 0;
    const openViewer = (id) => {
        const view = viewOf(id);
        if (!view) return;
        markSeen(view);
        viewerId = id;
        clearTimeout(viewerTimer);
        const mine = ++viewerSeq; // closing and reopening the same client must not leave the old loop running
        const current = () => viewerId === id && mine === viewerSeq;
        renderViewerTitle();
        $('viewer-img').removeAttribute('src');
        $('viewer-wait').hidden = false;
        $('viewer').showModal();
        const tick = async () => {
            if (!current()) return;
            try {
                const width = Math.min(1280, Math.round(window.innerWidth * (window.devicePixelRatio || 1)));
                const url = await client.thumbnail(id, width);
                if (!current()) return;
                if (url) {
                    $('viewer-img').src = url;
                    $('viewer-wait').hidden = true;
                } else {
                    $('viewer-wait').textContent = 'This client is not answering right now.';
                    $('viewer-wait').hidden = false;
                }
            } catch { /* next tick */ }
            if (current()) viewerTimer = setTimeout(tick, VIEWER_MS);
        };
        tick();
        render();
    };
    const renderViewerTitle = () => {
        const view = viewOf(viewerId);
        if (!view) return;
        $('viewer-title').textContent = view.name;
        $('viewer-line').textContent = flagged(view) ? view.alertLine : view.line;
    };

    // ---------- drawer ----------
    const TABS = [['overview', 'Overview', 'panel'], ['scripts', 'Scripts', 'code'], ['walk', 'Walk', 'pin'], ['window', 'Window', 'window']];
    const openDrawer = (id, tab) => {
        const view = viewOf(id);
        if (!view) return;
        markSeen(view);
        state.drawer = { id, tab: tab || 'overview' };
        renderDrawer();
        if (!$('drawer').open) $('drawer').showModal();
        render();
    };
    const renderDrawer = () => {
        const view = viewOf(state.drawer.id);
        if (!view) return;
        const tabs = $('drawer-tabs');
        const pick = (tab, focus) => {
            state.drawer.tab = tab;
            renderDrawer();
            if (focus) $(`tab-${tab}`)?.focus();
        };
        tabs.replaceChildren(...TABS.map(([tab, label, iconName], index) => {
            const on = state.drawer.tab === tab;
            const node = el('button', `tab${on ? ' is-on' : ''}`);
            node.type = 'button';
            node.id = `tab-${tab}`;
            node.setAttribute('role', 'tab');
            node.setAttribute('aria-selected', String(on));
            node.setAttribute('aria-controls', 'drawer-panel');
            node.tabIndex = on ? 0 : -1;
            node.append(icon(iconName), el('span', '', label));
            node.addEventListener('click', () => pick(tab));
            node.addEventListener('keydown', (event) => {
                const to = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: TABS.length - 1 }[event.key];
                if (to === undefined) return;
                event.preventDefault();
                pick(TABS[(to + TABS.length) % TABS.length][0], true);
            });
            return node;
        }));
        const panel = $('drawer-panel');
        panel.dataset.signature = JSON.stringify([view.state, view.controls]);
        panel.setAttribute('aria-labelledby', `tab-${state.drawer.tab}`);
        panel.replaceChildren(...({ overview: overviewTab, scripts: scriptsTab, walk: walkTab, window: windowTab }[state.drawer.tab])(view));
        renderDrawerLive();
    };
    // values that change every refresh, written in place so inputs and scroll positions survive
    const renderDrawerLive = () => {
        const view = viewOf(state.drawer.id);
        if (!view) return;
        const flag = flagged(view);
        $('drawer-title').textContent = view.name;
        $('drawer-pill').textContent = flag && view.state !== 'error' ? 'Needs a look' : PILL[view.state] || view.state;
        $('drawer-pill').className = `pill is-${flag ? 'error' : view.state}`;
        $('drawer-line').textContent = flag ? view.alertLine : view.line;
        const panel = $('drawer-panel');
        panel.querySelectorAll('[data-fact]').forEach((node) => {
            const fact = view.details.concat(view.stats).find(([label]) => label === node.dataset.fact);
            node.textContent = fact ? fact[1] : '-';
            // a tile that only says "-" is noise: hidden until it has something to say
            node.parentElement.hidden = !fact || fact[1] === '-';
        });
        const walkNow = panel.querySelector('[data-walk-now]');
        if (walkNow) {
            walkNow.textContent = S.walkText(view.walk, state.presets.get(view.id) || []) || 'Not walking.';
            const progress = state.walks.get(view.id);
            const fill = panel.querySelector('[data-walk-fill]');
            if (fill) fill.style.width = `${progress && progress.percent !== null ? progress.percent : 0}%`;
            const stopWalk = panel.querySelector('[data-stop-walk]');
            if (stopWalk) stopWalk.hidden = !(view.walk && view.walk.walking);
        }
        const hero = panel.querySelector('[data-hero]');
        if (hero && state.thumbs.get(view.id)) hero.src = state.thumbs.get(view.id);
        // a change of state (logged in, started, stopped) changes what the tab offers: redraw it, unless the player is typing
        const signature = JSON.stringify([view.state, view.controls]);
        if (!panel.dataset.signature) panel.dataset.signature = signature;
        if (panel.dataset.signature !== signature && !panel.contains(document.activeElement)) {
            panel.dataset.signature = signature;
            return renderDrawer();
        }
    };

    const section = (title, ...children) => {
        const box = el('section', 'sheet-section');
        if (title) box.append(el('h2', 'section-title', title));
        box.append(...children.filter(Boolean));
        return box;
    };

    const overviewTab = (view) => {
        const nodes = [];
        const hero = el('button', 'hero');
        hero.type = 'button';
        hero.setAttribute('aria-label', `Open ${view.name}'s live view`);
        const img = el('img', 'hero-img');
        img.alt = '';
        img.dataset.hero = '';
        if (state.thumbs.get(view.id)) img.src = state.thumbs.get(view.id);
        hero.append(img, el('span', 'hero-wait', 'Loading preview…'), el('span', 'hero-hint', 'Open live view'));
        hero.addEventListener('click', () => openViewer(view.id));
        nodes.push(hero);

        const actions = el('div', 'row');
        view.controls.script.forEach(([action, label]) => {
            const node = button(action === 'stop' || action === 'logout' ? 'is-danger' : 'is-primary', label, { pause: 'pause', resume: 'play', stop: 'stop', logout: 'logout' }[action]);
            node.addEventListener('click', () => control(view.id, action));
            actions.append(node);
        });
        if (actions.childNodes.length) nodes.push(actions);

        // Plugin Queue part 2's session controls: Close client and Restart ask first, naming the account
        if (window.MicrobotQueue) {
            const session = el('div', 'row is-wrap');
            [['login', 'Log in', 'is-quiet'], ['log', 'Open log', 'is-quiet'], ['restart', 'Restart', 'is-quiet'], ['quit', 'Close client', 'is-danger']].forEach(([action, label, cls]) => {
                const node = button(cls, label);
                node.addEventListener('click', () => (action === 'log' ? window.MicrobotQueue.openLog(view) : window.MicrobotQueue.sessionAction(view, action)));
                session.append(node);
            });
            nodes.push(section('Session', session));
        }

        const facts = el('dl', 'facts');
        view.details.concat(view.stats).forEach(([label, value]) => {
            const tile = el('div', 'fact');
            const dd = el('dd', '', value);
            dd.dataset.fact = label;
            tile.append(el('dt', '', label), dd);
            facts.append(tile);
        });
        nodes.push(section('Status', facts));
        if (!state.stats && !view.stats.length) nodes.push(el('p', 'hint', 'Turn on Stats in the top bar to see XP, levels and breaks here.'));

        // Activity: the client's alerts, its queue and what the launcher did, newest first; the raw lines are one click away
        const activity = view.activity || view.alerts.map(([time, what]) => [time, what, 'Alert']);
        const list = el('ol', 'timeline');
        activity.forEach(([time, what, source]) => {
            const item = el('li', `is-${String(source).toLowerCase()}`);
            item.append(el('time', '', time), el('span', 'timeline-text', what), el('span', 'tag', source));
            list.append(item);
        });
        const openLog = button('is-quiet', 'Open log');
        openLog.addEventListener('click', () => window.MicrobotQueue && window.MicrobotQueue.openLog(view));
        nodes.push(section('Activity', activity.length ? list : el('p', 'hint', 'Nothing yet. Queue steps, script stops, log outs and what the launcher does show here.'), openLog));
        return nodes;
    };

    const windowTab = (view) => {
        const modes = [
            ['show', 'Game', 'The game window is shown on the PC.'],
            ['minimise', 'Minimised', 'The window is in the taskbar; the game keeps running.'],
            ['headless', 'Headless', 'No window at all. Uses the least memory.']
        ];
        const current = view.controls.display.find(([, , on]) => on);
        const group = el('div', 'segmented');
        group.setAttribute('role', 'group');
        group.setAttribute('aria-label', 'How the client shows');
        modes.forEach(([action, label, help]) => {
            const on = current && current[0] === action;
            const node = el('button', `segment${on ? ' is-on' : ''}`);
            node.type = 'button';
            node.setAttribute('aria-pressed', String(Boolean(on)));
            node.disabled = Boolean(on) || !view.controls.display.length;
            node.append(el('strong', '', label), el('span', '', help));
            node.addEventListener('click', () => control(view.id, action));
            group.append(node);
        });
        return [section('Window on the PC', group, el('p', 'hint', 'This changes the client window on your PC, not this page. To watch it here, open the live view.'))];
    };

    // ---------- scripts tab ----------
    const LAST_SCRIPTS = 'sessions-last-scripts';
    const scriptsTab = (view) => {
        const blocked = view.controls.startBlocked;
        const search = el('input', 'input');
        search.type = 'search';
        search.placeholder = 'Search scripts';
        search.setAttribute('aria-label', 'Search scripts');
        const list = el('ul', 'script-list');
        list.append(el('li', 'hint', 'Loading scripts…'));
        const note = el('p', `hint${blocked || view.controls.startNote ? ' is-warn' : ''}`,
            blocked || view.controls.startNote || 'Changes are sent when you press Start. Starting also turns the script on for next launch.');
        let installed = [];
        const draw = () => {
            const recent = store.get(LAST_SCRIPTS, {})[tagOf(view.name)] || [];
            const named = (script) => { const t = scriptTag(script); return `${t.title} ${t.tag}`; };
            const shown = installed.filter((script) => fuzzyScore(search.value, named(script)) > 0).sort((a, b) =>
                (b.running ? 1 : 0) - (a.running ? 1 : 0) || recentRank(recent, a.id) - recentRank(recent, b.id)
                || scriptTag(a).title.localeCompare(scriptTag(b).title) || scriptTag(a).tag.localeCompare(scriptTag(b).tag));
            list.replaceChildren(...(shown.length ? shown.map((script) => scriptRow(view, script, blocked, recent.includes(script.id)))
                : [el('li', 'hint', installed.length ? 'No script matches that search.' : 'No scripts installed.')]));
        };
        search.addEventListener('input', draw);
        const cached = state.scripts.get(view.id);
        const load = cached ? Promise.resolve(cached) : client.scripts(view.id).then((scripts) => {
            if (Array.isArray(scripts)) state.scripts.set(view.id, scripts);
            return scripts;
        });
        load.then((scripts) => {
            if (!Array.isArray(scripts)) return list.replaceChildren(el('li', 'hint', 'Could not list scripts.'));
            installed = scripts;
            draw();
        }).catch(() => list.replaceChildren(el('li', 'hint', 'Could not list scripts.')));
        return [search, note, list];
    };
    const scriptLabel = (script) => {
        const { tag, title } = scriptTag(script);
        return tag ? `${title} [${tag}]` : title;
    };
    const recentRank = (recent, id) => {
        const at = recent.indexOf(id);
        return at === -1 ? 99 : at;
    };
    const rememberScript = (view, scriptId) => {
        const all = store.get(LAST_SCRIPTS, {});
        const tag = tagOf(view.name);
        all[tag] = [scriptId, ...(all[tag] || []).filter((id) => id !== scriptId)].slice(0, 5);
        store.set(LAST_SCRIPTS, all);
    };
    const draftKey = (view, scriptId) => `${view.id}|${scriptId}`;

    const scriptRow = (view, script, blocked, recent) => {
        const row = el('li', `script${script.running ? ' is-running' : ''}`);
        const head = el('button', 'script-head');
        head.type = 'button';
        const open = state.openScript.get(view.id) === script.id;
        head.setAttribute('aria-expanded', String(open));
        const { tag, title } = scriptTag(script);
        head.append(el('span', 'script-name', title));
        // whose script it is: two authors often publish scripts with the same name
        if (tag) head.append(el('span', 'tag is-author', tag));
        if (script.version) head.append(el('span', 'script-version', `v${script.version}`));
        if (script.running) head.append(el('span', 'tag is-good', 'Running'));
        else if (recent) head.append(el('span', 'tag', 'Recent'));
        const changes = Object.keys(state.drafts.get(draftKey(view, script.id)) || {}).length;
        if (changes) head.append(el('span', 'tag is-draft', `${changes} change${changes === 1 ? '' : 's'}`));
        const body = el('div', 'script-body');
        body.hidden = !open;
        head.addEventListener('click', () => {
            const opening = state.openScript.get(view.id) !== script.id;
            if (opening) state.openScript.set(view.id, script.id);
            else state.openScript.delete(view.id);
            row.parentElement?.querySelectorAll('.script-head[aria-expanded="true"]').forEach((other) => {
                if (other !== head) {
                    other.setAttribute('aria-expanded', 'false');
                    other.nextElementSibling.hidden = true;
                }
            });
            head.setAttribute('aria-expanded', String(opening));
            body.hidden = !opening;
            if (opening) loadSettings(view, script, blocked, body);
        });
        if (open) loadSettings(view, script, blocked, body);
        row.append(head, body);
        return row;
    };

    const loadSettings = (view, script, blocked, body) => {
        body.replaceChildren(el('p', 'hint', 'Loading settings…'));
        client.scriptConfig(view.id, script.id)
            .then((config) => body.replaceChildren(...settingsForm(view, script, blocked, config, body)))
            .catch(() => body.replaceChildren(...settingsForm(view, script, blocked, null, body)));
    };

    const settingsForm = (view, script, blocked, config, body) => {
        const key = draftKey(view, script.id);
        const items = config ? config.items : [];
        const nodes = [];
        if (!config) nodes.push(el('p', 'hint', "This client can't share this script's settings. You can still start it as it is."));
        else if (config.cached) nodes.push(el('p', 'hint is-warn', 'A saved copy: the client is not answering right now.'));
        const count = el('span', 'draft-count');
        const reset = button('is-quiet', 'Reset');
        const go = button('is-primary', '', script.running ? 'spark' : 'play');
        const footer = el('div', 'draft-footer');
        footer.append(count, reset, go);
        const invalid = new Set();
        const refreshFooter = () => {
            const changes = S.draftChanges(items, state.drafts.get(key) || {});
            const n = Object.keys(changes).length;
            count.textContent = invalid.size ? 'Fix the highlighted setting first' : n ? `${n} change${n === 1 ? '' : 's'}` : 'No changes';
            count.classList.toggle('is-bad', invalid.size > 0);
            reset.disabled = !n && !invalid.size;
            go.querySelector('.btn-text')?.remove();
            go.append(el('span', 'btn-text', script.running ? 'Apply now' : n ? 'Start with these settings' : 'Start'));
            go.disabled = invalid.size > 0 || (script.running ? !n : Boolean(blocked));
        };
        const setInvalid = (item, bad) => {
            if (bad) invalid.add(item.key);
            else invalid.delete(item.key);
            refreshFooter();
        };
        const setDraft = (item, value) => {
            const changes = S.draftChanges(items, { ...(state.drafts.get(key) || {}), [item.key]: value });
            if (Object.keys(changes).length) state.drafts.set(key, changes);
            else state.drafts.delete(key);
            refreshFooter();
        };
        const draft = state.drafts.get(key) || {};
        const groups = S.groupSettings({ sections: config ? config.sections : [], items });
        let filter = null;
        if (items.length > 15) {
            filter = el('input', 'input');
            filter.type = 'search';
            filter.placeholder = 'Search settings';
            filter.setAttribute('aria-label', `Search ${script.name}'s settings`);
            nodes.push(filter);
        }
        const fields = [];
        groups.forEach((group) => {
            const box = el('details', 'group');
            box.open = !group.closed;
            box.append(el('summary', '', group.name));
            group.items.forEach((item) => {
                const field = settingField(item, Object.prototype.hasOwnProperty.call(draft, item.key) ? draft[item.key] : item.value, setDraft, setInvalid);
                fields.push([item, field, box]);
                box.append(field);
            });
            nodes.push(box);
        });
        if (filter) {
            filter.addEventListener('input', () => {
                const needle = filter.value.trim().toLowerCase();
                fields.forEach(([item, field, box]) => {
                    field.hidden = Boolean(needle) && !`${item.name} ${item.description || ''}`.toLowerCase().includes(needle);
                    if (needle && !field.hidden) box.open = true;
                });
            });
        }
        nodes.push(footer);
        if (script.running) nodes.push(el('p', 'hint', 'Most scripts use changes straight away; some only after a restart.'));
        reset.addEventListener('click', () => {
            state.drafts.delete(key);
            body.replaceChildren(...settingsForm(view, script, blocked, config, body));
        });
        go.addEventListener('click', async () => {
            if (invalid.size) return;
            const changes = S.draftChanges(items, state.drafts.get(key) || {});
            go.disabled = reset.disabled = true;
            go.classList.add('is-busy');
            try {
                const result = script.running
                    ? await client.applyConfig(view.id, script.id, changes)
                    : await client.startScript(view.id, script.id, Object.keys(changes).length ? changes : undefined);
                if (result && result.ok) {
                    const now = state.drafts.get(key) || {};
                    const left = Object.fromEntries(Object.entries(now).filter(([name, value]) => changes[name] !== value));
                    if (Object.keys(left).length) state.drafts.set(key, left);
                    else state.drafts.delete(key);
                    if (!script.running) rememberScript(view, script.id);
                    toast(script.running ? 'Settings saved.' : `Started ${scriptLabel(script)}.`, 'is-good');
                    state.scripts.delete(view.id);
                    if (script.running) loadSettings(view, script, blocked, body);
                } else {
                    toast(result?.error || (script.running ? 'The settings were not saved.' : 'The script did not start.'), 'is-bad');
                }
            } catch (error) {
                toast(error instanceof Forbidden ? error.message : (script.running ? 'The settings were not saved.' : 'The script did not start.'), 'is-bad');
            }
            go.classList.remove('is-busy');
            if (go.isConnected) refreshFooter();
            refresh();
        });
        refreshFooter();
        return nodes;
    };

    let fieldCount = 0;
    const settingField = (item, value, setDraft, setInvalid) => {
        const field = el('div', `field is-${item.type}`);
        const id = `field-${++fieldCount}`;
        const label = el('label', 'field-label', item.name + (item.units ? ` (${item.units.trim()})` : ''));
        label.htmlFor = id;
        const error = el('span', 'field-error');
        error.setAttribute('role', 'alert');
        let control;
        if (item.type === 'boolean') {
            control = el('input', 'switch');
            control.type = 'checkbox';
            control.setAttribute('role', 'switch');
            control.checked = value === true;
            control.addEventListener('change', () => setDraft(item, control.checked));
        } else if (item.type === 'enum') {
            control = el('select', 'input');
            (item.options || []).forEach((option) => control.append(new Option(option.label, option.value)));
            control.value = value;
            control.addEventListener('change', () => setDraft(item, control.value));
        } else if (item.type === 'unsupported') {
            control = el('span', 'hint', 'Change this one in the client.');
        } else {
            control = el('input', 'input');
            control.type = item.type === 'string' ? 'text' : 'number';
            if (item.type !== 'string') {
                if (item.min !== undefined) control.min = String(item.min);
                if (item.max !== undefined) control.max = String(item.max);
                control.step = item.type === 'int' ? '1' : String(item.step || 'any');
                control.inputMode = item.type === 'int' ? 'numeric' : 'decimal';
            }
            control.value = value === undefined || value === null ? '' : String(value);
            control.addEventListener('input', () => {
                const checked = S.draftValue(item, control.value);
                error.textContent = checked.error || '';
                control.setAttribute('aria-invalid', String(Boolean(checked.error)));
                setInvalid(item, Boolean(checked.error));
                if (!checked.error) setDraft(item, checked.value);
            });
        }
        control.id = id;
        field.append(label, control);
        if (item.description) field.append(el('span', 'field-help', item.description));
        if (item.warning) field.append(el('span', 'field-help is-warn', item.warning));
        field.append(error);
        return field;
    };

    // ---------- walk tab ----------
    const LAST_WALKS = 'sessions-last-walks';
    const walkTab = (view) => {
        const nodes = [];
        const blocked = view.controls.walkBlocked;
        if (!view.controls.walk) return [el('p', 'hint is-warn', 'Log in first to walk.')];
        const now = el('div', 'walk-now');
        const nowText = el('p', 'walk-now-text');
        nowText.dataset.walkNow = '';
        const bar = el('div', 'bar is-walk');
        const fill = el('span', 'bar-fill');
        fill.dataset.walkFill = '';
        bar.append(fill);
        const stop = button('is-danger', 'Stop walking', 'stop');
        stop.dataset.stopWalk = '';
        stop.addEventListener('click', () => control(view.id, 'stopwalk'));
        now.append(icon('pin'), nowText, bar, stop);
        nodes.push(now);
        if (blocked) nodes.push(el('p', 'hint is-warn', blocked));

        const send = async (target, label, presetId) => {
            try {
                const result = await client.walk(view.id, target);
                if (result && result.ok) {
                    toast(`Walking to ${label}.`, 'is-good');
                    if (presetId) {
                        const all = store.get(LAST_WALKS, {});
                        const tag = tagOf(view.name);
                        all[tag] = [presetId, ...(all[tag] || []).filter((id) => id !== presetId)].slice(0, 4);
                        store.set(LAST_WALKS, all);
                    }
                } else {
                    toast(result?.error || 'The walk did not start.', 'is-bad');
                }
            } catch (error) {
                toast(error instanceof Forbidden ? error.message : 'The walk did not start.', 'is-bad');
            }
            refresh();
        };

        const quick = el('div', 'quick');
        const search = el('input', 'input');
        search.type = 'search';
        search.placeholder = 'Search banks and places';
        search.setAttribute('aria-label', 'Search places to walk to');
        const places = el('ul', 'place-list');
        places.append(el('li', 'hint', 'Loading places…'));
        nodes.push(section('Go to', quick, search, places));

        const placeButton = (preset) => {
            const node = el('button', 'place');
            node.type = 'button';
            node.disabled = Boolean(blocked);
            node.append(el('span', '', preset.name));
            if (preset.members) node.append(el('span', 'tag', 'Members'));
            node.addEventListener('click', () => send({ preset: preset.id }, preset.name, preset.id));
            return node;
        };
        let presets = [];
        const draw = () => {
            const needle = search.value;
            const shown = presets.filter((preset) => preset.id !== 'nearest_bank' && fuzzyScore(needle, preset.name) > 0)
                .sort((a, b) => (needle ? fuzzyScore(needle, b.name) - fuzzyScore(needle, a.name) : 0) || a.name.localeCompare(b.name));
            places.replaceChildren(...(shown.length ? shown.slice(0, 60).map((preset) => {
                const item = el('li', '');
                item.append(placeButton(preset));
                return item;
            }) : [el('li', 'hint', 'No place matches that search.')]));
        };
        search.addEventListener('input', draw);
        const cached = state.presets.get(view.id);
        (cached ? Promise.resolve(cached) : client.walkPresets(view.id)).then((list) => {
            if (!Array.isArray(list)) return places.replaceChildren(el('li', 'hint', 'Could not list places.'));
            state.presets.set(view.id, list);
            presets = list;
            const recent = (store.get(LAST_WALKS, {})[tagOf(view.name)] || []).map((id) => list.find((preset) => preset.id === id)).filter(Boolean);
            const nearest = list.find((preset) => preset.id === 'nearest_bank');
            const ge = list.find((preset) => preset.id === 'GRAND_EXCHANGE');
            quick.replaceChildren(...[nearest, ge, ...recent].filter((preset, i, all) => preset && all.indexOf(preset) === i).slice(0, 6).map((preset) => {
                const chip = el('button', 'chip is-place');
                chip.type = 'button';
                chip.disabled = Boolean(blocked);
                chip.append(icon('pin'), el('span', '', preset.name));
                chip.addEventListener('click', () => send({ preset: preset.id }, preset.name, preset.id));
                return chip;
            }));
            draw();
        }).catch(() => places.replaceChildren(el('li', 'hint', 'Could not list places.')));

        const position = rawOf(view.id).status && rawOf(view.id).status.player && rawOf(view.id).status.player.position;
        const box = (labelText, max, value) => {
            const wrap = el('label', 'coord');
            const input = el('input', 'input');
            input.type = 'number';
            input.min = '0';
            input.max = String(max);
            input.step = '1';
            input.inputMode = 'numeric';
            if (value !== undefined) input.value = String(value);
            wrap.append(el('span', 'field-label', labelText), input);
            return [wrap, input];
        };
        const [xBox, x] = box('X', 16383);
        const [yBox, y] = box('Y', 16383);
        const [pBox, plane] = box('Floor', 3, 0);
        const here = button('is-quiet', 'Use my position', 'pin');
        here.disabled = !position;
        here.addEventListener('click', () => {
            x.value = position.x;
            y.value = position.y;
            plane.value = position.plane;
        });
        const go = button('is-primary', 'Walk to tile', 'play');
        go.disabled = Boolean(blocked);
        go.addEventListener('click', () => {
            const target = { x: Number(x.value), y: Number(y.value), plane: Number(plane.value || 0) };
            const whole = (v, max) => Number.isSafeInteger(v) && v >= 0 && v <= max;
            if (!whole(target.x, 16383) || !whole(target.y, 16383) || !whole(target.plane, 3)) {
                toast('X and Y are whole numbers up to 16383; floor is 0 to 3.', 'is-bad');
                return;
            }
            send(target, `${target.x}, ${target.y}`);
        });
        const coords = el('div', 'coords');
        coords.append(xBox, yBox, pBox);
        const coordActions = el('div', 'row');
        coordActions.append(here, go);
        nodes.push(section('A tile', coords, coordActions, el('p', 'hint', "Uses the client's web walker; its in-game panel can stop it too.")));
        return nodes;
    };

    // ---------- command palette ----------
    const paletteCommands = () => {
        const commands = [];
        S.bulkActions(state.views).forEach(([action, label]) => commands.push({ label, keywords: 'every all', run: () => bulk(action) }));
        commands.push({ label: state.stats ? 'Turn stats off' : 'Turn stats on', keywords: 'xp levels', run: () => setStats(!state.stats) });
        state.views.forEach((view) => {
            commands.push({ label: `Manage ${view.name}`, keywords: 'open details drawer', run: () => openDrawer(view.id, 'overview') });
            commands.push({ label: `Watch ${view.name}`, keywords: 'live view game preview', run: () => openViewer(view.id) });
            view.controls.script.forEach(([action, label]) => commands.push({ label: `${label} ${view.name}`, run: () => (viewOf(view.id)?.controls.script.some(([a]) => a === action) ? control(view.id, action) : toast(`${view.name} can't do that right now.`, 'is-bad')) }));
            if (view.controls.walking) commands.push({ label: `Stop walking ${view.name}`, run: () => control(view.id, 'stopwalk') });
            if (view.controls.walk && !view.controls.walkBlocked) {
                (state.presets.get(view.id) || []).forEach((preset) => commands.push({
                    label: `Walk ${view.name} to ${preset.name}`,
                    keywords: 'go travel',
                    run: () => {
                        const now = viewOf(view.id);
                        if (!now || !now.controls.walk || now.controls.walkBlocked) return toast((now && now.controls.walkBlocked) || `${view.name} can't walk right now.`, 'is-bad');
                        return client.walk(view.id, { preset: preset.id }).then((r) => toast(r && r.ok ? `Walking to ${preset.name}.` : r?.error || 'The walk did not start.', r && r.ok ? 'is-good' : 'is-bad')).catch(() => toast('The walk did not start.', 'is-bad')).then(refresh);
                    }
                }));
            }
            if (view.controls.start) {
                (state.scripts.get(view.id) || []).filter((script) => !script.running).forEach((script) => commands.push({
                    label: `Start ${scriptLabel(script)} on ${view.name}`,
                    keywords: 'run script plugin',
                    run: () => {
                        const now = viewOf(view.id);
                        if (!now || !now.controls.start || now.controls.startBlocked) return toast((now && now.controls.startBlocked) || `${view.name} can't start a script right now.`, 'is-bad');
                        return client.startScript(view.id, script.id).then((r) => {
                            if (r && r.ok) rememberScript(now, script.id);
                            toast(r && r.ok ? `Started ${scriptLabel(script)}.` : r?.error || 'The script did not start.', r && r.ok ? 'is-good' : 'is-bad');
                        }).catch(() => toast('The script did not start.', 'is-bad')).then(refresh);
                    }
                }));
            }
        });
        return commands;
    };
    let paletteItems = [];
    let paletteAt = 0;
    const openPalette = () => {
        const dialog = $('palette');
        if (dialog.open) return;
        // what scripts and places each client offers, fetched now so the commands can list them
        state.views.filter((view) => view.controls.walk || view.controls.start).forEach((view) => {
            if (view.controls.start && !state.scripts.has(view.id)) client.scripts(view.id).then((s) => { if (Array.isArray(s)) { state.scripts.set(view.id, s); drawPalette(); } }).catch(() => {});
            if (view.controls.walk && !state.presets.has(view.id)) client.walkPresets(view.id).then((p) => { if (Array.isArray(p)) { state.presets.set(view.id, p); drawPalette(); } }).catch(() => {});
        });
        $('palette-input').value = '';
        drawPalette();
        dialog.showModal();
    };
    const drawPalette = () => {
        paletteItems = paletteSearch(paletteCommands(), $('palette-input').value, 40);
        paletteAt = Math.min(paletteAt, Math.max(0, paletteItems.length - 1));
        const list = $('palette-list');
        list.replaceChildren(...(paletteItems.length ? paletteItems.map((command, index) => {
            const item = el('li', `palette-item${index === paletteAt ? ' is-on' : ''}`, command.label);
            item.id = `palette-${index}`;
            item.setAttribute('role', 'option');
            item.setAttribute('aria-selected', String(index === paletteAt));
            item.addEventListener('click', () => runPalette(index));
            return item;
        }) : [el('li', 'hint', 'Nothing matches.')]));
        $('palette-input').setAttribute('aria-activedescendant', paletteItems.length ? `palette-${paletteAt}` : '');
        list.querySelector('.is-on')?.scrollIntoView({ block: 'nearest' });
    };
    const runPalette = (index) => {
        const command = paletteItems[index];
        $('palette').close();
        if (command) command.run();
    };

    // ---------- settings in the top bar ----------
    const setStats = (on) => {
        state.stats = on;
        store.set('sessions-stats', on);
        $('stats').setAttribute('aria-pressed', String(on));
        refresh();
    };
    const setNotify = async () => {
        if (!state.notify && 'Notification' in window && Notification.permission !== 'granted') {
            const permission = await Notification.requestPermission();
            if (permission !== 'granted') {
                toast("The browser didn't allow notifications. Alerts still show here.", 'is-bad');
                return;
            }
        }
        state.notify = !state.notify;
        store.set('sessions-notify', state.notify);
        drawNotify();
        toast(state.notify ? "You'll get a notification when a client needs a look and this tab isn't open." : 'Notifications off.');
    };
    const drawNotify = () => {
        const node = $('notify');
        node.replaceChildren(icon(state.notify ? 'bell' : 'bellOff'));
        node.setAttribute('aria-pressed', String(state.notify));
        node.title = state.notify ? 'Notifications on' : 'Notify me when a client needs a look';
        node.setAttribute('aria-label', node.title);
    };

    // ---------- start ----------
    const closeLightly = (dialog) => {
        // click outside to close where closedby isn't supported (Safari)
        if ('closedBy' in HTMLDialogElement.prototype) return;
        const outside = (e) => {
            const r = dialog.getBoundingClientRect();
            return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
        };
        let pressedOutside = false;
        dialog.addEventListener('pointerdown', (e) => { pressedOutside = outside(e); });
        dialog.addEventListener('pointerup', (e) => { if (pressedOutside && outside(e)) dialog.close(); });
    };

    const start = async () => {
        if (!key) {
            showProblem('Open the web dashboard from the launcher menu (☰ → Open web dashboard).');
            return;
        }
        ['drawer', 'viewer', 'palette'].forEach((id) => closeLightly($(id)));
        $('drawer').addEventListener('close', () => { state.drawer = { id: null, tab: 'overview' }; render(); });
        $('viewer').addEventListener('close', () => { viewerId = null; clearTimeout(viewerTimer); });
        $('drawer-close').addEventListener('click', () => $('drawer').close());
        $('viewer-close').addEventListener('click', () => $('viewer').close());
        $('viewer-manage').addEventListener('click', () => {
            const id = viewerId;
            $('viewer').close();
            openDrawer(id, 'overview');
        });
        $('stats').addEventListener('click', () => setStats(!state.stats));
        $('stats').setAttribute('aria-pressed', String(state.stats));
        $('notify').addEventListener('click', setNotify);
        // privacy mode lives in the launcher, so the phone and the PC agree
        const drawPrivacy = (on) => {
            $('privacy').setAttribute('aria-pressed', String(on));
            document.body.classList.toggle('is-private', on);
        };
        const readPrivacy = () => api('/api/privacy').then((reply) => drawPrivacy(reply.on === true)).catch(() => {});
        $('privacy').addEventListener('click', async () => {
            try {
                drawPrivacy((await post('/api/privacy', { on: $('privacy').getAttribute('aria-pressed') !== 'true' })).on === true);
                refresh();
            } catch (error) {
                toast(error instanceof Forbidden ? error.message : "Privacy didn't change. Try again in a moment.", 'is-bad');
            }
        });
        readPrivacy();
        document.addEventListener('visibilitychange', () => { if (!document.hidden) readPrivacy(); });
        drawNotify();
        $('palette-open').addEventListener('click', openPalette);
        $('search').addEventListener('input', () => {
            state.search = $('search').value;
            renderGrid();
        });
        $('palette-input').addEventListener('input', () => { paletteAt = 0; drawPalette(); });
        $('palette-input').addEventListener('keydown', (event) => {
            if (event.key === 'ArrowDown') { paletteAt = Math.min(paletteAt + 1, paletteItems.length - 1); drawPalette(); event.preventDefault(); }
            if (event.key === 'ArrowUp') { paletteAt = Math.max(paletteAt - 1, 0); drawPalette(); event.preventDefault(); }
            if (event.key === 'Enter' && !event.isComposing) { runPalette(paletteAt); event.preventDefault(); }
        });
        document.addEventListener('keydown', (event) => {
            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
                event.preventDefault();
                openPalette();
            } else if (event.key === '/' && !/input|textarea|select/i.test(document.activeElement?.tagName || '') && !document.querySelector('dialog[open]')) {
                event.preventDefault();
                $('search').focus();
            }
        });
        document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
        setInterval(renderLive, 1000);
        try {
            const res = await fetch('/api/theme', { headers: { 'X-Dashboard-Key': key } });
            if (res.ok && window.ThemeApply) await window.ThemeApply.paint(await res.json(), document.documentElement, null);
        } catch { /* the default look is fine */ }
        refresh();
        cardThumbs();
        if (showPhone) openPhone();
    };

    // the launcher's Phone access opens this page with #phone: the QR code for the phone link
    const openPhone = async () => {
        try {
            const res = await fetch('/api/phone', { headers: { 'X-Dashboard-Key': key } });
            const body = await res.json();
            if (!res.ok) return toast(body.error || "Couldn't make the phone code.", 'is-bad');
            $('phone-qr').src = body.qr;
            $('phone').showModal();
        } catch {
            toast("Couldn't make the phone code. Try Phone access in the launcher again.", 'is-bad');
        }
    };
    // what the Queue tab (queue.js, loaded after this file) borrows
    window.MicrobotDashboard = {
        el, button, icon, toast, toastBox, confirmAction, $, store, api, post, Forbidden, closeLightly,
        // the raw response, for routes whose 4xx carries a sentence worth showing
        raw: (path, options = {}) => fetch(path, { ...options, headers: { ...(options.headers || {}), 'X-Dashboard-Key': key } }),
        views: () => state.views,
        rawOf,
        onRefresh: (fn) => refreshListeners.push(fn)
    };
    start();
})();
