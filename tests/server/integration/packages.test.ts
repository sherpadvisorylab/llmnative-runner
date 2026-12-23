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
import { digestOf } from '../../../server/src/packages.ts';
import type { ToolHost, ToolSpec } from '../../../server/src/run.ts';
import { Runtime } from '../../../server/src/runtime.ts';
import { readTar } from '../../../server/src/tar.ts';
import { agentFiles, archiveOf, toolFiles } from '../packagesFixtures.ts';

// The packages of 2.7 (runner #4, phase R1) over HTTP: two apps register theirs, a tenant switches some on and runs
// them. The containers are faked: the harness answers what a test says, the tools print what a test says.

const TOKEN = `sk-ant-oat01-${'1'.repeat(30)}`;
const servers: Array<{ close: () => void }> = [];
afterEach(() => { for (const server of servers.splice(0)) server.close(); });

type ToolAnswer = (spec: ToolSpec) => { code?: number; stdout: string; timedOut?: boolean } | Promise<{ code?: number; stdout: string; timedOut?: boolean }>;

async function start(options: { model?: (prompt: string, system: string) => string; tool?: ToolAnswer } = {}) {
    const dataDir = mkdtempSync(join(tmpdir(), 'runner-packages-'));
    const lines: Array<Record<string, unknown>> = [];
    const written = new Map<string, string>();
    const host: ChatHost = {
        async start() {},
        async exec(container, _script, _env, onOutput) {
            const text = options.model?.(written.get(`${container}:prompt`) ?? '', written.get(`${container}:system`) ?? '') ?? '{}';
            onOutput(`${JSON.stringify({ type: 'result', result: text, usage: { input_tokens: 12, output_tokens: 4 } })}\n`);
            return 0;
        },
        async remove() {},
        async write(container, path, data) { written.set(`${container}:${path.includes('system') ? 'system' : 'prompt'}`, Buffer.from(data).toString('utf8')); },
        async interrupt() {},
    };
    const specs: ToolSpec[] = [];
    const tools: ToolHost = {
        async run(spec) {
            specs.push(spec);
            const answer: { code?: number; stdout: string; timedOut?: boolean } = await (options.tool ?? (() => ({ stdout: JSON.stringify({ paths: ['/a'] }) })))(spec);
            return { code: answer.code ?? 0, stdout: answer.stdout, timedOut: answer.timedOut ?? false };
        },
    };
    const runtime = new Runtime({
        config: readConfig({ DATA_DIR: dataDir, RUNNER_VERSION: '2.7.0', CONSOLE_DIR: '' }),
        host,
        tools,
        log: (msg, details) => lines.push({ msg, ...details }),
        claude: (file) => new ClaudeAccounts(file, () => { throw new Error('no CLI'); }),
    });
    const server = createRunnerServer(runtime);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const call = async (method: string, path: string, given: { key?: string; body?: unknown; raw?: Buffer; headers?: Record<string, string> } = {}) => {
        const response = await fetch(`${base}${path}`, {
            method,
            headers: {
                ...(given.key ? { authorization: `Bearer ${given.key}` } : {}),
                ...(given.body !== undefined ? { 'content-type': 'application/json' } : {}),
                ...(given.raw ? { 'content-type': 'application/gzip' } : {}),
                ...given.headers,
            },
            ...(given.body !== undefined ? { body: JSON.stringify(given.body) } : given.raw ? { body: given.raw } : {}),
        });
        const text = await response.text();
        let json: any = text;
        try { json = JSON.parse(text); } catch { /* text */ }
        return { status: response.status, json };
    };
    const admin = (runtime as any).adminToken as string;
    const pair = async (app: string) => {
        const { json: code } = await call('POST', '/v1/admin/pairing', { key: admin });
        return (await call('POST', '/v1/pair', { body: { code: code.code, name: app, app } })).json.key as string;
    };
    const cms = await pair('cms');
    const crm = await pair('crm');
    const tenant = async (id: string) => {
        const made = await call('POST', '/v1/platform/tenants', { key: cms, body: { id, name: id, key: false } });
        expect(made.status).toBe(201);
        const key = await call('POST', `/v1/platform/tenants/${id}/keys`, { key: cms, body: { name: 'agentico', permissions: ['complete', 'packages:tenant', 'run', 'accounts:tenant'] } });
        await call('POST', '/v1/accounts/claude-code', { key: key.json.key, body: { token: TOKEN } });
        return key.json.key as string;
    };
    return { runtime, call, cms, crm, tenant, lines, specs, dataDir };
}

