// @vitest-environment node
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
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
import { agentFiles, archiveOf, file, toolFiles } from '../packagesFixtures.ts';

// The workflows of 2.9 (runner #6, phase R3) over HTTP: a workflow registered and switched on, its webhook, its times,
// the engine (select, route, claim, run, apply), the writes that do not stop for a person, the chain, what the app hears.
// The harness and the containers are faked: a hook is a container whose answer the test gives (`RUNNER_HOOK`).

const TOKEN = `sk-ant-oat01-${'1'.repeat(30)}`;
const SECRET = 's'.repeat(40);
const servers: Array<{ close: () => void }> = [];
const runtimes: Runtime[] = [];
afterEach(() => {
    for (const server of servers.splice(0)) server.close();
    for (const runtime of runtimes.splice(0)) runtime.workflows.stop();
});

type Hook = (hook: string, input: any) => unknown;
type Harness = (turn: { system: string; prompt: string; call: (name: string, input: unknown) => Promise<{ result?: unknown; isError?: boolean }>; env: Record<string, string>; stopped: Promise<void> }) => Promise<string | { raw: string; code?: number }>;

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until<T>(read: () => Promise<T> | T, ok: (value: T) => boolean, ms = 5000): Promise<T> {
    const began = Date.now();
    for (;;) {
        const value = await read();
        if (ok(value) || Date.now() - began > ms) return value;
        await wait(20);
    }
}

const object = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required });

const writeTool = () => toolFiles('publish', '1.0.0', { effect: 'write', inputSchema: object({ pages: { type: 'number' } }, ['pages']), outputSchema: object({ url: { type: 'string' } }, ['url']) });
const agent = (name: string, instruction: string, tools: string[] = []) => [
    ...agentFiles(name, {
        label: name, execution: 'harness', tools, defaults: { model: 'sonnet' },
        commands: [{ name: 'work', summary: 'Works', instruction: 'prompts/work.md', inputSchema: object({ issue: { type: 'string' } }, ['issue']), outputSchema: object({ pages: { type: 'number' }, next: { type: 'string' }, status: { type: 'string' } }, ['pages']) }],
    }).filter((item) => item.path === 'agentico.json'),
    file('prompts/work.md', instruction),
];
const workflow = (extra: Record<string, unknown> = {}) => [
    file('agentico.json', {
        kind: 'workflow', name: 'issues', version: '1.0.0', label: 'Issues', description: 'Works the issues of a repository.', runtime: 'node24',
        hooks: { verify: ['node', 'hooks/verify.mjs'], select: ['node', 'hooks/select.mjs'], apply: ['node', 'hooks/apply.mjs'] },
        network: ['api.github.com'], config: [{ name: 'WEBHOOK_SECRET', secret: true }],
        triggers: [{ id: 'github', type: 'webhook' }, { id: 'nightly', type: 'schedule', cron: '30 9 * * *' }, { id: 'manual', type: 'run' }],
        routing: [{ state: 'needs:writer', agent: 'writer', command: 'work' }, { state: 'needs:reviewer', agent: 'reviewer' }],
        handoff: { to: 'next', status: 'status' },
        rules: { onError: 'status:blocked' },
        agents: ['writer', 'reviewer'], tools: [],
        ...extra,
    }),
    file('hooks/verify.mjs', '// verify'), file('hooks/select.mjs', '// select'), file('hooks/apply.mjs', '// apply'),
];

/** The hooks of the tests, as a source of GitHub would have them. */
const github = (calls: Array<{ hook: string; input: any }>, objects: (input: any) => unknown[] = () => [{ key: 'acme/site#12', state: ['needs:writer'], input: { issue: '#12' } }]): Hook => (hook, input) => {
    calls.push({ hook, input });
    if (hook === 'verify') {
        const signature = createHmac('sha256', SECRET).update(input.request.body).digest('hex');
        return { accept: input.request.headers['x-hub-signature-256'] === `sha256=${signature}`, event: JSON.parse(input.request.body), state: { seen: (input.state.seen ?? 0) + 1 } };
    }
    if (hook === 'select') return { objects: objects(input) };
    return { state: { ...input.state, applied: [...(input.state.applied ?? []), input.run.status] } };
};

