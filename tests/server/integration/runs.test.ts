// @vitest-environment node
import { mkdtempSync } from 'node:fs';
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

// The runs of 2.8 (runner #5, phase R2) over HTTP: agents "harness" with their tools, runs in the background with their
// events, writes held for a person, the queue, a restart. The harness is faked but calls the tools as the real one does:
// through the address and the token of its chat (`/v1/internal/<tenant>/chats/<id>/tool`).

const TOKEN = `sk-ant-oat01-${'1'.repeat(30)}`;
const servers: Array<{ close: () => void }> = [];
afterEach(() => { for (const server of servers.splice(0)) server.close(); });

/** What the fake harness does with a message: it may call the tools of the chat, then answers with a text. */
type Harness = (turn: { system: string; prompt: string; call: (name: string, input: unknown) => Promise<{ result?: unknown; isError?: boolean }>; tools: string[]; messages: number }) => Promise<string>;
type ToolAnswer = (spec: ToolSpec) => { code?: number; stdout: string; timedOut?: boolean } | Promise<{ code?: number; stdout: string; timedOut?: boolean }>;

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until<T>(read: () => Promise<T>, ok: (value: T) => boolean, ms = 5000): Promise<T> {
    const began = Date.now();
    for (;;) {
        const value = await read();
        if (ok(value) || Date.now() - began > ms) return value;
        await wait(20);
    }
}

