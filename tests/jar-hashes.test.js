const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createLaunchHarness, waitFor } = require('./__fixtures__/mock-launch-harness');
const { recordJarHash, clearJarHash, readHashes, FILE } = require('../libs/jar-hashes');
const { ensureHwidAgentJar } = require('../libs/hwid-agent');

const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
const VERSION = '2.6.73';
const CLIENT = `microbot-${VERSION}.jar`;
const AGENT = `hwid-agent-${VERSION}.jar`;

describe('jars are checked right before they start', () => {
    let harness;
    const hashes = () => readHashes(fs, harness.microbotDir);
    const launchAndWait = async (options) => {
        const count = harness.launches.length;
        const dialogs = harness.dialogs.length;
        await harness.open(VERSION, null, options);
        await waitFor(() => harness.launches.length > count || harness.dialogs.length > dialogs);
        return { started: harness.launches.length > count, refused: harness.dialogs.slice(dialogs) };
    };

    beforeEach(async () => {
        delete process.env.DEBUG;
        harness = await createLaunchHarness();
    });
    afterEach(() => harness.cleanup());

    test('a jar with no recorded checksum is trusted, recorded and launched', async () => {
        harness.write(CLIENT, 'client one');
        const result = await launchAndWait();
        expect(result.started).toBe(true);
        expect(hashes()).toEqual({ [CLIENT]: sha('client one') });
        expect(harness.log.info.mock.calls.filter(([line]) => /first-use checksum for microbot-2\.6\.73\.jar/.test(line))).toHaveLength(1);
    });

    test('a jar that matches its recorded checksum launches', async () => {
        harness.write(CLIENT, 'client one');
        await recordJarHash({ fs, microbotDir: harness.microbotDir, file: path.join(harness.microbotDir, CLIENT) });
        const result = await launchAndWait();
        expect(result.started).toBe(true);
        expect(result.refused).toEqual([]);
    });

    test('a changed jar is refused by name, never spawned, and the checksum is not shown', async () => {
        harness.write(CLIENT, 'client one');
        await recordJarHash({ fs, microbotDir: harness.microbotDir, file: path.join(harness.microbotDir, CLIENT) });
        harness.write(CLIENT, 'client two');
        const result = await launchAndWait();
        expect(result.started).toBe(false);
        expect(harness.launches).toHaveLength(0);
        expect(result.refused).toHaveLength(1);
        const text = JSON.stringify(result.refused[0]);
        expect(text).toContain(CLIENT);
        expect(text).toMatch(/download/i);
        expect(text).not.toContain(sha('client one'));
        expect(text).not.toContain(sha('client two'));
        expect(hashes()[CLIENT]).toBe(sha('client one'));
    });

    test('a dev jar replaced by hand is re-recorded with one warning and launches', async () => {
        const dev = 'microbot-2.6.72-combined40.jar';
        const file = path.join(harness.microbotDir, dev);
        harness.write(dev, 'dev one');
        await recordJarHash({ fs, microbotDir: harness.microbotDir, file });
        harness.write(dev, 'dev two');
        const launchDev = async () => {
            const count = harness.launches.length;
            await harness.open('2.6.72-combined40');
            await waitFor(() => harness.launches.length > count);
            return harness.launches.length > count;
        };
        expect(await launchDev()).toBe(true);
        const warnings = () => harness.log.warn.mock.calls.filter(([line]) => line.includes(dev));
        expect(warnings()).toHaveLength(1);
        expect(JSON.stringify(warnings())).not.toContain(sha('dev two'));
        expect(hashes()[dev]).toBe(sha('dev two'));
        expect(await launchDev()).toBe(true);
        expect(warnings()).toHaveLength(1);
    });

    test('a changed hwid agent is refused even when the client matches', async () => {
        harness.write(CLIENT, 'client one');
        harness.write(AGENT, 'agent one');
        await recordJarHash({ fs, microbotDir: harness.microbotDir, file: path.join(harness.microbotDir, CLIENT) });
        await recordJarHash({ fs, microbotDir: harness.microbotDir, file: path.join(harness.microbotDir, AGENT) });
        harness.write(AGENT, 'agent two');
        const result = await launchAndWait({ hwidSpoof: true });
        expect(result.started).toBe(false);
        expect(JSON.stringify(result.refused[0])).toContain(AGENT);
    });

    test('an unchanged hwid agent is attached and launches', async () => {
        harness.write(CLIENT, 'client one');
        harness.write(AGENT, 'agent one');
        const result = await launchAndWait({ hwidSpoof: true });
        expect(result.started).toBe(true);
        expect(harness.launches[0].args.some((arg) => arg.startsWith('-javaagent:'))).toBe(true);
        expect(Object.keys(hashes()).sort()).toEqual([AGENT, CLIENT].sort());
    });

    test('deleting the jar clears its checksum so the next download records afresh', async () => {
        const file = path.join(harness.microbotDir, CLIENT);
        harness.write(CLIENT, 'client one');
        await recordJarHash({ fs, microbotDir: harness.microbotDir, file });
        clearJarHash({ fs, microbotDir: harness.microbotDir, name: CLIENT });
        expect(hashes()).toEqual({});
        harness.write(CLIENT, 'client two');
        expect((await launchAndWait()).started).toBe(true);
        expect(hashes()).toEqual({ [CLIENT]: sha('client two') });
    });

    test('a download overwrites an older checksum for the same file', async () => {
        const file = path.join(harness.microbotDir, CLIENT);
        harness.write(CLIENT, 'client one');
        await recordJarHash({ fs, microbotDir: harness.microbotDir, file });
        harness.write(CLIENT, 'client two');
        await recordJarHash({ fs, microbotDir: harness.microbotDir, file });
        expect((await launchAndWait()).started).toBe(true);
    });
});

describe('the checksum store', () => {
    let dir;
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jar-hashes-')); });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    test('is written as JSON next to the other launcher files, with no temp file left', async () => {
        fs.writeFileSync(path.join(dir, 'a.jar'), 'abc');
        await recordJarHash({ fs, microbotDir: dir, file: path.join(dir, 'a.jar') });
        expect(JSON.parse(fs.readFileSync(path.join(dir, FILE), 'utf8'))).toEqual({ 'a.jar': sha('abc') });
        expect(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    });

    test('a damaged store reads as empty instead of blocking launches', () => {
        fs.writeFileSync(path.join(dir, FILE), '{not json');
        expect(readHashes(fs, dir)).toEqual({});
    });

    test('downloading the hwid agent records its checksum', async () => {
        const data = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('agent')]);
        const axios = jest.fn(async () => ({ data }));
        const log = { info: jest.fn(), warn: jest.fn() };
        const file = await ensureHwidAgentJar({ axios, fs, log, microbotDir: dir, filestorage: 'https://x', version: VERSION });
        expect(readHashes(fs, dir)[path.basename(file)]).toBe(crypto.createHash('sha256').update(data).digest('hex'));
    });
});