async function start(options: { hook?: Hook; harness?: Harness; tool?: (spec: ToolSpec) => { code?: number; stdout: string }; fetch?: typeof fetch; clone?: (env: Record<string, string>) => number; minuteMs?: number } = {}) {
    const dataDir = mkdtempSync(join(tmpdir(), 'runner-workflows-'));
    const lines: Array<Record<string, unknown>> = [];
    const written = new Map<string, string>();
    /** 2.10: what ran in the containers of the chats: the clone of a repository, the messages of the harness. */
    const execs: Array<{ script: string; env: Record<string, string> }> = [];
    const stops = new Map<string, () => void>();
    const host: ChatHost = {
        async start() {},
        async exec(container, script, env, onOutput) {
            execs.push({ script, env });
            if (script.includes('git clone')) return options.clone?.(env) ?? 0;
            const stopped = new Promise<void>((resolve) => stops.set(container, resolve));
            const mcp = env.RUNNER_MCP ? JSON.parse(env.RUNNER_MCP).mcpServers.tools.env : undefined;
            const call = async (name: string, input: unknown) => {
                const response = await fetch(mcp.RUNNER_TOOLS_URL, { method: 'POST', headers: { 'content-type': 'application/json', 'x-chat-token': mcp.RUNNER_TOOLS_TOKEN }, body: JSON.stringify({ name, input }) });
                return response.json() as Promise<{ result?: unknown; isError?: boolean }>;
            };
            const text = await (options.harness ?? (async () => '{"pages":1}'))({ system: written.get(`${container}:system`) ?? '', prompt: written.get(`${container}:prompt`) ?? '', call, env, stopped });
            // 2.11: what the harness printed as it is (opencode, a limit of the subscription).
            if (typeof text === 'object') {
                onOutput(text.raw);
                return text.code ?? 0;
            }
            onOutput(`${JSON.stringify({ type: 'result', result: text, usage: { input_tokens: 20, output_tokens: 6 } })}\n`);
            return 0;
        },
        async remove() {},
        async write(container, path, data) { written.set(`${container}:${path.includes('system') ? 'system' : 'prompt'}`, Buffer.from(data).toString('utf8')); },
        async interrupt(container) { stops.get(container)?.(); },
        async copyIn() {},
        async copyOut() { return Buffer.from('area'); },
    };
    const specs: ToolSpec[] = [];
    const tools: ToolHost = {
        async run(spec) {
            specs.push(spec);
            if (spec.env.RUNNER_HOOK) {
                const output = await (options.hook ?? (() => ({ objects: [] })))(spec.env.RUNNER_HOOK, JSON.parse(spec.stdin.toString('utf8')));
                return { code: 0, stdout: JSON.stringify(output), timedOut: false };
            }
            const answer: { code?: number; stdout: string } = (options.tool ?? (() => ({ stdout: JSON.stringify({ url: 'https://example.com/p' }) })))(spec);
            return { code: answer.code ?? 0, stdout: answer.stdout, timedOut: false };
        },
    };
    const deps: RuntimeDeps = {
        config: readConfig({ DATA_DIR: dataDir, RUNNER_VERSION: '2.9.0', CONSOLE_DIR: '', PUBLIC_URL: 'https://runner.example.com', WEBHOOKS_PER_MINUTE: '5' }),
        host,
        tools,
        log: (msg, details) => lines.push({ msg, ...details }),
        claude: (path) => new ClaudeAccounts(path, () => { throw new Error('no CLI'); }),
        workflowClock: false,
        notifyBackoffMs: [10, 10, 10],
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.minuteMs ? { workflowMinuteMs: options.minuteMs } : {}),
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
    const admin = (runtime as any).adminToken as string;
    const { json: code } = await call('POST', '/v1/admin/pairing', { key: admin });
    const cms = (await call('POST', '/v1/pair', { body: { code: code.code, name: 'cms', app: 'cms' } })).json.key as string;
    await call('POST', '/v1/platform/tenants', { key: cms, body: { id: 'acme', name: 'Acme', key: false } });
    const acme = (await call('POST', '/v1/platform/tenants/acme/keys', { key: cms, body: { name: 'agentico', permissions: ['complete', 'packages:tenant', 'run', 'accounts:tenant'] } })).json.key as string;
    await call('POST', '/v1/accounts/claude-code', { key: acme, body: { token: TOKEN } });
    const register = (kind: string, name: string, files: ReturnType<typeof toolFiles>) => call('PUT', `/v1/packages/${kind}/${name}`, { key: cms, raw: archiveOf(files) });
    /** The workflow, its agents and tool registered and switched on for acme, with its secret. */
    const ready = async (flow = workflow()) => {
        await register('tool', 'publish', writeTool());
        await register('agent', 'writer', agent('writer', 'Write the issue.', ['publish']));
        await register('agent', 'reviewer', agent('reviewer', 'Review the issue.'));
        await register('workflow', 'issues', flow);
        await call('PUT', '/v1/tenant/packages/workflow/cms/issues/config', { key: acme, body: { WEBHOOK_SECRET: SECRET } });
        const on = await call('PUT', '/v1/tenant/packages', { key: acme, body: { agents: ['cms/writer', 'cms/reviewer'], tools: ['cms/publish'], workflows: ['cms/issues'] } });
        expect(on.status).toBe(200);
        return (await call('GET', '/v1/tenant/workflows/cms/issues', { key: acme })).json;
    };
    const post = (path: string, payload: unknown, secret = SECRET) => {
        const body = JSON.stringify(payload);
        return call('POST', path, { raw: body, headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}` } });
    };
    const runs = async (query = '') => (await call('GET', `/v1/runs${query}`, { key: acme })).json.runs as any[];
    return { runtime, call, cms, acme, register, ready, post, runs, lines, specs, dataDir, base, execs };
}

describe('workflows (2.9)', () => {
    it('AC1: a workflow registers, switches on only with its agents, tools and configuration, and has an address of its own', async () => {
        const { call, acme, register } = await start();
        expect((await register('workflow', 'issues', workflow())).status).toBe(201);
        const listed = (await call('GET', '/v1/packages', { key: acme })).json.packages.find((item: any) => item.kind === 'workflow');
        expect(listed).toMatchObject({ name: 'cms/issues', status: 'broken', problem: 'agents missing: cms/writer, cms/reviewer' });
        await register('tool', 'publish', writeTool());
        await register('agent', 'writer', agent('writer', 'Write.', ['publish']));
        await register('agent', 'reviewer', agent('reviewer', 'Review.'));
        expect((await call('GET', '/v1/packages', { key: acme })).json.packages.find((item: any) => item.kind === 'workflow').status).toBe('ready');
        // Not without its agents, its tools, its configuration: and nothing changes.
        const refused = await call('PUT', '/v1/tenant/packages', { key: acme, body: { agents: ['cms/writer'], tools: [], workflows: ['cms/issues'] } });
        expect(refused.status).toBe(409);
        expect(refused.json.error).toBe('workflow-incomplete');
        expect(refused.json.problems).toEqual(expect.arrayContaining(['cms/issues: agent cms/reviewer not active', 'cms/issues: tool cms/publish of cms/writer not active', 'cms/issues: config missing: WEBHOOK_SECRET']));
        expect((await call('GET', '/v1/tenant/packages', { key: acme })).json).toEqual({ agents: [], tools: [], workflows: [] });
        await call('PUT', '/v1/tenant/packages/workflow/cms/issues/config', { key: acme, body: { WEBHOOK_SECRET: SECRET } });
        expect((await call('PUT', '/v1/tenant/packages', { key: acme, body: { agents: ['cms/writer', 'cms/reviewer'], tools: ['cms/publish'], workflows: ['cms/issues'] } })).status).toBe(200);
        const view = (await call('GET', '/v1/tenant/workflows/cms/issues', { key: acme })).json;
        const hook = view.triggers.find((trigger: any) => trigger.id === 'github');
        expect(hook.path).toMatch(/^\/hooks\/wh_[A-Za-z0-9_-]{30,}$/);
        expect(hook.url).toBe(`https://runner.example.com${hook.path}`);
        expect(view.config.missing).toEqual([]);
        expect(JSON.stringify(view)).not.toContain(SECRET);
        // A new address: the old one answers 404.
        const rotated = (await call('POST', '/v1/tenant/workflows/cms/issues/webhooks/github/rotate', { key: acme })).json;
        expect(rotated.triggers.find((trigger: any) => trigger.id === 'github').path).not.toBe(hook.path);
        expect((await call('POST', hook.path, { raw: '{}' })).status).toBe(404);
        expect((await call('GET', '/v1/tenant/workflows', { key: acme })).json.workflows).toHaveLength(1);
    });

    it('AC2: a webhook signed leads to select, the route of its state, the agent and apply; a bad signature launches nothing; off answers 404', async () => {
        const calls: Array<{ hook: string; input: any }> = [];
        const { runtime, call, acme, ready, post, runs, specs } = await start({ hook: github(calls), harness: async ({ system }) => (system.includes('Write the issue') ? '{"pages":3}' : '{"pages":0}') });
        const view = await ready();
        const path = view.triggers.find((trigger: any) => trigger.id === 'github').path;
        // A bad signature: verify refuses, nothing runs.
        expect((await post(path, { action: 'labeled' }, 'x'.repeat(40))).status).toBe(202);
        await runtime.workflows.idle();
        expect(calls.map((item) => item.hook)).toEqual(['verify']);
        expect(await runs()).toEqual([]);
        // Signed: verify, select, the agent of its state, apply with its output.
        expect((await post(path, { action: 'labeled', issue: 12 })).json).toEqual({ accepted: true });
        await runtime.workflows.idle();
        const [run] = await until(runs, (list) => list.length === 1 && list[0].status === 'ok');
        expect(run).toMatchObject({ kind: 'agent', name: 'cms/writer', command: 'work', status: 'ok', origin: { workflow: 'cms/issues', trigger: 'github', object: 'acme/site#12', step: 1 } });
        await until(() => calls.filter((item) => item.hook === 'apply').length, (count) => count === 1);
        await runtime.workflows.idle();
        const select = calls.find((item) => item.hook === 'select')!;
        expect(select.input).toMatchObject({ trigger: 'github', event: { action: 'labeled', issue: 12 }, state: { seen: 2 } });
        const apply = calls.find((item) => item.hook === 'apply')!;
        expect(apply.input).toMatchObject({ object: { key: 'acme/site#12' }, agent: 'cms/writer', run: { status: 'ok', output: { pages: 3 } } });
        expect(apply.input.onError).toBeUndefined();
        // The hooks ran as tools: the configuration of the tenant, the network declared.
        const hook = specs.find((spec) => spec.env.RUNNER_HOOK === 'select')!;
        expect(JSON.parse(hook.env.RUNNER_TOOL_CONFIG)).toEqual({ WEBHOOK_SECRET: SECRET });
        expect(hook.network).toBe(true);
        expect(hook.image).toBe('node:24-slim');
        // The state the hooks gave back is kept (state.json).
        expect(JSON.parse(readFileSync(join((runtime as any).deps.config.dataDir, 'tenants', 'acme', 'data', 'cms', 'issues', 'state.json'), 'utf8'))).toEqual({ seen: 2, applied: ['ok'] });
        // Off: 404, as an address nobody knows.
        await call('PUT', '/v1/tenant/packages', { key: acme, body: { agents: ['cms/writer', 'cms/reviewer'], tools: ['cms/publish'], workflows: [] } });
        expect((await post(path, { action: 'labeled' })).status).toBe(404);
        expect((await call('POST', '/hooks/wh_nobodyknowsthisaddress000', { raw: '{}' })).status).toBe(404);
    });

    it('AC2: a run that fails puts the object in rules.onError through apply; the webhook has a limit per tenant and a body of 1 MB at most', async () => {
        const calls: Array<{ hook: string; input: any }> = [];
        const { runtime, ready, post, runs, call } = await start({ hook: github(calls), harness: async () => 'no JSON here' });
        const path = (await ready()).triggers.find((trigger: any) => trigger.id === 'github').path;
        await post(path, { action: 'labeled' });
        await runtime.workflows.idle();
        await until(runs, (list) => list[0]?.status === 'error');
        await until(() => calls.filter((item) => item.hook === 'apply').length, (count) => count === 1);
        expect(calls.find((item) => item.hook === 'apply')!.input).toMatchObject({ run: { status: 'error', error: 'invalid-output' }, onError: 'status:blocked' });
        expect((await call('POST', path, { raw: 'x'.repeat(1024 * 1024 + 1) })).status).toBe(413);
        const statuses = [];
        for (let index = 0; index < 5; index++) statuses.push((await post(path, { n: index })).status);
        expect(statuses).toContain(429);
        await runtime.workflows.idle();
    });

    it('AC3: two events on the same object do not launch two agents together; a claim past its time is free again', async () => {
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const calls: Array<{ hook: string; input: any }> = [];
        const { runtime, call, acme, ready, runs, dataDir } = await start({ hook: github(calls), harness: async () => { await gate; return '{"pages":1}'; } });
        await ready();
        const first = (await call('POST', '/v1/run', { key: acme, body: { kind: 'workflow', name: 'cms/issues', input: { n: 1 } } })).json;
        expect(first.launched).toHaveLength(1);
        const second = (await call('POST', '/v1/run', { key: acme, body: { kind: 'workflow', name: 'cms/issues', input: { n: 2 } } })).json;
        expect(second).toEqual({ launched: [], skipped: [{ key: 'acme/site#12', reason: 'claimed' }] });
        // The claim past its time: the next event takes the object.
        const file = join(dataDir, 'tenants', 'acme', 'data', 'cms', 'issues', 'claims.json');
        const claims = JSON.parse(readFileSync(file, 'utf8'));
        claims['acme/site#12'].until = Date.now() - 1;
        writeFileSync(file, JSON.stringify(claims));
        const third = (await call('POST', '/v1/run', { key: acme, body: { kind: 'workflow', name: 'cms/issues', input: { n: 3 } } })).json;
        expect(third.launched).toHaveLength(1);
        release();
        await until(runs, (list) => list.length === 2 && list.every((run) => run.status === 'ok'));
        await runtime.workflows.idle();
        expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({});
    });

    it('AC4: a time of the tenant launches the workflow at its hour in its zone; the tenant changes it and switches it off', async () => {
        const calls: Array<{ hook: string; input: any }> = [];
        const { runtime, call, acme, ready, runs } = await start({ hook: github(calls) });
        await ready();
        const at = (iso: string) => Date.parse(iso);
        // 09:30 UTC by the manifest.
        runtime.workflows.tick(at('2026-01-15T09:30:10Z'));
        runtime.workflows.tick(at('2026-01-15T09:30:40Z'));
        await runtime.workflows.idle();
        expect(calls.filter((item) => item.hook === 'select')).toHaveLength(1);
        expect(calls[0]!.input.event).toMatchObject({ type: 'schedule', trigger: 'nightly', timezone: 'UTC' });
        await until(runs, (list) => list[0]?.status === 'ok');
        await runtime.workflows.idle();
        // In Rome, 09:30 is 08:30 UTC in winter.
        const set = await call('PUT', '/v1/tenant/workflows/cms/issues/schedules', { key: acme, body: { timezone: 'Europe/Rome' } });
        expect(set.json.schedules).toEqual([{ id: 'nightly', type: 'schedule', default: '30 9 * * *', cron: '30 9 * * *', enabled: true, timezone: 'Europe/Rome' }]);
        runtime.workflows.tick(at('2026-01-16T09:30:00Z'));
        expect(calls.filter((item) => item.hook === 'select')).toHaveLength(1);
        runtime.workflows.tick(at('2026-01-16T08:30:00Z'));
        await runtime.workflows.idle();
        expect(calls.filter((item) => item.hook === 'select')).toHaveLength(2);
        // An expression of its own, then off.
        await call('PUT', '/v1/tenant/workflows/cms/issues/schedules', { key: acme, body: { schedules: { nightly: '0 */2 * * 1-5' } } });
        runtime.workflows.tick(at('2026-01-16T09:00:00Z'));
        await runtime.workflows.idle();
        expect(calls.filter((item) => item.hook === 'select')).toHaveLength(3);
        const off = await call('PUT', '/v1/tenant/workflows/cms/issues/schedules', { key: acme, body: { schedules: { nightly: false } } });
        expect(off.json.schedules[0]).toMatchObject({ enabled: false });
        runtime.workflows.tick(at('2026-01-16T11:00:00Z'));
        await runtime.workflows.idle();
        expect(calls.filter((item) => item.hook === 'select')).toHaveLength(3);
        expect((await call('PUT', '/v1/tenant/workflows/cms/issues/schedules', { key: acme, body: { schedules: { nightly: 'every day' } } })).status).toBe(400);
        await until(runs, (list) => list.every((run) => run.status === 'ok'));
        await runtime.workflows.idle();
    });

    it('AC4: with rules.chain the steps follow the handoff of the agent up to maxSteps', async () => {
        const calls: Array<{ hook: string; input: any }> = [];
        const { runtime, call, acme, ready, runs } = await start({
            hook: github(calls, (input) => [{ key: 'lead-7', state: input.event.status ?? 'needs:writer', input: { issue: 'lead-7' } }]),
            harness: async ({ system }) => (system.includes('Write the issue') ? '{"pages":1,"next":"reviewer","status":"needs:reviewer"}' : '{"pages":2,"next":"writer","status":"needs:writer"}'),
        });
        await ready(workflow({ rules: { chain: true, maxSteps: 3 } }));
        await call('POST', '/v1/run', { key: acme, body: { kind: 'workflow', name: 'cms/issues', input: {} } });
        const list = await until(runs, (items) => items.length === 3 && items.every((run) => run.status === 'ok'));
        await runtime.workflows.idle();
        expect(list.map((run) => [run.name, run.origin.step]).reverse()).toEqual([['cms/writer', 1], ['cms/reviewer', 2], ['cms/writer', 3]]);
        expect(calls.filter((item) => item.hook === 'select')[1]!.input).toMatchObject({ step: 2, event: { type: 'chain', object: 'lead-7', agent: 'reviewer', status: 'needs:reviewer' } });
        expect(await runs()).toHaveLength(3);
    });

    it('AC5: a write of a tool of an agent of the workflow runs without stopping and stays in the run, approved by the runner', async () => {
        const calls: Array<{ hook: string; input: any }> = [];
        const { runtime, call, acme, ready, runs, base } = await start({
            hook: github(calls),
            harness: async ({ call: use }) => {
                const published = await use('cms__publish', { pages: 3 });
                return `{"pages":3,"status":"${(published.result as { url: string }).url}"}`;
            },
        });
        await ready();
        await call('POST', '/v1/run', { key: acme, body: { kind: 'workflow', name: 'cms/issues', input: {} } });
        const [run] = await until(runs, (list) => list[0]?.status === 'ok');
        expect(run.result.writes).toEqual([{ id: expect.any(String), tool: 'cms/publish', input: { pages: 3 }, status: 'done', output: { url: 'https://example.com/p' }, approvedBy: 'auto' }]);
        const response = await fetch(`${base}/v1/runs/${run.runId}/events`, { headers: { authorization: `Bearer ${acme}` } });
        expect(await response.text()).toContain('"approvedBy":"auto"');
        await runtime.workflows.idle();
    });

    it('AC5 and AC6: with rules.holdWrites the run waits, the app hears it signed (tried again), approve goes on and apply writes', async () => {
        const heard: Array<{ body: any; timestamp: string; signature: string }> = [];
        let failures = 1;
        const fake = (async (_url: string, init: RequestInit) => {
            if (failures-- > 0) return new Response('down', { status: 503 });
            const headers = init.headers as Record<string, string>;
            heard.push({ body: JSON.parse(String(init.body)), timestamp: headers['x-runner-timestamp']!, signature: headers['x-runner-signature']! });
            return new Response('ok');
        }) as unknown as typeof fetch;
        const calls: Array<{ hook: string; input: any }> = [];
        const { runtime, call, cms, acme, ready, runs } = await start({
            hook: github(calls), fetch: fake,
            // Told what became of its write, the agent answers again without writing.
            harness: async ({ prompt, call: use }) => { if (!prompt.includes('What became')) await use('cms__publish', { pages: 2 }); return '{"pages":2}'; },
        });
        const set = await call('PUT', '/v1/platform/notify', { key: cms, body: { url: 'https://cms.example.com/runner' } });
        expect(set.json).toEqual({ url: 'https://cms.example.com/runner', secret: expect.stringMatching(/^[0-9a-f]{64}$/) });
        expect((await call('GET', '/v1/platform/notify', { key: cms })).json).toEqual({ url: 'https://cms.example.com/runner' });
        expect((await call('PUT', '/v1/platform/notify', { key: acme, body: { url: 'https://x.example.com' } })).status).toBe(403);
        await ready(workflow({ rules: { holdWrites: ['publish'] } }));
        const since = new Date(Date.now() - 1000).toISOString();
        await call('POST', '/v1/run', { key: acme, body: { kind: 'workflow', name: 'cms/issues', input: {} } });
        const [held] = await until(runs, (list) => list[0]?.status === 'needs-approval');
        expect(held.result.writes).toEqual([expect.objectContaining({ tool: 'cms/publish', status: 'pending' })]);
        await until(() => heard, (list) => list.some((item) => item.body.event === 'needs-approval'));
        // Signed with the secret of the app: HMAC of "<timestamp>.<body>".
        for (const item of heard) expect(item.signature).toBe(`sha256=${createHmac('sha256', set.json.secret).update(`${item.timestamp}.${JSON.stringify(item.body)}`).digest('hex')}`);
        expect(heard.map((item) => item.body.event)).toEqual(['started', 'needs-approval']);
        expect(heard[1]!.body).toMatchObject({ type: 'run', tenant: 'acme', runId: held.runId, status: 'needs-approval', origin: { workflow: 'cms/issues', object: 'acme/site#12' } });
        expect(calls.some((item) => item.hook === 'apply')).toBe(false);
        // Approved: the write runs, the run ends, apply writes, the app hears it.
        await call('POST', `/v1/runs/${held.runId}/approve`, { key: acme, body: {} });
        await until(runs, (list) => list[0]?.status === 'ok');
        await until(() => heard, (list) => list.some((item) => item.body.event === 'finished'));
        await runtime.workflows.idle();
        expect(calls.find((item) => item.hook === 'apply')!.input.run).toMatchObject({ status: 'ok', writes: [expect.objectContaining({ status: 'done' })] });
        expect(heard.at(-1)!.body).toMatchObject({ event: 'finished', status: 'ok', result: { output: { pages: 2 } } });
        // AC6: read again with since, the runs of the workflows only.
        expect((await runs(`?origin=workflow&since=${encodeURIComponent(since)}`)).map((run) => run.runId)).toEqual([held.runId]);
        expect(await runs(`?origin=cms/other`)).toEqual([]);
        expect(await runs(`?origin=workflow&since=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`)).toEqual([]);
    });

    it('rules.approveApply: apply waits for a person', async () => {
        const calls: Array<{ hook: string; input: any }> = [];
        const { runtime, call, acme, ready, runs } = await start({ hook: github(calls) });
        await ready(workflow({ rules: { approveApply: true } }));
        await call('POST', '/v1/run', { key: acme, body: { kind: 'workflow', name: 'cms/issues', input: {} } });
        const [run] = await until(runs, (list) => list[0]?.status === 'ok');
        const view = await until(async () => (await call('GET', '/v1/tenant/workflows/cms/issues', { key: acme })).json, (value) => value.pendingApplies.length === 1);
        expect(view.pendingApplies).toEqual([{ runId: run.runId, key: 'acme/site#12', agent: 'cms/writer' }]);
        expect(calls.some((item) => item.hook === 'apply')).toBe(false);
        const after = await call('POST', `/v1/tenant/workflows/cms/issues/applies/${run.runId}/approve`, { key: acme, body: {} });
        expect(after.json.pendingApplies).toEqual([]);
        expect(calls.filter((item) => item.hook === 'apply')).toHaveLength(1);
        expect((await call('POST', `/v1/tenant/workflows/cms/issues/applies/${run.runId}/approve`, { key: acme, body: {} })).status).toBe(409);
        await runtime.workflows.idle();
    });

    it('AC5 bis: a select that reads the route from the source (a dispatch.json and the label needs:<agent>) launches the agent named there', async () => {
        const dispatch = { agents: { review: 'reviewer' } };
        const calls: Array<{ hook: string; input: any }> = [];
        const { runtime, call, acme, ready, runs } = await start({
            hook: github(calls, () => [
                { key: 'acme/site#3', state: ['needs:review'], input: { issue: '#3' }, route: { agent: dispatch.agents.review } },
                { key: 'acme/site#4', state: ['needs:nobody'], input: { issue: '#4' } },
                { key: 'acme/site#5', state: ['needs:x'], input: { issue: '#5' }, route: { agent: 'stranger' } },
            ]),
        });
        await ready();
        const launched = (await call('POST', '/v1/run', { key: acme, body: { kind: 'workflow', name: 'cms/issues', input: {} } })).json;
        expect(launched.launched).toEqual([{ key: 'acme/site#3', runId: expect.any(String), agent: 'cms/reviewer' }]);
        expect(launched.skipped).toEqual([{ key: 'acme/site#4', reason: 'no-route' }, { key: 'acme/site#5', reason: 'unknown-agent' }]);
        await until(runs, (list) => list[0]?.status === 'ok');
        expect((await runs())[0]).toMatchObject({ name: 'cms/reviewer', origin: { object: 'acme/site#3' } });
        await runtime.workflows.idle();
    });

    it('a run of R2 says writes: auto or hold; hold needs the background', async () => {
        const { runtime, call, acme, ready, runs } = await start({ harness: async ({ call: use }) => { await use('cms__publish', { pages: 1 }); return '{"pages":1}'; } });
        await ready();
        const request = { kind: 'agent', name: 'cms/writer', command: 'work', input: { issue: '#1' } };
        expect((await call('POST', '/v1/run', { key: acme, body: { ...request, options: { writes: 'hold' } } })).json).toEqual({ error: 'hold-needs-wait' });
        expect((await call('POST', '/v1/run', { key: acme, body: { ...request, options: { writes: 'maybe' } } })).status).toBe(400);
        const auto = (await call('POST', '/v1/run?wait=10', { key: acme, body: { ...request, options: { writes: 'auto' } } })).json;
        expect(auto).toMatchObject({ status: 'ok', writes: [{ status: 'done', approvedBy: 'auto' }] });
        const held = (await call('POST', '/v1/run?wait=10', { key: acme, body: request })).json;
        expect(held).toMatchObject({ status: 'needs-approval', writes: [{ status: 'pending' }] });
        const sync = (await call('POST', '/v1/run', { key: acme, body: { ...request, options: { writes: 'auto' } } })).json;
        expect(sync).toMatchObject({ status: 'ok', writes: [{ approvedBy: 'auto' }] });
        expect((await runs()).every((run) => !run.origin)).toBe(true);
        expect((await call('POST', '/v1/run', { key: acme, body: { kind: 'workflow', name: 'cms/issues', command: 'github', input: {} } })).json.error).toBe('no-trigger');
        await runtime.workflows.idle();
    });

    it('a restart ends the step of a run interrupted through apply (its state onError)', async () => {
        const calls: Array<{ hook: string; input: any }> = [];
        const first = await start({ hook: github(calls), harness: () => new Promise<string>(() => undefined) });
        await first.ready();
        await first.call('POST', '/v1/run', { key: first.acme, body: { kind: 'workflow', name: 'cms/issues', input: {} } });
        await until(first.runs, (list) => list[0]?.status === 'running');
        // A runner after this one, on the same volume.
        const config = (first.runtime as any).deps.config;
        const again = new Runtime({ ...(first.runtime as any).deps, config, workflowClock: false, tools: { run: async (spec: ToolSpec) => ({ code: 0, stdout: JSON.stringify(await github(calls)(spec.env.RUNNER_HOOK!, JSON.parse(spec.stdin.toString('utf8')))), timedOut: false }) } });
        runtimes.push(again);
        await again.workflows.idle();
        const apply = calls.filter((item) => item.hook === 'apply');
        expect(apply).toHaveLength(1);
        expect(apply[0]!.input).toMatchObject({ run: { status: 'error', error: 'interrupted' }, onError: 'status:blocked' });
        expect(JSON.parse(readFileSync(join(config.dataDir, 'tenants', 'acme', 'data', 'cms', 'issues', 'claims.json'), 'utf8'))).toEqual({});
    });
});

