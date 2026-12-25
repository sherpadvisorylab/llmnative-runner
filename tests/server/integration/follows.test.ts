// @vitest-environment node
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRunnerServer } from '../../../server/src/api.ts';
import type { ChatHost } from '../../../server/src/chats.ts';
import { ClaudeAccounts } from '../../../server/src/claudeAccounts.ts';
import { readConfig } from '../../../server/src/config.ts';
import { FOLLOWS_PER_TENANT } from '../../../server/src/follows.ts';
import type { ToolHost, ToolSpec } from '../../../server/src/run.ts';
import { Runtime, type RuntimeDeps } from '../../../server/src/runtime.ts';
import { agentFiles, archiveOf, file, toolFiles } from '../packagesFixtures.ts';

// Runner #39 over HTTP: the follow-ups (seguiti). A tool answers `follow` and the runner calls the tool it names again,
// with the context of the call it comes from, until it settles, its time is over or it fails 5 times in a row. The
// tools and the containers are faked; the clock is the test's, and `follows.tick()` is called by hand.

const TOKEN = `sk-ant-oat01-${'1'.repeat(30)}`;
const servers: Array<{ close: () => void }> = [];
afterEach(() => { for (const server of servers.splice(0)) server.close(); });

type Answer = { code?: number; stdout: string; timedOut?: boolean };
const object = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required });
const json = (value: unknown): Answer => ({ stdout: JSON.stringify(value) });

async function start(options: { tool?: (spec: ToolSpec, input: Record<string, any>) => Answer; dataDir?: string; harness?: (call: (name: string, input: unknown) => Promise<{ result?: unknown; isError?: boolean }>) => Promise<string> } = {}) {
    const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), 'runner-follows-'));
    const clock = { now: Date.parse('2026-12-01T10:00:00Z') };
    const lines: Array<Record<string, unknown>> = [];
    const specs: ToolSpec[] = [];
    const tools: ToolHost = {
        async run(spec) {
            specs.push(spec);
            const input = JSON.parse(spec.stdin.toString('utf8')) as Record<string, any>;
            const answer = options.tool ? options.tool(spec, input) : json({});
            return { code: answer.code ?? 0, stdout: answer.stdout, timedOut: answer.timedOut ?? false };
        },
    };
    const host: ChatHost = {
        async start() {},
        async exec(_container, _script, env, onOutput) {
            const mcp = env.RUNNER_MCP ? JSON.parse(env.RUNNER_MCP).mcpServers.tools.env : undefined;
            const call = async (name: string, input: unknown) => {
                const response = await fetch(mcp.RUNNER_TOOLS_URL, { method: 'POST', headers: { 'content-type': 'application/json', 'x-chat-token': mcp.RUNNER_TOOLS_TOKEN }, body: JSON.stringify({ name, input }) });
                return response.json() as Promise<{ result?: unknown; isError?: boolean }>;
            };
            const text = options.harness ? await options.harness(call) : 'Done.';
            onOutput(`${JSON.stringify({ type: 'result', result: text, usage: { input_tokens: 20, output_tokens: 6 } })}\n`);
            return 0;
        },
        async remove() {},
        async write() {},
        async interrupt() {},
        async copyIn() {},
        async copyOut() { return Buffer.from(''); },
    };
    const told: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const fake = (async (url: string | URL, init?: RequestInit) => {
        told.push({ url: String(url), headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)), body: String(init?.body ?? '') });
        return new Response('ok');
    }) as typeof fetch;
    const deps: RuntimeDeps = {
        config: readConfig({ DATA_DIR: dataDir, RUNNER_VERSION: '2.25.0', CONSOLE_DIR: '' }),
        host,
        tools,
        log: (msg, details) => lines.push({ msg, ...details }),
        claude: (path) => new ClaudeAccounts(path, () => { throw new Error('no CLI'); }),
        fetch: fake,
        notifyBackoffMs: [10, 10],
        workflowClock: false,
        followClock: false,
        now: () => clock.now,
    };
    const runtime = new Runtime(deps);
    const server = createRunnerServer(runtime);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    deps.toolsBase = base;
    const call = async (method: string, path: string, given: { key?: string; body?: unknown; raw?: Buffer; headers?: Record<string, string> } = {}) => {
        const response = await fetch(`${base}${path}`, {
            method,
            headers: { ...(given.key ? { authorization: `Bearer ${given.key}` } : {}), ...(given.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(given.raw ? { 'content-type': 'application/gzip' } : {}), ...given.headers },
            ...(given.body !== undefined ? { body: JSON.stringify(given.body) } : given.raw ? { body: given.raw } : {}),
        });
        const text = await response.text();
        let parsed: any = text;
        try { parsed = JSON.parse(text); } catch { /* text */ }
        return { status: response.status, json: parsed, text };
    };
    const admin = (runtime as any).adminToken as string;
    const existing = runtime.registry.tenants().length > 0;
    const { json: code } = await call('POST', '/v1/admin/pairing', { key: admin });
    const cms = (await call('POST', '/v1/pair', { body: { code: code.code, name: 'cms', app: 'cms' } })).json.key as string;
    if (!existing) await call('POST', '/v1/platform/tenants', { key: cms, body: { id: 'acme', name: 'acme', key: false } });
    const key = (await call('POST', '/v1/platform/tenants/acme/keys', { key: cms, body: { name: 'studio', permissions: ['chat', 'run', 'packages:tenant', 'accounts:tenant'] } })).json.key as string;
    await call('POST', '/v1/accounts/claude-code', { key, body: { token: TOKEN } });
    const register = (name: string, extra: Record<string, unknown> = {}) => call('PUT', `/v1/packages/tool/${name}`, { key: cms, raw: archiveOf(toolFiles(name, '1.0.0', { inputSchema: object({}), outputSchema: object({}), ...extra })) });
    const activate = (names: string[], agents: string[] = []) => call('PUT', '/v1/tenant/packages', { key, body: { agents, tools: names.map((name) => `cms/${name}`) } });
    const run = (name: string, input: Record<string, unknown>, context?: Record<string, unknown>) => call('POST', '/v1/run', { key, body: { kind: 'tool', name: `cms/${name}`, input, ...(context ? { context } : {}) } });
    const follows = async () => (await call('GET', '/v1/tenant/follows', { key })).json.follows as Array<Record<string, any>>;
    const later = (seconds: number) => { clock.now += seconds * 1000; };
    return { runtime, call, cms, key, register, activate, run, follows, later, clock, lines, specs, told, dataDir };
}

