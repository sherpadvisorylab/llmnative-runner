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
import { Runtime } from '../../../server/src/runtime.ts';
import { Updater } from '../../../server/src/update.ts';
import { listings } from '../../support/listings.ts';

// The API end to end over HTTP, the containers of the harnesses faked: what each one is given, and what it prints.

const TOKEN = (n: number) => `sk-ant-oat01-${String(n).repeat(30)}`;

type Exec = { container: string; script: string; env: Record<string, string> };

type Answer = (exec: Exec) => { output: string; code?: number } | Promise<{ output: string; code?: number }>;

function fakeHost(answer: Answer) {
    const execs: Exec[] = [];
    const writes: Array<{ container: string; path: string; text: string }> = [];
    const containers = new Set<string>();
    const host: ChatHost = {
        async start(name) { containers.add(name); },
        async exec(container, script, env, onOutput) {
            const exec = { container, script, env };
            execs.push(exec);
            const { output, code = 0 } = await answer(exec);
            onOutput(output);
            return code;
        },
        async remove(name) { containers.delete(name); },
        async write(container, path, data) { writes.push({ container, path, text: Buffer.from(data).toString('utf8') }); },
        async interrupt() {},
    };
    return { host, execs, writes, containers };
}

const claudeResult = (text: string) => `${JSON.stringify({ type: 'result', result: text, usage: { input_tokens: 10, output_tokens: 5 } })}\n`;

const servers: Array<{ close: () => void }> = [];
afterEach(() => { for (const server of servers.splice(0)) server.close(); });

async function start(answer: Answer = () => ({ output: claudeResult('hello') }), env: Record<string, string> = {}) {
    const dataDir = mkdtempSync(join(tmpdir(), 'runner-'));
    const fake = fakeHost(answer);
    const lines: Array<Record<string, unknown>> = [];
    const runtime = new Runtime({
        config: readConfig({ DATA_DIR: dataDir, RUNNER_VERSION: '1.0.0', CONSOLE_DIR: '', ...env }),
        host: fake.host,
        log: (msg, details) => lines.push({ msg, ...details }),
        claude: (file) => new ClaudeAccounts(file, () => { throw new Error('no CLI'); }),
        toolsBase: 'http://runner:8080',
        // 2.5: the update by itself, with a Docker that only answers (see update.test.ts for the helper).
        updater: new Updater({
            dataDir, version: '1.0.0', container: 'runner-1', variable: 'RUNNER_VERSION', port: 8080, log: (msg, details) => lines.push({ msg, ...details }),
            run: async (_command, args) => (args[0] === 'inspect'
                ? { code: 0, output: [JSON.stringify({ 'com.docker.compose.project.working_dir': '/opt/r', 'com.docker.compose.service': 'runner' }), JSON.stringify([{ Type: 'volume', Name: 'r_data', Destination: '/data' }]), JSON.stringify({ r_default: {} })].join('|') }
                : { code: 0, output: 'id\n' }),
        }),
    });
    const server = createRunnerServer(runtime);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const call = async (method: string, path: string, options: { key?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
        const response = await fetch(`${base}${path}`, {
            method,
            headers: { ...(options.key ? { authorization: `Bearer ${options.key}` } : {}), ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}), ...options.headers },
            ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        });
        const text = await response.text();
        let json: any = text;
        try { json = JSON.parse(text); } catch { /* NDJSON or text */ }
        return { status: response.status, json, text };
    };
    // A platform paired, a tenant with its default key.
    const { json: pairing } = await call('POST', '/v1/admin/pairing', { key: (runtime as any).adminToken });
    const { json: paired } = await call('POST', '/v1/pair', { body: { code: pairing.code, name: 'cms' } });
    const { json: made } = await call('POST', '/v1/platform/tenants', { key: paired.key, body: { id: 'acme', name: 'Acme' } });
    return { runtime, call, fake, lines, platformKey: paired.key as string, tenantKey: made.key as string, adminToken: (runtime as any).adminToken as string };
}