// 2.10 (runner #7, phase R4): the container of the agent prepared by its workflow, groups, failures in a row, the time
// of a run, the model of an object.
const GH_TOKEN = `ghs_${'a1'.repeat(18)}`;
const hooksWithPrepare = { verify: ['node', 'hooks/verify.mjs'], select: ['node', 'hooks/select.mjs'], apply: ['node', 'hooks/apply.mjs'], prepare: ['node', 'hooks/prepare.mjs'] };
const withPrepare = (calls: Array<{ hook: string; input: any }>, prepare: (input: any) => unknown, objects?: (input: any) => unknown[]): Hook => {
    const base = github(calls, objects);
    return (hook, input) => {
        if (hook !== 'prepare') return base(hook, input);
        calls.push({ hook, input });
        return prepare(input);
    };
};
const repository = () => ({ repository: { url: 'https://github.com/acme/shop.git', ref: 'playbook', tokenEnv: 'GITHUB_TOKEN' }, env: { GITHUB_TOKEN: GH_TOKEN, GITHUB_REPOSITORY: 'acme/shop' }, secret: ['GITHUB_TOKEN'] });
/** Every file the runner wrote on its volume, as text. */
const filesOf = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? filesOf(join(dir, entry.name)) : [readFileSync(join(dir, entry.name), 'utf8')]));
const applies = (calls: Array<{ hook: string; input: any }>) => calls.filter((item) => item.hook === 'apply');

