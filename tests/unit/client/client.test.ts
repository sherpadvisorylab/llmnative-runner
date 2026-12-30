import { describe, expect, it, vi } from 'vitest';
import { GITHUB_ISSUES, GITHUB_ISSUES_CONTRACTS, RunnerClient, RunnerError, forwardToRunner, noCreditUntil } from '../../../src/client';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('RunnerClient', () => {
    it('sends the key, the tenant and the person; gives back the JSON', async () => {
        const fetch = vi.fn(async () => json(200, { providers: [] }));
        const client = new RunnerClient({ url: 'https://runner.test/', key: 'rk_platform_x', tenant: 'acme', user: 'ana', fetch });
        expect(await client.models()).toEqual({ providers: [] });
        expect(fetch).toHaveBeenCalledWith('https://runner.test/v1/models', expect.objectContaining({
            method: 'GET',
            headers: { authorization: 'Bearer rk_platform_x', 'x-runner-tenant': 'acme', 'x-runner-user': 'ana' },
        }));
        await client.as({ user: 'bob' }).models();
        expect((fetch.mock.calls[1] as unknown as [string, { headers: Record<string, string> }])[1].headers['x-runner-user']).toBe('bob');
        // 2.30 (#55): the models read again from the providers.
        await client.models({ fresh: true });
        expect((fetch.mock.calls[2] as unknown as [string])[0]).toBe('https://runner.test/v1/models?fresh=1');
    });

    it('2.0: pairs for an app, labels completions and chats with the app and the project', async () => {
        const fetch = vi.fn(async () => json(200, { ok: true }));
        const client = new RunnerClient({ url: 'https://runner.test', fetch });
        await client.pair('ABCD-EFGH', 'Studio', { app: 'playbook' });
        await client.requestPairing('Studio', 'crm');
        const bodies = fetch.mock.calls.map((call) => JSON.parse(String((call as unknown as [string, { body: string }])[1].body)));
        expect(bodies).toEqual([{ code: 'ABCD-EFGH', name: 'Studio', app: 'playbook' }, { name: 'Studio', project: 'crm' }]);
        await new RunnerClient({ url: 'https://runner.test', key: 'rk_x', app: 'cms', project: 'example.com', fetch }).models();
        expect((fetch.mock.calls[2] as unknown as [string, { headers: Record<string, string> }])[1].headers).toMatchObject({ 'x-runner-app': 'cms', 'x-runner-project': 'example.com' });
    });

    it('an error of the runner is a RunnerError with its code and reset', async () => {
        const client = new RunnerClient({ url: 'https://runner.test', fetch: async () => json(409, { error: 'no-credit', until: '2026-11-25T15:00:00.000Z' }) });
        const failure = await client.complete({ provider: 'claude-code', model: 'sonnet', prompt: 'hi' }).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(RunnerError);
        expect(failure).toMatchObject({ status: 409, code: 'no-credit', until: '2026-11-25T15:00:00.000Z' });
    });

    it('reads the reply of a chat as events, pings left out, lines split anywhere', async () => {
        const lines = ['{"type":"text","text":"Hi"}\n{"type":"pi', 'ng"}\n{"type":"error","message":"no-credit:2026-11-25T15:00:00.000Z"}\n'];
        const body = new ReadableStream({ start(controller) { for (const line of lines) controller.enqueue(new TextEncoder().encode(line)); controller.close(); } });
        const client = new RunnerClient({ url: 'https://runner.test', fetch: async () => new Response(body, { status: 200 }) });
        const events = [];
        for await (const event of client.chats.send('abcdef01', { text: 'hello', model: { provider: 'claude-code', model: 'sonnet' } })) events.push(event);
        expect(events).toEqual([{ type: 'text', text: 'Hi' }, { type: 'error', message: 'no-credit:2026-11-25T15:00:00.000Z' }]);
        expect(noCreditUntil(events[1])).toBe('2026-11-25T15:00:00.000Z');
    });
});