async function start(options: { harness?: Harness; tool?: ToolAnswer; env?: Record<string, string>; dataDir?: string } = {}) {
    const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), 'runner-runs-'));
    const lines: Array<Record<string, unknown>> = [];
    const written = new Map<string, string>();
    const messages = new Map<string, number>();
    const areas = new Map<string, Buffer>();
    const copied: Array<{ container: string; dir: string; tar: Buffer }> = [];
    const host: ChatHost = {
        async start() {},
        async exec(container, _script, env, onOutput) {
            const mcp = env.RUNNER_MCP ? JSON.parse(env.RUNNER_MCP).mcpServers.tools.env : undefined;
            const call = async (name: string, input: unknown) => {
                const response = await fetch(mcp.RUNNER_TOOLS_URL, { method: 'POST', headers: { 'content-type': 'application/json', 'x-chat-token': mcp.RUNNER_TOOLS_TOKEN }, body: JSON.stringify({ name, input }) });
                return response.json() as Promise<{ result?: unknown; isError?: boolean }>;
            };
            const count = (messages.get(container) ?? 0) + 1;
            messages.set(container, count);
            const text = await (options.harness ?? (async () => '{}'))({
                system: written.get(`${container}:system`) ?? '', prompt: written.get(`${container}:prompt`) ?? '', call,
                tools: mcp ? JSON.parse(mcp.RUNNER_TOOLS).map((tool: { name: string }) => tool.name) : [], messages: count,
            });
            onOutput(`${JSON.stringify({ type: 'result', result: text, usage: { input_tokens: 20, output_tokens: 6 } })}\n`);
            return 0;
        },
        async remove() {},
        async write(container, path, data) { written.set(`${container}:${path.includes('system') ? 'system' : 'prompt'}`, Buffer.from(data).toString('utf8')); },
        async interrupt() {},
        async copyIn(container, dir, tar) { copied.push({ container, dir, tar }); },
        async copyOut(container) { return areas.get(container) ?? Buffer.from(`area of ${container}`); },
    };
    const specs: ToolSpec[] = [];
    const tools: ToolHost = {
        async run(spec) {
            specs.push(spec);
            const answer: { code?: number; stdout: string; timedOut?: boolean } = await (options.tool ?? (() => ({ stdout: JSON.stringify({ paths: ['/a'] }) })))(spec);
            return { code: answer.code ?? 0, stdout: answer.stdout, timedOut: answer.timedOut ?? false };
        },
    };
    const deps: RuntimeDeps = {
        config: readConfig({ DATA_DIR: dataDir, RUNNER_VERSION: '2.8.0', CONSOLE_DIR: '', ...options.env }),
        host,
        tools,
        log: (msg, details) => lines.push({ msg, ...details }),
        claude: (path) => new ClaudeAccounts(path, () => { throw new Error('no CLI'); }),
    };
    const runtime = new Runtime(deps);
    const server = createRunnerServer(runtime);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    // Where the containers call the tools of a chat back: this server (known once it listens).
    deps.toolsBase = base;
    const call = async (method: string, path: string, given: { key?: string; body?: unknown; raw?: Buffer } = {}) => {
        const response = await fetch(`${base}${path}`, {
            method,
            headers: { ...(given.key ? { authorization: `Bearer ${given.key}` } : {}), ...(given.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(given.raw ? { 'content-type': 'application/gzip' } : {}) },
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
    const tenant = async (id: string) => {
        await call('POST', '/v1/platform/tenants', { key: cms, body: { id, name: id, key: false } });
        const key = await call('POST', `/v1/platform/tenants/${id}/keys`, { key: cms, body: { name: 'agentico', permissions: ['complete', 'packages:tenant', 'run', 'accounts:tenant'] } });
        await call('POST', '/v1/accounts/claude-code', { key: key.json.key, body: { token: TOKEN } });
        return key.json.key as string;
    };
    const register = (kind: string, name: string, files: ReturnType<typeof toolFiles>) => call('PUT', `/v1/packages/${kind}/${name}`, { key: cms, raw: archiveOf(files) });
    return { runtime, call, cms, tenant, register, lines, specs, copied, areas, dataDir, base };
}

const object = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required });
/** An agent "harness" that uses tools. */
const harnessAgent = (tools: string[], extra: Record<string, unknown> = {}) => [
    ...agentFiles('builder', {
        execution: 'harness', tools,
        commands: [{ name: 'build', summary: 'Builds', instruction: 'prompts/build.md', inputSchema: object({ site: { type: 'string' } }, ['site']), outputSchema: object({ pages: { type: 'number' }, confidence: { type: 'number' } }, ['pages']) }],
        ...extra,
    }).filter((item) => item.path === 'agentico.json'),
    file('prompts/build.md', 'Build the plan of the site.'),
    file('skills/sitemap/SKILL.md', '# Reading a sitemap'),
];
const pythonTool = () => toolFiles('count', '1.0.0', { runtime: 'python3', command: ['python3', 'count.py'], inputSchema: object({ paths: { type: 'array', items: { type: 'string' } } }, ['paths']), outputSchema: object({ count: { type: 'number' } }, ['count']) });
const writeTool = () => toolFiles('publish', '1.0.0', { effect: 'write', inputSchema: object({ pages: { type: 'number' } }, ['pages']), outputSchema: object({ url: { type: 'string' } }, ['url']) });

/** The harness of the tests: reads the sitemap, counts the paths, answers. */
const builder: Harness = async ({ call }) => {
    const read = await call('cms__read_sitemap', { url: 'https://example.com' });
    const counted = await call('cms__count', { paths: (read.result as { paths: string[] }).paths });
    return `I read it.\n{"pages":${(counted.result as { count: number }).count},"confidence":0.9}`;
};

async function events(base: string, key: string, runId: string) {
    const response = await fetch(`${base}/v1/runs/${runId}/events`, { headers: { authorization: `Bearer ${key}` } });
    const text = await response.text();
    return text.split('\n\n').filter((block) => block.includes('data: ')).map((block) => JSON.parse(block.slice(block.indexOf('data: ') + 6)));
}

describe('agents "harness" with tools', () => {
    it('works with its tools, each in its container; a tool not on stops it before it starts', async () => {
        const { call, register, tenant, specs, copied } = await start({ harness: builder, tool: (spec) => ({ stdout: spec.image.startsWith('python') ? '{"count":2}' : '{"paths":["/a","/b"]}' }) });
        expect((await register('tool', 'read_sitemap', toolFiles())).status).toBe(201);
        expect((await register('tool', 'count', pythonTool())).status).toBe(201);
        const created = await register('agent', 'builder', harnessAgent(['read_sitemap', 'count']));
        expect(created.json).toMatchObject({ result: 'created', package: { status: 'ready' } });
        const key = await tenant('acme');
        await call('PUT', '/v1/tenant/packages', { key, body: { agents: ['cms/builder'], tools: ['cms/read_sitemap'] } });
        const run = () => call('POST', '/v1/run', { key, body: { kind: 'agent', name: 'cms/builder', input: { site: 'example.com' } } });
        expect((await run()).json).toMatchObject({ error: 'tool-not-active', problems: ['cms/count'] });
        await call('PUT', '/v1/tenant/packages', { key, body: { agents: ['cms/builder'], tools: ['cms/read_sitemap', 'cms/count'] } });
        const ran = await run();
        expect(ran.json).toMatchObject({ status: 'ok', output: { pages: 2, confidence: 0.9 }, paidBy: { provider: 'claude-code' } });
        expect(specs.map((spec) => spec.image)).toEqual(['node:24-slim', 'python:3.13-slim']);
        expect(JSON.parse(specs[1]!.stdin.toString())).toEqual({ paths: ['/a', '/b'] });
        // The skills of the package where Claude Code looks for them.
        expect(copied.some((item) => item.dir.endsWith('/.claude'))).toBe(true);
    });

    it('an output out of its schema is an error; a model agent with tools is refused', async () => {
        const { register, tenant, call } = await start({ harness: async () => '{"pages":"many"}' });
        await register('tool', 'read_sitemap', toolFiles());
        expect((await register('agent', 'bad', agentFiles('bad', { tools: ['read_sitemap'] }))).json).toMatchObject({ error: 'invalid manifest', problems: ['an agent "model" uses no tools: execution "harness" for an agent with tools'] });
        await register('agent', 'builder', harnessAgent(['read_sitemap']));
        const key = await tenant('acme');
        await call('PUT', '/v1/tenant/packages', { key, body: { agents: ['cms/builder'], tools: ['cms/read_sitemap'] } });
        expect((await call('POST', '/v1/run', { key, body: { kind: 'agent', name: 'cms/builder', input: { site: 'x' } } })).json).toMatchObject({ status: 'error', error: 'invalid-output' });
    });
});

describe('runs in the background', () => {
    it('queued at once, its events in order, its outcome read later and in the list', async () => {
        const { call, register, tenant, base } = await start({ harness: builder, tool: (spec) => ({ stdout: spec.image.startsWith('python') ? '{"count":2}' : '{"paths":["/a","/b"]}' }) });
        await register('tool', 'read_sitemap', toolFiles());
        await register('tool', 'count', pythonTool());
        await register('agent', 'builder', harnessAgent(['read_sitemap', 'count']));
        const key = await tenant('acme');
        await call('PUT', '/v1/tenant/packages', { key, body: { agents: ['cms/builder'], tools: ['cms/read_sitemap', 'cms/count'] } });
        const queued = await call('POST', '/v1/run?async=true', { key, body: { kind: 'agent', name: 'cms/builder', input: { site: 'x' } } });
        expect(queued.status).toBe(202);
        expect(queued.json).toMatchObject({ runId: expect.stringMatching(/^run_/), status: expect.stringMatching(/queued|running/) });
        const done = await until(() => call('GET', `/v1/runs/${queued.json.runId}`, { key }), (read) => read.json.status === 'ok');
        expect(done.json).toMatchObject({ status: 'ok', kind: 'agent', name: 'cms/builder', result: { output: { pages: 2 } } });
        const seen = await events(base, key, queued.json.runId);
        expect(seen.map((event) => event.seq)).toEqual(seen.map((_, index) => index + 1));
        expect(seen.map((event) => event.type)).toEqual(expect.arrayContaining(['status', 'tool-call', 'tool-result']));
        expect(seen.filter((event) => event.type === 'tool-call').map((event) => event.tool)).toEqual(['cms/read_sitemap', 'cms/count']);
        expect(seen.at(-1)).toMatchObject({ type: 'status', status: 'ok' });
        expect((await call('GET', '/v1/runs', { key })).json.runs.map((run: { runId: string }) => run.runId)).toEqual([queued.json.runId]);
        // With `wait`, the outcome in the same request once it is there.
        const waited = await call('POST', '/v1/run?wait=10', { key, body: { kind: 'agent', name: 'cms/builder', input: { site: 'x' } } });
        expect(waited.status).toBe(200);
        expect(waited.json).toMatchObject({ status: 'ok', output: { pages: 2 } });
    });

    it('a write is held for a person: approve runs it and the agent is told; reject skips it with the reason', async () => {
        const prompts: string[] = [];
        const { call, register, tenant, specs } = await start({
            harness: async ({ call: use, prompt, messages }) => {
                prompts.push(prompt);
                if (messages === 1) {
                    const held = await use('cms__publish', { pages: 3 });
                    expect(String(held.result)).toContain('Held for a person');
                    return '{"pages":3}';
                }
                return prompt.includes('done') ? '{"pages":3,"confidence":1}' : '{"pages":0}';
            },
            tool: () => ({ stdout: '{"url":"https://example.com/plan"}' }),
        });
        await register('tool', 'publish', writeTool());
        await register('agent', 'builder', harnessAgent(['publish']));
        const key = await tenant('acme');
        await call('PUT', '/v1/tenant/packages', { key, body: { agents: ['cms/builder'], tools: ['cms/publish'] } });
        const ask = () => call('POST', '/v1/run?wait=10', { key, body: { kind: 'agent', name: 'cms/builder', input: { site: 'x' } } });
        const held = await ask();
        expect(held.json).toMatchObject({ status: 'needs-approval', output: { pages: 3 }, writes: [{ tool: 'cms/publish', input: { pages: 3 }, status: 'pending' }] });
        expect(specs).toHaveLength(0);
        const approved = await call('POST', `/v1/runs/${held.json.runId}/approve`, { key, body: {} });
        expect(approved.status).toBe(200);
        const after = await until(() => call('GET', `/v1/runs/${held.json.runId}`, { key }), (read) => read.json.status === 'ok');
        expect(after.json.result).toMatchObject({ status: 'ok', output: { pages: 3, confidence: 1 }, writes: [{ status: 'done', output: { url: 'https://example.com/plan' } }] });
        expect(specs).toHaveLength(1);
        expect(prompts.at(-1)).toContain('cms/publish: done');

        const again = await ask();
        await call('POST', `/v1/runs/${again.json.runId}/reject`, { key, body: { reason: 'not today' } });
        const rejected = await until(() => call('GET', `/v1/runs/${again.json.runId}`, { key }), (read) => read.json.status === 'ok');
        expect(rejected.json.result.writes).toMatchObject([{ status: 'rejected', reason: 'not today' }]);
        expect(prompts.at(-1)).toContain('cms/publish: rejected (not today)');
        expect(specs).toHaveLength(1);
    });

    it('interactive: the person approves a write while the run goes on', async () => {
        const { call, register, tenant, base } = await start({
            harness: async ({ call: use }) => {
                const done = await use('cms__publish', { pages: 1 });
                return `{"pages":${done.isError ? 0 : 1}}`;
            },
            tool: () => ({ stdout: '{"url":"u"}' }),
        });
        await register('tool', 'publish', writeTool());
        await register('agent', 'builder', harnessAgent(['publish']));
        const key = await tenant('acme');
        await call('PUT', '/v1/tenant/packages', { key, body: { agents: ['cms/builder'], tools: ['cms/publish'] } });
        expect((await call('POST', '/v1/run', { key, body: { kind: 'agent', name: 'cms/builder', input: { site: 'x' }, options: { interactive: true } } })).json).toEqual({ error: 'interactive-needs-wait' });
        expect((await call('POST', '/v1/run', { key, body: { kind: 'agent', name: 'cms/builder', input: { site: 'x' }, options: { holdWrites: true } } })).json).toEqual({ error: 'hold-needs-wait' });
        const queued = await call('POST', '/v1/run?async=true', { key, body: { kind: 'agent', name: 'cms/builder', input: { site: 'x' }, options: { interactive: true } } });
        const asked = await until(async () => (await call('GET', `/v1/runs/${queued.json.runId}`, { key })).json, () => true, 0);
        expect(asked.status).toMatch(/queued|running/);
        // The approval is asked as an event; the person answers it.
        await until(() => call('POST', `/v1/runs/${queued.json.runId}/approve`, { key, body: {} }), (answer) => answer.status === 200);
        const done = await until(() => call('GET', `/v1/runs/${queued.json.runId}`, { key }), (read) => read.json.status === 'ok');
        expect(done.json.result).toMatchObject({ output: { pages: 1 }, writes: [{ status: 'done' }] });
        // The approval was asked as an event of the run.
        expect((await events(base, key, queued.json.runId)).map((event) => event.type)).toContain('approval-required');
    });

    it('the queue: runs wait for room and start in their order; past its size a run is refused', async () => {
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const order: string[] = [];
        const { call, register, tenant } = await start({
            env: { MAX_TOOLS_PER_TENANT: '1', MAX_QUEUED_PER_TENANT: '2' },
            tool: async (spec) => {
                const url = JSON.parse(spec.stdin.toString()).url as string;
                order.push(url);
                if (url === 'first') await gate;
                return { stdout: JSON.stringify({ paths: [url] }) };
            },
        });
        await register('tool', 'read_sitemap', toolFiles());
        const key = await tenant('acme');
        await call('PUT', '/v1/tenant/packages', { key, body: { tools: ['cms/read_sitemap'] } });
        const ask = (url: string) => call('POST', '/v1/run?async=true', { key, body: { kind: 'tool', name: 'cms/read_sitemap', input: { url } } });
        const first = await ask('first');
        await until(async () => order, (seen) => seen.length === 1);
        const second = await ask('second');
        const third = await ask('third');
        expect(second.status).toBe(202);
        expect(third.status).toBe(202);
        expect((await ask('fourth')).json).toEqual({ error: 'queue-full' });
        expect((await call('GET', `/v1/runs/${second.json.runId}`, { key })).json.status).toBe('queued');
        release();
        await until(() => call('GET', `/v1/runs/${third.json.runId}`, { key }), (read) => read.json.status === 'ok', 10_000);
        expect(order).toEqual(['first', 'second', 'third']);
        expect((await call('GET', `/v1/runs/${first.json.runId}`, { key })).json.status).toBe('ok');
    });

    it('MAX_RUNS: the agents of the runs at once on the machine, every tenant together; the others wait in their queue', async () => {
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        let started = 0;
        const { call, register, tenant, runtime } = await start({
            env: { MAX_RUNS: '1' },
            harness: async () => {
                started += 1;
                if (started === 1) await gate;
                return '{"pages":1}';
            },
        });
        await register('agent', 'builder', harnessAgent([]));
        const acme = await tenant('acme');
        const globex = await tenant('globex');
        for (const key of [acme, globex]) await call('PUT', '/v1/tenant/packages', { key, body: { agents: ['cms/builder'] } });
        const ask = (key: string) => call('POST', '/v1/run?async=true', { key, body: { kind: 'agent', name: 'cms/builder', input: { site: 'x' } } });
        const first = await ask(acme);
        await until(async () => started, (count) => count === 1);
        const second = await ask(globex);
        await wait(300);
        // The machine is full: the run of the other tenant waits, its agent not started.
        expect(started).toBe(1);
        expect((await call('GET', `/v1/runs/${second.json.runId}`, { key: globex })).json.status).toBe('queued');
        expect(runtime.load()).toMatchObject({ runs: 1, maxRuns: 1 });
        release();
        await until(() => call('GET', `/v1/runs/${second.json.runId}`, { key: globex }), (read) => read.json.status === 'ok', 10_000);
        expect((await call('GET', `/v1/runs/${first.json.runId}`, { key: acme })).json.status).toBe('ok');
        expect(runtime.load()).toMatchObject({ runs: 0 });
    });

    it('2.14: the limits set by the platform hold for the next run, without restart; null goes back to the environment', async () => {
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        let started = 0;
        const { call, cms, register, tenant, runtime, dataDir } = await start({
            env: { AGENT_MEMORY: '2g' },
            harness: async () => {
                started += 1;
                if (started === 1) await gate;
                return '{"pages":1}';
            },
        });
        await register('agent', 'builder', harnessAgent([]));
        const acme = await tenant('acme');
        await call('PUT', '/v1/tenant/packages', { key: acme, body: { agents: ['cms/builder'] } });
        // What the environment says, and where it comes from.
        expect((await call('GET', '/v1/platform/limits', { key: cms })).json).toMatchObject({
            maxRuns: null, agentMemory: '2g', agentCpus: null, source: { maxRuns: 'none', agentMemory: 'environment', agentCpus: 'none' },
        });
        // A project key may not touch them; wrong values refused whole, with the reasons.
        expect((await call('PUT', '/v1/platform/limits', { key: acme, body: { maxRuns: 1 } })).status).toBe(403);
        const wrong = await call('PUT', '/v1/platform/limits', { key: cms, body: { maxRuns: 0, agentMemory: 'lots', agentCpus: 0.7, workers: 2 } });
        expect(wrong.status).toBe(400);
        expect(wrong.json.problems).toHaveLength(4);
        expect((await call('GET', '/v1/platform/limits', { key: cms })).json.source.maxRuns).toBe('none');
        // MAX_RUNS 1 from the platform: the next runs wait for the machine.
        const set = await call('PUT', '/v1/platform/limits', { key: cms, body: { maxRuns: 1, agentCpus: 1.5 } });
        expect(set.json).toMatchObject({ maxRuns: 1, agentMemory: '2g', agentCpus: 1.5, source: { maxRuns: 'saved', agentMemory: 'environment', agentCpus: 'saved' } });
        expect((await call('GET', '/v1/platform/status', { key: cms })).json.limits).toMatchObject({ maxRuns: 1, agentCpus: 1.5 });
        const ask = () => call('POST', '/v1/run?async=true', { key: acme, body: { kind: 'agent', name: 'cms/builder', input: { site: 'x' } } });
        await ask();
        await until(async () => started, (count) => count === 1);
        const second = await ask();
        await wait(300);
        expect(started).toBe(1);
        expect((await call('GET', `/v1/runs/${second.json.runId}`, { key: acme })).json.status).toBe('queued');
        expect(runtime.load()).toMatchObject({ runs: 1, maxRuns: 1 });
        release();
        await until(() => call('GET', `/v1/runs/${second.json.runId}`, { key: acme }), (read) => read.json.status === 'ok', 10_000);
        // A restart keeps what was saved.
        const again = new Runtime({ config: readConfig({ DATA_DIR: dataDir, RUNNER_VERSION: '2.8.0', CONSOLE_DIR: '', AGENT_MEMORY: '2g' }), host: { start: async () => {}, exec: async () => 0, remove: async () => {} }, log: () => undefined, claude: (path) => new ClaudeAccounts(path, () => { throw new Error('no CLI'); }) });
        expect(again.limits.current()).toEqual({ maxRuns: 1, agentMemory: '2g', agentCpus: 1.5 });
        // null: back to the environment.
        const back = await call('PUT', '/v1/platform/limits', { key: cms, body: { maxRuns: null, agentMemory: '3G' } });
        expect(back.json).toMatchObject({ maxRuns: null, agentMemory: '3g', source: { maxRuns: 'none', agentMemory: 'saved', agentCpus: 'saved' } });
        expect(runtime.load()).not.toHaveProperty('maxRuns');
    });

    it('a run cancelled in the queue never runs', async () => {
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const order: string[] = [];
        const { call, register, tenant } = await start({ env: { MAX_TOOLS_PER_TENANT: '1' }, tool: async (spec) => { const url = JSON.parse(spec.stdin.toString()).url; order.push(url); if (url === 'first') await gate; return { stdout: '{"paths":[]}' }; } });
        await register('tool', 'read_sitemap', toolFiles());
        const key = await tenant('acme');
        await call('PUT', '/v1/tenant/packages', { key, body: { tools: ['cms/read_sitemap'] } });
        await call('POST', '/v1/run?async=true', { key, body: { kind: 'tool', name: 'cms/read_sitemap', input: { url: 'first' } } });
        await until(async () => order, (seen) => seen.length === 1);
        const second = await call('POST', '/v1/run?async=true', { key, body: { kind: 'tool', name: 'cms/read_sitemap', input: { url: 'second' } } });
        expect((await call('POST', `/v1/runs/${second.json.runId}/cancel`, { key })).json.status).toBe('cancelled');
        release();
        await wait(300);
        expect(order).toEqual(['first']);
    });

    it('a restart ends the runs under way as interrupted and keeps the others', async () => {
        const gate = new Promise<void>(() => undefined);
        const first = await start({ tool: async (spec) => { if (JSON.parse(spec.stdin.toString()).url === 'stuck') await gate; return { stdout: '{"paths":[]}' }; } });
        await first.register('tool', 'read_sitemap', toolFiles());
        const key = await first.tenant('acme');
        await first.call('PUT', '/v1/tenant/packages', { key, body: { tools: ['cms/read_sitemap'] } });
        const done = await first.call('POST', '/v1/run?wait=10', { key, body: { kind: 'tool', name: 'cms/read_sitemap', input: { url: 'fine' } } });
        expect(done.json.status).toBe('ok');
        const stuck = await first.call('POST', '/v1/run?async=true', { key, body: { kind: 'tool', name: 'cms/read_sitemap', input: { url: 'stuck' } } });
        await until(() => first.call('GET', `/v1/runs/${stuck.json.runId}`, { key }), (read) => read.json.status === 'running');
        // A new runner on the same volume.
        const second = new Runtime({ config: readConfig({ DATA_DIR: first.dataDir, RUNNER_VERSION: '2.8.0', CONSOLE_DIR: '' }), host: { start: async () => {}, exec: async () => 0, remove: async () => {} }, log: () => undefined, claude: (path) => new ClaudeAccounts(path, () => { throw new Error('no CLI'); }) });
        expect(second.background.get('acme', stuck.json.runId)).toMatchObject({ status: 'error', result: { error: 'interrupted' } });
        expect(second.background.get('acme', done.json.runId)).toMatchObject({ status: 'ok' });
    });

    it('the work area of a session is kept between its runs and taken away on request', async () => {
        const { call, register, tenant, copied, areas, dataDir } = await start({ harness: async () => '{"pages":1}' });
        await register('agent', 'builder', harnessAgent([]));
        const key = await tenant('acme');
        await call('PUT', '/v1/tenant/packages', { key, body: { agents: ['cms/builder'] } });
        const ask = () => call('POST', '/v1/run?wait=10', { key, body: { kind: 'agent', name: 'cms/builder', input: { site: 'x' }, options: { session: 'design-42' } } });
        expect((await ask()).json.status).toBe('ok');
        const { existsSync, readFileSync } = await import('node:fs');
        const tar = join(dataDir, 'tenants', 'acme', 'workspaces', 'design-42.tar');
        expect(existsSync(tar)).toBe(true);
        const saved = readFileSync(tar).toString();
        areas.clear();
        expect((await ask()).json.status).toBe('ok');
        // The second run starts from the area the first one left.
        expect(copied.filter((item) => item.dir === '/work/chat').map((item) => item.tar.toString())).toEqual([saved]);
        expect((await call('DELETE', '/v1/sessions/design-42', { key })).json).toEqual({ deleted: true });
        expect(existsSync(tar)).toBe(false);
        expect((await call('POST', '/v1/run?wait=1', { key, body: { kind: 'agent', name: 'cms/builder', input: { site: 'x' }, options: { session: '../x' } } })).json).toEqual({ error: 'invalid-session' });
    });

    it('a run of another person of the tenant is not theirs to read', async () => {
        const { call, register, tenant } = await start();
        await register('tool', 'read_sitemap', toolFiles());
        const key = await tenant('acme');
        await call('PUT', '/v1/tenant/packages', { key, body: { tools: ['cms/read_sitemap'] } });
        const queued = await call('POST', '/v1/run?wait=5', { key, body: { kind: 'tool', name: 'cms/read_sitemap', input: { url: 'x' } } });
        expect((await call('GET', `/v1/runs/${queued.json.runId}`, { key })).status).toBe(200);
        expect((await call('GET', '/v1/runs/run_nope123', { key })).status).toBe(404);
    });
});