describe('workflows (2.10)', () => {
    it('AC1 and AC2: prepare gives the container a repository and variables, its secret never said; without it, the harness of 2.9', async () => {
        const calls: Array<{ hook: string; input: any }> = [];
        const systems: string[] = [];
        const { runtime, call, acme, ready, runs, execs, dataDir, lines, base } = await start({
            hook: withPrepare(calls, repository),
            harness: async ({ env, system }) => {
                systems.push(system);
                return `{"pages":1,"status":"pushed with ${env.GITHUB_TOKEN ?? 'none'}"}`;
            },
        });
        await ready(workflow({ hooks: hooksWithPrepare }));
        const launched = (await call('POST', '/v1/run', { key: acme, body: { kind: 'workflow', name: 'cms/issues', input: {} } })).json;
        expect(launched.launched).toHaveLength(1);
        const [run] = await until(runs, (list) => list[0]?.status === 'ok');
        await until(() => applies(calls).length, (count) => count === 1);
        await runtime.workflows.idle();
        expect(calls.find((item) => item.hook === 'prepare')!.input).toMatchObject({ hook: 'prepare', trigger: 'manual', object: { key: 'acme/site#12' }, agent: 'cms/writer', command: 'work', step: 1 });
        // The repository cloned at its branch, the token in a variable; the variables in the environment of the harness.
        const clone = execs.find((item) => item.script.includes('git clone'))!;
        expect(clone.env).toMatchObject({ RUNNER_REPO_URL: 'https://github.com/acme/shop.git', RUNNER_REPO_REF: 'playbook', GITHUB_TOKEN: GH_TOKEN });
        expect(clone.script).not.toContain(GH_TOKEN);
        const message = execs.find((item) => !item.script.includes('git clone'))!;
        expect(message.env).toMatchObject({ GITHUB_TOKEN: GH_TOKEN, GITHUB_REPOSITORY: 'acme/shop' });
        expect(message.script).toContain('--allowedTools mcp__tools Bash Edit Write NotebookEdit');
        expect(message.script).not.toContain('--disallowedTools');
        expect(systems[0]).toContain('repository cloned in your working folder');
        expect(systems[0]).not.toContain('no other way');
        // What the agent printed of its secret arrives masked: its result, its events, apply; nothing kept or logged.
        expect(run.result.output).toEqual({ pages: 1, status: 'pushed with ***' });
        const events = await (await fetch(`${base}/v1/runs/${run.runId}/events`, { headers: { authorization: `Bearer ${acme}` } })).text();
        expect(events).toContain('pushed with ***');
        expect(events).not.toContain(GH_TOKEN);
        expect(applies(calls)[0]!.input.run.output.status).toBe('pushed with ***');
        expect(JSON.stringify(lines)).not.toContain(GH_TOKEN);
        expect(filesOf(dataDir).some((text) => text.includes(GH_TOKEN))).toBe(false);
        // AC2: a run the app asks: no clone, no variables, the rules of 2.9.
        const before = execs.length;
        const asked = (await call('POST', '/v1/run?wait=10', { key: acme, body: { kind: 'agent', name: 'cms/reviewer', input: { issue: '#1' }, options: { writes: 'auto' } } })).json;
        expect(asked).toMatchObject({ status: 'ok', output: { status: 'pushed with none' } });
        const plain = execs.slice(before);
        expect(plain.some((item) => item.script.includes('git clone'))).toBe(false);
        expect(plain[0]!.script).toContain('--disallowedTools Bash');
        expect(plain[0]!.env.GITHUB_TOKEN).toBeUndefined();
        expect(systems[1]).toContain('no other way to reach anything outside');
    });

    it('AC1: a clone that fails ends the run as an error, and the object goes to onError', async () => {
        const calls: Array<{ hook: string; input: any }> = [];
        const { runtime, call, acme, ready, runs } = await start({ hook: withPrepare(calls, repository), clone: () => 128 });
        await ready(workflow({ hooks: hooksWithPrepare }));
        await call('POST', '/v1/run', { key: acme, body: { kind: 'workflow', name: 'cms/issues', input: {} } });
        const [run] = await until(runs, (list) => list[0]?.status === 'error');
        expect(run.result.error).toBe('clone-failed');
        await until(() => applies(calls).length, (count) => count === 1);
        await runtime.workflows.idle();
        expect(applies(calls)[0]!.input).toMatchObject({ run: { status: 'error', error: 'clone-failed' }, onError: 'status:blocked' });
    });

    it('AC3: a prepare that fails launches no run, and apply gets onError', async () => {
        const calls: Array<{ hook: string; input: any }> = [];
        const { runtime, call, acme, ready, runs, dataDir } = await start({ hook: withPrepare(calls, () => ({ repository: { url: 'ssh://git@github.com/acme/shop.git' } })) });
        await ready(workflow({ hooks: hooksWithPrepare }));
        const launched = (await call('POST', '/v1/run', { key: acme, body: { kind: 'workflow', name: 'cms/issues', input: {} } })).json;
        expect(launched).toEqual({ launched: [], skipped: [{ key: 'acme/site#12', reason: 'prepare-failed' }] });
        await runtime.workflows.idle();
        expect(await runs()).toEqual([]);
        expect(applies(calls)[0]!.input).toMatchObject({ object: { key: 'acme/site#12' }, run: { status: 'error', error: 'prepare-failed' }, onError: 'status:blocked', failures: 1 });
        expect(JSON.parse(readFileSync(join(dataDir, 'tenants', 'acme', 'data', 'cms', 'issues', 'claims.json'), 'utf8'))).toEqual({});
    });

    it('AC4: with maxPerGroup 1 the second object of a group waits, and starts once the first is released; other groups start together', async () => {
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        let selects = 0;
        const item = (key: string, group: string) => ({ key, group, state: ['needs:writer'], input: { issue: key } });
        const calls: Array<{ hook: string; input: any }> = [];
        const { runtime, call, acme, ready, runs } = await start({
            hook: github(calls, () => (++selects === 1 ? [item('acme/site#1', 'acme/site'), item('acme/site#2', 'acme/site'), item('acme/other#1', 'acme/other')] : [item('acme/site#2', 'acme/site')])),
            harness: async () => { await gate; return '{"pages":1}'; },
        });
        await ready(workflow({ rules: { onError: 'status:blocked', maxPerGroup: 1 } }));
        const first = (await call('POST', '/v1/run', { key: acme, body: { kind: 'workflow', name: 'cms/issues', input: {} } })).json;
        expect(first.launched.map((entry: any) => entry.key)).toEqual(['acme/site#1', 'acme/other#1']);
        expect(first.skipped).toEqual([{ key: 'acme/site#2', reason: 'group' }]);
        release();
        await until(runs, (list) => list.length === 2 && list.every((run) => run.status === 'ok'));
        await until(() => applies(calls).length, (count) => count === 2);
        await runtime.workflows.idle();
        const second = (await call('POST', '/v1/run', { key: acme, body: { kind: 'workflow', name: 'cms/issues', input: {} } })).json;
        expect(second).toEqual({ launched: [{ key: 'acme/site#2', runId: expect.any(String), agent: 'cms/writer', command: 'work' }], skipped: [] });
        await until(runs, (list) => list.length === 3 && list.every((run) => run.status === 'ok'));
        await runtime.workflows.idle();
    });

    it('AC5: with failuresToError 3 two failures release the object without apply, the third applies onError, a success in between starts again', async () => {
        const outcomes = ['bad', 'bad', 'ok', 'bad', 'bad', 'bad'];
        let turn = 0;
        const calls: Array<{ hook: string; input: any }> = [];
        const { runtime, call, acme, ready, runs, dataDir } = await start({ hook: github(calls), harness: async () => (outcomes[turn++] === 'ok' ? '{"pages":1}' : 'no JSON here') });
        await ready(workflow({ rules: { onError: 'status:blocked', failuresToError: 3 } }));
        const failures = () => JSON.parse(readFileSync(join(dataDir, 'tenants', 'acme', 'data', 'cms', 'issues', 'failures.json'), 'utf8'));
        const once = async (count: number) => {
            const launched = (await call('POST', '/v1/run', { key: acme, body: { kind: 'workflow', name: 'cms/issues', input: {} } })).json;
            expect(launched.launched).toHaveLength(1);
            await until(runs, (list) => list.length === count && list.every((run) => run.status === 'ok' || run.status === 'error'));
            await until(() => applies(calls).length + (failures()['acme/site#12'] ?? 0), () => true, 50);
            await runtime.workflows.idle();
        };
        await once(1);
        await once(2);
        expect(applies(calls)).toHaveLength(0);
        expect(failures()).toEqual({ 'acme/site#12': 2 });
        await once(3);
        expect(applies(calls).map((item) => item.input.run.status)).toEqual(['ok']);
        expect(failures()).toEqual({});
        await once(4);
        await once(5);
        expect(applies(calls)).toHaveLength(1);
        await once(6);
        expect(applies(calls)).toHaveLength(2);
        expect(applies(calls)[1]!.input).toMatchObject({ run: { status: 'error', error: 'invalid-output' }, onError: 'status:blocked', failures: 3 });
        expect(failures()).toEqual({});
    });

    it('AC6: a run past rules.runMinutes is stopped and counts as failed', async () => {
        const calls: Array<{ hook: string; input: any }> = [];
        const { runtime, call, acme, ready, runs } = await start({ hook: github(calls), minuteMs: 100, harness: async ({ stopped }) => { await stopped; return ''; } });
        await ready(workflow({ rules: { onError: 'status:blocked', runMinutes: 1 } }));
        await call('POST', '/v1/run', { key: acme, body: { kind: 'workflow', name: 'cms/issues', input: {} } });
        const [run] = await until(runs, (list) => list[0]?.status === 'error');
        expect(run.result).toMatchObject({ status: 'error', error: 'run-timeout' });
        await until(() => applies(calls).length, (count) => count === 1);
        await runtime.workflows.idle();
        expect(applies(calls)[0]!.input).toMatchObject({ run: { status: 'error', error: 'run-timeout' }, onError: 'status:blocked' });
    });

    it('2.15: the tenant sets runMinutes and failuresToError of its own: a run past its minutes stopped, applied onError at its count', async () => {
        const calls: Array<{ hook: string; input: any }> = [];
        const { runtime, call, acme, ready, runs } = await start({ hook: github(calls), minuteMs: 100, harness: async ({ stopped }) => { await stopped; return ''; } });
        await ready(workflow({ rules: { onError: 'status:blocked', claimMinutes: 30 } }));
        const path = '/v1/tenant/workflows/cms/issues/rules';
        expect((await call('GET', path, { key: acme })).json.rules).toEqual({
            runMinutes: null, failuresToError: 1, maxPerGroup: null,
            source: { runMinutes: 'manifest', failuresToError: 'manifest', maxPerGroup: 'manifest' },
            manifest: { runMinutes: null, failuresToError: 1, maxPerGroup: null }, claimMinutes: 30,
        });
        // Wrong: refused whole, with the reasons; runMinutes never past a claim.
        const wrong = await call('PUT', path, { key: acme, body: { runMinutes: 31, failuresToError: 0, maxPerGroup: 1.5, claimMinutes: 5 } });
        expect(wrong.status).toBe(400);
        expect(wrong.json.problems).toHaveLength(4);
        const set = await call('PUT', path, { key: acme, body: { runMinutes: 1, failuresToError: 2 } });
        expect(set.json.rules).toMatchObject({ runMinutes: 1, failuresToError: 2, source: { runMinutes: 'tenant', failuresToError: 'tenant', maxPerGroup: 'manifest' } });
        expect((await call('GET', '/v1/tenant/workflows/cms/issues', { key: acme })).json.rules).toMatchObject({ runMinutes: 1, failuresToError: 2 });
        const once = async (count: number) => {
            await call('POST', '/v1/run', { key: acme, body: { kind: 'workflow', name: 'cms/issues', input: {} } });
            const list = await until(runs, (all) => all.length === count && all.every((run) => run.status === 'error'));
            expect(list[count - 1]!.result).toMatchObject({ status: 'error', error: 'run-timeout' });
            await wait(100);
            await runtime.workflows.idle();
        };
        // The first stopped at its minute: under its count, released without apply.
        await once(1);
        expect(applies(calls)).toHaveLength(0);
        // The second: apply with onError.
        await once(2);
        await until(() => applies(calls).length, (count) => count === 1);
        expect(applies(calls)[0]!.input).toMatchObject({ run: { status: 'error', error: 'run-timeout' }, onError: 'status:blocked', failures: 2 });
        // null: the manifest's again.
        const back = await call('PUT', path, { key: acme, body: { runMinutes: null, failuresToError: null } });
        expect(back.json.rules).toMatchObject({ runMinutes: null, failuresToError: 1, source: { runMinutes: 'manifest', failuresToError: 'manifest' } });
    });

    it('2.15: maxPerGroup of the tenant where the manifest has none', async () => {
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const item = (key: string) => ({ key, group: 'acme/site', state: ['needs:writer'], input: { issue: key } });
        const calls: Array<{ hook: string; input: any }> = [];
        const { runtime, call, acme, ready, runs } = await start({ hook: github(calls, () => [item('acme/site#1'), item('acme/site#2')]), harness: async () => { await gate; return '{"pages":1}'; } });
        await ready(workflow({ rules: { onError: 'status:blocked' } }));
        await call('PUT', '/v1/tenant/workflows/cms/issues/rules', { key: acme, body: { maxPerGroup: 1 } });
        const first = (await call('POST', '/v1/run', { key: acme, body: { kind: 'workflow', name: 'cms/issues', input: {} } })).json;
        expect(first.launched.map((entry: any) => entry.key)).toEqual(['acme/site#1']);
        expect(first.skipped).toEqual([{ key: 'acme/site#2', reason: 'group' }]);
        release();
        await until(runs, (list) => list.length === 1 && list[0]!.status === 'ok');
        await until(() => applies(calls).length, (count) => count === 1);
        await runtime.workflows.idle();
    });

    it('AC7: the model and effort select gives an object reach its run', async () => {
        const calls: Array<{ hook: string; input: any }> = [];
        const { runtime, call, acme, ready, runs, execs } = await start({
            hook: github(calls, () => [{ key: 'acme/site#9', state: ['needs:writer'], input: { issue: '#9' }, options: { model: 'claude-opus-4-1', effort: 'high' } }]),
        });
        await ready();
        await call('POST', '/v1/run', { key: acme, body: { kind: 'workflow', name: 'cms/issues', input: {} } });
        await until(runs, (list) => list[0]?.status === 'ok');
        await runtime.workflows.idle();
        expect(execs[0]!.env).toMatchObject({ RUNNER_MODEL: 'claude-opus-4-1', RUNNER_EFFORT: 'high' });
    });
});

