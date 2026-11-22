(() => {
    'use strict';

    const LIST_INTERVAL_MS = 2000;
    const THUMBNAIL_INTERVAL_MS = 3000;
    const THUMBNAIL_WIDTH = 320;
    const STATS_KEY = 'clients-show-stats';

    const MODES = { NORMAL: 'Showing the game', MINIMISED: 'Minimised', HEADLESS: 'Headless (no window)' };

    const formatRuntime = (ms) => {
        if (!Number.isFinite(ms) || ms < 0) return '-';
        const total = Math.floor(ms / 1000);
        const pad = (value) => String(value).padStart(2, '0');
        return `${pad(Math.floor(total / 3600))}:${pad(Math.floor((total % 3600) / 60))}:${pad(total % 60)}`;
    };

    // 4,300,000 ms -> "1h 11m"; under a minute is "0m"
    const formatSpan = (ms) => {
        const minutes = Math.floor(Math.max(0, Number(ms) || 0) / 60000);
        return minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes}m`;
    };

    // 9,999 then 41.2K then 1.25M, so a number always fits its column
    const compact = (value) => {
        const n = Number(value) || 0;
        if (n < 10000) return n.toLocaleString('en-US');
        return n < 1000000 ? `${(n / 1000).toFixed(1)}K` : `${(n / 1000000).toFixed(2)}M`;
    };

    // the main process checks the status, but a list that is not one must still not break the view
    const objects = (value) => (Array.isArray(value) ? value.filter((item) => item && typeof item === 'object') : []);
    const asObject = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : null);

    // "[M] Auto Fisher" -> "Auto Fisher"
    const pluginName = (plugin) => String((plugin && plugin.name) || '').replace(/^\[[^\]]*\]\s*/, '');

    const sameName = (a, b) => a.toLowerCase().replace(/[^a-z0-9]/g, '') === b.toLowerCase().replace(/[^a-z0-9]/g, '');

    /**
     * A script panel as label/value rows. Scripts lay their panels out differently, so: the panel's own title is
     * dropped (the block is already named after the script), "Label: value" written as one text is split, a
     * label's trailing colon goes, and a line that is neither stays as a note with an empty value.
     */
    const panelView = (panel) => {
        const name = pluginName(panel) || 'Script';
        const rows = [];
        objects(panel.rows).forEach((row) => {
            const left = String((row && row[0]) || '').trim();
            const right = String((row && row[1]) || '').trim();
            if (right) return rows.push([left.replace(/\s*:$/, ''), right]);
            if (!left || sameName(pluginName({ name: left }), name)) return;
            const split = left.match(/^([^:]{1,40}):\s+(.+)$/);
            rows.push(split ? [split[1], split[2]] : [left, '']);
        });
        return { name, rows };
    };

    /** What the list and the tiles show for one client, from what the launcher and the client reported. */
    const clientView = (entry, nowMs) => {
        const status = asObject(entry.status) || {};
        const plugins = objects(status.plugins).map(pluginName).filter(Boolean);
        const loggedIn = Boolean(entry.online && status.loggedIn);
        const name = (status.player && status.player.name) || entry.name || entry.profile || 'Client';

        let state;
        let line;
        if (!entry.online) {
            state = 'offline';
            line = 'Not answering';
        } else if (status.health && status.health.healthy === false) {
            state = 'error';
            line = 'The game has stopped responding';
        } else if (!loggedIn) {
            state = 'waiting';
            line = 'At the login screen';
        } else if (status.scriptsPaused) {
            state = 'paused';
            line = plugins.length ? `Paused: ${plugins.join(', ')}` : 'Paused';
        } else if (plugins.length) {
            state = 'running';
            line = `Running: ${plugins.join(', ')}`;
        } else {
            state = 'idle';
            line = 'Logged in, nothing running';
        }

        const runtime = formatRuntime(nowMs - entry.startedAt);
        // "IDLE" is the client's word for nothing to report
        const doing = status.status && status.status !== 'IDLE' ? status.status : '';
        // XP gained since the script started; empty unless the user turned stats on
        const reported = (entry.online && asObject(status.stats)) || {};
        const skills = objects(reported.skills);
        const rest = asObject(reported.break);
        const stats = skills.flatMap((xp) => [
            [`${xp.skill} XP`, `${Number(xp.gained).toLocaleString('en-US')} · ${Number(xp.perHour).toLocaleString('en-US')}/hr`],
            // level progress lives here, not on the tile card
            ...(xp.level > 0 ? [[`${xp.skill} level`, xp.msToLevel >= 0 ? `${xp.level} · ${xp.level + 1} in ${formatSpan(xp.msToLevel)}` : String(xp.level)]] : [])
        ]);
        if (rest) stats.push(['Break', `${rest.active ? 'on one, back in' : 'next in'} ${formatSpan(rest.seconds * 1000)}`]);
        // under the thumbnail, the same for every script: what it is, how long, what it is doing, skills, break
        const card = entry.online && status.stats && loggedIn ? {
            title: plugins.length ? plugins.join(', ') : 'Nothing running',
            runtime: reported.runtimeMs >= 0 ? formatSpan(reported.runtimeMs) : '',
            activity: status.scriptsPaused ? 'Paused' : doing,
            skills: skills.map((skill) => ({
                name: `${skill.skill} ${skill.level}`,
                next: skill.msToLevel >= 0 ? `${skill.level + 1} in ${formatSpan(skill.msToLevel)}` : '',
                percent: Math.max(0, Math.min(100, Number(skill.percent) || 0)),
                gained: `+${compact(skill.gained)} xp`,
                rate: `${compact(skill.perHour)}/hr`
            })),
            rest: rest
                ? `${rest.active ? 'On a break, back in' : 'Next break in'} ${formatSpan(rest.seconds * 1000)}`
                : '',
            panels: objects(reported.panels).map(panelView).filter((panel) => panel.rows.length)
        } : null;
        // the buttons under the details: the script on one row, the display mode on the next
        const controls = { script: [], display: [] };
        if (entry.online) {
            if (state === 'paused') controls.script.push(['resume', 'Resume']);
            else if (state === 'running') controls.script.push(['pause', 'Pause']);
            if (plugins.length) controls.script.push(['stop', 'Stop']);
            controls.display = [['show', 'Game', 'NORMAL'], ['minimise', 'Minimised', 'MINIMISED'], ['headless', 'Headless', 'HEADLESS']]
                .map(([action, label, mode]) => [action, label, status.mode === mode]);
        }
        return {
            id: entry.id,
            name,
            state,
            line,
            runtime,
            controls,
            stats,
            card,
            details: [
                ['Account', name],
                ['Profile', status.profile || entry.profile || '-'],
                ['World', loggedIn && status.world ? String(status.world) : '-'],
                ['Doing', loggedIn && doing ? doing : '-'],
                ['Display', entry.online ? MODES[status.mode] || status.mode || '-' : '-'],
                ['Running for', runtime]
            ]
        };
    };

    // RuneLite mode starts RuneLite's own launcher, which this launcher cannot hand a client's port and token to
    const summary = (count, online) => count
        ? `${count} client${count === 1 ? '' : 's'} started with Play from this launcher, ${online} answering. Click a preview to show that client's game.`
        : '';

    /** Runs work, then the next round after interval while keepGoing(); a round that throws is reported and the rounds go on. */
    const loop = async (work, interval, store, keepGoing, onError) => {
        try {
            await work();
        } catch (error) {
            onError(error);
        } finally {
            if (keepGoing()) store(setTimeout(() => loop(work, interval, store, keepGoing, onError), interval));
        }
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { clientView, formatRuntime, loop, summary };
    }
    if (typeof document === 'undefined') return;

    const $ = (id) => document.getElementById(id);
    const api = () => window.electron && window.electron.clientManager;
    const logError = (error) => window.electron?.logError?.(`Clients view: ${error?.message || error}`);
    const tiles = new Map();
    let views = [];
    let selected = null;
    let listTimer = null;
    let thumbnailTimer = null;

    const element = (tag, className, text) => {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    };

    const select = (id) => {
        selected = id;
        renderDetails();
        document.querySelectorAll('.clients-item, .clients-tile').forEach((node) => {
            node.classList.toggle('is-selected', node.dataset.id === id);
        });
    };

    const renderDetails = () => {
        const panel = $('clients-details');
        if (!panel) return;
        panel.replaceChildren();
        const view = views.find((candidate) => candidate.id === selected);
        if (!view) {
            panel.appendChild(element('p', 'clients-hint', 'Hover or select a client to see what it is doing.'));
            return;
        }
        const list = element('dl', 'clients-facts');
        view.details.forEach(([label, value]) => {
            list.appendChild(element('dt', '', label));
            list.appendChild(element('dd', '', value));
        });
        panel.appendChild(list);
        view.stats.forEach(([label, value]) => {
            list.appendChild(element('dt', '', label));
            list.appendChild(element('dd', '', value));
        });
        if (view.controls.script.length) {
            const row = element('div', 'clients-controls');
            view.controls.script.forEach(([action, label]) => row.appendChild(controlButton(view.id, action, label)));
            panel.appendChild(row);
        }
        if (view.controls.display.length) {
            const row = element('div', 'clients-controls clients-display');
            view.controls.display.forEach(([action, label, current]) => row.appendChild(controlButton(view.id, action, label, current)));
            panel.appendChild(row);
        }
    };

    const controlButton = (id, action, label, current) => {
        const control = element('button', `clients-control is-${action}${current ? ' is-current' : ''}`, label);
        control.type = 'button';
        control.disabled = current;
        if (current !== undefined) control.setAttribute('aria-pressed', String(current)); // display modes are one choice
        control.addEventListener('click', () => run(id, action));
        return control;
    };

    const pair = (className, left, right) => {
        const row = element('div', `clients-stat-row ${className}`);
        row.title = right ? `${left}: ${right}` : left; // the full text when it is cut short
        row.appendChild(element('span', 'clients-stat-left', left));
        if (right) row.appendChild(element('span', 'clients-stat-right', right));
        return row;
    };

    // under a thumbnail: one card, laid out the same for every script, nothing wrapping
    const renderCellStats = (entry, view) => {
        if (!showStats()) return entry.stats.replaceChildren();
        const block = element('section', `clients-stat state-${view.state}`);
        const card = view.card;
        if (!card) {
            // nothing to count (login screen, not answering): say so, so every tile has its card
            block.appendChild(pair('clients-stat-activity', view.line, ''));
            return entry.stats.replaceChildren(block);
        }
        // kept short so it fits over the thumbnail: who, what, and the script's own figures; XP, levels and breaks are in the details panel
        block.appendChild(pair('clients-stat-title', view.name, card.runtime));
        block.appendChild(pair('clients-stat-activity', card.activity || card.title, ''));
        card.panels.flatMap((panel) => panel.rows).slice(0, 3)
            .forEach(([label, value]) => block.appendChild(pair(value ? 'clients-stat-extra' : 'clients-stat-note', label, value)));
        entry.stats.replaceChildren(block);
    };

    const showStats = () => localStorage.getItem(STATS_KEY) === 'on';

    const run = async (id, action) => {
        try {
            const result = await api().control(id, action);
            if (!result || !result.ok) window.showErrorToast?.('That client did not answer. Try again in a moment.', { logs: false });
        } catch (error) {
            window.electron.logError?.(`Clients view: ${error?.message || error}`);
        }
        refresh();
    };

    const renderList = () => {
        const list = $('clients-list');
        list.replaceChildren();
        views.forEach((view) => {
            const item = element('li', `clients-item state-${view.state}`);
            item.dataset.id = view.id;
            item.tabIndex = 0;
            item.classList.toggle('is-selected', view.id === selected);
            const text = element('div', 'clients-item-text');
            text.appendChild(element('span', 'clients-name', view.name));
            text.appendChild(element('span', 'clients-line', view.line));
            text.appendChild(element('span', 'clients-runtime', view.runtime));
            item.appendChild(element('span', 'clients-dot'));
            item.appendChild(text);
            // a click (or keyboard focus) picks the client; hovering does not change the details
            item.addEventListener('click', () => select(view.id));
            item.addEventListener('focus', () => select(view.id));
            list.appendChild(item);
        });
    };

    /**
     * Tiles stay thumbnail-sized: about a quarter of the grid's width, never under 170px or over 340px, so they
     * grow and shrink with the launcher window without one client filling it. The card text follows the tile
     * width in whole pixels (a fractional size draws soft on Windows).
     */
    const layoutGrid = () => {
        const grid = $('clients-grid');
        if (!grid || !grid.clientWidth) return;
        const gap = 10; // .clients-grid gap: four tiles plus three gaps make one row
        const tileWidth = Math.floor(Math.min(340, Math.max(170, (grid.clientWidth - 3 * gap) / 4)));
        grid.style.gridTemplateColumns = `repeat(auto-fill, minmax(0, ${tileWidth}px))`;
        grid.style.setProperty('--stat-font', `${Math.min(14, Math.max(10, Math.round(tileWidth * 0.045)))}px`);
    };
    // next frame: changing the grid inside the observer callback resized it again and logged a ResizeObserver loop error
    const gridSize = new ResizeObserver(() => requestAnimationFrame(layoutGrid));
    window.addEventListener('resize', layoutGrid);

    const renderGrid = () => {
        const grid = $('clients-grid');
        gridSize.observe(grid);
        const live = new Set(views.map((view) => view.id));
        [...tiles.keys()].filter((id) => !live.has(id)).forEach((id) => {
            tiles.get(id).cell.remove();
            tiles.delete(id);
        });
        views.forEach((view) => {
            let entry = tiles.get(view.id);
            if (!entry) {
                const tile = element('figure', 'clients-tile');
                tile.dataset.id = view.id;
                const image = element('img', 'clients-thumb');
                image.alt = '';
                const placeholder = element('div', 'clients-thumb-empty', 'No preview yet');
                const caption = element('figcaption', 'clients-caption');
                tile.append(image, placeholder, caption);
                tile.addEventListener('click', () => {
                    select(view.id);
                    run(view.id, 'show');
                });
                tile.tabIndex = 0;
                tile.setAttribute('role', 'button');
                tile.addEventListener('focus', () => select(view.id));
                tile.addEventListener('keydown', (event) => {
                    if (event.key !== 'Enter' && event.key !== ' ') return;
                    event.preventDefault();
                    run(view.id, 'show');
                });
                // the stats card lies over the bottom of its own thumbnail
                const cell = element('div', 'clients-cell');
                const stats = element('div', 'clients-cell-stats');
                tile.append(stats);
                cell.append(tile);
                grid.appendChild(cell);
                entry = { cell, tile, image, placeholder, caption, stats };
                tiles.set(view.id, entry);
            }
            entry.tile.className = `clients-tile state-${view.state}${view.id === selected ? ' is-selected' : ''}${entry.hasThumb ? ' has-thumb' : ''}`;
            entry.caption.textContent = view.name;
            entry.tile.title = `${view.line}. Click to show this client's game.`;
            entry.tile.setAttribute('aria-label', `${view.name}: show game`);
            renderCellStats(entry, view);
        });
        layoutGrid(); // the client count changed or the card toggled
    };

    const refresh = async () => {
        if (!api()) return;
        let entries = [];
        try {
            entries = (await api().list({ stats: showStats() })) || [];
        } catch (error) {
            window.electron.logError?.(`Clients view: ${error?.message || error}`);
        }
        const nowMs = Date.now();
        views = entries.map((entry) => {
            try {
                return clientView(entry, nowMs);
            } catch (error) {
                logError(error);
                return clientView({ ...entry, online: false, status: null }, nowMs);
            }
        });
        if (!views.some((view) => view.id === selected)) selected = views.length ? views[0].id : null;
        const online = views.filter((view) => view.state !== 'offline').length;
        $('clients-summary').textContent = summary(views.length, online);
        $('clients-empty').classList.toggle('auth-hidden', views.length > 0);
        $('clients-body').classList.toggle('auth-hidden', views.length === 0);
        renderList();
        renderGrid();
        renderDetails();
    };

    // one client at a time, so eight clients are never all drawing a frame at once
    const refreshThumbnails = async () => {
        for (const view of views) {
            const entry = tiles.get(view.id);
            if (!entry || view.state === 'offline') continue;
            try {
                const url = await api().thumbnail(view.id, THUMBNAIL_WIDTH);
                if (url) {
                    entry.image.src = url;
                    entry.hasThumb = true; // renderGrid rewrites the class list on every status refresh
                    entry.tile.classList.add('has-thumb');
                }
            } catch (error) {
                /* the next round tries again */
            }
        }
    };

    // each open gets a number, so a loop left over from before a close cannot keep going beside the new one
    let session = 0;

    const isOpen = () => !$('clients-modal').classList.contains('auth-hidden');

    const onKey = (event) => {
        if (event.key === 'Escape') close();
    };

    const open = () => {
        if (isOpen()) return;
        $('clients-modal').classList.remove('auth-hidden');
        document.addEventListener('keydown', onKey);
        const mine = ++session;
        const keepGoing = () => isOpen() && mine === session;
        loop(refresh, LIST_INTERVAL_MS, (timer) => { listTimer = timer; }, keepGoing, logError)
            .then(() => loop(refreshThumbnails, THUMBNAIL_INTERVAL_MS, (timer) => { thumbnailTimer = timer; }, keepGoing, logError));
    };

    const close = () => {
        $('clients-modal').classList.add('auth-hidden');
        document.removeEventListener('keydown', onKey);
        clearTimeout(listTimer);
        clearTimeout(thumbnailTimer);
    };

    const init = () => {
        if (!$('clients-modal')) return;
        $('clients-close').addEventListener('click', close);
        const toggle = $('clients-stats-toggle');
        if (toggle) {
            toggle.checked = showStats();
            toggle.addEventListener('change', () => {
                localStorage.setItem(STATS_KEY, toggle.checked ? 'on' : 'off');
                refresh();
            });
        }
        document.querySelector('#app-menu [data-action="clients"]')?.addEventListener('click', () => {
            const menu = $('app-menu');
            menu.classList.add('hidden');
            menu.setAttribute('aria-hidden', 'true');
            open();
        });
    };

    window.openClientManager = open;
    // a client's "Open the Clients view", or the tray's "Clients"
    window.electron?.ipcRenderer?.receive('client-manager:open', () => open());
    init();
})();