describe('forwardToRunner', () => {
    it('2.8: runs in the background, follows their events and decides on their writes', async () => {
        const fetch = vi.fn(async (url: string | URL | Request, _init?: RequestInit) => (String(url).includes('/events')
            ? new Response(new ReadableStream({ start(controller) { for (const part of ['id: 1\nevent: status\ndata: {"seq":1,"type":"status","status":"running"}\n\n: ping\n\nid: 2\nda', 'ta: {"seq":2,"type":"status","status":"ok"}\n\n']) controller.enqueue(new TextEncoder().encode(part)); controller.close(); } }), { status: 200 })
            : json(202, { runId: 'run_abcdef', status: 'queued' })));
        const client = new RunnerClient({ url: 'https://runner.test', key: 'rk_x', fetch });
        const request = { kind: 'agent' as const, name: 'cms/builder', input: {} };
        await client.run(request);
        await client.run(request, { wait: 30 });
        await client.run(request, { async: true });
        await client.runs({ status: 'needs-approval', limit: 5 });
        await client.approveRun('run_abcdef', { ids: ['w1'] });
        await client.rejectRun('run_abcdef', { reason: 'no' });
        await client.deleteSession('design-42');
        const events = [];
        for await (const event of client.runEvents('run_abcdef', 3)) events.push(event);
        expect(events).toEqual([{ seq: 1, type: 'status', status: 'running' }, { seq: 2, type: 'status', status: 'ok' }]);
        expect(fetch.mock.calls.map((call) => `${(call as unknown as [string, { method?: string }])[1].method ?? 'GET'} ${(call as unknown as [string])[0].replace('https://runner.test', '')}`)).toEqual([
            'POST /v1/run', 'POST /v1/run?wait=30', 'POST /v1/run?async=true', 'GET /v1/runs?status=needs-approval&limit=5',
            'POST /v1/runs/run_abcdef/approve', 'POST /v1/runs/run_abcdef/reject', 'DELETE /v1/sessions/design-42', 'GET /v1/runs/run_abcdef/events?after=3',
        ]);
    });

    it('2.9: workflows of the tenant, their times, their addresses, a run by hand; where the app hears; run() typed by its form', async () => {
        const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => json(200, { workflows: [], schedules: [], launched: [], skipped: [], url: null }));
        const client = new RunnerClient({ url: 'https://runner.test', key: 'rk_x', tenant: 'acme', fetch });
        await client.tenantWorkflows();
        await client.tenantWorkflow('cms/issues');
        await client.workflowSchedules('cms/issues');
        await client.setWorkflowSchedules('cms/issues', { timezone: 'Europe/Rome', schedules: { nightly: false } });
        await client.rotateWebhook('cms/issues', 'github');
        await client.decideApply('cms/issues', 'run_abcdef', true);
        await client.setWorkflowConfig('cms/issues', { WEBHOOK_SECRET: 'x' });
        await client.runWorkflow('cms/issues', { issue: 12 });
        await client.runs({ origin: 'workflow', since: '2026-12-01T00:00:00.000Z' });
        await client.setNotify({ url: 'https://cms.example.com/runner' });
        expect(fetch.mock.calls.map((call) => `${(call as unknown as [string, { method?: string }])[1].method ?? 'GET'} ${(call as unknown as [string])[0].replace('https://runner.test', '')}`)).toEqual([
            'GET /v1/tenant/workflows', 'GET /v1/tenant/workflows/cms/issues', 'GET /v1/tenant/workflows/cms/issues/schedules', 'PUT /v1/tenant/workflows/cms/issues/schedules',
            'POST /v1/tenant/workflows/cms/issues/webhooks/github/rotate', 'POST /v1/tenant/workflows/cms/issues/applies/run_abcdef/approve',
            'PUT /v1/tenant/packages/workflow/cms/issues/config', 'POST /v1/run', 'GET /v1/runs?origin=workflow&since=2026-12-01T00%3A00%3A00.000Z', 'PUT /v1/platform/notify',
        ]);
        expect(JSON.parse(String(fetch.mock.calls[7]![1]!.body))).toEqual({ kind: 'workflow', name: 'cms/issues', input: { issue: 12 } });
        // Without `how`, a run is its outcome: its status is there, typed.
        const sync = new RunnerClient({ url: 'https://runner.test', fetch: async () => json(200, { runId: 'run_x', status: 'ok' }) });
        const outcome = await sync.run({ kind: 'agent', name: 'cms/writer', input: {}, options: { writes: 'auto' } });
        expect(outcome.status).toBe('ok');
    });

    it('#14: the connections of the tenant, the new address of its GitHub App', async () => {
        const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => json(200, { name: 'github', fields: [], missing: [], complete: true, webhook: null }));
        const client = new RunnerClient({ url: 'https://runner.test', key: 'rk_x', tenant: 'acme', fetch });
        await client.connection('github');
        await client.setConnection('memory', { url: 'https://memory.example.com', key: null });
        await client.rotateConnectionWebhook();
        expect(fetch.mock.calls.map((call) => `${(call as unknown as [string, { method?: string }])[1].method ?? 'GET'} ${(call as unknown as [string])[0].replace('https://runner.test', '')}`)).toEqual([
            'GET /v1/tenant/connections/github', 'PUT /v1/tenant/connections/memory', 'POST /v1/tenant/connections/github/webhook/rotate',
        ]);
        expect(JSON.parse(String(fetch.mock.calls[1]![1]!.body))).toEqual({ url: 'https://memory.example.com', key: null });
        expect(GITHUB_ISSUES_CONTRACTS).toEqual([1]);
        expect(GITHUB_ISSUES).toBe('github-issues');
    });

    it('#33: a package by its identity, common or the copy of the tenant', async () => {
        const fetch = vi.fn(async () => json(200, { result: 'created', removed: true, package: { name: 'software-delivery/developer' } }));
        const client = new RunnerClient({ url: 'https://runner.test', key: 'rk_platform_x', tenant: 'acme', fetch });
        const archive = new Uint8Array([1, 2]);
        await client.registerPackage('agent', 'software-delivery/developer', archive, 'sha256:aa');
        await client.registerPackage('tool', 'read_sitemap', archive);
        await client.registerTenantPackage('agent', 'software-delivery/developer', archive);
        await client.removePackage('agent', 'software-delivery/developer');
        expect(await client.removeTenantPackage('agent', 'software-delivery/developer')).toBe(true);
        const calls = fetch.mock.calls.map((call) => { const [url, init] = call as unknown as [string, { method: string; headers: Record<string, string> }]; return [init.method, url, init.headers['x-package-digest'] ?? null]; });
        expect(calls).toEqual([
            ['PUT', 'https://runner.test/v1/packages/agent/software-delivery/developer', 'sha256:aa'],
            ['PUT', 'https://runner.test/v1/packages/tool/read_sitemap', null],
            ['PUT', 'https://runner.test/v1/tenant/packages/agent/software-delivery/developer', null],
            ['DELETE', 'https://runner.test/v1/packages/agent/software-delivery/developer', null],
            ['DELETE', 'https://runner.test/v1/tenant/packages/agent/software-delivery/developer', null],
        ]);
        expect((fetch.mock.calls[2] as unknown as [string, { headers: Record<string, string> }])[1].headers['x-runner-tenant']).toBe('acme');
    });

    it('forwards the routes of a person with the key and the person of the host, whatever the browser sent', async () => {
        const fetch = vi.fn(async () => json(200, { ok: true }));
        const request = new Request('https://cms.test/api/runner/v1/complete?x=1', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer stolen', 'x-runner-user': 'someone-else' },
            body: JSON.stringify({ prompt: 'hi' }),
        });
        const response = await forwardToRunner(request, '/v1/complete', { url: 'https://runner.test', key: 'rk_tenant', user: 'ana' }, fetch);
        expect(response.status).toBe(200);
        const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit & { headers: Record<string, string> }];
        expect(url).toBe('https://runner.test/v1/complete?x=1');
        expect(init.headers).toEqual({ authorization: 'Bearer rk_tenant', 'x-runner-user': 'ana', 'content-type': 'application/json' });
        // The name of an account, too.
        const renamed = await forwardToRunner(new Request('https://cms.test/api/runner/v1/accounts/claude-code/a1', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ label: 'ana@example.com' }) }), '/v1/accounts/claude-code/a1', { url: 'https://runner.test', key: 'rk_tenant', user: 'ana' }, fetch);
        expect(renamed.status).toBe(200);
        expect((fetch.mock.calls[1] as unknown as [string, RequestInit])[1].method).toBe('PATCH');
    });

    it('never forwards the routes of a platform or the console', async () => {
        const fetch = vi.fn(async () => json(200, {}));
        for (const path of ['/v1/platform/status', '/v1/admin/pairing', '/v1/pair', '/console/', '/v1/internal/acme/chats/abcdef01/tool']) {
            const response = await forwardToRunner(new Request(`https://cms.test${path}`), path, { url: 'https://runner.test', key: 'k', user: 'ana' }, fetch);
            expect(response.status).toBe(404);
        }
        expect(fetch).not.toHaveBeenCalled();
    });
});
