#!/usr/bin/env node
// Prints the DevTools port of a launcher started with `npm run dev:cdp` (Chromium writes it to userData).
const fs = require('fs');
const os = require('os');
const path = require('path');

const base = process.platform === 'win32'
    ? process.env.APPDATA
    : process.platform === 'darwin'
        ? path.join(os.homedir(), 'Library', 'Application Support')
        : process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
const file = path.join(base, 'microbot-launcher', 'DevToolsActivePort');

try {
    console.log(fs.readFileSync(file, 'utf8').split('\n')[0].trim());
} catch {
    console.error(`No DevTools port: ${file} is missing. Start the launcher with npm run dev:cdp.`);
    process.exit(1);
}
