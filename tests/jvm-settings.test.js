const fs = require('fs');
const path = require('path');
const { createLaunchHarness } = require('./__fixtures__/mock-launch-harness');
const { STOCK_JVM_ARGS, useStockJavaSettings, STOCK_JAVA_PROPERTY } = require('../libs/jvm-settings');

const VERSION = '2.6.73';
const OWN_FLAGS = ['-Xms', '-Xss512k', '-XX:+UseZGC', '-XX:SoftMaxHeapSize', '-XX:+ZUncommit', '-XX:ZUncommitDelay', '-XX:+UseStringDedup', '-XX:+IgnoreUnrecognizedVMOptions'];

describe('Java settings for the client', () => {
    let harness;
    const saveSettings = (settings) => harness.write('resource_versions.json', JSON.stringify(settings));
    const jvmFlags = (launch) => launch.args.slice(0, launch.args.indexOf('-jar')).filter((arg) => !arg.startsWith('-D'));
    const start = async (ram = '2g') => {
        const count = harness.launches.length;
        await harness.open(VERSION, null, { ram });
        return harness.opened(count);
    };

    beforeEach(async () => {
        delete process.env.DEBUG;
        harness = await createLaunchHarness();
        harness.write(`microbot-${VERSION}.jar`, 'jar');
    });
    afterEach(() => harness.cleanup());

    test('the stock list is exactly what RuneLite passes', () => {
        expect(STOCK_JVM_ARGS).toEqual(['-XX:+DisableAttachMechanism', '-Xmx768m', '-Xss2m', '-XX:CompileThreshold=1500']);
    });

    test('with no saved setting the client starts with the stock flags only', async () => {
        const launch = await start('4g');
        expect(jvmFlags(launch)).toEqual(STOCK_JVM_ARGS);
    });

    test('on keeps GC flags, -Xms, the RAM limit and -Xss512k out', async () => {
        saveSettings({ [STOCK_JAVA_PROPERTY]: 'true', client_ram: '4g' });
        const launch = await start('4g');
        const flags = jvmFlags(launch).join(' ');
        for (const flag of OWN_FLAGS) expect(flags).not.toContain(flag);
        expect(flags).not.toContain('-Xmx4g');
    });

    test('off passes today\'s memory flags, GC flags and -Xss512k', async () => {
        saveSettings({ [STOCK_JAVA_PROPERTY]: 'false' });
        const launch = await start('2g');
        expect(jvmFlags(launch)).toEqual([
            '-Xms256m', '-Xmx2g',
            '-XX:+UseZGC', '-XX:SoftMaxHeapSize=1638m', '-XX:+ZUncommit', '-XX:ZUncommitDelay=30',
            '-XX:+UseStringDedup', '-Xss512k', '-XX:+IgnoreUnrecognizedVMOptions'
        ]);
    });

    test('-D flags and the jar are unaffected in both modes', async () => {
        for (const value of ['true', 'false']) {
            saveSettings({ [STOCK_JAVA_PROPERTY]: value });
            const launch = await start();
            expect(launch.args).toContain('-Dmicrobot.hwid.launcherDisabled=true');
            expect(launch.args.slice(launch.args.indexOf('-jar'))[1]).toBe(path.join(harness.microbotDir, `microbot-${VERSION}.jar`));
        }
    });

    test('an unreadable settings file means on', () => {
        harness.write('resource_versions.json', '{broken');
        expect(useStockJavaSettings({ fs, microbotDir: harness.microbotDir })).toBe(true);
    });

    test('the toggle persists through the properties file', () => {
        saveSettings({ [STOCK_JAVA_PROPERTY]: 'false' });
        expect(useStockJavaSettings({ fs, microbotDir: harness.microbotDir })).toBe(false);
        saveSettings({ [STOCK_JAVA_PROPERTY]: 'true' });
        expect(useStockJavaSettings({ fs, microbotDir: harness.microbotDir })).toBe(true);
    });
});

describe('the settings screen', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
    const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer.js'), 'utf8');

    test('has the labelled switch with its help text, on by default', () => {
        expect(html).toContain("Use RuneLite's Java settings");
        expect(html).toContain("Starts clients with the same Java memory and tuning options as the official RuneLite launcher. Turn off to use Microbot's low-memory settings and your RAM limit.");
        expect(renderer).toContain("properties['stock_java_settings'] !== 'false'");
    });

    test('disables the RAM selector while on and saves through the properties handlers', () => {
        expect(renderer).toContain('ramSelect.disabled = on');
        expect(renderer).toContain("latestProperties['stock_java_settings'] = checkbox.checked ? 'true' : 'false'");
    });
});
