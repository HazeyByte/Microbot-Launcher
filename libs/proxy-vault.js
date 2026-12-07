const crypto = require('crypto');
const nodeFs = require('fs');
const path = require('path');
const { createSecretFile } = require('./secret-file.js');
const { parseProxyEndpoint } = require('./proxy-choices.js');

const FILE = 'proxies.enc';
const PLACEHOLDER = /^socks5:\/\/saved-([0-9a-f]{12}):redacted-by-launcher@/;
const vaults = new WeakMap();

function hasCredentials(address) {
    if (typeof address !== 'string') return false;
    const value = address.trim();
    if (value.includes('://')) return /^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(value);
    return value.includes('@') || value.split(':').length >= 4;
}

// Proxies with a login are kept encrypted here. Everything else (renderer, resource_versions.json,
// launcher-settings.json) holds a placeholder that shows host:port and nothing secret.
function createProxyVault({ fs = nodeFs, microbotDir, safeStorage, log = console }) {
    const secret = createSecretFile({ safeStorage, fs });
    const file = path.join(microbotDir, FILE);
    const entries = new Map();
    let loaded = false;
    let saved = true;

    let loadFailed = false;

    // Adds what is on disk to memory (memory wins). A file that cannot be read marks the vault unsafe to write.
    const merge = () => {
        try {
            Object.entries(secret.read(file) || {}).forEach(([id, address]) => {
                if (!entries.has(id)) entries.set(id, address);
            });
            loadFailed = false;
        } catch (error) {
            loadFailed = true;
            log.warn(`Could not read the saved proxy logins: ${error?.message || error}`);
        }
    };

    const load = () => {
        if (loaded) return;
        loaded = true;
        merge();
    };

    // Re-reads the file first so another launcher process's entries are not overwritten.
    const persist = () => {
        if (saved) return true;
        merge();
        if (loadFailed) return false;
        try {
            secret.write(file, Object.fromEntries(entries));
            saved = true;
        } catch (error) {
            log.warn(`Could not store the proxy logins encrypted: ${error?.message || error}`);
        }
        return saved;
    };

    const isPlaceholder = (address) => typeof address === 'string' && PLACEHOLDER.test(address.trim());

    // Full address for a placeholder; anything else (a value just typed in) is returned unchanged.
    const resolve = (address) => {
        if (!isPlaceholder(address)) return address;
        load();
        const id = PLACEHOLDER.exec(address.trim())[1];
        if (!entries.has(id)) merge();
        const found = entries.get(id);
        if (!found) throw new Error('That saved proxy login is no longer available. Add the proxy again.');
        return found;
    };

    const redact = (address) => {
        if (typeof address !== 'string' || isPlaceholder(address) || !hasCredentials(address)) return address;
        const endpoint = parseProxyEndpoint(address);
        if (!endpoint) return address;
        load();
        const value = address.trim();
        let id = [...entries].find(([, known]) => known === value)?.[0];
        if (!id) {
            id = crypto.randomBytes(6).toString('hex');
            entries.set(id, value);
            saved = false;
        }
        return `socks5://saved-${id}:redacted-by-launcher@${endpoint.host}:${endpoint.port}`;
    };

    const mapProperties = (properties, convert) => {
        if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return properties;
        const next = { ...properties };
        if (typeof next.proxyip === 'string') next.proxyip = convert(next.proxyip);
        if (Array.isArray(next.proxies)) {
            next.proxies = next.proxies.map((entry) =>
                entry && typeof entry.address === 'string' ? { ...entry, address: convert(entry.address) } : entry
            );
        }
        return next;
    };

    const canResolve = (address) => {
        try {
            resolve(address);
            return true;
        } catch (error) {
            return false;
        }
    };

    return {
        hasCredentials,
        isPlaceholder,
        resolve,
        redact,
        // For the renderer: never a login. Works without encryption too (placeholders live in memory).
        forRenderer: (properties) => mapProperties(properties, redact),
        // For main-process readers: full addresses; saved proxies whose login was lost are dropped.
        // A placeholder whose login is gone stays a placeholder: launching with it is refused, never run direct.
        resolved: (properties) => mapProperties(properties, (address) => (canResolve(address) ? resolve(address) : address)),
        // For the file: placeholders when the logins could be stored encrypted, else the full text.
        forFile: (properties) => {
            const full = mapProperties(properties, (address) => (canResolve(address) ? resolve(address) : address));
            if (!secret.available()) return full;
            const hidden = mapProperties(full, redact);
            return persist() ? hidden : full;
        },
        // A value for launcher-settings.json (keeps a login out of that file).
        forSetting: (address) => {
            if (!secret.available()) return resolve(address);
            const hidden = redact(address);
            return persist() ? hidden : resolve(address);
        },
        // Whether a properties object still holds a login in plain text that could be hidden.
        needsHiding: (properties) =>
            secret.available() && JSON.stringify(mapProperties(properties, (a) => (hasCredentials(a) && !isPlaceholder(a) ? 'x' : a))) !==
                JSON.stringify(properties)
    };
}

function proxyVaultFor(deps) {
    const key = deps.fs || nodeFs;
    if (!vaults.has(key)) vaults.set(key, new Map());
    const byDir = vaults.get(key);
    if (!byDir.has(deps.microbotDir)) byDir.set(deps.microbotDir, createProxyVault(deps));
    return byDir.get(deps.microbotDir);
}

module.exports = { createProxyVault, proxyVaultFor, hasCredentials, FILE };
