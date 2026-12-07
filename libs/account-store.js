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

    const migrate = (accounts) => {
        try {
            secret.write(encryptedPath, accounts);
            if (JSON.stringify(secret.read(encryptedPath)) !== JSON.stringify(accounts)) {
                throw new Error('encrypted copy did not read back equal');
            }
        } catch (error) {
            try {
                fs.rmSync(encryptedPath, { force: true });
            } catch (_) {}
            warn(`Could not encrypt the Jagex accounts, keeping the existing file: ${error?.message || error}`);
            return;
        }
        fs.unlinkSync(plainPath);
        log.info('Jagex accounts are now stored encrypted.');
    };

    // null when there are no accounts yet. Throws when a file exists but cannot be read.
    const read = () => {
        if (!secret.available()) {
            if (!warned && fs.existsSync(plainPath)) {
                warned = true;
                warn('Secure storage is unavailable; Jagex accounts stay in the plaintext file.');
            }
            return readPlain();
        }
        if (fs.existsSync(encryptedPath)) return secret.read(encryptedPath);
        const accounts = readPlain();
        if (accounts) migrate(accounts);
        return accounts;
    };

    const write = (accounts) => {
        if (!secret.available()) return writePlain(accounts);
        secret.write(encryptedPath, accounts);
        if (fs.existsSync(plainPath)) fs.unlinkSync(plainPath);
    };

    const remove = () => {
        fs.rmSync(encryptedPath, { force: true });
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
