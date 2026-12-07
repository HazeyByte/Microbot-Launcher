const nodeFs = require('fs');
const path = require('path');

const UNAVAILABLE = 'Secure storage is not available on this computer, so secrets are not written to disk.';

function electronSafeStorage() {
    try {
        return require('electron').safeStorage;
    } catch (error) {
        return null;
    }
}

// Same rule as api-auth.js: encryption must exist and must not be Linux's plain-text backend.
function createSecretFile({ safeStorage, fs = nodeFs } = {}) {
    const storage = () => safeStorage || electronSafeStorage();

    const available = () => {
        try {
            const current = storage();
            if (!current?.isEncryptionAvailable()) return false;
            return current.getSelectedStorageBackend?.() !== 'basic_text';
        } catch (error) {
            return false;
        }
    };

    // A missing file is null. A file that cannot be decrypted or parsed throws.
    const read = (filePath) => {
        if (!fs.existsSync(filePath)) return null;
        if (!available()) throw new Error(UNAVAILABLE);
        return JSON.parse(storage().decryptString(fs.readFileSync(filePath)));
    };

    // Writes through a temp file so a failed write leaves the old file whole.
    const write = (filePath, value) => {
        if (!available()) throw new Error(UNAVAILABLE);
        const temp = `${filePath}.${process.pid}.tmp`;
        try {
            fs.mkdirSync(path.dirname(filePath), { recursive: true });
            fs.writeFileSync(temp, storage().encryptString(JSON.stringify(value)), { mode: 0o600 });
            fs.renameSync(temp, filePath);
        } catch (error) {
            try {
                fs.rmSync(temp, { force: true });
            } catch (_) {}
            throw error;
        }
    };

    return { available, read, write };
}

module.exports = { ...createSecretFile(), createSecretFile, UNAVAILABLE };
