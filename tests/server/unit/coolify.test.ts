// 2.6 (runner #3, step 5): a runner on Coolify, updated through the API of Coolify.
import { describe, expect, it } from 'vitest';
import { CoolifyError, checkCoolify, updateOnCoolify } from '../../../src/setup/coolify.ts';

function fakeCoolify(options: { token?: string; envs?: Array<{ key: string; value: string }> } = {}) {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const envs = options.envs ?? [];
    const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
        const url = new URL(String(input));
        const method = init.method ?? 'GET';
        calls.push({ method, path: `${url.pathname}${url.search}`, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
        if (new Headers(init.headers).get('authorization') !== `Bearer ${options.token ?? 'tok'}`) return new Response('{}', { status: 401 });
        if (url.pathname === '/api/v1/version') return new Response('"4.0.0-beta.400"');
        if (url.pathname === '/api/v1/services/svc-1') return Response.json({ uuid: 'svc-1', name: 'llmnative-runner' });
        if (url.pathname === '/api/v1/services/svc-1/envs' && method === 'GET') return Response.json(envs);
        if (url.pathname === '/api/v1/services/svc-1/envs') return Response.json({ ok: true });
        if (url.pathname === '/api/v1/deploy') return Response.json({ deployments: [{ deployment_uuid: 'dep-9' }] });
        return new Response('{}', { status: 404 });
    }) as typeof fetch;
    return { fetchImpl, calls };
}

const link = { url: 'https://coolify.example.com/', token: 'tok', serviceUuid: 'svc-1' };

describe('a runner on Coolify', () => {
    it('the link is checked: the version of Coolify and the name of the resource', async () => {
        expect(await checkCoolify(link, fakeCoolify().fetchImpl)).toEqual({ coolify: '4.0.0-beta.400', service: { uuid: 'svc-1', name: 'llmnative-runner' } });
        await expect(checkCoolify({ ...link, token: 'wrong' }, fakeCoolify().fetchImpl)).rejects.toMatchObject({ code: 'rejected' });
        await expect(checkCoolify({ ...link, serviceUuid: 'nope' }, fakeCoolify().fetchImpl)).rejects.toBeInstanceOf(CoolifyError);
    });

    it('an update sets RUNNER_VERSION (changed when it is there, made when not) and deploys the resource again', async () => {
        const there = fakeCoolify({ envs: [{ key: 'RUNNER_VERSION', value: '2.5.0' }] });
        expect(await updateOnCoolify(link, '2.6.0', there.fetchImpl)).toEqual({ deployment: 'dep-9' });
        expect(there.calls.filter((call) => call.method !== 'GET')).toEqual([
            { method: 'PATCH', path: '/api/v1/services/svc-1/envs', body: { key: 'RUNNER_VERSION', value: '2.6.0' } },
            { method: 'POST', path: '/api/v1/deploy?uuid=svc-1' },
        ]);
        const missing = fakeCoolify();
        await updateOnCoolify(link, '2.6.0', missing.fetchImpl);
        expect(missing.calls.find((call) => call.path.endsWith('/envs') && call.method !== 'GET')?.method).toBe('POST');
        await expect(updateOnCoolify(link, 'latest', missing.fetchImpl)).rejects.toBeInstanceOf(CoolifyError);
    });
});

describe('the compose of Coolify', () => {
    it('install/coolify.yaml is the one the panel shows, at the version of the release', async () => {
        const { readFileSync } = await import('node:fs');
        const { coolifyCompose } = await import('../../../src/setup/coolify.ts');
        const file = readFileSync('install/coolify.yaml', 'utf8').replace(/\r\n/g, '\n');
        const version = /llmnative-runner:\$\{RUNNER_VERSION:-([^}]+)\}/.exec(file)![1];
        expect(version).toBe(JSON.parse(readFileSync('package.json', 'utf8')).version);
        expect(coolifyCompose(version)).toBe(file);
    });
});