describe('the runner over HTTP', () => {
    it('health is public; everything else needs a key', async () => {
        const { call } = await start();
        expect((await call('GET', '/health')).json).toMatchObject({ ok: true, version: '1.0.0' });
        expect((await call('GET', '/v1/info')).status).toBe(401);
        expect((await call('GET', '/v1/info', { key: 'rk_wrongwrongwrongwrongwrong' })).status).toBe(401);
    });

    it('2.18 (#13): a runner built FROM this one says its image, in /health and in the status', async () => {
        const { call, platformKey } = await start(undefined, { RUNNER_IMAGE: 'ghcr.io/acme/app-runner', RUNNER_IMAGE_VERSION: '0.75.0' });
        const image = { repository: 'ghcr.io/acme/app-runner', version: '0.75.0' };
        expect((await call('GET', '/health')).json).toMatchObject({ ok: true, version: '1.0.0', image });
        expect((await call('GET', '/v1/platform/status', { key: platformKey })).json).toMatchObject({ version: '1.0.0', image });
        // The image of llmnative-runner: no image said.
        const plain = await start();
        expect((await plain.call('GET', '/health')).json.image).toBeUndefined();
    });

    it('pairing gives a platform key that manages tenants; a project key cannot', async () => {
        const { call, platformKey, tenantKey } = await start();
        expect(tenantKey).toMatch(/^rk_/);
        const status = await call('GET', '/v1/platform/status', { key: platformKey });
        expect(status.json.tenants.map((t: { id: string }) => t.id)).toEqual(['acme']);
        expect((await call('GET', '/v1/platform/status', { key: tenantKey })).status).toBe(403);
        expect((await call('POST', '/v1/admin/pairing', { key: platformKey })).status).toBe(403);
    });

    it('a platform asks to connect, the admin approves in the console, the platform gets its key', async () => {
        const { call, adminToken } = await start();
        const asked = await call('POST', '/v1/pair/requests', { body: { name: 'llmnative-cms' } });
        expect(asked.status).toBe(201);
        expect(asked.json.approveUrl).toContain(`/console/?approve=${asked.json.code}`);
        expect((await call('POST', '/v1/pair/requests/poll', { body: { request: asked.json.request } })).json).toEqual({ status: 'pending' });
        // Only the admin sees and answers the requests.
        expect((await call('GET', '/v1/admin/pairing/requests')).status).toBe(401);
        const listed = await call('GET', '/v1/admin/pairing/requests', { key: adminToken });
        expect(listed.json.requests.map((request: { code: string }) => request.code)).toEqual([asked.json.code]);
        expect(JSON.stringify(listed.json)).not.toContain(asked.json.request);
        expect((await call('POST', `/v1/admin/pairing/requests/${asked.json.code}/approve`, { key: adminToken })).status).toBe(200);
        const polled = await call('POST', '/v1/pair/requests/poll', { body: { request: asked.json.request } });
        expect(polled.json).toMatchObject({ status: 'approved', record: { kind: 'platform', name: 'llmnative-cms' } });
        expect((await call('GET', '/v1/platform/status', { key: polled.json.key })).status).toBe(200);
        expect((await call('POST', '/v1/pair/requests/poll', { body: { request: asked.json.request } })).json).toEqual({ status: 'expired' });
    });

    it('a platform of a project sees, makes and reaches only the tenants of its project', async () => {
        const { call, adminToken, platformKey } = await start();
        // Two projects on one runner, each paired with its project: by code, and by asking.
        const { json: code } = await call('POST', '/v1/admin/pairing', { key: adminToken });
        const crm = (await call('POST', '/v1/pair', { body: { code: code.code, name: 'crm', project: 'crm' } })).json;
        expect(crm.record).toMatchObject({ kind: 'platform', project: 'crm' });
        const asked = (await call('POST', '/v1/pair/requests', { body: { name: 'cms', project: 'cms' } })).json;
        const waiting = (await call('GET', '/v1/admin/pairing/requests', { key: adminToken })).json.requests;
        expect(waiting).toEqual([expect.objectContaining({ code: asked.code, project: 'cms' })]);
        await call('POST', `/v1/admin/pairing/requests/${asked.code}/approve`, { key: adminToken });
        const cms = (await call('POST', '/v1/pair/requests/poll', { body: { request: asked.request } })).json;
        expect(cms.record.project).toBe('cms');
        expect((await call('POST', '/v1/pair/requests', { body: { name: 'x', project: 'has-hyphen' } })).status).toBe(400);

        // Its own tenants: <project> and <project>-<tenant>; another's is refused when made, missing otherwise.
        expect((await call('POST', '/v1/platform/tenants', { key: crm.key, body: { id: 'crm-consuletica' } })).status).toBe(201);
        const cmsTenant = (await call('POST', '/v1/platform/tenants', { key: cms.key, body: { id: 'cms-acme' } })).json;
        expect((await call('POST', '/v1/platform/tenants', { key: crm.key, body: { id: 'cms-other' } })).status).toBe(403);
        expect((await call('POST', '/v1/platform/tenants', { key: crm.key, body: { id: 'crmx' } })).status).toBe(403);
        expect((await call('GET', '/v1/platform/tenants', { key: crm.key })).json.tenants.map((t: { id: string }) => t.id)).toEqual(['crm-consuletica']);
        const status = (await call('GET', '/v1/platform/status', { key: crm.key })).json;
        expect([status.project, status.tenants.map((t: { id: string }) => t.id)]).toEqual(['crm', ['crm-consuletica']]);
        expect((await call('DELETE', '/v1/platform/tenants/cms-acme', { key: crm.key })).status).toBe(404);
        expect((await call('GET', '/v1/platform/tenants/cms-acme/keys', { key: crm.key })).status).toBe(404);
        expect((await call('POST', '/v1/platform/tenants/cms-acme/keys', { key: crm.key, body: {} })).status).toBe(404);
        expect((await call('GET', '/v1/accounts', { key: crm.key, headers: { 'x-runner-tenant': 'cms-acme' } })).status).toBe(404);
        expect((await call('GET', '/v1/accounts', { key: cms.key, headers: { 'x-runner-tenant': 'cms-acme' } })).status).toBe(200);
        expect((await call('GET', '/v1/info', { key: cmsTenant.key })).json.tenant).toBe('cms-acme');

        // Platform keys: a project sees and revokes only those of its project.
        expect((await call('GET', '/v1/platform/keys', { key: crm.key })).json.keys.map((k: { name: string }) => k.name)).toEqual(['crm']);
        expect((await call('DELETE', `/v1/platform/keys/${cms.record.id}`, { key: crm.key })).status).toBe(404);

        // A key without a project (before 1.2) sees every tenant, until the admin gives it one.
        expect((await call('GET', '/v1/platform/tenants', { key: platformKey })).json.tenants.map((t: { id: string }) => t.id).sort()).toEqual(['acme', 'cms-acme', 'crm-consuletica']);
        const legacy = (await call('GET', '/v1/platform/keys', { key: adminToken })).json.keys.find((k: { name: string }) => k.name === 'cms');
        expect((await call('PUT', `/v1/admin/keys/${legacy.id}/project`, { key: platformKey, body: { project: 'cms' } })).status).toBe(403);
        expect((await call('PUT', `/v1/admin/keys/${legacy.id}/project`, { key: adminToken, body: { project: 'cms' } })).json.record.project).toBe('cms');
        expect((await call('GET', '/v1/platform/tenants', { key: platformKey })).json.tenants.map((t: { id: string }) => t.id)).toEqual(['cms-acme']);
        expect((await call('PUT', `/v1/admin/keys/${legacy.id}/project`, { key: adminToken, body: { project: null } })).json.record.project).toBeUndefined();
    });

    it('each person has their own subscriptions: used for them only, never listed to others', async () => {
        const { call, tenantKey, fake } = await start();
        const ana = { key: tenantKey, headers: { 'x-runner-user': 'ana' } };
        const bob = { key: tenantKey, headers: { 'x-runner-user': 'bob' } };
        const added = await call('POST', '/v1/accounts/claude-code', { ...ana, body: { token: TOKEN(1), label: 'Max' } });
        expect(added.status).toBe(201);
        expect(added.json.account).toMatchObject({ provider: 'claude-code', label: 'Max', scope: 'user' });
        expect(added.text).not.toContain('sk-ant');
        expect((await call('GET', '/v1/accounts', bob)).json.accounts).toEqual([]);
        // Its name, changed by the person (the email of the account); not by another.
        const renamed = await call('PATCH', `/v1/accounts/claude-code/${added.json.account.id}`, { ...ana, body: { label: 'ana@example.com' } });
        expect(renamed.json.accounts[0]).toMatchObject({ id: added.json.account.id, label: 'ana@example.com' });
        expect((await call('PATCH', `/v1/accounts/claude-code/${added.json.account.id}`, { ...bob, body: { label: 'mine' } })).status).toBe(404);
        expect((await call('PATCH', `/v1/accounts/claude-code/${added.json.account.id}`, { ...ana, body: {} })).status).toBe(400);
        // Bob has no subscription and the tenant none: nothing to run with.
        expect((await call('POST', '/v1/complete', { ...bob, body: { provider: 'claude-code', model: 'sonnet', prompt: 'hi' } })).json).toEqual({ error: 'no-provider' });
        const answer = await call('POST', '/v1/complete', { ...ana, body: { provider: 'claude-code', model: 'sonnet', prompt: 'hi' } });
        expect(answer.json).toEqual({
            text: 'hello', usage: { inputTokens: 10, outputTokens: 5 },
            // 3.0: who paid (the id of the account, never its label: "ana@example.com" stays out) and the model.
            outcome: { status: 'ok', usage: { inputTokens: 10, outputTokens: 5 }, paidBy: { provider: 'claude-code', account: `u:${added.json.account.id}`, kind: 'subscription' }, model: 'sonnet', resolvedModel: 'claude-sonnet-5-6' },
        });
        expect(answer.text).not.toContain('ana@example.com');
        expect(fake.execs.at(-1)!.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN(1));
        const models = await call('GET', '/v1/models', ana);
        expect(models.json.providers.find((p: { id: string }) => p.id === 'claude-code')).toMatchObject({ accounts: 1, yours: 1, tenant: 0, available: 1 });
    });

    it('2.29 (#53): the models of Claude Code read from Anthropic: its families and the latest of each, run by that id', async () => {
        const { call, tenantKey, fake } = await start(() => ({ output: claudeResult('hello') }));
        const ana = { key: tenantKey, headers: { 'x-runner-user': 'ana' } };
        await call('POST', '/v1/accounts/claude-code', { ...ana, body: { token: TOKEN(1) } });
        const models = await call('GET', '/v1/models', ana);
        const claude = (models.json.providers as Array<{ id: string; models: string[]; resolved?: unknown }>).find((p) => p.id === 'claude-code')!;
        expect(claude).toMatchObject({ models: ['haiku', 'opus', 'sonnet'], resolved: { haiku: 'claude-haiku-5-5', opus: 'claude-opus-5-6', sonnet: 'claude-sonnet-5-6' } });
        expect(models.text).not.toContain(TOKEN(1));
        // A family runs as its latest id; a full id as it is.
        expect((await call('POST', '/v1/complete', { ...ana, body: { provider: 'claude-code', model: 'opus', prompt: 'hi' } })).status).toBe(200);
        expect(fake.execs.at(-1)!.env.RUNNER_MODEL).toBe('claude-opus-5-6');
        expect((await call('POST', '/v1/complete', { ...ana, body: { provider: 'claude-code', model: 'claude-opus-5-5', prompt: 'hi' } })).status).toBe(200);
        expect(fake.execs.at(-1)!.env.RUNNER_MODEL).toBe('claude-opus-5-5');
        // A family Anthropic does not list: none run.
        expect((await call('POST', '/v1/complete', { ...ana, body: { provider: 'claude-code', model: 'mythos', prompt: 'hi' } })).json).toEqual({ error: 'no-model' });
    });

    it('2.29 (#53): no listing of the provider, no model: an error, never a list of the code', async () => {
        listings.anthropic = { status: 503 };
        listings.opencodeGo = { status: 401 };
        const { call, tenantKey, fake } = await start(() => ({ output: claudeResult('hello') }));
        const ana = { key: tenantKey, headers: { 'x-runner-user': 'ana' } };
        await call('POST', '/v1/accounts/claude-code', { ...ana, body: { token: TOKEN(1) } });
        await call('POST', '/v1/accounts/opencode-go', { key: tenantKey, headers: { 'x-runner-user': 'ana' }, body: { key: 'ocg-key-12345678' } });
        const providers = (await call('GET', '/v1/models', ana)).json.providers as Array<{ id: string; models: string[]; error?: string }>;
        expect(providers.find((p) => p.id === 'claude-code')).toMatchObject({ models: [], error: 'models-unavailable' });
        expect(providers.find((p) => p.id === 'opencode-go')).toMatchObject({ models: [], error: 'models-unavailable' });
        const runs = fake.execs.length;
        expect((await call('POST', '/v1/complete', { ...ana, body: { provider: 'claude-code', model: 'opus', prompt: 'hi' } })).json).toEqual({ error: 'models-unavailable' });
        await call('POST', '/v1/chats', { ...ana, body: { id: 'abcdef53' } });
        const message = await call('POST', '/v1/chats/abcdef53/messages', { ...ana, body: { text: 'hi', model: { provider: 'claude-code', model: 'opus' } } });
        expect(message.text).toContain('"message":"models-unavailable"');
        // Nothing ran, with no model.
        expect(fake.execs.slice(runs).filter((exec) => exec.env.RUNNER_MODEL).length).toBe(0);
    });

    it('2.30 (#55): fresh=1 reads the provider again, the copy otherwise; a fresh read that fails says it', async () => {
        const { call, tenantKey } = await start(() => ({ output: claudeResult('hello') }));
        const ana = { key: tenantKey, headers: { 'x-runner-user': 'ana' } };
        await call('POST', '/v1/accounts/claude-code', { ...ana, body: { token: TOKEN(1) } });
        const claude = async (path: string) => ((await call('GET', path, ana)).json.providers as Array<{ id: string; resolved?: Record<string, string>; error?: string }>).find((p) => p.id === 'claude-code')!;
        expect((await claude('/v1/models')).resolved?.opus).toBe('claude-opus-5-6');
        listings.anthropic = { status: 200, body: { data: [{ id: 'claude-opus-5-7', created_at: '2027-01-10T00:00:00Z' }] } };
        expect((await claude('/v1/models')).resolved?.opus).toBe('claude-opus-5-6');
        // Within the minute the read of before counts as fresh.
        expect((await claude('/v1/models?fresh=1')).resolved?.opus).toBe('claude-opus-5-6');
    });

    it('2.29 (#53): the models of OpenCode Go read from it (those of chat)', async () => {
        const { call, tenantKey } = await start(() => ({ output: 'ok\n' }));
        await call('POST', '/v1/accounts/opencode-go', { key: tenantKey, headers: { 'x-runner-user': 'ana' }, body: { key: 'ocg-key-12345678' } });
        const providers = (await call('GET', '/v1/models', { key: tenantKey, headers: { 'x-runner-user': 'ana' } })).json.providers as Array<{ id: string; models: string[]; error?: string }>;
        expect(providers.find((p) => p.id === 'opencode-go')).toEqual(expect.objectContaining({ models: ['kimi-k3', 'glm-5.2'] }));
        expect(providers.find((p) => p.id === 'opencode-go')!.error).toBeUndefined();
    });

    it('2.28 (#51): the outcome of an answer and of a message says the model an alias ran as; none for a full id', async () => {
        const init = (model: string) => `${JSON.stringify({ type: 'system', subtype: 'init', model, claude_code_version: '2.1.358' })}\n`;
        const { call, tenantKey } = await start((exec) => ({ output: `${init(exec.env.RUNNER_MODEL!)}${claudeResult('hello')}` }));
        const ana = { key: tenantKey, headers: { 'x-runner-user': 'ana' } };
        await call('POST', '/v1/accounts/claude-code', { ...ana, body: { token: TOKEN(1) } });
        const answer = await call('POST', '/v1/complete', { ...ana, body: { provider: 'claude-code', model: 'opus', prompt: 'hi' } });
        expect(answer.json.outcome).toMatchObject({ status: 'ok', model: 'opus', resolvedModel: 'claude-opus-5-6' });
        const full = await call('POST', '/v1/complete', { ...ana, body: { provider: 'claude-code', model: 'claude-haiku-5-5', prompt: 'hi' } });
        expect(full.json.outcome.model).toBe('claude-haiku-5-5');
        expect(full.json.outcome.resolvedModel).toBeUndefined();
        await call('POST', '/v1/chats', { ...ana, body: { id: 'abcdef51' } });
        const message = await call('POST', '/v1/chats/abcdef51/messages', { ...ana, body: { text: 'hi', model: { provider: 'claude-code', model: 'sonnet' } } });
        expect(message.text).toContain('"model":"sonnet","resolvedModel":"claude-sonnet-5-6"');
    });

    it('a tool of the client may have a hyphen in its name, as MCP allows (html-to-liquid_import); a bad name is left out', async () => {
        const { call, tenantKey, fake } = await start(() => ({ output: claudeResult('ok') }));
        const ana = { key: tenantKey, headers: { 'x-runner-user': 'ana' } };
        await call('POST', '/v1/accounts/claude-code', { ...ana, body: { token: TOKEN(1) } });
        const tools = [
            { name: 'html-to-liquid_import', description: 'Converts markup', inputSchema: { type: 'object' } },
            { name: 'bad name!', description: 'Not a name', inputSchema: { type: 'object' } },
        ];
        await call('POST', '/v1/chats', { ...ana, body: { id: 'abcdef10', tools } });
        await call('POST', '/v1/chats/abcdef10/messages', { ...ana, body: { text: 'hi', model: { provider: 'claude-code', model: 'sonnet' } } });
        const mcp = JSON.parse(fake.execs.at(-1)!.env.RUNNER_MCP);
        const listed = JSON.stringify(mcp);
        expect(listed).toContain('html-to-liquid_import');
        expect(listed).not.toContain('bad name!');
    });

    it('a long message (the brief of an agent) reaches the harness from a file of the container, never from a variable', async () => {
        const { call, tenantKey, fake } = await start(() => ({ output: claudeResult('ok') }));
        const ana = { key: tenantKey, headers: { 'x-runner-user': 'ana' } };
        await call('POST', '/v1/accounts/claude-code', { ...ana, body: { token: TOKEN(1) } });
        await call('POST', '/v1/chats', { ...ana, body: { id: 'abcdef09' } });
        const brief = 'x'.repeat(150_000);
        const reply = await call('POST', '/v1/chats/abcdef09/messages', { ...ana, body: { text: brief, model: { provider: 'claude-code', model: 'sonnet' } } });
        expect(reply.status).toBe(200);
        const exec = fake.execs.at(-1)!;
        expect(exec.script).toContain('cat /tmp/runner-message.txt |');
        expect(exec.env.RUNNER_PROMPT).toBeUndefined();
        expect(JSON.stringify(exec.env)).not.toContain('xxxxxxxxxx');
        // Too long even for a file: refused, said in the stream of the reply.
        expect((await call('POST', '/v1/chats/abcdef09/messages', { ...ana, body: { text: 'y'.repeat(1_000_001), model: { provider: 'claude-code', model: 'sonnet' } } })).text).toContain('"message":"invalid"');
    });

    it('a full runner gives a new chat of a person the place of their idle chat used least lately, never of another', async () => {
        const { call, tenantKey, lines } = await start();
        const as = (user: string) => ({ key: tenantKey, headers: { 'x-runner-user': user } });
        for (let n = 0; n < 6; n += 1) expect((await call('POST', '/v1/chats', { ...as('ana'), body: { id: `a000000${n}` } })).status).toBe(201);
        // Bob has no chat to give: the runner is full for him.
        expect((await call('POST', '/v1/chats', { ...as('bob'), body: { id: 'b0000000' } })).status).toBe(429);
        // Ana's seventh closes her first.
        expect((await call('POST', '/v1/chats', { ...as('ana'), body: { id: 'a0000006' } })).status).toBe(201);
        expect(lines.find((line) => line.msg === 'chat closed for room')).toMatchObject({ chat: 'a0000000', user: 'ana' });
        expect((await call('DELETE', '/v1/chats/a0000000', as('ana'))).status).toBe(404);
        expect((await call('DELETE', '/v1/chats/a0000001', as('ana'))).json).toEqual({ closed: true });
    });

    it('API keys of providers by use: kept by the runner, run by opencode with the model as opencode names it', async () => {
        const { call, tenantKey, platformKey, fake } = await start(() => ({ output: 'the answer\n' }));
        const tenant = { key: platformKey, headers: { 'x-runner-tenant': 'acme' } };
        const added = await call('POST', '/v1/accounts/anthropic', { ...tenant, body: { key: 'sk-ant-api03-abcdefghijkl', label: 'Workspace' } });
        expect(added.json.account).toMatchObject({ provider: 'anthropic', scope: 'tenant' });
        expect(added.text).not.toContain('sk-ant-api03');
        await call('POST', '/v1/accounts/gemini', { ...tenant, body: { key: 'AIzaSyabcdefghijklmnop' } });
        const models = (await call('GET', '/v1/models', { key: tenantKey, headers: { 'x-runner-user': 'ana' } })).json.providers;
        expect(models.find((p: { id: string }) => p.id === 'anthropic')).toMatchObject({ kind: 'usage', models: [], accounts: 1, tenant: 1 });
        expect(models.find((p: { id: string }) => p.id === 'claude-code')).toMatchObject({ kind: 'subscription', accounts: 0 });
        const ana = { key: tenantKey, headers: { 'x-runner-user': 'ana' } };
        expect((await call('POST', '/v1/complete', { ...ana, body: { provider: 'anthropic', model: 'claude-sonnet-5-5', prompt: 'hi' } })).json).toEqual({
            text: 'the answer',
            outcome: { status: 'ok', paidBy: { provider: 'anthropic', account: `t:${added.json.account.id}`, kind: 'key' }, model: 'anthropic/claude-sonnet-5-5' },
        });
        expect(fake.execs.at(-1)!.script).toContain('--format json');
        const exec = fake.execs.at(-1)!;
        expect([exec.env.RUNNER_MODEL, exec.env.ANTHROPIC_API_KEY]).toEqual(['anthropic/claude-sonnet-5-5', 'sk-ant-api03-abcdefghijkl']);
        expect((await call('POST', '/v1/complete', { ...ana, body: { provider: 'gemini', model: 'gemini-3.8-flash', prompt: 'hi' } })).status).toBe(200);
        expect([fake.execs.at(-1)!.env.RUNNER_MODEL, fake.execs.at(-1)!.env.GEMINI_API_KEY]).toEqual(['google/gemini-3.8-flash', 'AIzaSyabcdefghijklmnop']);
        expect((await call('POST', '/v1/complete', { ...ana, body: { provider: 'openai', model: 'gpt-5', prompt: 'hi' } })).json).toEqual({ error: 'no-provider' });
    });

    it('a person without their own subscription uses those of the tenant', async () => {
        const { call, tenantKey, platformKey, fake } = await start();
        // The tenant account added by the platform (or the console) for the tenant itself.
        const tenantScope = { key: platformKey, headers: { 'x-runner-tenant': 'acme' } };
        expect((await call('POST', '/v1/accounts/claude-code', { ...tenantScope, body: { token: TOKEN(2) } })).status).toBe(201);
        await call('POST', '/v1/complete', { key: tenantKey, headers: { 'x-runner-user': 'bob' }, body: { provider: 'claude-code', model: 'sonnet', prompt: 'hi' } });
        expect(fake.execs.at(-1)!.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN(2));
    });

    it('a project key needs its permissions: acting for a person, the accounts of the tenant', async () => {
        const { call, platformKey } = await start();
        const { json } = await call('POST', '/v1/platform/tenants/acme/keys', { key: platformKey, body: { name: 'crm', permissions: ['complete'] } });
        const limited = json.key as string;
        expect((await call('GET', '/v1/models', { key: limited, headers: { 'x-runner-user': 'ana' } })).status).toBe(403);
        expect((await call('GET', '/v1/accounts', { key: limited })).status).toBe(403);
        expect((await call('POST', '/v1/chats', { key: limited, body: { id: 'abcdef01' } })).status).toBe(403);
    });

    it('an account out of credit is skipped for the next one, and said with its reset when none is left', async () => {
        let calls = 0;
        const { call, tenantKey, platformKey } = await start(() => {
            calls += 1;
            return calls === 1 ? { output: `${JSON.stringify({ type: 'result', is_error: true, result: 'Claude AI usage limit reached|1895600000' })}\n`, code: 1 } : { output: claudeResult('from the second') };
        });
        const ana = { key: tenantKey, headers: { 'x-runner-user': 'ana' } };
        await call('POST', '/v1/accounts/claude-code', { ...ana, body: { token: TOKEN(1) } });
        await call('POST', '/v1/accounts/claude-code', { key: platformKey, headers: { 'x-runner-tenant': 'acme' }, body: { token: TOKEN(2) } });
        expect((await call('POST', '/v1/complete', { ...ana, body: { provider: 'claude-code', model: 'sonnet', prompt: 'hi' } })).json.text).toBe('from the second');
        const listed = await call('GET', '/v1/accounts', ana);
        expect(listed.json.accounts[0].noCreditUntil).toBe(new Date(1895600000 * 1000).toISOString());
    });

    // 3.0 (runner #3): the limit of the subscription read from the event of Claude Code, not from its text.
    it('in a chat, an account refused by the limit of its subscription gives way to the next; the last one ends with its outcome', async () => {
        const resets = 1895600000;
        const refused = () => ({
            output: [
                JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: resets, rateLimitType: 'seven_day' } }),
                // A text no pattern knows: the event alone says it is out of credit.
                JSON.stringify({ type: 'result', is_error: true, result: 'Limite settimanale raggiunto', usage: { input_tokens: 3, output_tokens: 0 } }),
                '',
            ].join('\n'),
            code: 1,
        });
        let calls = 0;
        const { call, tenantKey, platformKey, lines } = await start(() => {
            calls += 1;
            return calls === 1 ? refused() : { output: claudeResult('from the second') };
        });
        const ana = { key: tenantKey, headers: { 'x-runner-user': 'ana' } };
        await call('POST', '/v1/accounts/claude-code', { ...ana, body: { token: TOKEN(1) } });
        await call('POST', '/v1/accounts/claude-code', { key: platformKey, headers: { 'x-runner-tenant': 'acme' }, body: { token: TOKEN(2) } });
        await call('POST', '/v1/chats', { ...ana, body: { id: 'abcdef05' } });
        const reply = await call('POST', '/v1/chats/abcdef05/messages', { ...ana, body: { text: 'hello', model: { provider: 'claude-code', model: 'sonnet' } } });
        const events = reply.text.trim().split('\n').map((line) => JSON.parse(line));
        expect(events.at(-1)).toMatchObject({ type: 'done', outcome: { status: 'ok', paidBy: { kind: 'subscription' }, usage: { inputTokens: 10, outputTokens: 5 } } });
        expect(events.at(-1).outcome.paidBy.account).toMatch(/^t:/);
        expect(lines.some((line) => line.creditFrom === 'harness' && line.outOfCreditUntil === new Date(resets * 1000).toISOString())).toBe(true);

        // Both refused: the last one says until when, with its outcome.
        calls = -100;
        const both = await start(refused);
        await both.call('POST', '/v1/accounts/claude-code', { key: both.tenantKey, headers: { 'x-runner-user': 'ana' }, body: { token: TOKEN(1) } });
        await both.call('POST', '/v1/chats', { key: both.tenantKey, headers: { 'x-runner-user': 'ana' }, body: { id: 'abcdef06' } });
        const ended = await both.call('POST', '/v1/chats/abcdef06/messages', { key: both.tenantKey, headers: { 'x-runner-user': 'ana' }, body: { text: 'hello', model: { provider: 'claude-code', model: 'sonnet' } } });
        const last = ended.text.trim().split('\n').map((line) => JSON.parse(line)).at(-1);
        expect(last).toMatchObject({ type: 'error', message: `no-credit:${new Date(resets * 1000).toISOString()}`, outcome: { status: 'no-credit', until: new Date(resets * 1000).toISOString(), paidBy: { provider: 'claude-code', kind: 'subscription' } } });
    });

    // 2.3 (runner #3): the context of a launch and its system prompt.
    it('a launch brings its context to the harness and the log, and its system prompt apart from the message', async () => {
        const { call, tenantKey, fake, lines } = await start();
        const ana = { key: tenantKey, headers: { 'x-runner-user': 'ana' } };
        await call('POST', '/v1/accounts/claude-code', { ...ana, body: { token: TOKEN(1) } });
        const context = { organization: 'consuletica', project: 'crm', memory: 'consuletica:crm', runId: 'r-42' };
        const answer = await call('POST', '/v1/complete', { ...ana, body: { provider: 'claude-code', model: 'sonnet', prompt: 'the input', system: 'You classify leads.', context } });
        expect(answer.status).toBe(200);
        const exec = fake.execs.at(-1)!;
        expect(exec.script).toContain('--append-system-prompt-file /tmp/runner-system.txt');
        expect(JSON.parse(exec.env.RUNNER_CONTEXT)).toEqual(context);
        expect(fake.writes.find((write) => write.path === '/tmp/runner-system.txt')?.text).toBe('You classify leads.');
        expect(fake.writes.find((write) => write.path !== '/tmp/runner-system.txt')?.text).toBe('the input');
        expect(lines.find((line) => line.msg === 'completion')).toMatchObject({ organization: 'consuletica', project: 'crm', memory: 'consuletica:crm', runId: 'r-42' });
        expect(JSON.stringify(lines)).not.toContain('You classify leads.');

        // Without them, nothing of the kind.
        await call('POST', '/v1/complete', { ...ana, body: { provider: 'claude-code', model: 'sonnet', prompt: 'hi' } });
        expect(fake.execs.at(-1)!.script).not.toContain('--append-system-prompt-file');
        expect(fake.execs.at(-1)!.env.RUNNER_CONTEXT).toBeUndefined();

        // A context too big, or not a few short fields, is refused.
        expect((await call('POST', '/v1/complete', { ...ana, body: { provider: 'claude-code', model: 'sonnet', prompt: 'hi', context: { note: 'x'.repeat(300) } } })).status).toBe(400);
        expect((await call('POST', '/v1/complete', { ...ana, body: { provider: 'claude-code', model: 'sonnet', prompt: 'hi', context: { nested: { a: 1 } } } })).status).toBe(400);
        expect((await call('POST', '/v1/complete', { ...ana, body: { provider: 'claude-code', model: 'sonnet', prompt: 'hi', system: 42 } })).status).toBe(400);
    });

    it('in a chat on opencode, the system prompt is the prompt of an agent of its own', async () => {
        const { call, tenantKey, fake } = await start(() => ({ output: '{"type":"text","part":{"type":"text","text":"ok"}}\n' }));
        const ana = { key: tenantKey, headers: { 'x-runner-user': 'ana' } };
        await call('POST', '/v1/accounts/opencode-go', { ...ana, body: { key: 'ocg-key-12345678' } });
        await call('POST', '/v1/chats', { ...ana, body: { id: 'abcdef07' } });
        const reply = await call('POST', '/v1/chats/abcdef07/messages', { ...ana, body: { text: 'hello', model: { provider: 'opencode-go', model: 'kimi-k2' }, system: 'Answer in Italian.', context: { organization: 'demo' } } });
        expect(reply.status).toBe(200);
        const exec = fake.execs.at(-1)!;
        expect(exec.script).toContain('--agent runner');
        expect(JSON.parse(exec.env.OPENCODE_CONFIG_CONTENT).agent).toEqual({ runner: { mode: 'primary', prompt: '{file:/tmp/runner-system.txt}' } });
        expect(fake.writes.find((write) => write.path === '/tmp/runner-system.txt')?.text).toBe('Answer in Italian.');
        expect(JSON.parse(exec.env.RUNNER_CONTEXT)).toEqual({ organization: 'demo' });
        expect((await call('POST', '/v1/chats/abcdef07/messages', { ...ana, body: { text: 'hi', model: { provider: 'opencode-go', model: 'kimi-k2' }, context: [1] } })).status).toBe(400);
    });

    // 2.4 (runner #3, step 3): the defaults of the tenant, the same for every app of it.
    it('the defaults of a tenant: read by whoever uses it, set by whoever administers its accounts, checked', async () => {
        const { call, tenantKey, platformKey, lines } = await start();
        const ana = { key: tenantKey, headers: { 'x-runner-user': 'ana' } };
        const tenant = { key: platformKey, headers: { 'x-runner-tenant': 'acme' } };
        expect((await call('GET', '/v1/defaults', ana)).json).toEqual({ defaults: {} });
        // A person sets none (the defaults are the organization's).
        expect((await call('PUT', '/v1/defaults/claude-code', { ...ana, body: { model: 'opus' } })).status).toBe(403);
        const set = await call('PUT', '/v1/defaults/claude-code', { ...tenant, body: { model: 'opus', effort: 'high' } });
        expect(set.json).toEqual({ defaults: { 'claude-code': { model: 'opus', effort: 'high' } } });
        await call('PUT', '/v1/defaults/opencode-go', { ...tenant, body: { model: 'kimi-k2' } });
        expect((await call('GET', '/v1/defaults', ana)).json.defaults).toEqual({ 'claude-code': { model: 'opus', effort: 'high' }, 'opencode-go': { model: 'kimi-k2' } });
        expect(lines.some((line) => line.msg === 'defaults set' && line.provider === 'claude-code' && line.effort === 'high')).toBe(true);
        // Not a default: refused; empty: taken away.
        expect((await call('PUT', '/v1/defaults/claude-code', { ...tenant, body: { effort: 'extreme' } })).status).toBe(400);
        expect((await call('PUT', '/v1/defaults/Not%20A%20Provider', { ...tenant, body: { model: 'x' } })).status).toBe(400);
        expect((await call('PUT', '/v1/defaults/claude-code', { ...tenant, body: { model: 'bad model!' } })).status).toBe(400);
        expect((await call('PUT', '/v1/defaults/opencode-go', { ...tenant, body: {} })).json.defaults).toEqual({ 'claude-code': { model: 'opus', effort: 'high' } });
    });

    // 2.16 (runner #11): the models the tenant chose for the agents of its projects, and its default on the runner.
    it('the choices of a tenant: read by whoever uses it, set by whoever administers it, checked; the default beside them', async () => {
        const { call, tenantKey, platformKey, lines } = await start();
        const ana = { key: tenantKey, headers: { 'x-runner-user': 'ana' } };
        const tenant = { key: platformKey, headers: { 'x-runner-tenant': 'acme' } };
        expect((await call('GET', '/v1/choices', ana)).json).toEqual({ projects: {}, default: null });
        const agents = { analyst: { provider: 'claude-code', model: 'opus', effort: 'high' } };
        expect((await call('PUT', '/v1/choices', { ...ana, body: { project: 'acme/site', agents } })).status).toBe(403);
        await call('PUT', '/v1/defaults/claude-code', { ...tenant, body: { model: 'sonnet' } });
        const set = await call('PUT', '/v1/choices', { ...tenant, body: { project: 'acme/site', agents } });
        expect(set.json).toEqual({ projects: { 'acme/site': agents }, default: { provider: 'claude-code', model: 'sonnet' } });
        expect((await call('GET', '/v1/choices', ana)).json.projects).toEqual({ 'acme/site': agents });
        expect(lines.some((line) => line.msg === 'choices set' && line.project === 'acme/site' && line.agents === 1)).toBe(true);
        for (const body of [{ project: '../x', agents }, { project: 'acme/site', agents: { analyst: { provider: 'claude-code' } } }, { project: 'acme/site', agents: { analyst: { provider: 'claude-code', model: 'opus', effort: 'huge' } } }]) {
            expect((await call('PUT', '/v1/choices', { ...tenant, body })).status).toBe(400);
        }
        expect((await call('PUT', '/v1/choices', { ...tenant, body: { project: 'acme/site', agents: {} } })).json.projects).toEqual({});
    });

    // 2.5 (runner #3, step 4): the update by itself, asked by a platform key.
    it('a platform key starts the update of the runner and reads how it goes; a person or a tenant cannot', async () => {
        const { call, platformKey, tenantKey } = await start();
        const platform = { key: platformKey };
        expect((await call('GET', '/v1/platform/status', platform)).json).toMatchObject({ version: '1.0.0', updatable: true });
        expect((await call('POST', '/v1/platform/update', { key: tenantKey, body: { version: '2.0.0' } })).status).toBe(403);
        expect((await call('POST', '/v1/platform/update', { ...platform, body: { version: 'latest' } })).status).toBe(400);
        expect((await call('POST', '/v1/platform/update', { ...platform, body: { version: '1.0.0' } })).json).toEqual({ error: 'same' });
        const started = await call('POST', '/v1/platform/update', { ...platform, body: { version: '2.0.0' } });
        expect(started.status).toBe(202);
        expect(started.json.update).toMatchObject({ status: 'running', from: '1.0.0', to: '2.0.0' });
        expect((await call('GET', '/v1/platform/update', platform)).json.update).toMatchObject({ status: 'running', to: '2.0.0' });
        expect((await call('GET', '/v1/platform/status', platform)).json.update).toMatchObject({ status: 'running' });
        expect((await call('POST', '/v1/platform/update', { ...platform, body: { version: '2.0.1' } })).json).toEqual({ error: 'running' });
    });

    it('a chat belongs to its person: replies stream as JSON lines, others cannot reach it', async () => {
        const { call, tenantKey } = await start(() => ({
            output: [
                JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hi ' } } }),
                JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Ana' } } }),
                JSON.stringify({ type: 'result', result: 'Hi Ana' }),
                '',
            ].join('\n'),
        }));
        const ana = { key: tenantKey, headers: { 'x-runner-user': 'ana' } };
        await call('POST', '/v1/accounts/claude-code', { ...ana, body: { token: TOKEN(1) } });
        expect((await call('POST', '/v1/chats', { ...ana, body: { id: 'abcdef01', tools: [{ name: 'read_page', description: 'Reads', inputSchema: { type: 'object' } }] } })).status).toBe(201);
        const reply = await call('POST', '/v1/chats/abcdef01/messages', { ...ana, body: { text: 'hello', model: { provider: 'claude-code', model: 'sonnet' } } });
        const events = reply.text.trim().split('\n').map((line) => JSON.parse(line));
        expect(events.slice(0, 2)).toEqual([{ type: 'text', text: 'Hi ' }, { type: 'text', text: 'Ana' }]);
        expect(events[2]).toMatchObject({ type: 'done', outcome: { status: 'ok', paidBy: { provider: 'claude-code', kind: 'subscription' }, model: 'sonnet' } });
        expect((await call('POST', '/v1/chats/abcdef01/messages', { key: tenantKey, headers: { 'x-runner-user': 'bob' }, body: { text: 'hi', model: { provider: 'claude-code', model: 'sonnet' } } })).status).toBe(404);
        expect((await call('DELETE', '/v1/chats/abcdef01', ana)).json).toEqual({ closed: true });
    });

    // 2.1 (runner #2): the person moved to another page of the app, the tools of the chat follow.
    it('a message with tools replaces the tools of the chat, one without keeps them, and they are checked as at the start', async () => {
        const { call, tenantKey, fake, runtime } = await start();
        const ana = { key: tenantKey, headers: { 'x-runner-user': 'ana' } };
        const model = { provider: 'claude-code', model: 'sonnet' };
        const offered = () => JSON.parse(JSON.parse(fake.execs.at(-1)!.env.RUNNER_MCP).mcpServers.tools.env.RUNNER_TOOLS).map((tool: { name: string }) => tool.name);
        await call('POST', '/v1/accounts/claude-code', { ...ana, body: { token: TOKEN(1) } });
        await call('POST', '/v1/chats', { ...ana, body: { id: 'abcdef03', tools: [{ name: 'read_theme', description: 'Reads', inputSchema: { type: 'object' } }] } });

        await call('POST', '/v1/chats/abcdef03/messages', { ...ana, body: { text: 'on themes', model } });
        expect(offered()).toEqual(['read_theme']);
        expect(fake.execs.at(-1)!.script).toContain('--mcp-config');

        await call('POST', '/v1/chats/abcdef03/messages', { ...ana, body: { text: 'on components', model, tools: [
            { name: 'html-to-liquid', description: 'Converts', inputSchema: { type: 'object' } },
            { name: 'bad name!', description: 'Refused', inputSchema: { type: 'object' } },
        ] } });
        expect(offered()).toEqual(['html-to-liquid']);
        expect(fake.execs.at(-1)!.script).toContain('--continue');

        await call('POST', '/v1/chats/abcdef03/messages', { ...ana, body: { text: 'still there', model } });
        expect(offered()).toEqual(['html-to-liquid']);
        // A tool no longer offered is unknown to the chat.
        const token = JSON.parse(fake.execs.at(-1)!.env.RUNNER_MCP).mcpServers.tools.env.RUNNER_TOOLS_TOKEN;
        await expect(runtime.tenant('acme')!.chats.callTool('abcdef03', token, 'read_theme', {})).rejects.toThrow('unknown tool');

        // An empty list: no tools, no MCP server.
        await call('POST', '/v1/chats/abcdef03/messages', { ...ana, body: { text: 'none', model, tools: [] } });
        expect(fake.execs.at(-1)!.env.RUNNER_MCP).toBeUndefined();
        expect(fake.execs.at(-1)!.script).not.toContain('--mcp-config');
    });

    it('a call of a tool from the container reaches the client with the reply, and its answer goes back', async () => {
        const holder: { runtime?: Runtime; result?: unknown } = {};
        const ctx = await start(async (exec) => {
            // The MCP server of the container calls the tool with the token of the chat it was given.
            const mcp = JSON.parse(exec.env.RUNNER_MCP);
            const { RUNNER_TOOLS_TOKEN: token, RUNNER_TOOLS_URL: url } = mcp.mcpServers.tools.env;
            expect(url).toBe('http://runner:8080/v1/internal/acme/chats/abcdef02/tool');
            holder.result = await holder.runtime!.tenant('acme')!.chats.callTool('abcdef02', token, 'read_page', { url: '/home' });
            return { output: claudeResult('done') };
        });
        holder.runtime = ctx.runtime;
        const { call, tenantKey, runtime } = ctx;
        const ana = { key: tenantKey, headers: { 'x-runner-user': 'ana' } };
        await call('POST', '/v1/accounts/claude-code', { ...ana, body: { token: TOKEN(1) } });
        await call('POST', '/v1/chats', { ...ana, body: { id: 'abcdef02', tools: [{ name: 'read_page', description: 'Reads', inputSchema: { type: 'object' } }] } });
        const events: Array<{ type: string; id?: string; name?: string }> = [];
        await runtime.tenant('acme')!.chats.send('abcdef02', 'hello', { provider: 'claude-code', model: 'sonnet' }, (event) => {
            events.push(event as never);
            // The client runs the tool and answers over HTTP; another person could not.
            if (event.type === 'tool-call') {
                void call('POST', `/v1/chats/abcdef02/calls/${event.id}`, { key: tenantKey, headers: { 'x-runner-user': 'bob' }, body: { result: 'not yours' } })
                    .then((refused) => {
                        expect(refused.status).toBe(404);
                        return call('POST', `/v1/chats/abcdef02/calls/${event.id}`, { ...ana, body: { result: '<h1>Home</h1>' } });
                    });
            }
        });
        expect(events[0]).toMatchObject({ type: 'tool-call', name: 'read_page', input: { url: '/home' } });
        expect(holder.result).toEqual({ result: '<h1>Home</h1>' });
        expect(events.at(-1)).toMatchObject({ type: 'done', outcome: { status: 'ok' } });
        expect((await call('POST', '/v1/internal/acme/chats/abcdef02/tool', { body: { name: 'read_page', input: {} }, headers: { 'x-chat-token': 'nope' } })).status).toBe(401);
    });

    it('never writes a token, a prompt or an answer in its log', async () => {
        const { call, tenantKey, lines } = await start();
        const ana = { key: tenantKey, headers: { 'x-runner-user': 'ana' } };
        await call('POST', '/v1/accounts/claude-code', { ...ana, body: { token: TOKEN(1) } });
        await call('POST', '/v1/complete', { ...ana, body: { provider: 'claude-code', model: 'sonnet', prompt: 'secret prompt' } });
        const all = JSON.stringify(lines);
        expect(all).not.toContain('sk-ant');
        expect(all).not.toContain('secret prompt');
        expect(all).not.toContain('hello');
        expect(all).not.toContain(tenantKey);
    });

    it('removing a tenant takes its keys and its people with it', async () => {
        const { call, platformKey, tenantKey } = await start();
        expect((await call('DELETE', '/v1/platform/tenants/acme', { key: platformKey })).json).toEqual({ removed: true });
        expect((await call('GET', '/v1/info', { key: tenantKey })).status).toBe(401);
    });
});