// 2.11 (runner #8, phase R5): the models of a run in order, the credit in the workflows.
describe('workflows (2.11)', () => {
    const resets = Math.floor(Date.now() / 1000) + 3 * 3600;
    /** Claude Code refused by the limit of its subscription, until `resets`. */
    const outOfCredit = { raw: `${[
        JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: resets, rateLimitType: 'seven_day' } }),
        JSON.stringify({ type: 'result', is_error: true, result: 'Weekly limit reached', usage: { input_tokens: 3, output_tokens: 0 } }),
    ].join('\n')}\n`, code: 1 };
    const withModels = (calls: Array<{ hook: string; input: any }>, options: unknown) => github(calls, () => [{ key: 'acme/site#12', state: ['needs:writer'], input: { issue: '#12' }, options }]);
    const applies = (calls: Array<{ hook: string; input: any }>) => calls.filter((item) => item.hook === 'apply');

    it('AC1 and AC3: the first model on a provider connected with credit, its effort; none connected: no-provider; a list that is not one: invalid', async () => {
        const calls: Array<{ hook: string; input: any }> = [];
        let options: unknown = { models: [{ provider: 'openai', model: 'gpt-5' }, { provider: 'claude-code', model: 'opus', effort: 'high' }, { provider: 'claude-code', model: 'haiku' }] };
        const { runtime, call, acme, ready, runs, execs } = await start({ hook: (hook, input) => withModels(calls, options)(hook, input) });
        await ready();
        const run = async () => (await call('POST', '/v1/run', { key: acme, body: { kind: 'workflow', name: 'cms/issues', input: {} } })).json;
        expect((await run()).launched).toHaveLength(1);
        const [done] = await until(runs, (list) => list[0]?.status === 'ok');
        await runtime.workflows.idle();
        expect(done.result.model).toBe('opus');
        const message = execs.find((item) => !item.script.includes('git clone'))!;
        expect(message.env).toMatchObject({ RUNNER_MODEL: 'claude-opus-5-6', RUNNER_EFFORT: 'high' });

        options = { models: [{ provider: 'openai', model: 'gpt-5' }] };
        expect((await run()).launched).toHaveLength(1);
        await until(() => applies(calls).length, (count) => count === 2);
        await runtime.workflows.idle();
        expect(applies(calls)[1]!.input.run).toMatchObject({ status: 'error', error: 'no-provider' });

        for (const wrong of [{ models: [] }, { models: [{ provider: 'claude-code' }] }, { models: [{ provider: 'claude-code', model: 'opus', effort: 'huge' }] }]) {
            options = wrong;
            expect(await run()).toEqual({ launched: [], skipped: [{ key: 'acme/site#12', reason: 'invalid' }] });
        }
        // The request of a run takes them too, and refuses a list that is not one.
        expect((await call('POST', '/v1/run?wait=10', { key: acme, body: { kind: 'agent', name: 'cms/reviewer', input: { issue: '#1' }, options: { models: [{ provider: 'claude-code', model: 'haiku' }] } } })).json).toMatchObject({ status: 'ok', model: 'haiku' });
        expect((await call('POST', '/v1/run?wait=10', { key: acme, body: { kind: 'agent', name: 'cms/reviewer', input: { issue: '#1' }, options: { models: 'opus' } } })).status).toBe(400);
    });

    it('AC2, AC4 and AC5: out of credit is no failure; the object again at once on the next model with credit', async () => {
        const calls: Array<{ hook: string; input: any }> = [];
        const { runtime, call, acme, ready, runs, execs } = await start({
            hook: withModels(calls, { models: [{ provider: 'claude-code', model: 'sonnet' }, { provider: 'opencode-go', model: 'kimi-k3' }] }),
            harness: async ({ env }) => (env.RUNNER_MODEL === 'claude-sonnet-5-6' ? outOfCredit : { raw: '{"pages":2}\n' }),
        });
        await call('POST', '/v1/accounts/opencode-go', { key: acme, body: { key: 'ocg-key-12345678' } });
        await ready(workflow({ rules: { onError: 'status:blocked', failuresToError: 2 } }));
        await call('POST', '/v1/run', { key: acme, body: { kind: 'workflow', name: 'cms/issues', input: {} } });
        await until(() => applies(calls).length, (count) => count === 2);
        await runtime.workflows.idle();
        const [first, second] = applies(calls);
        // AC2 and AC4: the run out of credit says until when; apply gets it without onError, not counted.
        expect(first!.input.run).toMatchObject({ status: 'no-credit', until: new Date(resets * 1000).toISOString() });
        expect(first!.input.onError).toBeUndefined();
        expect(first!.input.failures).toBeUndefined();
        // AC5: select again at once for the object, then the next model.
        const selects = calls.filter((item) => item.hook === 'select');
        expect(selects[1]!.input.event).toMatchObject({ type: 'credit', object: 'acme/site#12', agent: 'writer' });
        expect(selects[1]!.input.step).toBe(2);
        expect(second!.input.run).toMatchObject({ status: 'ok', output: { pages: 2 } });
        expect(execs.filter((item) => !item.script.includes('git clone')).map((item) => item.env.RUNNER_MODEL)).toEqual(['claude-sonnet-5-6', 'opencode-go/kimi-k3']);
        expect((await runs()).map((run) => run.status).sort()).toEqual(['no-credit', 'ok']);
    });

    it('AC5: no other model with credit, the object waits for the next event', async () => {
        const calls: Array<{ hook: string; input: any }> = [];
        const { runtime, call, acme, ready } = await start({ hook: withModels(calls, { models: [{ provider: 'claude-code', model: 'sonnet' }] }), harness: async () => outOfCredit });
        await ready();
        await call('POST', '/v1/run', { key: acme, body: { kind: 'workflow', name: 'cms/issues', input: {} } });
        await until(() => applies(calls).length, (count) => count === 1);
        await runtime.workflows.idle();
        await wait(100);
        expect(calls.filter((item) => item.hook === 'select')).toHaveLength(1);
        expect(applies(calls)[0]!.input.run.status).toBe('no-credit');
        expect(applies(calls)[0]!.input.onError).toBeUndefined();
    });
});

