const crypto = require('crypto');
const path = require('path');

const FILE = 'jar-hashes.json';

// Streaming, so a 70-90 MB jar never blocks the Electron main thread.
function hashFile(fs, file) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        const stream = fs.createReadStream(file);
        stream.on('error', reject);
        stream.on('data', (chunk) => hash.update(chunk));
        stream.on('end', () => resolve(hash.digest('hex')));
    });
}

function readHashes(fs, microbotDir) {
    try {
        const parsed = JSON.parse(fs.readFileSync(path.join(microbotDir, FILE), 'utf8'));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (_) {
        return {};
    }
}

function writeHashes(fs, microbotDir, hashes) {
    const target = path.join(microbotDir, FILE);
    const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
    try {
        fs.writeFileSync(temp, JSON.stringify(hashes, null, 2), 'utf8');
        fs.renameSync(temp, target);
    } catch (error) {
        try {
            fs.rmSync(temp, { force: true });
        } catch (_) {}
        throw error;
    }
}

function setHash(fs, microbotDir, name, hash) {
    // Read and write with no await between them so two launches cannot overwrite each other.
    const hashes = readHashes(fs, microbotDir);
    if (hashes[name] === hash) return;
    writeHashes(fs, microbotDir, { ...hashes, [name]: hash });
}

// Called when the launcher has just downloaded or installed a jar.
async function recordJarHash({ fs, microbotDir, file }) {
    setHash(fs, microbotDir, path.basename(file), await hashFile(fs, file));
}

// Called when the launcher deletes a jar, so a fresh download is not compared with the old one.
// Best effort: the next download overwrites the entry anyway.
function clearJarHash({ fs, microbotDir, name }) {
    try {
        const hashes = readHashes(fs, microbotDir);
        if (!(name in hashes)) return;
        const { [name]: _removed, ...rest } = hashes;
        writeHashes(fs, microbotDir, rest);
    } catch (_) {}
}

// Files the launcher downloads itself. Any other jar may be replaced by hand (dev builds, custom jars).
const LAUNCHER_DOWNLOADED = [/^microbot-\d+\.\d+\.\d+\.jar$/, /^microbot-nightly-.+\.jar$/, /^hwid-agent-.+\.jar$/];

function mismatchProblem(name) {
    return {
        kind: 'jar-changed',
        title: 'Client File Changed',
        message: `${name} is not the file the launcher downloaded, so it was not started.`,
        recovery: `Delete ${name} from your .microbot folder and start again. The launcher downloads it again.`
    };
}

// Run right before spawn. No recorded hash means the jar predates this check or was copied in by hand:
// trust it on first use and remember it.
async function verifyJars({ fs, microbotDir, log, files }) {
    for (const file of files) {
        const name = path.basename(file);
        let actual;
        try {
            actual = await hashFile(fs, file);
        } catch (error) {
            log.warn(`Could not check ${name} before launch: ${error.message}`);
            continue;
        }
        const recorded = readHashes(fs, microbotDir)[name];
        if (recorded === undefined) {
            try {
                setHash(fs, microbotDir, name, actual);
                log.info(`Recorded the first-use checksum for ${name}.`);
            } catch (error) {
                log.warn(`Could not record the checksum for ${name}: ${error.message}`);
            }
        } else if (recorded !== actual && !LAUNCHER_DOWNLOADED.some((pattern) => pattern.test(name))) {
            try {
                setHash(fs, microbotDir, name, actual);
                log.warn(`${name} changed since it was last started; treating it as replaced by hand and recording the new checksum.`);
            } catch (error) {
                log.warn(`Could not record the checksum for ${name}: ${error.message}`);
            }
        } else if (recorded !== actual) {
            log.error(`${name} no longer matches the checksum recorded for it; refusing to launch.`);
            return { problem: mismatchProblem(name) };
        }
    }
    return { ok: true };
}

// The jars a launch will load: the client and, when attached, the hwid agent.
function jarsInArgs(commandArgs) {
    const files = [];
    commandArgs.forEach((arg, index) => {
        if (arg === '-jar' && commandArgs[index + 1]) files.push(commandArgs[index + 1]);
        else if (arg.startsWith('-javaagent:')) files.push(arg.slice('-javaagent:'.length));
    });
    return files;
}

module.exports = { FILE, hashFile, recordJarHash, clearJarHash, verifyJars, jarsInArgs, readHashes };
