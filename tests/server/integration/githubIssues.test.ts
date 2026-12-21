// @vitest-environment node
import { mkdtempSync, readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRunnerServer } from '../../../server/src/api.ts';
import type { ChatHost } from '../../../server/src/chats.ts';
import { ClaudeAccounts } from '../../../server/src/claudeAccounts.ts';
import { readConfig } from '../../../server/src/config.ts';
import type { ToolHost, ToolSpec } from '../../../server/src/run.ts';
import { Runtime, type RuntimeDeps } from '../../../server/src/runtime.ts';
import { readTar } from '../../../server/src/tar.ts';
import { archiveOf, file } from '../packagesFixtures.ts';

// Runner #14: the workflows of the type `github-issues` over HTTP. A package of a tenant, without code; the connections
// of the tenant (its GitHub App, its memory); one address of webhook for all its workflows, each event to the workflow
// of its repository; the built-in agent; what the tenant gave the package `playbook` before, made its connections.
// The harness and the containers are faked: a hook is a container whose answer the test gives (`RUNNER_HOOK`).

const TOKEN = `sk-ant-oat01-${'1'.repeat(30)}`;
const PEM = '-----BEGIN PRIVATE KEY-----secret-----END PRIVATE KEY-----';
const servers: Array<{ close: () => void }> = [];
const runtimes: Runtime[] = [];
afterEach(() => {
    for (const server of servers.splice(0)) server.close();
    for (const runtime of runtimes.splice(0)) runtime.workflows.stop();
});

type Hook = (hook: string, input: any, spec: ToolSpec) => unknown;

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until<T>(read: () => Promise<T> | T, ok: (value: T) => boolean, ms = 5000): Promise<T> {
    const began = Date.now();
    for (;;) {
        const value = await read();
        if (ok(value) || Date.now() - began > ms) return value;
        await wait(20);
    }
}

/** A package of the type, of a tenant. */
const flow = (name: string, workflowId: string, extra: Record<string, unknown> = {}) => [file('agentico.json', {
    kind: 'workflow', type: 'github-issues', name, version: '1.0.0', label: workflowId, description: `The CRs of ${workflowId}.`,
    tenant: 'acme', workflowId, agents: [{ id: 'developer', name: 'Leo' }], rules: { maxChanges: 2 }, ...extra,
})];

/** The package `playbook` of before, as Playbook registered it (its hooks, its GitHub App in its configuration). */
const playbookOfBefore = () => [
    file('agentico.json', {
        kind: 'workflow', name: 'playbook', version: '1.2.0', label: 'Playbook', description: 'The engine of before.', runtime: 'node24',
        hooks: { verify: ['node', 'main.mjs'], select: ['node', 'main.mjs'] }, network: ['api.github.com'],
        config: [{ name: 'appId' }, { name: 'privateKey', secret: true }, { name: 'installationId', required: false }, { name: 'webhookSecret', secret: true }, { name: 'memoryUrl', required: false }, { name: 'memoryKey', secret: true, required: false }, { name: 'maxChanges', required: false }],
        triggers: [{ id: 'github', type: 'webhook' }], agents: ['runner/github-issues-agent'],
    }),
    file('main.mjs', '// the hooks of before'),
];

/** Where the repositories of the tests go: by their name, as `verify` reads their dispatch.json. */
const ROUTES: Record<string, object> = {
    'acme/app': { workflowId: 'delivery', contract: 1 },
    'acme/api': { workflowId: 'delivery', contract: 1 },
    'acme/blog': { workflowId: 'content', contract: 1 },
    'acme/new': { workflowId: 'delivery', contract: 2 },
    'acme/plain': { none: true },
};

const githubHooks = (calls: Array<{ hook: string; input: any; spec: ToolSpec }>, objects: (input: any) => unknown[] = () => []): Hook => (hook, input, spec) => {
    calls.push({ hook, input, spec });
    if (hook === 'verify') {
        const event = JSON.parse(input.request.body);
        const repository = event.repository as string;
        return { accept: input.request.headers['x-hub-signature-256'] === 'good', event: { type: 'github', name: 'issues', payload: { repository: { full_name: repository } } }, route: { repository, ...ROUTES[repository] } };
    }
    if (hook === 'select') return { objects: objects(input), repositories: { contract: input.event?.type === 'schedule' ? ['acme/old'] : [] } };
    if (hook === 'prepare') return { env: { GITHUB_TOKEN: 'ghs_turn' }, secret: ['GITHUB_TOKEN'] };
    return { moved: true };
};