describe('2.0: a tenant is an organization, shared by the apps that work for it', () => {
    async function pairApp(call: Awaited<ReturnType<typeof start>>['call'], adminToken: string, app: string) {
        const { json: code } = await call('POST', '/v1/admin/pairing', { key: adminToken });
        return (await call('POST', '/v1/pair', { body: { code: code.code, name: app, app } })).json as { key: string; record: { id: string; app?: string; project?: string } };
    }

    it('a key of an app sees the organizations it made; another app asks, the admin grants, then both use the same accounts', async () => {
        const { call, adminToken, lines } = await start();
        const cms = await pairApp(call, adminToken, 'cms');
        expect(cms.record).toMatchObject({ app: 'cms' });
        expect(cms.record.project).toBeUndefined();
        const made = await call('POST', '/v1/platform/tenants', { key: cms.key, body: { id: 'globex', name: 'Globex' } });
        expect(made.status).toBe(201);
        expect(made.json.tenant.platforms).toEqual([cms.record.id]);

        // Another app does not see it, and asking to make it leaves a request for the admin.
        const playbook = await pairApp(call, adminToken, 'playbook');
        expect((await call('GET', '/v1/platform/tenants', { key: playbook.key })).json.tenants).toEqual([]);
        const asked = await call('POST', '/v1/platform/tenants', { key: playbook.key, body: { id: 'globex' } });
        expect(asked.status).toBe(409);
        expect(asked.json.error).toBe('needs-grant');
        // Asking again: the same request, not a second one.
        expect((await call('POST', '/v1/platform/tenants', { key: playbook.key, body: { id: 'globex' } })).json.grant).toBe(asked.json.grant);
        expect((await call('GET', '/v1/accounts', { key: playbook.key, headers: { 'x-runner-tenant': 'globex' } })).status).toBe(404);
        const grants = (await call('GET', '/v1/admin/grants', { key: adminToken })).json.grants;
        expect(grants).toEqual([expect.objectContaining({ tenant: 'globex', key: playbook.record.id, keyName: 'playbook', app: 'playbook' })]);
        expect((await call('GET', '/v1/admin/grants', { key: playbook.key })).status).toBe(403);
        await call('POST', `/v1/admin/grants/${asked.json.grant}/approve`, { key: adminToken });
        expect((await call('GET', '/v1/admin/grants', { key: adminToken })).json.grants).toEqual([]);

        // Granted: a key of its own for the tenant, and the accounts of the organization serve both apps.
        const own = (await call('POST', '/v1/platform/tenants/globex/keys', { key: playbook.key, body: { name: 'playbook', permissions: ['complete', 'accounts', 'act-as-user'] } })).json;
        await call('POST', '/v1/accounts/claude-code', { key: made.json.key, headers: { 'x-runner-user': 'ana' }, body: { token: TOKEN(3) } });
        const answer = await call('POST', '/v1/complete', { key: own.key, headers: { 'x-runner-user': 'ana', 'x-runner-app': 'playbook', 'x-runner-project': 'globex/site' }, body: { provider: 'claude-code', model: 'sonnet', prompt: 'hi' } });
        expect(answer.status).toBe(200);
        // The app and the project are a label of the log.
        expect(lines.find((line) => line.msg === 'completion')).toMatchObject({ tenant: 'globex', app: 'playbook', project: 'globex/site' });
        expect((await call('POST', '/v1/complete', { key: own.key, headers: { 'x-runner-project': '../etc' }, body: { provider: 'claude-code', model: 'sonnet', prompt: 'hi' } })).status).toBe(400);

        // The admin takes it away: the app no longer sees it; a platform key revoked leaves no tenant seeing it.
        await call('DELETE', `/v1/admin/tenants/globex/platforms/${playbook.record.id}`, { key: adminToken });
        expect((await call('GET', '/v1/platform/tenants', { key: playbook.key })).json.tenants).toEqual([]);
        await call('DELETE', `/v1/platform/keys/${cms.record.id}`, { key: cms.key });
        expect((await call('GET', '/v1/platform/status', { key: adminToken })).json.tenants.find((t: { id: string }) => t.id === 'globex').platforms).toBeUndefined();
    });

    it('migrates the tenants of the apps before 2.0 to their organizations, merging the accounts of the same one', async () => {
        const { call, adminToken, runtime } = await start();
        const { json: code1 } = await call('POST', '/v1/admin/pairing', { key: adminToken });
        const crm = (await call('POST', '/v1/pair', { body: { code: code1.code, name: 'crm', project: 'crm' } })).json;
        const { json: code2 } = await call('POST', '/v1/admin/pairing', { key: adminToken });
        const cms = (await call('POST', '/v1/pair', { body: { code: code2.code, name: 'cms', project: 'cms' } })).json;
        const crmGlobex = (await call('POST', '/v1/platform/tenants', { key: crm.key, body: { id: 'crm-globex' } })).json;
        const cmsGlobex = (await call('POST', '/v1/platform/tenants', { key: cms.key, body: { id: 'cms-globex' } })).json;
        await call('POST', '/v1/platform/tenants', { key: crm.key, body: { id: 'crm' } });
        // The same Claude subscription in both, one more in the CMS; a key of OpenCode Go only in the CRM.
        await call('POST', '/v1/accounts/claude-code', { key: crm.key, headers: { 'x-runner-tenant': 'crm-globex' }, body: { token: TOKEN(1) } });
        await call('POST', '/v1/accounts/claude-code', { key: cms.key, headers: { 'x-runner-tenant': 'cms-globex' }, body: { token: TOKEN(1) } });
        await call('POST', '/v1/accounts/claude-code', { key: cms.key, headers: { 'x-runner-tenant': 'cms-globex' }, body: { token: TOKEN(2) } });
        await call('POST', '/v1/accounts/opencode-go', { key: crm.key, headers: { 'x-runner-tenant': 'crm-globex' }, body: { key: 'ocg-key-12345678' } });

        // A dry run changes nothing; the app itself (`crm`) needs a name.
        const plan = (await call('POST', '/v1/admin/migrate-tenants', { key: adminToken, body: {} })).json;
        expect(plan.applied).toBe(false);
        expect(plan.moves).toEqual([
            { from: 'crm-globex', to: 'globex', merge: false, platforms: [crm.record.id] },
            { from: 'cms-globex', to: 'globex', merge: true, platforms: [cms.record.id] },
        ]);
        expect(plan.skipped).toEqual([{ tenant: 'crm', reason: 'needs-name' }]);
        expect(runtime.registry.tenant('crm-globex')).toBeDefined();
        expect((await call('POST', '/v1/admin/migrate-tenants', { key: crm.key, body: {} })).status).toBe(403);

        const done = (await call('POST', '/v1/admin/migrate-tenants', { key: adminToken, body: { apply: true, map: { crm: 'consuletica' } } })).json;
        expect(done.applied).toBe(true);
        expect(runtime.registry.tenants().map((t) => t.id).sort()).toEqual(['acme', 'consuletica', 'globex']);
        // The keys of the tenants follow it; the platform keys are keys of their app and see what they saw.
        expect((await call('GET', '/v1/info', { key: cmsGlobex.key })).json.tenant).toBe('globex');
        expect((await call('GET', '/v1/info', { key: crmGlobex.key })).json.tenant).toBe('globex');
        const keys = (await call('GET', '/v1/platform/keys', { key: adminToken })).json.keys;
        expect(keys.find((k: { id: string }) => k.id === crm.record.id)).toMatchObject({ app: 'crm' });
        expect((await call('GET', '/v1/platform/tenants', { key: crm.key })).json.tenants.map((t: { id: string }) => t.id).sort()).toEqual(['consuletica', 'globex']);
        expect((await call('GET', '/v1/platform/tenants', { key: cms.key })).json.tenants.map((t: { id: string }) => t.id)).toEqual(['globex']);
        // The accounts joined: the same subscription once, the others kept.
        const accounts = (await call('GET', '/v1/accounts', { key: adminToken, headers: { 'x-runner-tenant': 'globex' } })).json.accounts;
        expect(accounts.filter((a: { provider: string }) => a.provider === 'claude-code')).toHaveLength(2);
        expect(accounts.filter((a: { provider: string }) => a.provider === 'opencode-go')).toHaveLength(1);
    });
});
