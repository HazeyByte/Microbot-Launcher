const ME_PATH = '/api/billing/me';
const REQUEST_TIMEOUT_MS = 15000;
const DEFAULT_NAME = 'Microbot plan IP';
const MAX_PLAN_PROXIES = 100;

function planProxiesOf(data) {
    if (!Array.isArray(data?.proxies)) return [];
    return data.proxies
        .filter((proxy) => typeof proxy?.id === 'string' && typeof proxy?.address === 'string' && proxy.address.trim() !== '')
        .slice(0, MAX_PLAN_PROXIES)
        .map((proxy) => ({
            id: proxy.id,
            name: typeof proxy.label === 'string' && proxy.label.trim() ? proxy.label.trim() : DEFAULT_NAME,
            address: proxy.address.trim()
        }));
}

function mergePlanProxies(saved, selected, plan) {
    const byId = new Map(plan.map((proxy) => [proxy.id, proxy]));
    const byAddress = new Map(plan.map((proxy) => [proxy.address, proxy]));
    const next = [];
    let nextSelected = selected;
    const push = (entry) => {
        if (!next.some((existing) => existing.address === entry.address)) next.push(entry);
    };
    for (const entry of saved) {
        const owned = (entry.planId && byId.get(entry.planId)) || byAddress.get(entry.address);
        if (owned) {
            if (selected === entry.address) nextSelected = owned.address;
            push({ name: entry.name || owned.name, address: owned.address, planId: owned.id });
        } else if (!entry.planId || selected === entry.address) {
            push({ name: entry.name, address: entry.address });
        }
    }
    plan.forEach((proxy) => push({ name: proxy.name, address: proxy.address, planId: proxy.id }));
    const same = next.length === saved.length
        && next.every((entry, index) => entry.address === saved[index].address
            && entry.name === saved[index].name
            && (entry.planId || null) === (saved[index].planId || null));
    return { proxies: next, selected: nextSelected, changed: !same || nextSelected !== selected };
}

module.exports = function setupPlanProxies({ ipcMain, log, auth, fs, microbotDir, safeStorage }) {
    // Plan proxy addresses carry a login: the renderer only sees placeholders, main resolves them.
    const vault = microbotDir ? require('./proxy-vault.js').proxyVaultFor({ fs, microbotDir, safeStorage, log }) : null;
    const hide = (entries) => (vault ? entries.map((entry) => ({ ...entry, address: vault.redact(entry.address) })) : entries);
    const show = (entries) => (vault ? entries.map((entry) => ({ ...entry, address: vault.resolve(entry.address) })) : entries);

    ipcMain.handle('plan-proxies:list', async () => {
        if (!auth?.email()) return { plan: [] };
        try {
            const { data } = await auth.request({ method: 'get', path: ME_PATH, timeout: REQUEST_TIMEOUT_MS });
            return { plan: hide(planProxiesOf(data)) };
        } catch (error) {
            if (error?.response?.status === 401) return { plan: [] };
            log.warn(`Could not load your plan's proxy IPs: ${error?.message || error}`);
            return { plan: null };
        }
    });

    ipcMain.handle('plan-proxies:merge', (_event, payload) => {
        try {
            const resolve = (address) => (vault ? vault.resolve(address) : address);
            const merged = mergePlanProxies(
                show(Array.isArray(payload?.proxies) ? payload.proxies : []),
                resolve(typeof payload?.selected === 'string' ? payload.selected : ''),
                show(Array.isArray(payload?.plan) ? payload.plan : [])
            );
            return {
                ...merged,
                proxies: hide(merged.proxies),
                selected: vault ? vault.redact(merged.selected) : merged.selected
            };
        } catch (error) {
            log.warn(`Could not merge your plan's proxy IPs: ${error?.message || error}`);
            return { proxies: [], selected: '', changed: false };
        }
    });
};

module.exports.mergePlanProxies = mergePlanProxies;
module.exports.planProxiesOf = planProxiesOf;