describe('packages over HTTP', () => {
    it('an app registers its packages; the others see them and cannot take them away', async () => {
        const { call, cms, crm, tenant } = await start();
        const files = toolFiles();
        const put = (key: string, kind: string, name: string, raw: Buffer, digest?: string) => call('PUT', `/v1/packages/${kind}/${name}`, { key, raw, ...(digest ? { headers: { 'x-package-digest': digest } } : {}) });
        const created = await put(cms, 'tool', 'read_sitemap', archiveOf(files), digestOf(files));
        expect(created.status).toBe(201);
        expect(created.json).toMatchObject({ result: 'created', package: { name: 'cms/read_sitemap', owner: 'cms', status: 'ready' } });
        expect((await put(cms, 'tool', 'read_sitemap', archiveOf(files))).json.result).toBe('unchanged');
        expect((await put(cms, 'tool', 'read_sitemap', archiveOf(toolFiles('read_sitemap', '2.0.0')), 'sha256:bad')).json).toMatchObject({ error: 'digest mismatch' });
        expect((await put(cms, 'agent', 'classifier', archiveOf(agentFiles('classifier', { tools: ['read_sitemap'] })))).json).toMatchObject({ error: 'invalid manifest', problems: ['an agent "model" uses no tools: execution "harness" for an agent with tools'] });
        // The catalog is for every key, a tenant's too.
        const key = await tenant('acme');
        expect((await call('GET', '/v1/packages', { key })).json.packages).toMatchObject([{ name: 'cms/read_sitemap', version: '1.0.0' }]);
        // Another app: a name alone is in its own group; it cannot take off a package it does not use.
        expect((await call('DELETE', '/v1/packages/tool/read_sitemap', { key: crm })).status).toBe(404);
        expect((await call('DELETE', '/v1/packages/tool/cms/read_sitemap', { key: crm })).json).toEqual({ error: 'not-installed' });
        expect((await put(crm, 'tool', 'read_sitemap', archiveOf(files))).json.package.name).toBe('crm/read_sitemap');
        // A tenant key does not register.
        expect((await put(key, 'tool', 'x', archiveOf(files))).status).toBe(403);
        // The app disconnects: its packages go, the others stay.
        expect((await call('DELETE', '/v1/packages', { key: cms })).json).toEqual({ removed: [{ kind: 'tool', name: 'cms/read_sitemap' }], kept: [] });
        expect((await call('GET', '/v1/packages', { key })).json.packages.map((item: { name: string }) => item.name)).toEqual(['crm/read_sitemap']);
    });

    // Runner #33: a package by its identity, for more apps, and the copy of a tenant.
    it('two apps install one package by its identity; a tenant has its own copy', async () => {
        const { call, cms, crm, tenant } = await start();
        const put = (key: string, path: string, raw: Buffer) => call('PUT', path, { key, raw });
        const shared = '/v1/packages/agent/software-delivery/classifier';
        expect((await put(cms, shared, archiveOf(agentFiles()))).json).toMatchObject({ result: 'created', package: { name: 'software-delivery/classifier', owner: 'cms', installedBy: [{ app: 'cms' }] } });
        expect((await put(crm, shared, archiveOf(agentFiles()))).json).toMatchObject({ result: 'unchanged', package: { owner: 'crm', installedBy: [{ app: 'cms' }, { app: 'crm' }] } });
        // `owner` of before: the asking app when it uses the package.
        expect((await call('GET', '/v1/packages', { key: crm })).json.packages).toMatchObject([{ name: 'software-delivery/classifier', owner: 'crm' }]);
        const acme = await tenant('acme');
        const other = await tenant('other');
        // The copy of a tenant: a platform key with the tenant; a key of the tenant does not register.
        const copy = archiveOf(agentFiles('classifier', { label: 'Classifier of acme' }));
        expect((await call('PUT', '/v1/tenant/packages/agent/software-delivery/classifier', { key: acme, raw: copy })).status).toBe(403);
        const mine = await call('PUT', '/v1/tenant/packages/agent/software-delivery/classifier', { key: cms, raw: copy, headers: { 'x-runner-tenant': 'acme' } });
        expect(mine.json).toMatchObject({ result: 'created', package: { tenant: 'acme', manifest: { label: 'Classifier of acme' } } });
        const labels = async (key: string) => (await call('GET', '/v1/packages', { key })).json.packages.map((item: { name: string; manifest: { label: string } }) => [item.name, item.manifest.label]);
        expect(await labels(acme)).toEqual([['software-delivery/classifier', 'Classifier of acme']]);
        expect(await labels(other)).toEqual([['software-delivery/classifier', 'Classifier']]);
        expect((await call('GET', '/v1/packages', { key: cms })).json.packages.map((item: { tenant?: string }) => item.tenant ?? null)).toEqual([null, 'acme']);
        // cms disconnects: the copy of acme goes, the common one stays for crm.
        expect((await call('DELETE', '/v1/packages', { key: cms })).json).toEqual({
            removed: [{ kind: 'agent', name: 'software-delivery/classifier', tenant: 'acme' }],
            kept: [{ kind: 'agent', name: 'software-delivery/classifier' }],
        });
        expect(await labels(acme)).toEqual([['software-delivery/classifier', 'Classifier']]);
    });

    it('a package runs only for a tenant that switched it on; a tool gets its configuration, which never comes back', async () => {
        const { call, cms, tenant, specs, lines } = await start();
        await call('PUT', '/v1/packages/tool/mail', { key: cms, raw: archiveOf(toolFiles('mail', '1.0.0', { config: [{ name: 'password', secret: true }], network: ['imap.example.com'] })) });
        const acme = await tenant('acme');
        const other = await tenant('other');
        const run = (key: string) => call('POST', '/v1/run', { key, body: { kind: 'tool', name: 'cms/mail', input: { url: 'https://example.com' } } });
        expect((await run(acme)).json).toMatchObject({ error: 'not-active' });
        expect((await call('PUT', '/v1/tenant/packages', { key: acme, body: { tools: ['cms/mail'] } })).json).toEqual({ agents: [], tools: ['cms/mail'], workflows: [] });
        expect((await run(acme)).json).toMatchObject({ error: 'needs-config', problems: ['password'] });
        const configured = await call('PUT', '/v1/tenant/packages/tool/cms/mail/config', { key: acme, body: { password: 'hunter2' } });
        expect(configured.json).toEqual({ fields: [{ name: 'password', secret: true, required: true, given: true }], missing: [] });
        const ran = await run(acme);
        expect(ran.json).toMatchObject({ status: 'ok', output: { paths: ['/a'] } });
        expect(ran.json.runId).toMatch(/^run_/);
        const spec = specs[0];
        expect(spec).toMatchObject({ image: 'node:24-slim', command: ['node', 'bin/tool.mjs'], network: true, timeoutMs: 60_000, owner: 'acme' });
        expect(JSON.parse(spec.env.RUNNER_TOOL_CONFIG)).toEqual({ password: 'hunter2' });
        expect(JSON.parse(spec.stdin.toString())).toEqual({ url: 'https://example.com' });
        expect(readTar(spec.files, 10).map((file) => file.path)).toEqual(['pkg/agentico.json', 'pkg/bin/tool.mjs']);
        // The other tenant has not switched it on.
        expect((await run(other)).status).toBe(409);
        // Neither the secret nor the input in the log.
        expect(JSON.stringify(lines)).not.toContain('hunter2');
        expect(JSON.stringify(lines)).not.toContain('example.com');
        expect(lines).toContainEqual(expect.objectContaining({ msg: 'package run', tenant: 'acme', package: 'cms/mail', status: 'ok' }));
    });

    it('runs the copy of a tenant for that tenant only (runner #33)', async () => {
        const { call, cms, tenant, specs } = await start();
        const acme = await tenant('acme');
        const other = await tenant('other');
        const tool = 'software-delivery/read_sitemap';
        await call('PUT', `/v1/tenant/packages/tool/${tool}`, { key: cms, raw: archiveOf(toolFiles()), headers: { 'x-runner-tenant': 'acme' } });
        const run = (key: string) => call('POST', '/v1/run', { key, body: { kind: 'tool', name: tool, input: { url: 'https://example.com' } } });
        expect((await call('PUT', '/v1/tenant/packages', { key: acme, body: { tools: [tool] } })).status).toBe(200);
        expect((await run(acme)).json).toMatchObject({ status: 'ok' });
        expect(specs[0]).toMatchObject({ owner: 'acme' });
        expect((await call('PUT', '/v1/tenant/packages', { key: other, body: { tools: [tool] } })).status).toBe(200);
        expect((await run(other)).json).toMatchObject({ error: 'no-package' });
    });

    it('checks input and output of a tool, and says a timeout or a failure', async () => {
        let answer: { code?: number; stdout: string; timedOut?: boolean } = { stdout: '{"paths":"no"}' };
        const { call, cms, tenant } = await start({ tool: () => answer });
        await call('PUT', '/v1/packages/tool/read_sitemap', { key: cms, raw: archiveOf(toolFiles()) });
        const key = await tenant('acme');
        await call('PUT', '/v1/tenant/packages', { key, body: { tools: ['cms/read_sitemap'] } });
        const run = (input: unknown) => call('POST', '/v1/run', { key, body: { kind: 'tool', name: 'cms/read_sitemap', input } });
        expect((await run({ url: 1 })).json).toMatchObject({ error: 'invalid-input', problems: ['/url: must be string'] });
        expect((await run({ url: 'x' })).json).toMatchObject({ status: 'error', error: 'invalid-output', problems: ['/paths: must be array'] });
        answer = { stdout: '', timedOut: true };
        expect((await run({ url: 'x' })).json).toMatchObject({ status: 'error', error: 'timeout' });
        answer = { stdout: 'secret stack trace', code: 1 };
        const failed = await run({ url: 'x' });
        expect(failed.json).toEqual({ runId: expect.any(String), status: 'error', error: 'exit' });
    });

    it('an agent "model" answers through the accounts of the tenant, checked against its schema', async () => {
        let text = '```json\n{"kind":"lead","confidence":0.9}\n```';
        let seen = { prompt: '', system: '' };
        const { call, cms, tenant } = await start({ model: (prompt, system) => { seen = { prompt, system }; return text; } });
        await call('PUT', '/v1/packages/agent/classifier', { key: cms, raw: archiveOf(agentFiles()) });
        const key = await tenant('acme');
        await call('PUT', '/v1/tenant/packages', { key, body: { agents: ['cms/classifier'] } });
        const run = () => call('POST', '/v1/run', { key, body: { kind: 'agent', name: 'cms/classifier', input: { subject: 'Quote for 100 chairs' }, context: { organization: 'acme' } } });
        const ok = await run();
        expect(ok.json).toMatchObject({ status: 'ok', output: { kind: 'lead', confidence: 0.9 }, usage: { inputTokens: 12, outputTokens: 4 }, paidBy: { provider: 'claude-code', kind: 'subscription' }, model: 'sonnet' });
        expect(seen.system).toContain('Say whether the email is a lead or spam.');
        expect(seen.system).toContain('"enum":["lead","spam"]');
        expect(seen.prompt).toContain('Quote for 100 chairs');
        text = '{"kind":"lead","confidence":0.5}';
        expect((await run()).json.status).toBe('below-threshold');
        text = '{"kind":"maybe"}';
        expect((await run()).json).toMatchObject({ status: 'error', error: 'invalid-output' });
        // 2.12 (#9): an agent of a workflow only is in the catalog with chat: false, and runs as the others.
        await call('PUT', '/v1/packages/agent/classifier', { key: cms, raw: archiveOf(agentFiles('classifier', { chat: false, version: '1.1.0' })) });
        const listed = (await call('GET', '/v1/packages', { key })).json.packages.find((item: any) => item.name === 'cms/classifier');
        expect(listed.manifest.chat).toBe(false);
        text = '{"kind":"lead","confidence":0.9}';
        expect((await run()).json.status).toBe('ok');
        expect((await call('POST', '/v1/run', { key, body: { kind: 'agent', name: 'cms/classifier', command: 'nope', input: {} } })).json).toMatchObject({ error: 'no-command' });
    });

    it('a package replaced while it runs: that run keeps its version, the next one has the new', async () => {
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const { call, cms, tenant, specs } = await start({ tool: async (spec) => { if (specs.length === 1) await gate; return { stdout: JSON.stringify({ paths: [spec.files.length > 0 ? 'x' : ''] }) }; } });
        await call('PUT', '/v1/packages/tool/read_sitemap', { key: cms, raw: archiveOf(toolFiles()) });
        const key = await tenant('acme');
        await call('PUT', '/v1/tenant/packages', { key, body: { tools: ['cms/read_sitemap'] } });
        const run = () => call('POST', '/v1/run', { key, body: { kind: 'tool', name: 'cms/read_sitemap', input: { url: 'x' } } });
        const first = run();
        await new Promise((resolve) => setTimeout(resolve, 50));
        await call('PUT', '/v1/packages/tool/read_sitemap', { key: cms, raw: archiveOf(toolFiles('read_sitemap', '2.0.0')) });
        release();
        expect((await first).json.status).toBe('ok');
        await run();
        const versionOf = (spec: ToolSpec) => JSON.parse(readTar(spec.files, 10).find((file) => file.path === 'pkg/agentico.json')!.data.toString()).version;
        expect(specs.map(versionOf)).toEqual(['1.0.0', '2.0.0']);
    });

    it('needs the permissions: a key without packages:tenant or run is refused', async () => {
        const { call, cms } = await start();
        const made = await call('POST', '/v1/platform/tenants', { key: cms, body: { id: 'acme', name: 'Acme' } });
        expect((await call('GET', '/v1/tenant/packages', { key: made.json.key })).status).toBe(403);
        expect((await call('POST', '/v1/run', { key: made.json.key, body: { kind: 'tool', name: 'cms/x', input: {} } })).status).toBe(403);
        // A platform key names the tenant.
        expect((await call('GET', '/v1/tenant/packages', { key: cms, headers: { 'x-runner-tenant': 'acme' } })).json).toEqual({ agents: [], tools: [], workflows: [] });
    });
});
