function orderAccounts(accounts) {
    accounts.sort(
        (a, b) => new Date(b.createdOn) - new Date(a.createdOn)
    );
    const uniqueDisplayNames = new Set();

    return accounts.filter((account) => {
        if (uniqueDisplayNames.has(account.displayName)) {
            return false;
        } else {
            if (!account.displayName) {
                account.displayName = 'Not set';
                return true;
            } else {
                uniqueDisplayNames.add(account.displayName);
                return true;
            }
        }
    });
}

// What the renderer may see of an account: no session id, no proxy login.
function publicAccount(account, vault) {
    const { sessionId, ...rest } = account;
    if (typeof rest.proxyIp === 'string') rest.proxyIp = vault.redact(rest.proxyIp);
    return rest;
}

module.exports = async function (deps) {
    const { fs, microbotDir, ipcMain, log } = deps;
    const { createAccountStore } = require('./account-store.js');
    const { proxyVaultFor } = require('./proxy-vault.js');

    const store = createAccountStore({ fs, microbotDir, safeStorage: deps.safeStorage, log });
    const vault = proxyVaultFor({ fs, microbotDir, safeStorage: deps.safeStorage, log });

    ipcMain.handle('read-accounts', async () => {
        try {
            const accounts = store.read();
            if (!accounts) {
                // File doesn't exist, return an empty array
                log.info('Accounts file does not exist, returning empty array');
                return [];
            }
            return orderAccounts(accounts).map((account) => publicAccount(account, vault));
        } catch (error) {
            log.error(error.message);
            return { error: error.message };
        }
    });

    ipcMain.handle('remove-accounts', async () => {
        try {
            store.remove();
        } catch (error) {
            log.error(error.message);
            return { error: error.message };
        }
    });

    ipcMain.handle('delete-account', async (event, accountId) => {
        try {
            if (!accountId) {
                return { error: 'Invalid account id' };
            }

            if (!store.stat().exists) {
                return { error: 'Accounts file does not exist' };
            }

            let accounts = [];

            try {
                accounts = store.read() || [];
            } catch (parseError) {
                log.error(parseError.message);
                return { error: 'Accounts file is corrupted or unreadable' };
            }

            const updatedAccounts = accounts.filter(
                (account) => account.accountId !== accountId
            );

            if (updatedAccounts.length === accounts.length) {
                return { error: 'Account not found' };
            }

            store.write(updatedAccounts);
            return { success: true };
        } catch (error) {
            log.error(error.message);
            return { error: error.message };
        }
    });

    let lastModifiedTime = null;
    let fileExistedLastCheck = store.stat().exists;

    ipcMain.handle('check-file-change', async () => {
        try {
            let val = false;
            const { exists: fileExistsNow, mtime: modifiedTime } = store.stat();

            // File was deleted
            if (fileExistedLastCheck && !fileExistsNow) {
                log.info('Accounts file was deleted!');
                lastModifiedTime = null;
                fileExistedLastCheck = false;
                return true; // Signal a change occurred
            }

            // File was created
            if (!fileExistedLastCheck && fileExistsNow) {
                log.info('Accounts file was created!');
                lastModifiedTime = modifiedTime;
                fileExistedLastCheck = true;
                return true; // Signal a change occurred
            }

            // Check for modifications if file exists
            if (fileExistsNow) {
                // Check if the modification time has changed
                if (!lastModifiedTime || modifiedTime > lastModifiedTime) {
                    log.info('Accounts file has been modified!');
                    lastModifiedTime = modifiedTime; // Update the last modification time
                    val = true;
                }

                fileExistedLastCheck = true;
            }

            return val;
        } catch (error) {
            log.error(error.message);
            return { error: error.message };
        }
    });

    /*
     * We find the account object in the accounts store that has the same name as the
     * accountID parameter, and set the profile property to that account object
     */
    ipcMain.handle('set-profile-jagex', async (event, accountID, profile) => {
        log.info(
            `Setting profile for Jagex account: ${accountID} to ${profile}`
        );
        try {
            const accounts = store.read();
            if (accounts) {
                const account = accounts.find(
                    (acc) => acc.accountId === accountID
                );
                if (account) {
                    account.profile = profile;
                    store.write(accounts);
                    return { success: true };
                } else {
                    return { error: 'Account not found' };
                }
            }
        } catch (error) {
            log.error(error.message);
            return { error: error.message };
        }
    });
};

module.exports.orderAccounts = orderAccounts;
module.exports.publicAccount = publicAccount;