const FOLLOW = { tool: 'cms/check_release', input: { release: 'v1.2.0' }, everySeconds: 60, forMinutes: 30 };

describe('the follow-ups of the tools (runner #39)', () => {
    it('a tool asks to be followed: the agent does not see `follow`, the runner calls the tool it names with the context of the call until it settles; its app hears it', async () => {
        const answers: Array<Record<string, unknown>> = [{}, { settled: true, outcome: { deployed: 'v1.2.0' } }];
        const given = await start({ tool: (spec, input) => (input.title ? json({ url: 'https://x/1', follow: FOLLOW }) : json(answers.shift() ?? {})) });
        await given.register('release', { effect: 'write', project: true });
        await given.register('check_release', { project: true });
        await given.activate(['release', 'check_release']);
        await given.call('PUT', '/v1/tenant/projects/acme/site', { key: given.key, body: { repository: 'acme/site' } });
        const notify = await given.call('PUT', '/v1/platform/notify', { key: given.cms, body: { url: 'https://cms.example.com/runner' } });
        const secret = notify.json.secret as string;

        const ran = await given.run('release', { title: 'v1.2.0' }, { app: 'playbook', project: 'acme/site', user: 'ada' });
        expect(ran.json).toMatchObject({ status: 'ok', output: { url: 'https://x/1' } });
        expect(ran.json.output.follow).toBeUndefined();
        expect(ran.json.output.followRefused).toBeUndefined();
        const [listed] = await given.follows();
        expect(listed).toMatchObject({ tool: 'cms/check_release', status: 'open', everySeconds: 60, calls: 0, errors: 0, app: 'playbook', project: 'acme/site', user: 'ada', since: '2026-12-01T10:00:00.000Z', until: '2026-12-01T10:30:00.000Z', next: '2026-12-01T10:01:00.000Z' });
        expect(listed!.input).toBeUndefined();

        // Not yet its time: no call.
        await given.runtime.follows.tick();
        expect(given.specs).toHaveLength(1);
        given.later(60);
        await given.runtime.follows.tick();
        expect(given.specs).toHaveLength(2);
        const first = given.specs[1]!;
        expect(JSON.parse(first.stdin.toString('utf8'))).toEqual({ release: 'v1.2.0' });
        expect(JSON.parse(first.env.RUNNER_CONTEXT!)).toEqual({ app: 'playbook', project: 'acme/site', user: 'ada', follow: listed!.id, followSince: '2026-12-01T10:00:00.000Z', followCalls: 1 });
        expect(JSON.parse(first.env.RUNNER_PROJECT!)).toEqual({ name: 'acme/site', repository: 'acme/site' });
        expect((await given.follows())[0]).toMatchObject({ status: 'open', calls: 1, next: '2026-12-01T10:02:00.000Z' });

        given.later(60);
        await given.runtime.follows.tick();
        expect((await given.follows())[0]).toMatchObject({ status: 'settled', calls: 2, outcome: { deployed: 'v1.2.0' }, closedAt: '2026-12-01T10:02:00.000Z' });
        // Closed: no more calls.
        given.later(600);
        await given.runtime.follows.tick();
        expect(given.specs).toHaveLength(3);

        // The app that installed the tool hears it, signed as the runs of its workflows.
        await new Promise((resolve) => setTimeout(resolve, 50));
        const heard = given.told.find((item) => item.url === 'https://cms.example.com/runner')!;
        expect(heard.headers['x-runner-event']).toBe('follow');
        const body = JSON.parse(heard.body);
        expect(body).toMatchObject({ type: 'follow', event: 'settled', tenant: 'acme', follow: { id: listed!.id, status: 'settled', outcome: { deployed: 'v1.2.0' } } });
        expect(body.follow.input).toBeUndefined();
        const signature = createHmac('sha256', secret).update(`${heard.headers['x-runner-timestamp']}.${heard.body}`).digest('hex');
        expect(heard.headers['x-runner-signature']).toBe(`sha256=${signature}`);
        // Never its input nor what the tool said in the log.
        expect(JSON.stringify(given.lines)).not.toContain('v1.2.0');
    });

    it('a call that moves it (another input, another pace), then its time over: one last call with followExpired', async () => {
        let calls = 0;
        const given = await start({
            tool: (_spec, input) => {
                if (input.title) return json({ follow: { ...FOLLOW, forMinutes: 5 } });
                calls += 1;
                return json(calls === 1 ? { follow: { input: { release: 'v1.2.1' }, everySeconds: 120 } } : {});
            },
        });
        await given.register('release', { effect: 'write' });
        await given.register('check_release');
        await given.activate(['release', 'check_release']);
        await given.run('release', { title: 'x' });
        given.later(60);
        await given.runtime.follows.tick();
        expect((await given.follows())[0]).toMatchObject({ everySeconds: 120, next: '2026-12-01T10:03:00.000Z' });
        given.later(120);
        await given.runtime.follows.tick();
        expect(JSON.parse(given.specs.at(-1)!.stdin.toString('utf8'))).toEqual({ release: 'v1.2.1' });
        // The next call would be after its time: it is called at its end, the last time.
        expect((await given.follows())[0]).toMatchObject({ status: 'open', next: '2026-12-01T10:05:00.000Z' });
        given.later(120);
        await given.runtime.follows.tick();
        expect(JSON.parse(given.specs.at(-1)!.env.RUNNER_CONTEXT!)).toMatchObject({ followCalls: 3, followExpired: true });
        expect((await given.follows())[0]).toMatchObject({ status: 'expired', calls: 3 });
    });

    it('fails after 5 failed calls in a row, with the code of the last error only', async () => {
        const given = await start({ tool: (_spec, input) => (input.title ? json({ follow: FOLLOW }) : { code: 1, stdout: 'secret stack trace' }) });
        await given.register('release', { effect: 'write' });
        await given.register('check_release');
        await given.activate(['release', 'check_release']);
        await given.run('release', { title: 'x' });
        for (let i = 0; i < 4; i += 1) {
            given.later(60);
            await given.runtime.follows.tick();
        }
        expect((await given.follows())[0]).toMatchObject({ status: 'open', errors: 4, error: 'exit' });
        given.later(60);
        await given.runtime.follows.tick();
        expect((await given.follows())[0]).toMatchObject({ status: 'failed', errors: 5, calls: 5, error: 'exit' });
        expect(JSON.stringify(given.lines)).not.toContain('secret stack trace');
    });

    it('refuses what it cannot follow, said to the agent as followRefused: another group, a pace too quick, a tool off, too many', async () => {
        let follow: unknown = FOLLOW;
        const given = await start({ tool: (_spec, input) => (input.title ? json({ url: 'u', follow }) : json({})) });
        await given.register('release', { effect: 'write' });
        await given.register('check_release');
        await given.activate(['release']);
        expect((await given.run('release', { title: 'x' })).json.output).toEqual({ url: 'u', followRefused: 'follow.tool cms/check_release: not-active' });
        await given.activate(['release', 'check_release']);
        follow = { ...FOLLOW, tool: 'other/check_release' };
        expect((await given.run('release', { title: 'x' })).json.output.followRefused).toBe('follow.tool must be of the group cms');
        follow = { ...FOLLOW, everySeconds: 10 };
        expect((await given.run('release', { title: 'x' })).json.output.followRefused).toContain('follow.everySeconds');
        follow = { ...FOLLOW, forMinutes: 2000 };
        expect((await given.run('release', { title: 'x' })).json.output.followRefused).toContain('follow.forMinutes');
        follow = 'soon';
        expect((await given.run('release', { title: 'x' })).json.output.followRefused).toContain('follow must be an object');
        expect(await given.follows()).toEqual([]);
        follow = FOLLOW;
        for (let i = 0; i < FOLLOWS_PER_TENANT; i += 1) expect((await given.run('release', { title: 'x' })).json.output.followRefused).toBeUndefined();
        expect((await given.run('release', { title: 'x' })).json.output.followRefused).toBe(`at most ${FOLLOWS_PER_TENANT} follow-ups open for a tenant`);
        expect(await given.follows()).toHaveLength(FOLLOWS_PER_TENANT);
    }, 30_000);

    it('the app stops one; a project taken away stops its own; another tenant does not see them', async () => {
        const given = await start({ tool: (_spec, input) => (input.title ? json({ follow: FOLLOW }) : json({})) });
        await given.register('release', { effect: 'write' });
        await given.register('check_release');
        await given.activate(['release', 'check_release']);
        await given.call('PUT', '/v1/tenant/projects/acme/site', { key: given.key, body: { repository: 'acme/site' } });
        await given.run('release', { title: 'x' }, { project: 'acme/site' });
        given.later(1);
        await given.run('release', { title: 'y' }, { project: 'acme/blog' });
        const [site, blog] = await given.follows();
        expect([site!.project, blog!.project]).toEqual(['acme/site', 'acme/blog']);
        expect((await given.call('DELETE', `/v1/tenant/follows/${blog!.id}`, { key: given.key })).json).toEqual({ stopped: true });
        expect((await given.call('DELETE', `/v1/tenant/follows/${blog!.id}`, { key: given.key })).status).toBe(404);
        expect((await given.call('DELETE', '/v1/tenant/follows/fl_nothing', { key: given.key })).status).toBe(404);
        expect((await given.call('DELETE', '/v1/tenant/projects/acme/site', { key: given.key })).json).toEqual({ removed: true, followsStopped: 1 });
        expect((await given.follows()).map((item) => [item.id, item.status, item.error])).toEqual([[site!.id, 'stopped', 'no-project'], [blog!.id, 'stopped', undefined]]);
        expect(given.runtime.follows.list('other')).toEqual([]);
        given.later(600);
        await given.runtime.follows.tick();
        expect(given.specs).toHaveLength(2);
        // A tenant taken away: its follow-ups go.
        await given.runtime.removeTenant('acme');
        expect(given.runtime.follows.list('acme')).toEqual([]);
    });

    it('a restart goes on with the open ones', async () => {
        const first = await start({ tool: (_spec, input) => (input.title ? json({ follow: FOLLOW }) : json({})) });
        await first.register('release', { effect: 'write' });
        await first.register('check_release');
        await first.activate(['release', 'check_release']);
        await first.run('release', { title: 'x' });
        first.runtime.stop();
        const again = await start({ dataDir: first.dataDir, tool: () => json({ settled: true }) });
        again.clock.now = first.clock.now + 60_000;
        await again.runtime.follows.tick();
        expect(again.specs).toHaveLength(1);
        expect(again.runtime.follows.list('acme')[0]).toMatchObject({ status: 'settled', calls: 1 });
        expect(readdirSync(join(first.dataDir, 'tenants', 'acme', 'follows'))).toHaveLength(1);
    });

    it('from a tool of an agent chat: with the project and the person of the chat', async () => {
        const given = await start({
            tool: (_spec, input) => (input.title ? json({ url: 'u', follow: FOLLOW }) : json({})),
            harness: async (call) => JSON.stringify((await call('cms__release', { title: 'x' })).result),
        });
        await given.register('release', { effect: 'write' });
        await given.register('check_release');
        expect((await given.call('PUT', '/v1/packages/agent/designer', {
            key: given.cms,
            raw: archiveOf([
                ...agentFiles('designer', { execution: 'harness', tools: ['release'], commands: [{ name: 'design', summary: 'Designs', instruction: 'prompts/design.md', inputSchema: object({}), outputSchema: object({}) }] }).filter((item) => item.path === 'agentico.json'),
                file('prompts/design.md', 'Design.'),
            ]),
        })).status).toBe(201);
        await given.activate(['release', 'check_release'], ['cms/designer']);
        await given.call('POST', '/v1/chats', { key: given.key, headers: { 'x-runner-app': 'playbook', 'x-runner-project': 'acme/site' }, body: { id: 'a1b2c3d4', agent: 'cms/designer' } });
        const sent = await given.call('POST', '/v1/chats/a1b2c3d4/messages', { key: given.key, body: { text: 'Release it.' } });
        const events = sent.text.split('\n').filter(Boolean).map((line) => JSON.parse(line)) as Array<Record<string, any>>;
        const text = events.find((event) => event.type === 'text')?.text as string;
        expect(text).toContain('"url":"u"');
        expect(text).not.toContain('follow');
        expect((await given.follows())[0]).toMatchObject({ tool: 'cms/check_release', app: 'playbook', project: 'acme/site', status: 'open' });
    });

    it('the google connection: read only, given to the tools that ask for it, never in a log', async () => {
        const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
        const ACCOUNT = JSON.stringify({ type: 'service_account', client_email: 'reader@acme.iam.gserviceaccount.com', private_key: privateKey });
        const given = await start({ tool: () => json({}) });
        await given.register('read_sheet', { connections: ['google'], network: ['sheets.googleapis.com'] });
        await given.activate(['read_sheet']);
        expect((await given.run('read_sheet', {})).json).toMatchObject({ error: 'needs-config' });
        expect((await given.call('GET', '/v1/tenant/connections/google', { key: given.key })).json).toMatchObject({ name: 'google', complete: false, missing: ['serviceAccount'] });
        expect((await given.call('PUT', '/v1/tenant/connections/google', { key: given.key, body: { serviceAccount: ACCOUNT } })).json).toMatchObject({ complete: true, fields: [{ name: 'serviceAccount', secret: true, given: true }] });
        expect((await given.run('read_sheet', {})).json).toMatchObject({ status: 'ok' });
        expect(JSON.parse(given.specs.at(-1)!.env.RUNNER_TOOL_CONNECTIONS!)).toEqual({ google: { serviceAccount: ACCOUNT } });
        expect(JSON.stringify(given.lines)).not.toContain('PRIVATE KEY');
        expect((await given.call('GET', '/v1/tenant/connections/google', { key: given.key })).text).not.toContain('PRIVATE KEY');
        expect(readFileSync(join(given.dataDir, 'registry.json'), 'utf8')).not.toContain('PRIVATE KEY');
    });
});