async function start(options: { hook?: Hook; dataDir?: string; gateAgainMs?: number } = {}) {
    const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), 'runner-github-issues-'));
    const lines: Array<Record<string, unknown>> = [];
    const host: ChatHost = {
        async start() {},
        async exec(_container, script, _env, onOutput) {
            if (script.includes('git clone')) return 0;
            onOutput(`${JSON.stringify({ type: 'result', result: '{"issue":7,"left":true,"next":"tester","summary":"done"}', usage: { input_tokens: 20, output_tokens: 6 } })}\n`);
            return 0;
        },
        async remove() {},
        async write() {},
        async interrupt() {},
        async copyIn() {},
        async copyOut() { return Buffer.from('area'); },
    };
    const specs: ToolSpec[] = [];
    const tools: ToolHost = {
        async run(spec) {
            specs.push(spec);
            const output = await (options.hook ?? (() => ({ objects: [] })))(spec.env.RUNNER_HOOK!, JSON.parse(spec.stdin.toString('utf8')), spec);
            return { code: 0, stdout: JSON.stringify(output), timedOut: false };
        },
    };
    const deps: RuntimeDeps = {
        config: readConfig({ DATA_DIR: dataDir, RUNNER_VERSION: '2.19.0', CONSOLE_DIR: '', PUBLIC_URL: 'https://runner.example.com', WEBHOOKS_PER_MINUTE: '50' }),
        host,
        tools,
        log: (msg, details) => lines.push({ msg, ...details }),
        claude: (path) => new ClaudeAccounts(path, () => { throw new Error('no CLI'); }),
        workflowClock: false,
        notifyBackoffMs: [10, 10, 10],
        ...(options.gateAgainMs ? { gateAgainMs: options.gateAgainMs } : {}),
    };
    const runtime = new Runtime(deps);
    runtimes.push(runtime);
    const server = createRunnerServer(runtime);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    deps.toolsBase = base;
    const call = async (method: string, path: string, given: { key?: string; body?: unknown; raw?: Buffer | string; headers?: Record<string, string> } = {}) => {
        const response = await fetch(`${base}${path}`, {
            method,
            headers: { ...(given.key ? { authorization: `Bearer ${given.key}` } : {}), ...(given.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(given.raw ? { 'content-type': 'application/gzip' } : {}), ...given.headers },
            ...(given.body !== undefined ? { body: JSON.stringify(given.body) } : given.raw ? { body: given.raw } : {}),
        });
        const text = await response.text();
        let json: any = text;
        try { json = JSON.parse(text); } catch { /* text */ }
        return { status: response.status, json, text };
    };
    return { runtime, call, lines, specs, dataDir, base };
}

/** A runner with the app `playbook` paired, the tenants acme and other, a key of acme. */
async function paired(options: { hook?: Hook; gateAgainMs?: number } = {}) {
    const started = await start(options);
    const { runtime, call } = started;
    const admin = (runtime as any).adminToken as string;
    const { json: code } = await call('POST', '/v1/admin/pairing', { key: admin });
    const app = (await call('POST', '/v1/pair', { body: { code: code.code, name: 'playbook', app: 'playbook' } })).json.key as string;
    for (const id of ['acme', 'other']) await call('POST', '/v1/platform/tenants', { key: app, body: { id, name: id, key: false } });
    const keyOf = async (tenant: string) => (await call('POST', `/v1/platform/tenants/${tenant}/keys`, { key: app, body: { name: 'agentico', permissions: ['complete', 'packages:tenant', 'run', 'accounts:tenant'] } })).json.key as string;
    const acme = await keyOf('acme');
    const other = await keyOf('other');
    await call('POST', '/v1/accounts/claude-code', { key: acme, body: { token: TOKEN } });
    await call('PUT', '/v1/platform/tenants/acme/defaults', { key: app, body: { provider: 'claude-code', model: 'sonnet' } }).catch(() => undefined);
    const register = (name: string, files: ReturnType<typeof flow>) => call('PUT', `/v1/packages/workflow/${name}`, { key: app, raw: archiveOf(files) });
    const connect = () => call('PUT', '/v1/tenant/connections/github', { key: acme, body: { appId: '7', privateKey: PEM, webhookSecret: 'hook-secret' } });
    const post = (path: string, repository: string, good = true) => call('POST', path, { raw: JSON.stringify({ repository }), headers: { 'content-type': 'application/json', 'x-hub-signature-256': good ? 'good' : 'bad' } });
    return { ...started, app, acme, other, register, connect, post };
}

