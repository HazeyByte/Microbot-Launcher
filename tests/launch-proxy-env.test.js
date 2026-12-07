const { createLaunchHarness } = require('./__fixtures__/mock-launch-harness');
const { clientSupportsProxyEnv, FIRST_PROXY_ENV_CLIENT, PROXY_ENV } = require('../libs/launch-proxy');

const PROXY = { proxyIp: '10.0.0.5:1080:bob:hunter2' };
const URI = 'socks5://bob:hunter2@10.0.0.5:1080';

describe('which clients read the proxy from the environment', () => {
    test('the first supporting version and later plain releases do', () => {
        expect(FIRST_PROXY_ENV_CLIENT).toBe('2.6.73');
        for (const version of ['2.6.73', '2.6.100', '2.7.0', '3.0.0', '10.0.0']) {
            expect(clientSupportsProxyEnv(version)).toBe(true);
        }
    });

    test('older, custom, nightly and dev jars keep the command line', () => {
        for (const version of ['2.6.72', '2.5.99', '1.9.9.2', '2.6', 'custom-test', 'nightly-123', '2.6.73-combined40', '', undefined, null]) {
            expect(clientSupportsProxyEnv(version)).toBe(false);
        }
    });
});

describe('launching with a proxy', () => {
    let harness;
    const original = process.env[PROXY_ENV];

    beforeEach(async () => {
        delete process.env.DEBUG;
        harness = await createLaunchHarness();
    });

    afterEach(() => {
        harness.cleanup();
        if (original === undefined) delete process.env[PROXY_ENV];
        else process.env[PROXY_ENV] = original;
    });

    test('a supporting client gets MICROBOT_PROXY and no -proxy argument', async () => {
        harness.write('microbot-2.6.73.jar', 'jar');
        await harness.open('2.6.73', PROXY);
        const launch = await harness.opened(0);
        expect(launch.args.some((arg) => arg.startsWith('-proxy'))).toBe(false);
        expect(launch.args.join(' ')).not.toContain('hunter2');
        expect(launch.options.env[PROXY_ENV]).toBe(URI);
    });

    test('an older client keeps -proxy and gets no environment variable', async () => {
        harness.write('microbot-2.6.72.jar', 'jar');
        await harness.open('2.6.72', PROXY);
        const launch = await harness.opened(0);
        expect(launch.args).toContain(`-proxy=${URI}`);
        expect(launch.options.env).not.toHaveProperty(PROXY_ENV);
    });

    test('a custom jar keeps the command line', async () => {
        harness.write('microbot-custom-mine.jar', 'jar');
        await harness.open('custom-mine', PROXY);
        const launch = await harness.opened(0);
        expect(launch.args).toContain(`-proxy=${URI}`);
    });

    test('no proxy chosen means no variable, even if the launcher inherited one', async () => {
        process.env[PROXY_ENV] = 'socks5://leak:leak@1.1.1.1:1';
        harness.write('microbot-2.6.73.jar', 'jar');
        await harness.open('2.6.73', null);
        const launch = await harness.opened(0);
        expect(launch.options.env).not.toHaveProperty(PROXY_ENV);
    });

    test('neither the login nor the environment is logged', async () => {
        for (const version of ['2.6.73', '2.6.72']) {
            harness.write(`microbot-${version}.jar`, 'jar');
            const count = harness.launches.length;
            await harness.open(version, PROXY);
            await harness.opened(count);
        }
        const logged = JSON.stringify([...harness.log.info.mock.calls, ...harness.log.warn.mock.calls, ...harness.log.error.mock.calls]);
        expect(logged).not.toContain('hunter2');
        expect(logged).toContain('-proxy=***');
    });
});
