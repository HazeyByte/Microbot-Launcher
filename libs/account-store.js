const nodeFs = require('fs');
const path = require('path');
const { createSecretFile } = require('./secret-file.js');

const PLAIN_FILE = 'accounts.json';
const ENCRYPTED_FILE = 'accounts.enc';

// The one reader/writer of the Jagex account list (session ids, proxies). Encrypted when the
// computer allows it; otherwise the old plaintext file keeps working so no account is lost.
function createAccountStore({ fs = nodeFs, microbotDir, safeStorage, log = console }) {
    const secret = createSecretFile({ safeStorage, fs });
    const plainPath = path.join(microbotDir, PLAIN_FILE);
    const encryptedPath = path.join(microbotDir, ENCRYPTED_FILE);
    let warned = false;
    const warn = (message) => (log.warn || log.info)?.call(log, message);

    const readPlain = () => {
        if (!fs.existsSync(plainPath)) return null;
        const value = JSON.parse(fs.readFileSync(plainPath, 'utf8'));
        if (!Array.isArray(value)) throw new Error('Accounts file is not a list');
        return value;
    };

    const writePlain = (accounts) => {
        const temp = `${plainPath}.${process.pid}.tmp`;
        try {
            fs.mkdirSync(microbotDir, { recursive: true });
            fs.writeFileSync(temp, JSON.stringify(accounts, null, 2));
            fs.renameSync(temp, plainPath);
        } catch (error) {
            try {
                fs.rmSync(temp, { force: true });
            } catch (_) {}
            throw error;
        }
    };

    const LOCKED =
        'Your Jagex accounts are stored encrypted, but secure storage is not available right now. Nothing was changed. Unlock your keychain or restart the launcher, then try again.';

    const removePlain = () => {
        try {
            fs.unlinkSync(plainPath);
            return true;
        } catch (error) {
            if (error?.code === 'ENOENT') return true;
            warn(`Could not remove the old plaintext accounts file (${error?.code || 'error'}); it will be retried.`);
            return false;
        }
    };

    // Writes the list encrypted, checks it reads back equal, then drops the plaintext file.
    const encryptAll = (accounts) => {
        secret.write(encryptedPath, accounts);
        if (JSON.stringify(secret.read(encryptedPath)) !== JSON.stringify(accounts)) {
            throw new Error('encrypted copy did not read back equal');
        }
        removePlain();
    };

    const migrate = (accounts) => {
        try {
            encryptAll(accounts);
            log.info('Jagex accounts are now stored encrypted.');
        } catch (error) {
            try {
                fs.rmSync(encryptedPath, { force: true });
            } catch (_) {}
            warn(`Could not encrypt the Jagex accounts, keeping the existing file: ${error?.message || error}`);
        }
    };

    // Encrypted copy wins on a clash; accounts only the plaintext file has are kept.
    const mergeById = (encrypted, plain) => {
        const known = new Set(encrypted.map((account) => account?.accountId));
        return [...encrypted, ...plain.filter((account) => !known.has(account?.accountId))];
    };

    // null when there are no accounts yet. Throws when a file exists but cannot be read.
    const read = () => {
        const hasEncrypted = fs.existsSync(encryptedPath);
        if (!secret.available()) {
            if (hasEncrypted) throw new Error(LOCKED);
            if (!warned && fs.existsSync(plainPath)) {
                warned = true;
                warn('Secure storage is unavailable; Jagex accounts stay in the plaintext file.');
            }
            return readPlain();
        }
        if (hasEncrypted) {
            const accounts = secret.read(encryptedPath);
            let plain = null;
            try {
                plain = readPlain();
            } catch (error) {
                return accounts;
            }
            if (!plain) return accounts;
            const merged = mergeById(accounts, plain);
            try {
                encryptAll(merged);
            } catch (error) {
                warn(`Could not merge the old plaintext accounts: ${error?.message || error}`);
                return merged;
            }
            return merged;
        }
        const accounts = readPlain();
        if (accounts) migrate(accounts);
        return accounts;
    };

    const write = (accounts) => {
        if (!secret.available()) {
            if (fs.existsSync(encryptedPath)) throw new Error(LOCKED);
            return writePlain(accounts);
        }
        secret.write(encryptedPath, accounts);
        if (fs.existsSync(plainPath)) removePlain();
    };

    // An encrypted file that cannot be decrypted is set aside as accounts.enc.bad, not deleted.
    const remove = () => {
        if (fs.existsSync(encryptedPath)) {
            if (!secret.available()) throw new Error(LOCKED);
            let readable = true;
            try {
                secret.read(encryptedPath);
            } catch (error) {
                readable = false;
            }
            if (readable) {
                fs.rmSync(encryptedPath, { force: true });
            } else {
                fs.rmSync(`${encryptedPath}.bad`, { force: true });
                fs.renameSync(encryptedPath, `${encryptedPath}.bad`);
            }
        }
        fs.rmSync(plainPath, { force: true });
    };

    const currentPath = () => (fs.existsSync(encryptedPath) ? encryptedPath : plainPath);

    const stat = () => {
        const file = currentPath();
        return fs.existsSync(file) ? { exists: true, mtime: fs.statSync(file).mtime } : { exists: false, mtime: null };
    };

    return { read, write, remove, stat, encrypted: secret.available };
}

module.exports = { createAccountStore, PLAIN_FILE, ENCRYPTED_FILE };