describe('workflows github-issues (#14)', () => {
    it('a package of a tenant: only that one sees it and switches it on; it carries no code; the built-in agent is in no catalog', async () => {
        const { call, acme, other, register } = await paired();
        const made = await register('delivery', flow('delivery', 'delivery'));
        expect(made.status).toBe(201);
        expect(made.json.package).toMatchObject({ name: 'playbook/delivery', status: 'ready', manifest: { type: 'github-issues', tenant: 'acme', agents: ['runner/github-issues-agent'] } });
        // Refused: code of its own, or a manifest of a type the runner does not have.
        expect((await register('coded', flow('coded', 'coded', { hooks: { select: ['node', 'x.mjs'] } }))).status).toBe(422);
        const names = async (key: string) => (await call('GET', '/v1/packages', { key })).json.packages.map((item: any) => item.name);
        expect(await names(acme)).toEqual(['playbook/delivery']);
        expect(await names(other)).toEqual([]);
        expect((await call('GET', '/v1/tenant/workflows', { key: other })).json.workflows).toEqual([]);
        expect((await call('GET', '/v1/tenant/workflows/playbook/delivery', { key: other })).status).toBe(404);
        const refused = await call('PUT', '/v1/tenant/packages', { key: other, body: { workflows: ['playbook/delivery'] } });
        expect(refused.json).toMatchObject({ error: 'workflow-incomplete', problems: ['playbook/delivery: of another tenant'] });
        // The built-in agent runs only in the container of its workflow.
        expect((await call('POST', '/v1/run', { key: acme, body: { kind: 'agent', name: 'runner/github-issues-agent', command: 'turn', input: {} } })).status).toBe(403);
    });

    it('switches on only with the GitHub connection of the tenant, which says names and never a value; one address for all', async () => {
        const { call, acme, register, connect, lines } = await paired();
        await register('delivery', flow('delivery', 'delivery'));
        await register('content', flow('content', 'content'));
        const refused = await call('PUT', '/v1/tenant/packages', { key: acme, body: { workflows: ['playbook/delivery'] } });
        expect(refused.json.problems).toEqual(['playbook/delivery: connection github missing: appId, privateKey, webhookSecret']);
        expect((await connect()).json).toMatchObject({ name: 'github', complete: true, missing: [], webhook: null, events: { unrouted: 0, contract: 0 } });
        expect((await call('PUT', '/v1/tenant/connections/github', { key: acme, body: { token: 'x' } })).status).toBe(400);
        expect((await call('PUT', '/v1/tenant/connections/memory', { key: acme, body: { url: 'https://memory.example.com', key: 'sm-key' } })).json).toMatchObject({ complete: true });
        expect((await call('GET', '/v1/tenant/connections/slack', { key: acme })).status).toBe(404);
        expect((await call('PUT', '/v1/tenant/packages', { key: acme, body: { workflows: ['playbook/delivery', 'playbook/content'] } })).status).toBe(200);
        const github = (await call('GET', '/v1/tenant/connections/github', { key: acme })).json;
        expect(github.webhook.path).toMatch(/^\/hooks\/wh_[A-Za-z0-9_-]{30,}$/);
        expect(github.webhook.url).toBe(`https://runner.example.com${github.webhook.path}`);
        expect(github.fields.map((field: any) => [field.name, field.given])).toEqual([['appId', true], ['privateKey', true], ['installationId', false], ['webhookSecret', true]]);
        // Both workflows show the one address of the App.
        for (const name of ['delivery', 'content']) {
            const view = (await call('GET', `/v1/tenant/workflows/playbook/${name}`, { key: acme })).json;
            expect(view.triggers.find((trigger: any) => trigger.id === 'github')).toMatchObject({ enabled: true, path: github.webhook.path });
            expect(view.githubIssues).toEqual({ workflowId: name, team: [{ id: 'developer', name: 'Leo' }], contract: [], contracts: [1] });
        }
        const rotated = (await call('POST', '/v1/tenant/connections/github/webhook/rotate', { key: acme })).json;
        expect(rotated.webhook.path).not.toBe(github.webhook.path);
        expect((await call('POST', github.webhook.path, { raw: '{}' })).status).toBe(404);
        const said = JSON.stringify([github, rotated, lines]);
        for (const secret of [PEM, 'hook-secret', 'sm-key']) expect(said).not.toContain(secret);
    });

    it('each event to the workflow of its repository; one of a workflow off, or of another contract, counted and dropped', async () => {
        const calls: Array<{ hook: string; input: any; spec: ToolSpec }> = [];
        const { runtime, call, app, acme, register, connect, post } = await paired({ hook: githubHooks(calls) });
        await register('delivery', flow('delivery', 'delivery'));
        await register('content', flow('content', 'content'));
        await connect();
        await call('PUT', '/v1/tenant/connections/memory', { key: acme, body: { url: 'https://memory.example.com', key: 'sm-key' } });
        await call('PUT', '/v1/tenant/packages', { key: acme, body: { workflows: ['playbook/delivery'] } });
        const path = (await call('GET', '/v1/tenant/connections/github', { key: acme })).json.webhook.path;
        expect((await post(path, 'acme/app', false)).status).toBe(202);
        await runtime.workflows.idle();
        expect(calls.map((item) => item.hook)).toEqual(['verify']);
        for (const repository of ['acme/app', 'acme/blog', 'acme/new', 'acme/plain']) expect((await post(path, repository)).status).toBe(202);
        await runtime.workflows.idle();
        const selects = calls.filter((item) => item.hook === 'select');
        expect(selects).toHaveLength(1);
        expect(selects[0]!.input).toMatchObject({ trigger: 'github', event: { payload: { repository: { full_name: 'acme/app' } } }, claimed: [] });
        expect((await call('GET', '/v1/tenant/connections/github', { key: acme })).json.events).toMatchObject({ unrouted: 1, contract: 1, last: { repository: 'acme/new', reason: 'contract' } });
        // The hooks ran the code of the runner, with the connections of the tenant and the workflow of the package.
        const spec = selects[0]!.spec;
        expect(JSON.parse(spec.env.RUNNER_TOOL_CONFIG!)).toEqual({ appId: '7', privateKey: PEM, webhookSecret: 'hook-secret', memoryUrl: 'https://memory.example.com', memoryKey: 'sm-key', workflowId: 'delivery', maxChanges: '2' });
        expect(spec.command).toEqual(['node', 'main.ts']);
        expect(spec.network).toBe(true);
        const paths = readTar(spec.files, 1000).map((item) => item.path);
        expect(paths).toEqual(expect.arrayContaining(['pkg/main.ts', 'pkg/hooks.ts', 'pkg/dispatcher.ts']));
        // The schedule finds the repositories of another contract: the view says them.
        await runtime.workflows.launch('acme', 'playbook/delivery', 'reconcile', { type: 'schedule' });
        expect((await call('GET', '/v1/tenant/workflows/playbook/delivery', { key: acme })).json.githubIssues.contract).toEqual(['acme/old']);
        // Runner #16: every workflow github-issues off: the address still answers, verifies with a package the tenant
        // sees and counts the event; no select, no run. A bad signature is not counted.
        await call('PUT', '/v1/tenant/packages', { key: acme, body: { workflows: [] } });
        const before = calls.length;
        expect((await post(path, 'acme/app')).status).toBe(202);
        expect((await post(path, 'acme/app', false)).status).toBe(202);
        await runtime.workflows.idle();
        expect(calls.slice(before).map((item) => item.hook)).toEqual(['verify', 'verify']);
        expect((await call('GET', '/v1/tenant/connections/github', { key: acme })).json.events).toMatchObject({ unrouted: 2, contract: 1, last: { repository: 'acme/app', reason: 'unrouted' } });
        // Switched on again, the next event of its repository runs.
        await call('PUT', '/v1/tenant/packages', { key: acme, body: { workflows: ['playbook/delivery'] } });
        expect((await post(path, 'acme/app')).status).toBe(202);
        await runtime.workflows.idle();
        expect(calls.slice(before).map((item) => item.hook)).toEqual(['verify', 'verify', 'verify', 'select']);
        // No package of the type at all: 404.
        await call('PUT', '/v1/tenant/packages', { key: acme, body: { workflows: [] } });
        for (const name of ['delivery', 'content']) expect((await call('DELETE', `/v1/packages/workflow/${name}`, { key: app })).status).toBe(200);
        expect((await post(path, 'acme/app')).status).toBe(404);
    });

    it('runner #18: the selects of a repository one at a time, those of another side by side', async () => {
        const calls: Array<{ hook: string; input: any; spec: ToolSpec }> = [];
        const base = githubHooks(calls);
        const inside = new Map<string, number>();
        const most = new Map<string, number>();
        let together = 0;
        let mostTogether = 0;
        const hook: Hook = async (name, input, spec) => {
            if (name !== 'select') return base(name, input, spec);
            const repository = input.event?.payload?.repository?.full_name as string;
            inside.set(repository, (inside.get(repository) ?? 0) + 1);
            most.set(repository, Math.max(most.get(repository) ?? 0, inside.get(repository)!));
            mostTogether = Math.max(mostTogether, ++together);
            await wait(80);
            inside.set(repository, inside.get(repository)! - 1);
            together -= 1;
            return base(name, input, spec);
        };
        const { runtime, call, acme, register, connect, post } = await paired({ hook });
        await register('delivery', flow('delivery', 'delivery'));
        await connect();
        await call('PUT', '/v1/tenant/packages', { key: acme, body: { workflows: ['playbook/delivery'] } });
        const path = (await call('GET', '/v1/tenant/connections/github', { key: acme })).json.webhook.path;
        for (const repository of ['acme/app', 'acme/app', 'acme/api', 'acme/app']) expect((await post(path, repository)).status).toBe(202);
        await until(() => calls.filter((item) => item.hook === 'select').length, (count) => count === 4);
        await runtime.workflows.idle();
        expect(calls.filter((item) => item.hook === 'select').map((item) => item.input.event.payload.repository.full_name).sort()).toEqual(['acme/api', 'acme/app', 'acme/app', 'acme/app']);
        expect(most.get('acme/app')).toBe(1);
        expect(mostTogether).toBe(2);
    });

    it('runner #20: a repository with an issue at the CI gate looked at again by the runner, once at a time, until it moved', async () => {
        const calls: Array<{ hook: string; input: any; spec: ToolSpec }> = [];
        const base = githubHooks(calls);
        let waiting = 2;
        const hook: Hook = (name, input, spec) => {
            if (name !== 'select') return base(name, input, spec);
            calls.push({ hook: name, input, spec });
            // Still at the gate the first two looks, then moved.
            const again = waiting-- > 0 ? ['acme/app'] : [];
            return { objects: [], repositories: { contract: [], ...(again.length ? { again } : {}) } };
        };
        const { runtime, call, acme, register, connect } = await paired({ hook, gateAgainMs: 30 });
        await register('delivery', flow('delivery', 'delivery'));
        await connect();
        await call('PUT', '/v1/tenant/packages', { key: acme, body: { workflows: ['playbook/delivery'] } });
        await runtime.workflows.launch('acme', 'playbook/delivery', 'manual', { repository: 'acme/app', issue: 7 });
        const selects = () => calls.filter((item) => item.hook === 'select');
        await until(() => selects().length, (count) => count === 3);
        expect(selects().slice(1).map((item) => item.input.event)).toEqual([{ type: 'run', repository: 'acme/app' }, { type: 'run', repository: 'acme/app' }]);
        await wait(120);
        await runtime.workflows.idle();
        expect(selects()).toHaveLength(3);
    });

    it('an issue gets its turn with the built-in agent; select is told the issues it has a turn on', async () => {
        const calls: Array<{ hook: string; input: any; spec: ToolSpec }> = [];
        // The issue went on to the tester: the chain finds nothing more for it here.
        const objects = (input: any) => input.event?.type === 'chain' ? [] : [{ key: 'acme/app#7', state: 'developer', input: { repository: 'acme/app', issue: 7, agent: 'developer', agentFile: 'developer', name: 'Leo', workBranch: 'develop', opensPullRequests: true }, route: { agent: 'runner/github-issues-agent', command: 'turn' }, options: { models: [{ provider: 'claude-code', model: 'sonnet' }] } }];
        const { runtime, call, acme, register, connect } = await paired({ hook: githubHooks(calls, objects) });
        await register('delivery', flow('delivery', 'delivery'));
        await connect();
        await call('PUT', '/v1/tenant/packages', { key: acme, body: { workflows: ['playbook/delivery'] } });
        const launched = await runtime.workflows.launch('acme', 'playbook/delivery', 'manual', { repository: 'acme/app', issue: 7 });
        expect(launched.launched).toEqual([{ key: 'acme/app#7', runId: expect.any(String), agent: 'runner/github-issues-agent', command: 'turn' }]);
        // While it runs, another look is told the issue is claimed.
        await runtime.workflows.launch('acme', 'playbook/delivery', 'reconcile', { type: 'schedule' });
        expect(calls.filter((item) => item.hook === 'select').at(-1)!.input.claimed).toEqual(['acme/app#7']);
        const runs = async () => (await call('GET', '/v1/runs', { key: acme })).json.runs as any[];
        const [run] = await until(runs, (list) => list.some((item) => item.status === 'ok'));
        expect(run).toMatchObject({ kind: 'agent', name: 'runner/github-issues-agent', command: 'turn', status: 'ok', origin: { workflow: 'playbook/delivery', object: 'acme/app#7' } });
        await until(() => calls.filter((item) => item.hook === 'apply').length, (count) => count === 1);
        await runtime.workflows.idle();
        // The chain looked at the issue once more, with the agent it was handed to.
        expect(calls.filter((item) => item.hook === 'select').at(-1)!.input.event).toMatchObject({ type: 'chain', object: 'acme/app#7', agent: 'tester' });
    });

    it('the GitHub App and the memory the tenant gave the package playbook become its connections, once, saying no value', async () => {
        const { call, acme, app, dataDir, runtime } = await paired();
        expect((await call('PUT', '/v1/packages/workflow/playbook', { key: app, raw: archiveOf(playbookOfBefore()) })).status).toBe(201);
        await call('PUT', '/v1/tenant/packages/workflow/playbook/playbook/config', { key: acme, body: { appId: '7', privateKey: PEM, installationId: '9', webhookSecret: 'hook-secret', memoryUrl: 'https://memory.example.com', memoryKey: 'sm-key', maxChanges: '3' } });
        expect((await call('GET', '/v1/tenant/connections/github', { key: acme })).json.complete).toBe(false);
        runtime.workflows.stop();
        // The runner starts again (the version with the type): the connections are made from the configuration of before.
        const again = await start({ dataDir });
        expect(again.lines.filter((line) => line.msg === 'connections from the package playbook')).toEqual([{ msg: 'connections from the package playbook', tenant: 'acme', connections: ['github', 'memory'] }]);
        expect(JSON.stringify(again.lines)).not.toContain('hook-secret');
        expect(JSON.parse(readFileSync(join(dataDir, 'tenants', 'acme', 'connections', 'github.json'), 'utf8'))).toEqual({ appId: '7', privateKey: PEM, webhookSecret: 'hook-secret', installationId: '9' });
        expect(again.runtime.connections.values('acme', 'memory')).toEqual({ url: 'https://memory.example.com', key: 'sm-key' });
        // Its rules of before hold where the package says none.
        expect(again.runtime.packageOfBefore('acme')).toMatchObject({ maxChanges: '3' });
        // Once: a third start makes nothing.
        again.runtime.workflows.stop();
        const third = await start({ dataDir });
        expect(third.lines.filter((line) => line.msg === 'connections from the package playbook')).toEqual([]);
    });
});
