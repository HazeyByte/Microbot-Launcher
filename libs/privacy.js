'use strict';

/**
 * Privacy mode: account, character and profile names are swapped for "Account N" before they reach the
 * launcher's Sessions view or the web dashboard. One saved switch, shared by both.
 */
module.exports = function createPrivacy({ file, fs = require('fs'), log = console }) {
    let on = false;
    try {
        on = JSON.parse(fs.readFileSync(file, 'utf8')).on === true;
    } catch { /* never switched on */ }

    const alias = (id) => `Account ${id}`;

    return {
        on: () => on,
        set(value) {
            on = value === true;
            try {
                fs.writeFileSync(file, JSON.stringify({ on }));
            } catch (error) {
                log.warn(`Privacy setting not saved: ${error.message}`);
            }
            return on;
        },
        /** The clients list with every name gone; ids, state and controls are untouched. */
        clients(list) {
            if (!on || !Array.isArray(list)) return list;
            return list.map((entry) => {
                const status = entry.status && typeof entry.status === 'object' ? { ...entry.status, profile: '' } : entry.status;
                if (status && status.player && typeof status.player === 'object') status.player = { ...status.player, name: alias(entry.id) };
                return { ...entry, name: alias(entry.id), profile: '', status };
            });
        },
        history(list) {
            if (!on || !Array.isArray(list)) return list;
            return list.map((run) => ({ ...run, account: 'Account' }));
        },
        /** The launch picker: accounts keep their id, which is all a launch sends back. */
        choices(choices) {
            if (!on || !choices || !Array.isArray(choices.accounts)) return choices;
            return { ...choices, accounts: choices.accounts.map((account, index) => ({ ...account, name: alias(index + 1), profile: '' })) };
        }
    };
};