// 2.16 (runner #11): the model of a run resolved when it starts, as the tenant chose it for the project and the agent.
describe('workflows (2.16)', () => {
    const applies = (calls: Array<{ hook: string; input: any }>) => calls.filter((item) => item.hook === 'apply');

    it('the choice of the project first, then the models of the object, then the default of the tenant; nothing: no-default', async () => {
        const calls: Array<{ hook: string; input: any }> = [];
        let object: Record<string, unknown> = { key: 'acme/site#20', state: ['needs:writer'], input: { issue: '#20' }, choice: { project: 'acme/site', agent: 'analyst' }, options: { models: [{ provider: 'claude-code', model: 'sonnet' }] } };
        const { runtime, call, acme, ready, execs } = await start({ hook: (hook, input) => github(calls, () => [object])(hook, input) });
        await ready();
        const models = () => execs.filter((item) => !item.script.includes('git clone')).map((item) => [item.env.RUNNER_MODEL, item.env.RUNNER_EFFORT]);
        const run = async (count: number) => {
            expect((await call('POST', '/v1/run', { key: acme, body: { kind: 'workflow', name: 'cms/issues', input: {} } })).json.launched).toHaveLength(1);
            await until(() => applies(calls).length, (seen) => seen === count);
            await runtime.workflows.idle();
        };
        // No choice yet: the models of the object (those of the package, as before).
        await run(1);
        expect(models().at(-1)).toEqual(['claude-sonnet-5-6', undefined]);
        // Chosen in Agentico for the project and the agent: the next run takes it, the package unchanged.
        runtime.choices.set('acme', 'acme/site', { analyst: { provider: 'claude-code', model: 'opus', effort: 'high' } });
        await run(2);
        expect(models().at(-1)).toEqual(['claude-opus-5-6', 'high']);
        // Another agent, no models of its own, no default of the tenant: the run does not start, and says so.
        object = { ...object, choice: { project: 'acme/site', agent: 'developer' }, options: undefined };
        await run(3);
        expect(applies(calls)[2]!.input.run).toMatchObject({ status: 'error', error: 'no-default' });
        // The default of the tenant on the runner: its first provider with a model.
        runtime.defaults.set('acme', 'claude-code', { model: 'haiku', effort: 'low' });
        await run(4);
        expect(models().at(-1)).toEqual(['claude-haiku-5-5', 'low']);
        // An object that names no choice keeps the behaviour it had.
        object = { key: 'acme/site#20', state: ['needs:writer'], input: { issue: '#20' } };
        await run(5);
        expect(applies(calls)[4]!.input.run.status).toBe('ok');
    });
});

