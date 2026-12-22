import { describe, expect, it } from 'vitest';

import { readDockerGuardSettings, readHubSettings } from './config.ts';

describe('readDockerGuardSettings', () => {
    it('reads the defaults when no variable is set', () => {
        const settings = readDockerGuardSettings({});

        expect(settings.upstream.href)
            .toBe('http://docker-proxy:2375/');
        expect(settings.port)
            .toBe(2375);
        expect(settings.image)
            .toBe('cloudbot:local');
        expect(settings.hubContainer)
            .toBe('cloudbot-hub-1');
    });

    it('reads the values that are set', () => {
        const settings = readDockerGuardSettings({
            DOCKER_GUARD_UPSTREAM: 'http://proxy.internal:2376',
            DOCKER_GUARD_PORT: '2377',
            CLOUDBOT_INSTANCE_IMAGE: 'cloudbot:1.2',
            HUB_CONTAINER_ID: 'hub-abc',
        });

        expect(settings.upstream.href)
            .toBe('http://proxy.internal:2376/');
        expect(settings.port)
            .toBe(2377);
        expect(settings.image)
            .toBe('cloudbot:1.2');
        expect(settings.hubContainer)
            .toBe('hub-abc');
    });
});

describe('readHubSettings', () => {
    it('reads the idle minutes as milliseconds and leaves them out when unset', () => {
        const base = { CLOUDBOT_DOMAIN: 'example.com', HUB_CONTAINER_ID: 'hub-id' };

        const configured = readHubSettings({ ...base, CLOUDBOT_IDLE_MINUTES: '2' });
        const zero = readHubSettings({ ...base, CLOUDBOT_IDLE_MINUTES: '0' });
        const unset = readHubSettings(base);

        expect(configured.idleMs)
            .toBe(120_000);
        expect(zero)
            .not.toHaveProperty('idleMs');
        expect(unset)
            .not.toHaveProperty('idleMs');
    });

    it('keeps the memory switch on unless CLOUDBOT_AI_MEMORY says off', () => {
        const base = { CLOUDBOT_DOMAIN: 'example.com', HUB_CONTAINER_ID: 'hub-id' };

        expect(readHubSettings(base).aiMemory)
            .toBe(true);
        expect(readHubSettings({ ...base, CLOUDBOT_AI_MEMORY: 'off' }).aiMemory)
            .toBe(false);
        expect(() => readHubSettings({ ...base, CLOUDBOT_AI_MEMORY: 'maybe' }))
            .toThrow('CLOUDBOT_AI_MEMORY must be on or off.');
    });

    it('reads defaults when the required domain and container id are present', () => {
        const settings = readHubSettings({ CLOUDBOT_DOMAIN: 'example.com', HOSTNAME: 'hub-container' });

        expect(settings)
            .toEqual({
                domain: 'example.com',
                port: 3001,
                host: '0.0.0.0',
                dataDir: '/var/lib/cloudbot-hub',
                dockerApiUrl: 'http://docker-guard:2375',
                instanceImage: 'cloudbot:local',
                instanceMemoryMb: 2560,
                instanceBudgetMb: 10240,
                instanceCpus: 1.5,
                ownerName: 'owner',
                containerId: 'hub-container',
                aiMemory: true,
            });
    });

    it('reads the Google client of the install .env and leaves it out when it is empty', () => {
        const withClient = readHubSettings({ CLOUDBOT_DOMAIN: 'example.com', HUB_CONTAINER_ID: 'hub-id', CLOUDBOT_GOOGLE_CLIENT_ID: ' id.apps.googleusercontent.com ', CLOUDBOT_GOOGLE_CLIENT_SECRET: 'secret-1' });
        const withEmpty = readHubSettings({ CLOUDBOT_DOMAIN: 'example.com', HUB_CONTAINER_ID: 'hub-id', CLOUDBOT_GOOGLE_CLIENT_ID: '', CLOUDBOT_GOOGLE_CLIENT_SECRET: '' });

        expect(withClient.googleClient)
            .toEqual({ clientId: 'id.apps.googleusercontent.com', clientSecret: 'secret-1' });
        expect(withEmpty)
            .not.toHaveProperty('googleClient');
    });

    it('reads the GitHub client only when it is set', () => {
        const withClient = readHubSettings({ CLOUDBOT_DOMAIN: 'example.com', HUB_CONTAINER_ID: 'hub-id', CLOUDBOT_GITHUB_CLIENT_ID: 'id', CLOUDBOT_GITHUB_CLIENT_SECRET: 'secret-1' });
        const withEmpty = readHubSettings({ CLOUDBOT_DOMAIN: 'example.com', HUB_CONTAINER_ID: 'hub-id', CLOUDBOT_GITHUB_CLIENT_ID: '', CLOUDBOT_GITHUB_CLIENT_SECRET: '' });

        expect(withClient.githubClient)
            .toEqual({ clientId: 'id', clientSecret: 'secret-1' });
        expect(withEmpty)
            .not.toHaveProperty('githubClient');
    });

    it('stops with a clear error when only one Google line is set', () => {
        expect(() => readHubSettings({ CLOUDBOT_DOMAIN: 'example.com', HUB_CONTAINER_ID: 'hub-id', CLOUDBOT_GOOGLE_CLIENT_ID: 'id' }))
            .toThrow('go together');
    });

    it('accepts localhost and configured values', () => {
        const settings = readHubSettings({
            CLOUDBOT_DOMAIN: 'localhost',
            HUB_CONTAINER_ID: 'hub-id',
            HUB_PORT: '3201',
            CLOUDBOT_INSTANCE_MEMORY_MB: '1024',
            CLOUDBOT_INSTANCE_BUDGET_MB: '4096',
            CLOUDBOT_INSTANCE_CPUS: '2.25',
        });

        expect(settings.port)
            .toBe(3201);
        expect(settings.instanceMemoryMb)
            .toBe(1024);
        expect(settings.instanceBudgetMb)
            .toBe(4096);
        expect(settings.instanceCpus)
            .toBe(2.25);
    });

    it('allows every address when the login IP list is empty', () => {
        const settings = readHubSettings({
            CLOUDBOT_DOMAIN: 'example.com',
            HUB_CONTAINER_ID: 'hub-id',
            CLOUDBOT_LOGIN_ALLOWED_IPS: '  ',
        });

        expect(settings.loginAllowedIps)
            .toBeUndefined();
    });

    it('parses IPv4 and IPv6 addresses and CIDR ranges', () => {
        const settings = readHubSettings({
            CLOUDBOT_DOMAIN: 'example.com',
            HUB_CONTAINER_ID: 'hub-id',
            CLOUDBOT_LOGIN_ALLOWED_IPS: '192.0.2.8, 10.0.0.0/8, 2001:db8::5, 2001:db8:abcd::/48',
        });
        const loginAllowedIps = settings.loginAllowedIps;

        if (loginAllowedIps === undefined) {
            throw new Error('The login IP list was not parsed.');
        }

        expect(loginAllowedIps.check('192.0.2.8', 'ipv4'))
            .toBe(true);
        expect(loginAllowedIps.check('10.20.30.40', 'ipv4'))
            .toBe(true);
        expect(loginAllowedIps.check('2001:db8::5', 'ipv6'))
            .toBe(true);
        expect(loginAllowedIps.check('2001:db8:abcd:1::1', 'ipv6'))
            .toBe(true);
        expect(loginAllowedIps.check('192.0.2.9', 'ipv4'))
            .toBe(false);
    });

    it('matches an IPv4-mapped IPv6 address against an IPv4 entry', () => {
        const settings = readHubSettings({
            CLOUDBOT_DOMAIN: 'example.com',
            HUB_CONTAINER_ID: 'hub-id',
            CLOUDBOT_LOGIN_ALLOWED_IPS: '192.0.2.8',
        });
        const loginAllowedIps = settings.loginAllowedIps;

        if (loginAllowedIps === undefined) {
            throw new Error('The login IP list was not parsed.');
        }

        expect(loginAllowedIps.check('::ffff:192.0.2.8', 'ipv6'))
            .toBe(true);
    });

    it('names the variable and invalid entry when the login IP list is malformed', () => {
        expect(() => readHubSettings({
            CLOUDBOT_DOMAIN: 'example.com',
            HUB_CONTAINER_ID: 'hub-id',
            CLOUDBOT_LOGIN_ALLOWED_IPS: '192.0.2.1, not-an-ip',
        }))
            .toThrow('CLOUDBOT_LOGIN_ALLOWED_IPS has invalid entry "not-an-ip".');

        expect(() => readHubSettings({
            CLOUDBOT_DOMAIN: 'example.com',
            HUB_CONTAINER_ID: 'hub-id',
            CLOUDBOT_LOGIN_ALLOWED_IPS: '192.0.2.1/33',
        }))
            .toThrow('CLOUDBOT_LOGIN_ALLOWED_IPS has invalid entry "192.0.2.1/33".');
    });

    it('fails with clear messages for missing and invalid settings', () => {
        expect(() => readHubSettings({ HOSTNAME: 'hub-id' }))
            .toThrow('CLOUDBOT_DOMAIN is required.');
        expect(() => readHubSettings({ CLOUDBOT_DOMAIN: 'example.com' }))
            .toThrow('HUB_CONTAINER_ID is required.');
        expect(() => readHubSettings({ CLOUDBOT_DOMAIN: 'example.com', HUB_CONTAINER_ID: 'hub-id', HUB_PORT: '0' }))
            .toThrow('HUB_PORT must be a positive integer.');
        expect(() => readHubSettings({ CLOUDBOT_DOMAIN: 'example.com', HUB_CONTAINER_ID: 'hub-id', CLOUDBOT_INSTANCE_CPUS: 'NaN' }))
            .toThrow('CLOUDBOT_INSTANCE_CPUS must be a positive number.');
        expect(() => readHubSettings({ CLOUDBOT_DOMAIN: 'example.com', HUB_CONTAINER_ID: 'hub-id', CLOUDBOT_OWNER_NAME: 'Hub' }))
            .toThrow('CLOUDBOT_OWNER_NAME is invalid:');
    });
});
