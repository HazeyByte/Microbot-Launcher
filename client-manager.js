(() => {
    'use strict';

    const LIST_INTERVAL_MS = 2000;
    const THUMBNAIL_INTERVAL_MS = 3000;
    const THUMBNAIL_WIDTH = 320;
    const STATS_KEY = 'clients-show-stats';

    // a script's loop goes round every second or so even while paused. The beat comes only at the start of a round, so a
    // script that waits minutes inside one round looks the same as a hung one: wait five minutes and say "may be"
    const STUCK_MS = 5 * 60 * 1000;
    // "net.runelite.client.plugins.microbot.autofisher.AutoFisherScript" -> "AutoFisher"
    const scriptName = (className) => String(className || '').split('.').pop().replace(/Script$/, '') || 'A script';

    // a client the launcher started that hasn't answered in this long most likely runs a jar without Sessions support
    const NO_SESSIONS_MS = 30 * 1000;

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

    // what the client reported, in the player's words
    const alertText = (alert) => {
        const script = pluginName({ name: alert.plugin }) || 'A script';
        switch (alert.type) {
            case 'died': return 'Died';
            case 'banned': return 'Banned';
            case 'script_error': return `${script} hit an error${alert.message ? `: ${alert.message}` : ''}`;
            case 'script_stopped': return `${script} stopped${{ user: ' (you stopped it)', error: ' after an error' }[alert.reason] || ''}`;
            case 'logged_out': return alert.intended ? 'Logged out (asked to)' : 'Logged out unexpectedly';
            default: return '';
        }
    };
    // a stop the player asked for, or a log out they asked for, is not worth flagging
    const isProblem = (alert) => ['died', 'banned', 'script_error'].includes(alert.type) || (alert.type === 'logged_out' && !alert.intended);
    const clock = (at) => {
        const time = new Date(at);
        return `${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}`;
    };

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
        const position = status.player && asObject(status.player.position);
        const walkStatus = asObject(status.walk);
        const stuck = objects(status.scripts).find((script) => Number.isFinite(script.stalledMs) && script.stalledMs >= STUCK_MS);

        let state;
        let line;
        if (!entry.online && entry.answered === false && nowMs - entry.startedAt > NO_SESSIONS_MS) {
            state = 'error';
            line = `${entry.version ? `Client ${entry.version}` : 'This client'} has no Sessions support. Pick a combined jar in Version and press Play again.`;
        } else if (!entry.online) {
            state = 'offline';
            line = 'Not answering';
        } else if (status.health && status.health.healthy === false) {
            state = 'error';
            line = 'The game has stopped responding';
        } else if (status.queue && status.queue.waitingForUser === true) {
            // the queue stopped short and touches nothing until you choose: the card must say so
            state = 'paused';
            line = `Queue waiting for you: ${status.queue.holdReason || 'a plugin stopped'}`;
        } else if (!loggedIn) {
            state = 'waiting';
            line = 'At the login screen';
        } else if (stuck) {
            state = 'error';
            // with one script running its own name is the friendlier one; with several, the class says which
            line = `${plugins.length === 1 ? plugins[0] : scriptName(stuck.name)} may be stuck (no loop for ${formatSpan(stuck.stalledMs)})`;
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
        // the script picker shows on every answering client; Start waits until it is logged in with nothing running,
        // and the note says which. The client checks again when it starts.
        const controls = {
            script: [],
            display: [],
            start: Boolean(entry.online),
            // walking shares the client's walker with scripts: offered while logged in, refused while a script runs
            walk: Boolean(entry.online && loggedIn),
            walkBlocked: entry.online && loggedIn && plugins.length ? `Stop ${plugins.join(', ')} to walk.` : '',
            walking: Boolean(walkStatus && walkStatus.walking),
            // at the login screen a script may start: login scripts handle it, the rest wait in Script.run() until logged in
            startBlocked: entry.online && plugins.length ? `Stop ${plugins.join(', ')} to start another.` : '',
            startNote: entry.online && !loggedIn ? "Not logged in yet. Scripts that handle the login start now; others wait until you're in game." : ''
        };
        if (entry.online) {
            if (state === 'paused') controls.script.push(['resume', 'Resume']);
            else if (state === 'running') controls.script.push(['pause', 'Pause']);
            if (plugins.length) controls.script.push(['stop', 'Stop']);
            if (loggedIn) controls.script.push(['logout', 'Log out']);
            controls.display = [['show', 'Game', 'NORMAL'], ['minimise', 'Minimised', 'MINIMISED'], ['headless', 'Headless', 'HEADLESS']]
                .map(([action, label, mode]) => [action, label, status.mode === mode]);
        }
        const reportedAlerts = objects(status.alerts).filter((alert) => Number.isSafeInteger(alert.at) && alert.at >= 0 && alertText(alert));
        // the queue's and the launcher's own events, as { at, text, problem }
        const told = (list) => objects(list).filter((event) => Number.isSafeInteger(event.at) && event.at >= 0 && typeof event.text === 'string' && event.text);
        const queueEvents = told(status.queue && status.queue.events);
        const launcherEvents = told(entry.events);
        // a queue failure flags the client like a death does; ordered by time with the alerts
        const problems = [
            ...reportedAlerts.filter(isProblem).map((alert) => ({ at: alert.at, text: alertText(alert) })),
            ...queueEvents.filter((event) => event.problem === true),
            ...launcherEvents.filter((event) => event.problem === true)
        ].sort((a, b) => a.at - b.at);
        const problem = problems[problems.length - 1];
        const activity = [
            ...reportedAlerts.map((alert) => ({ at: alert.at, text: alertText(alert), source: 'Alert' })),
            ...queueEvents.map((event) => ({ at: event.at, text: event.text, source: 'Queue' })),
            ...launcherEvents.map((event) => ({ at: event.at, text: event.text, source: 'Launcher' }))
        ].sort((a, b) => b.at - a.at).slice(0, 12).map((event) => [clock(event.at), event.text, event.source]);
        return {
            id: entry.id,
            name,
            state,
            line,
            walk: walkStatus,
            // the client keeps 20, oldest first; the details show the latest three
            alerts: reportedAlerts.slice(-3).reverse().map((alert) => [clock(alert.at), alertText(alert)]),
            alertAt: problem ? problem.at : 0,
            // two problems can share a millisecond: count them so the second still flags
            alertSame: problem ? problems.filter((alert) => alert.at === problem.at).length : 0,
            alertLine: problem ? problem.text : '',
            // everything that happened, newest first: the client's alerts, its queue and the launcher
            activity,
            runtime,
            controls,
            stats,
            card,
            details: [
                ['Account', name],
                ['Profile', status.profile || entry.profile || '-'],
                ['Position', loggedIn && position ? `${position.x}, ${position.y}${position.plane ? ` (floor ${position.plane})` : ''}` : '-'],
                ['World', loggedIn && status.world ? String(status.world) : '-'],
                ['Doing', loggedIn && doing ? doing : '-'],
                ['Display', entry.online ? MODES[status.mode] || status.mode || '-' : '-'],
                ['Running for', runtime],
                ...(loggedIn && walkText(walkStatus, []) ? [['Walk', walkText(walkStatus, [])]] : [])
            ]
        };
    };

    // RuneLite mode starts RuneLite's own launcher, which this launcher cannot hand a client's port and token to
    // on the web page a preview opens large in the page; in the launcher it brings the client's own window forward
    const summary = (count, online, web = false) => count
        ? `${count} client${count === 1 ? '' : 's'} started with Play from this launcher, ${online} answering. ${web ? 'Click a preview to see it larger.' : "Click a preview to show that client's game."}`
        : '';

    /** What renderDetails built its rows and buttons from; the values in them are updated in place. */
    const detailsLayout = (view) => JSON.stringify(view
        ? [view.id, view.details.map(([label]) => label), view.stats.map(([label]) => label), view.controls, view.alerts]
        : null);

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

    /** A walk in plain words, naming presets from the client's own list. */
    const walkText = (walk, presets) => {
        if (!walk) return '';
        const placeName = () => {
            const preset = walk.preset && (presets || []).find((entry) => entry.id === walk.preset);
            if (preset) return preset.name;
            if (walk.preset === 'nearest_bank') return 'the nearest bank';
            if (walk.preset) return walk.preset.toLowerCase().split('_').map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
            return walk.target ? `${walk.target.x}, ${walk.target.y}` : 'the target';
        };
        if (walk.walking) {
            if (walk.phase === 'finding_bank') return 'Finding the nearest bank…';
            if (walk.phase === 'paused') return `Walk to ${placeName()} is paused (the walker is switched off)`;
            return `Walking to ${placeName()}${Number.isFinite(walk.distance) ? `, ${walk.distance} tiles to go` : ''}`;
        }
        switch (walk.lastResult) {
            case 'arrived': return 'Arrived';
            case 'unreachable': return `Couldn't get there${walk.reason ? `: ${walk.reason}` : ''}`;
            case 'stopped': return 'Walk stopped';
            case 'replaced': return 'Walk replaced by another one in the client';
            default: return '';
        }
    };

    /** The buttons over every client: pause all while any run (resume all once none do), stop all while any has a script. */
    const bulkActions = (views) => {
        const ids = (keep) => views.filter(keep).map((view) => view.id);
        const running = ids((view) => view.state === 'running');
        const paused = ids((view) => view.state === 'paused');
        const withScripts = ids((view) => view.controls.script.some(([action]) => action === 'stop'));
        const actions = [];
        if (running.length) actions.push(['pause', 'Pause all', running]);
        else if (paused.length) actions.push(['resume', 'Resume all', paused]);
        if (withScripts.length) actions.push(['stop', 'Stop all', withScripts]);
        return actions;
    };

    /** What the player typed for one setting, as the setting's own type, or why it can't be. */
    const draftValue = (item, raw) => {
        switch (item.type) {
            case 'boolean': return { value: raw === true || raw === 'true' };
            case 'int': {
                const text = String(raw).trim();
                if (!/^-?\d+$/.test(text) || !Number.isSafeInteger(Number(text))) return { error: 'Must be a whole number.' };
                return inRange(item, Number(text));
            }
            case 'double': {
                const text = String(raw).trim();
                const value = Number(text);
                if (!text || !Number.isFinite(value)) return { error: 'Must be a number.' };
                return inRange(item, value);
            }
            case 'enum':
                return (item.options || []).some((option) => option.value === raw) ? { value: raw } : { error: 'Pick one of the listed options.' };
            case 'string':
                return String(raw).length > 1000 ? { error: 'Must be 1000 characters or fewer.' } : { value: String(raw) };
            default:
                return { error: 'Change this one in the client.' };
        }
    };
    const inRange = (item, value) => {
        if (Number.isFinite(item.min) && value < item.min) return { error: `Must be ${item.min} or more.` };
        if (Number.isFinite(item.max) && value > item.max) return { error: `Must be ${item.max} or less.` };
        return { value };
    };

    /** The draft entries that differ from what the client has; unknown keys are dropped. */
    const draftChanges = (items, draft) => {
        const changes = {};
        items.forEach((item) => {
            if (Object.prototype.hasOwnProperty.call(draft, item.key) && draft[item.key] !== item.value) changes[item.key] = draft[item.key];
        });
        return changes;
    };

    /** Settings grouped the way the client's own panel shows them: loose ones first as General, then sections in order. */
    const groupSettings = (config) => {
        const byPosition = (a, b) => (a.position ?? 0) - (b.position ?? 0);
        const sections = (config.sections || []).slice().sort(byPosition);
        const known = new Set(sections.map((section) => section.key));
        const items = (config.items || []).slice().sort(byPosition);
        const groups = [{ name: 'General', closed: false, items: items.filter((item) => !item.section || !known.has(item.section)) }]
            .concat(sections.map((section) => ({ name: section.name, closed: Boolean(section.closedByDefault), items: items.filter((item) => item.section === section.key) })));
        return groups.filter((group) => group.items.length);
    };

    /** Scripts whose name contains the search, ignoring case and the "[M]" style prefix. */
    const filterScripts = (list, query) => {
        const needle = String(query || '').trim().toLowerCase();
        return needle ? list.filter((script) => pluginName(script).toLowerCase().includes(needle)) : list.slice();
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { bulkActions, clientView, detailsLayout, draftChanges, draftValue, filterScripts, formatRuntime, groupSettings, loop, summary, walkText };
    }
    // the web dashboard builds its own page and borrows only these rules, so both show clients the same way
    if (typeof window !== 'undefined' && window.MICROBOT_SESSIONS_PURE) {
        window.MicrobotSessions = { bulkActions, clientView, compact, draftChanges, draftValue, filterScripts, formatSpan, groupSettings, pluginName, walkText };
        return;
    }
    if (typeof document === 'undefined') return;

    const $ = (id) => document.getElementById(id);
    // the web dashboard runs this same view in a browser, away from the client's own window
    const WEB = Boolean(window.MICROBOT_WEB);
    const api = () => window.electron && window.electron.clientManager;
    const logError = (error) => window.electron?.logError?.(`Clients view: ${error?.message || error}`);
    const tiles = new Map();
    const items = new Map();
    let views = [];
    let selected = null;
    // the newest problem each client had when the player last picked it; a newer one flags the client
    const seenAlerts = new Map();
    const flagged = (view) => {
        if (!view.alertLine) return false;
        const seen = seenAlerts.get(view.id);
        return !seen || view.alertAt > seen.at || (view.alertAt === seen.at && view.alertSame > seen.same);
    };
    let listTimer = null;
    let thumbnailTimer = null;

    const element = (tag, className, text) => {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    };

    const setText = (node, text) => {
        if (node.textContent !== text) node.textContent = text;
    };

    const select = (id) => {
        selected = id;
        const view = views.find((candidate) => candidate.id === id);
        if (view && view.alertLine) seenAlerts.set(id, { at: view.alertAt, same: view.alertSame });
        document.querySelectorAll('.has-alert').forEach((node) => {
            if (node.dataset.id === id) node.classList.remove('has-alert');
        });
        renderDetails();
        document.querySelectorAll('.clients-item, .clients-tile').forEach((node) => {
            node.classList.toggle('is-selected', node.dataset.id === id);
        });
        items.forEach(({ button }, itemId) => button.setAttribute('aria-current', String(itemId === id)));
    };

    const renderDetails = () => {
        const panel = $('clients-details');
        if (!panel) return;
        const view = views.find((candidate) => candidate.id === selected);
        // rebuilding under the mouse loses a click, and under the keyboard loses the focus: only rebuild for another layout
        const layout = detailsLayout(view);
        if (panel.dataset.layout === layout) {
            if (!view) return;
            const values = panel.querySelectorAll('dd');
            [...view.details, ...view.stats].forEach(([, value], i) => setText(values[i], value));
            return;
        }
        const focused = panel.contains(document.activeElement) ? document.activeElement.dataset.action : null;
        panel.dataset.layout = layout;
        panel.replaceChildren();
        if (!view) {
            panel.appendChild(element('p', 'clients-hint', 'Hover or select a client to see what it is doing.'));
            return;
        }
        // what the client is and its buttons first, then the tools; a wide page shows the two side by side
        const overview = element('div', 'clients-details-overview');
        const tools = element('div', 'clients-details-tools');
        const list = element('dl', 'clients-facts');
        view.details.forEach(([label, value]) => {
            list.appendChild(element('dt', '', label));
            list.appendChild(element('dd', '', value));
        });
        overview.appendChild(list);
        view.stats.forEach(([label, value]) => {
            list.appendChild(element('dt', '', label));
            list.appendChild(element('dd', '', value));
        });
        if (view.alerts.length) {
            overview.appendChild(element('h3', 'clients-section-title', 'Recent'));
            const recent = element('dl', 'clients-facts clients-alerts');
            view.alerts.forEach(([time, what]) => {
                recent.appendChild(element('dt', '', time));
                recent.appendChild(element('dd', '', what));
            });
            overview.appendChild(recent);
        }
        if (view.controls.script.length || view.controls.display.length) overview.appendChild(element('h3', 'clients-section-title', 'Client'));
        if (view.controls.script.length) {
            const row = element('div', 'clients-controls');
            view.controls.script.forEach(([action, label]) => row.appendChild(controlButton(view.id, action, label)));
            overview.appendChild(row);
        }
        if (view.controls.display.length) {
            const row = element('div', 'clients-controls clients-display');
            view.controls.display.forEach(([action, label, current]) => row.appendChild(controlButton(view.id, action, label, current)));
            overview.appendChild(row);
        }
        if (view.controls.walk && api().walk) tools.appendChild(walkSection(view));
        if (view.controls.start && api().scripts) tools.appendChild(scriptBrowser(view));
        panel.appendChild(overview);
        if (tools.childNodes.length) panel.appendChild(tools);
        if (focused) (panel.querySelector(`[data-action="${focused}"]:not(:disabled)`) || panel.querySelector('button:not(:disabled)') || $('clients-close')).focus();
    };

    const controlButton = (id, action, label, current) => {
        const control = element('button', `clients-control is-${action}${current ? ' is-current' : ''}`, label);
        control.type = 'button';
        control.dataset.action = action;
        control.disabled = Boolean(current);
        if (current !== undefined) control.setAttribute('aria-pressed', String(current)); // display modes are one choice
        control.addEventListener('click', async () => {
            // log out takes a few seconds: show it is working and don't send it twice
            control.disabled = true;
            if (action === 'logout') control.textContent = 'Logging out…';
            await run(id, action);
            if (control.isConnected) {
                control.disabled = Boolean(current);
                control.textContent = label;
            }
        });
        return control;
    };

    // the script last started on each account comes first; kept on this machine only
    const LAST_SCRIPT_KEY = 'clients-last-script';
    const lastScripts = () => {
        try { return JSON.parse(localStorage.getItem(LAST_SCRIPT_KEY)) || {}; } catch { return {}; }
    };
    const rememberScript = (name, scriptId) => {
        try { localStorage.setItem(LAST_SCRIPT_KEY, JSON.stringify({ ...lastScripts(), [name]: scriptId })); } catch { /* not kept */ }
    };

    // the place last walked to on each account comes first; kept on this machine only
    const LAST_WALK_KEY = 'clients-last-walk';
    const lastWalks = () => {
        try { return JSON.parse(localStorage.getItem(LAST_WALK_KEY)) || {}; } catch { return {}; }
    };
    const rememberWalk = (name, presetId) => {
        try { localStorage.setItem(LAST_WALK_KEY, JSON.stringify({ ...lastWalks(), [name]: presetId })); } catch { /* not kept */ }
    };

    const walkSection = (view) => {
        const wrap = element('section', 'clients-walk');
        wrap.setAttribute('aria-label', `Walk ${view.name}`);
        wrap.appendChild(element('h3', 'clients-section-title', 'Walk'));
        const blocked = view.controls.walkBlocked;
        const sendWalk = async (target, button, presetId) => {
            button.disabled = true;
            const label = button.textContent;
            button.textContent = 'Sending…';
            try {
                const result = await api().walk(view.id, target);
                if (result && result.ok) {
                    if (presetId) rememberWalk(view.name, presetId);
                } else {
                    window.showErrorToast?.(result?.error || 'The walk did not start.', { logs: false });
                }
            } catch (error) {
                window.showErrorToast?.('The walk did not start.', { logs: false });
            }
            if (button.isConnected) {
                button.disabled = Boolean(blocked);
                button.textContent = label;
            }
            refresh();
        };

        if (view.controls.walking) {
            const stop = element('button', 'clients-control is-stop', 'Stop walking');
            stop.type = 'button';
            stop.addEventListener('click', () => run(view.id, 'stopwalk'));
            const row = element('div', 'clients-controls');
            row.appendChild(stop);
            wrap.appendChild(row);
        }

        const placeRow = element('div', 'clients-controls clients-start');
        const select = element('select', 'clients-script-select');
        select.setAttribute('aria-label', `Place to walk ${view.name} to`);
        select.appendChild(new Option('Loading places…', ''));
        select.disabled = true;
        const go = element('button', 'clients-control is-resume', 'Walk');
        go.type = 'button';
        go.disabled = true;
        placeRow.append(select, go);
        api().walkPresets(view.id).then((presets) => {
            if (!Array.isArray(presets) || !presets.length) {
                select.replaceChildren(new Option(Array.isArray(presets) ? 'No places listed' : 'Could not list places', ''));
                return;
            }
            const last = lastWalks()[view.name];
            const byName = (a, b) => (b.id === last) - (a.id === last) || a.name.localeCompare(b.name);
            const nearest = presets.filter((preset) => preset.id === 'nearest_bank');
            const groups = [
                ['Free', presets.filter((preset) => preset.id !== 'nearest_bank' && !preset.members).sort(byName)],
                ['Members', presets.filter((preset) => preset.id !== 'nearest_bank' && preset.members).sort(byName)]
            ];
            const options = nearest.map((preset) => new Option(preset.name, preset.id));
            groups.forEach(([label, list]) => {
                if (!list.length) return;
                const group = document.createElement('optgroup');
                group.label = label;
                list.forEach((preset) => group.appendChild(new Option(preset.name, preset.id)));
                options.push(group);
            });
            select.replaceChildren(...options);
            if (last && presets.some((preset) => preset.id === last)) select.value = last;
            select.disabled = false;
            go.disabled = Boolean(blocked);
        }).catch(() => select.replaceChildren(new Option('Could not list places', '')));
        go.addEventListener('click', () => {
            if (select.value) sendWalk({ preset: select.value }, go, select.value);
        });
        wrap.appendChild(placeRow);

        const tileRow = element('div', 'clients-controls clients-walk-tile');
        const boxes = [];
        const number = (label, max, value) => {
            const input = element('input', 'clients-setting-input');
            input.type = 'number';
            input.min = '0';
            input.max = String(max);
            input.step = '1';
            input.inputMode = 'numeric';
            if (value !== undefined) input.value = String(value);
            const box = element('label', 'clients-walk-field');
            box.append(element('span', 'clients-walk-label', label), input);
            boxes.push(box);
            return input;
        };
        const here = view.walk && view.walk.target;
        const x = number('X', 16383, here && here.x);
        const y = number('Y', 16383, here && here.y);
        const plane = number('Floor', 3, here ? here.plane : 0);
        const toTile = element('button', 'clients-control is-resume', 'Walk to tile');
        toTile.type = 'button';
        toTile.disabled = Boolean(blocked);
        toTile.addEventListener('click', () => {
            const target = { x: Number(x.value), y: Number(y.value), plane: Number(plane.value || 0) };
            const whole = (value, max) => Number.isSafeInteger(value) && value >= 0 && value <= max;
            if (!whole(target.x, 16383) || !whole(target.y, 16383) || !whole(target.plane, 3)) {
                window.showErrorToast?.('X and Y are whole numbers up to 16383; floor is 0 to 3.', { logs: false });
                return;
            }
            sendWalk(target, toTile);
        });
        tileRow.append(...boxes, toTile);
        wrap.appendChild(tileRow);
        wrap.appendChild(element('p', `clients-start-note${blocked ? ' is-blocked' : ''}`,
            blocked || "Uses the client's web walker; its in-game panel can stop it too."));
        return wrap;
    };

    // which script each client has open, and each account's unsaved changes per script; both survive a redraw
    const openScript = new Map();
    const drafts = new Map();
    // per client, not per account name: two clients on one account must not share an unsent draft
    const draftKey = (view, scriptId) => `${view.id}|${scriptId}`;

    const scriptBrowser = (view) => {
        const wrap = element('div', 'clients-scripts');
        wrap.appendChild(element('h3', 'clients-section-title', 'Scripts'));
        const search = element('input', 'clients-script-search');
        search.type = 'search';
        search.placeholder = 'Search scripts';
        search.setAttribute('aria-label', `Search the scripts on ${view.name}`);
        const list = element('ul', 'clients-script-list');
        list.setAttribute('aria-label', `Scripts on ${view.name}`);
        const blocked = view.controls.startBlocked;
        const note = element('p', `clients-start-note${blocked || view.controls.startNote ? ' is-blocked' : ''}`,
            blocked || view.controls.startNote || 'Changes are sent when you press Start. Starting also turns the script on for next launch.');
        list.appendChild(element('li', 'clients-hint', 'Loading scripts…'));
        wrap.append(search, list, note);
        let installed = [];
        const draw = () => {
            const shown = filterScripts(installed, search.value);
            list.replaceChildren(...(shown.length ? shown.map((script) => scriptRow(view, script, blocked))
                : [element('li', 'clients-hint', installed.length ? 'No script matches that search.' : 'No scripts installed.')]));
        };
        search.addEventListener('input', draw);
        api().scripts(view.id).then((scripts) => {
            if (!Array.isArray(scripts)) {
                list.replaceChildren(element('li', 'clients-hint', 'Could not list scripts.'));
                return;
            }
            const last = lastScripts()[view.name];
            installed = scripts.slice().sort((a, b) => (b.running ? 1 : 0) - (a.running ? 1 : 0) || (b.id === last) - (a.id === last) || a.name.localeCompare(b.name));
            draw();
        }).catch(() => list.replaceChildren(element('li', 'clients-hint', 'Could not list scripts.')));
        return wrap;
    };

    const scriptRow = (view, script, blocked) => {
        const row = element('li', `clients-script${script.running ? ' is-running' : ''}`);
        const head = element('button', 'clients-script-head');
        head.type = 'button';
        const isOpen = openScript.get(view.id) === script.id;
        head.setAttribute('aria-expanded', String(isOpen));
        head.append(element('span', 'clients-script-name', pluginName(script) || script.name));
        // whose script it is: two authors often publish scripts with the same name
        const author = String(script.name || '').match(/^\[([^\]]+)\]/);
        if (author) head.append(element('span', 'clients-script-badge is-author', author[1].trim()));
        if (script.running) head.append(element('span', 'clients-script-badge', 'Running'));
        const changed = Object.keys(drafts.get(draftKey(view, script.id)) || {}).length;
        if (changed) head.append(element('span', 'clients-script-badge is-draft', `${changed} change${changed === 1 ? '' : 's'}`));
        const body = element('div', 'clients-script-body');
        body.hidden = !isOpen;
        head.addEventListener('click', () => {
            const opening = openScript.get(view.id) !== script.id;
            if (opening) openScript.set(view.id, script.id);
            else openScript.delete(view.id);
            // one open at a time keeps a phone screen short
            row.parentElement?.querySelectorAll('.clients-script-head[aria-expanded="true"]').forEach((other) => {
                if (other !== head) {
                    other.setAttribute('aria-expanded', 'false');
                    other.nextElementSibling.hidden = true;
                }
            });
            head.setAttribute('aria-expanded', String(opening));
            body.hidden = !opening;
            if (opening && !body.dataset.loaded) loadSettings(view, script, blocked, body);
        });
        if (isOpen) loadSettings(view, script, blocked, body);
        row.append(head, body);
        return row;
    };

    const loadSettings = (view, script, blocked, body) => {
        body.dataset.loaded = 'yes';
        body.replaceChildren(element('p', 'clients-hint', 'Loading settings…'));
        Promise.resolve(api().scriptConfig ? api().scriptConfig(view.id, script.id) : null).then((config) => {
            body.replaceChildren(...settingsForm(view, script, blocked, config));
        }).catch(() => body.replaceChildren(element('p', 'clients-hint', 'Could not load the settings.')));
    };

    const settingsForm = (view, script, blocked, config) => {
        const key = draftKey(view, script.id);
        const draft = drafts.get(key) || {};
        const nodes = [];
        if (!config) nodes.push(element('p', 'clients-hint', "This client can't share this script's settings yet. You can still start it as it is."));
        else if (config.cached) nodes.push(element('p', 'clients-start-note', 'A saved copy: the client is not answering right now.'));
        const items = config ? config.items : [];
        const footerCount = element('span', 'clients-draft-count');
        const reset = element('button', 'clients-control', 'Reset');
        reset.type = 'button';
        const go = element('button', 'clients-control is-resume', script.running ? 'Apply now' : 'Start with these settings');
        go.type = 'button';
        const refreshFooter = () => {
            const changes = draftChanges(items, drafts.get(key) || {});
            const count = Object.keys(changes).length;
            footerCount.textContent = count ? `${count} change${count === 1 ? '' : 's'}` : 'No changes';
            reset.disabled = !count;
            go.disabled = script.running ? !count : Boolean(blocked);
            if (!script.running && !count) go.textContent = 'Start';
            else go.textContent = script.running ? 'Apply now' : 'Start with these settings';
        };
        const setDraft = (item, value) => {
            const next = { ...(drafts.get(key) || {}), [item.key]: value };
            const changes = draftChanges(items, next);
            if (Object.keys(changes).length) drafts.set(key, changes);
            else drafts.delete(key);
            refreshFooter();
        };

        const groups = groupSettings({ sections: config ? config.sections : [], items });
        let filter = null;
        if (items.length > 15) {
            filter = element('input', 'clients-script-search');
            filter.type = 'search';
            filter.placeholder = 'Search settings';
            filter.setAttribute('aria-label', `Search ${script.name}'s settings`);
            nodes.push(filter);
        }
        const fields = [];
        groups.forEach((group) => {
            const box = element('details', 'clients-settings-group');
            box.open = !group.closed;
            box.appendChild(element('summary', '', group.name));
            group.items.forEach((item) => {
                const field = settingField(item, Object.prototype.hasOwnProperty.call(draft, item.key) ? draft[item.key] : item.value, setDraft);
                fields.push([item, field, box]);
                box.appendChild(field);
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

        const footer = element('div', 'clients-controls clients-draft-footer');
        footer.append(footerCount, reset, go);
        nodes.push(footer);
        if (script.running) nodes.push(element('p', 'clients-start-note', 'Most scripts use changes straight away; some only after a restart.'));
        reset.addEventListener('click', () => {
            drafts.delete(key);
            const body = footer.parentElement;
            if (body) body.replaceChildren(...settingsForm(view, script, blocked, config));
        });
        go.addEventListener('click', async () => {
            const changes = draftChanges(items, drafts.get(key) || {});
            go.disabled = reset.disabled = true;
            const label = go.textContent;
            go.textContent = script.running ? 'Applying…' : 'Starting…';
            try {
                const result = script.running
                    ? await api().applyConfig(view.id, script.id, changes)
                    : await api().startScript(view.id, script.id, Object.keys(changes).length ? changes : undefined);
                if (result && result.ok) {
                    // keep anything edited while this was being sent; only what was sent is done
                    const now = drafts.get(key) || {};
                    const left = Object.fromEntries(Object.entries(now).filter(([name, value]) => changes[name] !== value));
                    if (Object.keys(left).length) drafts.set(key, left);
                    else drafts.delete(key);
                    if (!script.running) rememberScript(view.name, script.id);
                    // the client's values changed: read them again so the next edit compares against them
                    const host = footer.parentElement;
                    if (host && script.running) loadSettings(view, script, blocked, host);
                    window.showErrorToast?.(script.running ? `Saved ${result.applied || Object.keys(changes).length} setting${Object.keys(changes).length === 1 ? '' : 's'}.` : `Started ${pluginName(script) || script.name}.`, { logs: false });
                } else {
                    window.showErrorToast?.(result?.error || (script.running ? 'The settings were not saved.' : 'The script did not start.'), { logs: false });
                }
            } catch (error) {
                window.showErrorToast?.(script.running ? 'The settings were not saved.' : 'The script did not start.', { logs: false });
            }
            if (go.isConnected) {
                go.textContent = label;
                refreshFooter();
            }
            refresh();
        });
        refreshFooter();
        return nodes;
    };

    const settingField = (item, value, setDraft) => {
        const field = element('div', `clients-setting is-${item.type}`);
        const id = `setting-${item.key}-${Math.random().toString(36).slice(2, 8)}`;
        const label = element('label', 'clients-setting-label', item.name + (item.units ? ` (${item.units.trim()})` : ''));
        label.htmlFor = id;
        const error = element('span', 'clients-setting-error');
        error.setAttribute('role', 'alert');
        let control;
        if (item.type === 'boolean') {
            control = element('input', 'clients-setting-check');
            control.type = 'checkbox';
            control.checked = value === true;
            control.addEventListener('change', () => setDraft(item, control.checked));
        } else if (item.type === 'enum') {
            control = element('select', 'clients-script-select');
            (item.options || []).forEach((option) => control.appendChild(new Option(option.label, option.value)));
            control.value = value;
            control.addEventListener('change', () => setDraft(item, control.value));
        } else if (item.type === 'unsupported') {
            control = element('span', 'clients-setting-readonly', 'Change this one in the client.');
        } else {
            control = element('input', 'clients-setting-input');
            control.type = item.type === 'string' ? 'text' : 'number';
            if (item.type !== 'string') {
                if (item.min !== undefined) control.min = String(item.min);
                if (item.max !== undefined) control.max = String(item.max);
                control.step = item.type === 'int' ? '1' : String(item.step || 'any');
                control.inputMode = item.type === 'int' ? 'numeric' : 'decimal';
            }
            control.value = value === undefined || value === null ? '' : String(value);
            control.addEventListener('input', () => {
                const checked = draftValue(item, control.value);
                error.textContent = checked.error || '';
                control.setAttribute('aria-invalid', String(Boolean(checked.error)));
                if (!checked.error) setDraft(item, checked.value);
            });
        }
        control.id = id;
        field.append(label, control);
        if (item.description) field.append(element('span', 'clients-setting-help', item.description));
        if (item.warning) field.append(element('span', 'clients-setting-help is-warning', item.warning));
        field.append(error);
        return field;
    };

    // web only: a large live view of one client, refreshed while it is open
    const PREVIEW_MS = 1000;
    let previewTimer = null;
    let previewId = null;
    const closePreview = () => {
        clearTimeout(previewTimer);
        previewId = null;
        $('clients-preview')?.remove();
        document.removeEventListener('keydown', previewKey);
    };
    const previewKey = (event) => {
        if (event.key === 'Escape') closePreview();
    };
    const openPreview = (id) => {
        closePreview();
        const view = views.find((candidate) => candidate.id === id);
        if (!view) return;
        previewId = id;
        const overlay = element('div', 'clients-preview');
        overlay.id = 'clients-preview';
        overlay.setAttribute('role', 'dialog');
        overlay.setAttribute('aria-modal', 'true');
        overlay.setAttribute('aria-label', `${view.name}, live view`);
        const bar = element('div', 'clients-preview-bar');
        const title = element('span', 'clients-preview-title', `${view.name} · ${view.line}`);
        const close = element('button', 'clients-control', 'Close');
        close.type = 'button';
        close.addEventListener('click', closePreview);
        bar.append(title, close);
        const image = element('img', 'clients-preview-image');
        image.alt = `${view.name}'s game`;
        const waiting = element('p', 'clients-hint', 'Loading the game view…');
        overlay.append(bar, image, waiting);
        // a click on the dark area around the picture closes it, like the launcher's other overlays
        overlay.addEventListener('click', (event) => {
            if (event.target === overlay) closePreview();
        });
        document.body.appendChild(overlay);
        document.addEventListener('keydown', previewKey);
        close.focus();
        const tick = async () => {
            if (previewId !== id) return;
            try {
                const width = Math.min(1280, Math.round(window.innerWidth * (window.devicePixelRatio || 1)));
                const url = await api().thumbnail(id, width);
                if (previewId !== id) return;
                if (url) {
                    image.src = url;
                    waiting.hidden = true;
                } else {
                    waiting.textContent = 'This client is not answering right now.';
                    waiting.hidden = false;
                }
                const latest = views.find((candidate) => candidate.id === id);
                if (latest) title.textContent = `${latest.name} · ${latest.line}`;
            } catch (error) {
                /* the next tick tries again */
            }
            if (previewId === id) previewTimer = setTimeout(tick, PREVIEW_MS);
        };
        tick();
    };

    const pair = (className, left, right) => {
        const row = element('span', `clients-stat-row ${className}`);
        row.title = right ? `${left}: ${right}` : left; // the full text when it is cut short
        row.appendChild(element('span', 'clients-stat-left', left));
        if (right) row.appendChild(element('span', 'clients-stat-right', right));
        return row;
    };

    // under a thumbnail: one card, laid out the same for every script, nothing wrapping
    const renderCellStats = (entry, view) => {
        if (!showStats()) return entry.stats.replaceChildren();
        const block = element('span', `clients-stat state-${view.state}`);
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
            const running = result && result.stillRunning > 0
                ? `${result.stillRunning} script${result.stillRunning === 1 ? '' : 's'} didn't stop.`
                : '';
            if (!result || !result.ok) {
                const failed = action === 'logout' ? "That client didn't log out." : 'That client did not answer.';
                window.showErrorToast?.([failed, running, 'Try again in a moment.'].filter(Boolean).join(' '), { logs: false });
            } else if (running) {
                window.showErrorToast?.(`${running} Try Stop again.`, { logs: false });
            }
        } catch (error) {
            window.electron.logError?.(`Clients view: ${error?.message || error}`);
        }
        refresh();
    };

    // rebuilt only when the set of buttons changes, so a click or the keyboard focus isn't lost under a refresh
    let bulkBusy = false;
    const renderBulk = () => {
        const bar = $('clients-bulk');
        if (!bar || bulkBusy) return; // a rebuild mid-run would hand out an enabled button for a second, overlapping run
        const actions = bulkActions(views);
        const layout = JSON.stringify(actions.map(([action, , ids]) => [action, ids]));
        if (bar.dataset.layout === layout) return;
        bar.dataset.layout = layout;
        bar.replaceChildren(...actions.map(([action, label, ids]) => {
            const button = element('button', `clients-control is-${action}`, label);
            button.type = 'button';
            button.addEventListener('click', () => runAll(action, ids, button));
            return button;
        }));
    };

    const runAll = async (action, ids, button) => {
        if (bulkBusy) return;
        if (action === 'stop' && !window.confirm(`Stop the scripts on ${ids.length} client${ids.length === 1 ? '' : 's'}?`)) return;
        bulkBusy = true;
        $('clients-bulk').querySelectorAll('button').forEach((node) => { node.disabled = true; });
        let failed = 0;
        let stillRunning = 0;
        // one at a time, like the previews, so a busy machine isn't asked everything at once
        for (const id of ids) {
            try {
                const result = await api().control(id, action, { confirmed: true });
                if (!result || !result.ok) failed++;
                else if (result.stillRunning > 0) stillRunning += result.stillRunning;
            } catch (error) {
                failed++;
            }
        }
        const problems = [
            failed ? `${failed} of ${ids.length} client${ids.length === 1 ? '' : 's'} did not answer.` : '',
            stillRunning ? `${stillRunning} script${stillRunning === 1 ? '' : 's'} didn't stop.` : ''
        ].filter(Boolean);
        if (problems.length) window.showErrorToast?.(`${problems.join(' ')} Try again in a moment.`, { logs: false });
        bulkBusy = false;
        $('clients-bulk').dataset.layout = ''; // redraw now that the run is over
        refresh();
    };

    const renderList = () => {
        const list = $('clients-list');
        const live = new Set(views.map((view) => view.id));
        [...items.keys()].filter((id) => !live.has(id)).forEach((id) => {
            items.get(id).row.remove();
            items.delete(id);
        });
        views.forEach((view, index) => {
            let item = items.get(view.id);
            if (!item) {
                const row = element('li', '');
                const button = element('button', 'clients-item');
                button.type = 'button';
                button.dataset.id = view.id;
                const text = element('span', 'clients-item-text');
                const name = element('span', 'clients-name');
                const line = element('span', 'clients-line');
                const runtime = element('span', 'clients-runtime');
                text.append(name, line, runtime);
                button.append(element('span', 'clients-dot'), text);
                // a click (or keyboard focus) picks the client; hovering does not change the details
                button.addEventListener('click', () => select(view.id));
                button.addEventListener('focus', () => select(view.id));
                row.appendChild(button);
                item = { row, button, name, line, runtime };
                items.set(view.id, item);
            }
            item.button.className = `clients-item state-${view.state}${view.id === selected ? ' is-selected' : ''}${flagged(view) ? ' has-alert' : ''}`;
            item.button.setAttribute('aria-current', String(view.id === selected));
            setText(item.name, view.name);
            setText(item.line, flagged(view) ? view.alertLine : view.line);
            setText(item.runtime, view.runtime);
            if (list.children[index] !== item.row) list.insertBefore(item.row, list.children[index] || null);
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
                const tile = element('button', 'clients-tile');
                tile.type = 'button';
                tile.dataset.id = view.id;
                const image = element('img', 'clients-thumb');
                image.alt = '';
                const placeholder = element('span', 'clients-thumb-empty', 'No preview yet');
                const caption = element('span', 'clients-caption');
                // the red border alone doesn't say what happened
                const badge = element('span', 'clients-alert-badge');
                tile.append(image, placeholder, caption, badge);
                tile.addEventListener('click', () => {
                    select(view.id);
                    if (WEB) openPreview(view.id);
                    else run(view.id, 'show');
                });
                tile.addEventListener('focus', () => select(view.id));
                // the stats card lies over the bottom of its own thumbnail
                const cell = element('div', 'clients-cell');
                const stats = element('span', 'clients-cell-stats');
                tile.append(stats);
                cell.append(tile);
                grid.appendChild(cell);
                entry = { cell, tile, image, placeholder, caption, stats, badge };
                tiles.set(view.id, entry);
            }
            entry.tile.className = `clients-tile state-${view.state}${view.id === selected ? ' is-selected' : ''}${entry.hasThumb ? ' has-thumb' : ''}${flagged(view) ? ' has-alert' : ''}`;
            entry.caption.textContent = view.name;
            // the red border alone doesn't say what is wrong: an alert, or else the error the line names
            entry.badge.textContent = flagged(view) ? view.alertLine : view.state === 'error' ? view.line : '';
            entry.tile.title = `${flagged(view) ? view.alertLine : view.line}. ${WEB ? 'Click to see it larger.' : "Click to show this client's game."}`;
            entry.tile.setAttribute('aria-label', flagged(view) ? `${view.name}, ${view.alertLine}: show game` : `${view.name}: show game`);
            renderCellStats(entry, view);
        });
        layoutGrid(); // the client count changed or the card toggled
    };

    const refresh = async () => {
        if (!api() || document.hidden) return; // hidden in the tray: the main process does the check-ins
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
        $('clients-summary').textContent = summary(views.length, online, WEB);
        $('clients-empty').classList.toggle('auth-hidden', views.length > 0);
        $('clients-body').classList.toggle('auth-hidden', views.length === 0);
        const focused = $('clients-modal').contains(document.activeElement);
        renderBulk();
        renderList();
        renderGrid();
        renderDetails();
        // the focused row or button went with its client: keep the keyboard in the view
        if (focused && !$('clients-modal').contains(document.activeElement)) $('clients-close').focus();
    };

    // one client at a time, so eight clients are never all drawing a frame at once
    const refreshThumbnails = async () => {
        for (const view of views) {
            const entry = tiles.get(view.id);
            if (document.hidden) return; // a preview makes a headless client draw a frame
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
    let opener = null;

    const isOpen = () => !$('clients-modal').classList.contains('auth-hidden');

    // not a native modal dialog: that would switch off the launcher's own title bar and cover its error toast
    const onKey = (event) => {
        if (event.key === 'Escape') return close();
        if (event.key !== 'Tab') return;
        const inside = [...$('clients-modal').querySelectorAll('button:not(:disabled), input:not(:disabled)')].filter((node) => node.offsetParent);
        if (!inside.length) return;
        const at = inside.indexOf(document.activeElement);
        const next = event.shiftKey ? (at <= 0 ? inside.length - 1 : null) : (at === -1 || at === inside.length - 1 ? 0 : null);
        if (next === null) return;
        event.preventDefault();
        inside[next].focus();
    };

    const open = () => {
        if (isOpen()) return;
        $('clients-modal').classList.remove('auth-hidden');
        document.addEventListener('keydown', onKey);
        opener = document.activeElement;
        $('clients-close').focus();
        const mine = ++session;
        const keepGoing = () => isOpen() && mine === session;
        loop(refresh, LIST_INTERVAL_MS, (timer) => { listTimer = timer; }, keepGoing, logError)
            .then(() => loop(refreshThumbnails, THUMBNAIL_INTERVAL_MS, (timer) => { thumbnailTimer = timer; }, keepGoing, logError));
    };

    const close = () => {
        if (window.MICROBOT_WEB) return; // the web dashboard is this view as a whole page: there is nothing to close to
        $('clients-modal').classList.add('auth-hidden');
        document.removeEventListener('keydown', onKey);
        clearTimeout(listTimer);
        clearTimeout(thumbnailTimer);
        const back = opener && opener.isConnected && opener.offsetParent ? opener : $('menu-btn');
        opener = null;
        back?.focus();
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