// 2.17 (runner #12): the project and the agent of the choice in the origin of the run, for the app's log of the runs.
describe('workflows (2.17)', () => {
    it('a run whose object names a choice carries it in its origin, read and heard; one without keeps the origin it had', async () => {
        const heard: any[] = [];
        const fake = (async (_url: string, init: RequestInit) => { heard.push(JSON.parse(String(init.body))); return new Response('ok'); }) as unknown as typeof fetch;
        const calls: Array<{ hook: string; input: any }> = [];
        let object: Record<string, unknown> = { key: 'acme/site#30', state: ['needs:writer'], input: { issue: '#30' }, choice: { project: 'acme/site', agent: 'developer' }, options: { models: [{ provider: 'claude-code', model: 'sonnet' }] } };
        const { runtime, call, cms, acme, ready, runs } = await start({ hook: (hook, input) => github(calls, () => [object])(hook, input), fetch: fake });
        await call('PUT', '/v1/platform/notify', { key: cms, body: { url: 'https://cms.example.com/runner' } });
        await ready();
        await call('POST', '/v1/run', { key: acme, body: { kind: 'workflow', name: 'cms/issues', input: {} } });
        const [first] = await until(runs, (list) => list[0]?.status === 'ok');
        expect(first.origin).toEqual({ workflow: 'cms/issues', trigger: 'manual', object: 'acme/site#30', step: 1, choice: { project: 'acme/site', agent: 'developer' } });
        expect((await call('GET', `/v1/runs/${first.runId}`, { key: acme })).json.origin.choice).toEqual({ project: 'acme/site', agent: 'developer' });
        await until(() => heard, (list) => list.some((item) => item.runId === first.runId && item.event === 'finished'));
        for (const item of heard.filter((entry) => entry.runId === first.runId)) expect(item.origin.choice).toEqual({ project: 'acme/site', agent: 'developer' });
        await runtime.workflows.idle();
        // An object that names no choice: the origin of before, without it.
        object = { key: 'acme/site#31', state: ['needs:writer'], input: { issue: '#31' } };
        await call('POST', '/v1/run', { key: acme, body: { kind: 'workflow', name: 'cms/issues', input: {} } });
        const list = await until(runs, (all) => all.some((run) => run.origin?.object === 'acme/site#31' && run.status === 'ok'));
        expect(list.find((run) => run.origin?.object === 'acme/site#31')!.origin).not.toHaveProperty('choice');
        await runtime.workflows.idle();
    });
});
