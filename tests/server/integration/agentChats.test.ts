// @vitest-environment node
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRunnerServer } from '../../../server/src/api.ts';
import type { ChatHost } from '../../../server/src/chats.ts';
import { ClaudeAccounts } from '../../../server/src/claudeAccounts.ts';
import { readConfig } from '../../../server/src/config.ts';
import type { ToolHost } from '../../../server/src/run.ts';
import { Runtime, type RuntimeDeps } from '../../../server/src/runtime.ts';
import { agentFiles, archiveOf, file, toolFiles } from '../packagesFixtures.ts';

// Runner #22 over HTTP: the chats of an agent. Its agent, its repository cloned with a token for the clone only, its
// skills, its questions, its tools, its files, what is kept of it when it closes and given back at its next message.
// The container is faked: it records what the runner runs and copies in it, and calls the tools as the real harness.

const TOKEN = `sk-ant-oat01-${'1'.repeat(30)}`;
const GITHUB_TOKEN = `ghs_${'9'.repeat(36)}`;
const servers: Array<{ close: () => void }> = [];
afterEach(() => { for (const server of servers.splice(0)) server.close(); });

type Call = (name: string, input: unknown) => Promise<{ result?: unknown; isError?: boolean }>;
type Harness = (turn: { prompt: string; system: string; call: Call; tools: string[]; script: string }) => Promise<string>;
type Exec = { container: string; script: string; env: Record<string, string> };

async function start(harness: Harness = async () => 'Done.', extra: Partial<RuntimeDeps> = {}) {
    const dataDir = mkdtempSync(join(tmpdir(), 'runner-agent-chats-'));
    const lines: Array<Record<string, unknown>> = [];
    const written = new Map<string, Buffer>();
    const execs: Exec[] = [];
    const copiedIn: Array<{ container: string; dir: string; tar: Buffer }> = [];
    const copiedOut: Array<{ container: string; dir: string }> = [];
    const removed: string[] = [];
    let files = { files: [{ path: 'src/a.ts', status: 'modified', content: 'export const a = 2;\n' }, { path: 'docs/new.md', status: 'new', content: '# New\n' }], cut: false };
    const host: ChatHost = {
        async start() {},
        async exec(container, script, env, onOutput) {
            execs.push({ container, script, env });
            if (script.includes('git clone')) return 0;
            if (script.startsWith('mkdir -p') && !script.includes('claude')) return 0;
            if (script.startsWith('node /tmp/runner-files.mjs')) {
                onOutput(JSON.stringify(files));
                return 0;
            }
            const mcp = env.RUNNER_MCP ? JSON.parse(env.RUNNER_MCP).mcpServers.tools.env : undefined;
            const call: Call = async (name, input) => {
                const response = await fetch(mcp.RUNNER_TOOLS_URL, { method: 'POST', headers: { 'content-type': 'application/json', 'x-chat-token': mcp.RUNNER_TOOLS_TOKEN }, body: JSON.stringify({ name, input }) });
                return response.json() as Promise<{ result?: unknown; isError?: boolean }>;
            };
            const text = await harness({
                prompt: written.get(`${container}:/tmp/runner-message.txt`)?.toString('utf8') ?? '',
                system: [...written.entries()].find(([path]) => path.startsWith(`${container}:`) && path.includes('system'))?.[1].toString('utf8') ?? '',
                call, script, tools: mcp ? JSON.parse(mcp.RUNNER_TOOLS).map((tool: { name: string }) => tool.name) : [],
            });
            onOutput(`${JSON.stringify({ type: 'result', result: text, usage: { input_tokens: 20, output_tokens: 6 } })}\n`);
            return 0;
        },
        async remove(container) { removed.push(container); },
        async write(container, path, data) { written.set(`${container}:${path}`, Buffer.from(data)); },
        async interrupt() {},
        async copyIn(container, dir, tar) { copiedIn.push({ container, dir, tar }); },
        async copyOut(container, dir) { copiedOut.push({ container, dir }); return Buffer.from(`${dir} of ${container}`); },
    };
    const toolEnvs: Array<Record<string, string>> = [];
    const tools: ToolHost = { async run(spec) { toolEnvs.push(spec.env); return { code: 0, stdout: JSON.stringify({ paths: ['/a', '/b'] }), timedOut: false }; } };
    const deps: RuntimeDeps = {
        config: readConfig({ DATA_DIR: dataDir, RUNNER_VERSION: '2.20.0', CONSOLE_DIR: '' }),
        host,
        tools,
        log: (msg, details) => lines.push({ msg, ...details }),
        claude: (path) => new ClaudeAccounts(path, () => { throw new Error('no CLI'); }),
        ...extra,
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
        let json: any = text;
        try { json = JSON.parse(text); } catch { /* text */ }
        return { status: response.status, json, text };
    };
    const admin = (runtime as any).adminToken as string;
    const { json: code } = await call('POST', '/v1/admin/pairing', { key: admin });
    const cms = (await call('POST', '/v1/pair', { body: { code: code.code, name: 'playbook', app: 'cms' } })).json.key as string;
    await call('POST', '/v1/platform/tenants', { key: cms, body: { id: 'acme', name: 'acme', key: false } });
    const key = (await call('POST', '/v1/platform/tenants/acme/keys', { key: cms, body: { name: 'studio', permissions: ['chat', 'run', 'packages:tenant', 'accounts:tenant'] } })).json.key as string;
    await call('POST', '/v1/accounts/claude-code', { key, body: { token: TOKEN } });
    const register = (kind: string, name: string, files: ReturnType<typeof toolFiles>) => call('PUT', `/v1/packages/${kind}/${name}`, { key: cms, raw: archiveOf(files) });
    const message = async (id: string, body: Record<string, unknown>) => {
        const sent = await call('POST', `/v1/chats/${id}/messages`, { key, body });
        return sent.text.split('\n').filter(Boolean).map((line) => JSON.parse(line)) as Array<Record<string, any>>;
    };
    const setFiles = (next: typeof files) => { files = next; };
    return { runtime, call, key, register, message, lines, execs, written, copiedIn, copiedOut, removed, dataDir, setFiles, toolEnvs };
}

const object = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required });
/** An agent "harness" for chats: its command, its instruction, a skill. */
const designer = (tools: string[] = [], extra: Record<string, unknown> = {}) => [
    ...agentFiles('designer', {
        execution: 'harness', tools,
        commands: [{ name: 'design', summary: 'Designs', instruction: 'prompts/design.md', inputSchema: object({}), outputSchema: object({}) }],
        ...extra,
    }).filter((item) => item.path === 'agentico.json'),
    file('prompts/design.md', 'Design the workflow with the person.'),
    file('skills/workflow/SKILL.md', '# Writing a workflow'),
];
const writeTool = (extra: Record<string, unknown> = {}) => toolFiles('publish', '1.0.0', { effect: 'write', inputSchema: object({ title: { type: 'string' } }), outputSchema: object({ url: { type: 'string' } }), ...extra });
const REPOSITORY = { url: 'https://github.com/acme/site.git', ref: 'main', tokenEnv: 'GH_TOKEN' };

async function ready(given: Awaited<ReturnType<typeof start>>, tools: string[] = [], extra: Record<string, unknown> = {}) {
    for (const tool of tools) await given.register('tool', tool, tool === 'publish' ? writeTool() : toolFiles());
    expect((await given.register('agent', 'designer', designer(tools, extra))).status).toBe(201);
    await given.call('PUT', '/v1/tenant/packages', { key: given.key, body: { agents: ['cms/designer'], tools: tools.map((tool) => `cms/${tool}`) } });
}

describe('the chats of an agent', () => {
    it('starts with its agent and its repository: the token for the clone only, never kept nor in a message', async () => {
        const given = await start(async ({ system }) => `Got: ${system.split('\n')[0]}`);
        await ready(given);
        const started = await given.call('POST', '/v1/chats', { key: given.key, body: { id: 'a1b2c3d4', agent: 'cms/designer', repository: REPOSITORY, env: { GH_TOKEN: GITHUB_TOKEN, PROJECT: 'site' } } });
        expect(started).toMatchObject({ status: 201, json: { id: 'a1b2c3d4' } });
        const clone = given.execs.find((exec) => exec.script.includes('git clone'))!;
        expect(clone.env).toMatchObject({ GH_TOKEN: GITHUB_TOKEN, RUNNER_REPO_URL: REPOSITORY.url, RUNNER_REPO_REF: 'main' });
        expect(clone.script).not.toContain(GITHUB_TOKEN);
        // The skills of its agent where its harness reads them.
        expect(given.copiedIn.some((item) => item.dir === '/work/chat/.claude')).toBe(true);
        const meta = readFileSync(join(given.dataDir, 'tenants', 'acme', 'agent-chats', 'a1b2c3d4', 'meta.json'), 'utf8');
        expect(meta).not.toContain(GITHUB_TOKEN);
        expect(JSON.parse(meta)).toMatchObject({ agent: 'cms/designer', command: 'design', env: { PROJECT: 'site' }, keepDays: 7, repository: { url: REPOSITORY.url, ref: 'main' } });

        const events = await given.message('a1b2c3d4', { text: 'Start.' });
        expect(events.at(-1)).toMatchObject({ type: 'done', outcome: { status: 'ok' } });
        expect(events.find((event) => event.type === 'text')?.text).toBe('Got: Design the workflow with the person.');
        const sent = given.execs.at(-1)!;
        expect(sent.env.GH_TOKEN).toBeUndefined();
        expect(sent.env.PROJECT).toBe('site');
        // Its own commands and its files: the work of an agent.
        expect(sent.script).toContain('--allowedTools mcp__tools Bash Edit Write');
        expect(JSON.stringify(given.lines)).not.toContain(GITHUB_TOKEN);
    });

    it('refuses what is not for it: a person, an agent not there, a repository with credentials, an id of another agent; takes one with chat: false', async () => {
        const given = await start();
        await ready(given);
        const asPerson = await given.call('POST', '/v1/chats', { key: given.key, headers: { 'x-runner-user': 'ada' }, body: { id: 'a1b2c3d4', agent: 'cms/designer' } });
        expect(asPerson.status).toBeGreaterThanOrEqual(400);
        expect((await given.call('POST', '/v1/chats', { key: given.key, body: { id: 'a1b2c3d4', agent: 'cms/nobody' } })).json).toMatchObject({ error: 'no-package' });
        expect((await given.call('POST', '/v1/chats', { key: given.key, body: { id: 'a1b2c3d4', agent: 'cms/designer', repository: { url: 'https://x:y@github.com/acme/site.git' } } })).status).toBe(400);
        expect((await given.call('POST', '/v1/chats', { key: given.key, body: { id: 'a1b2c3d4', agent: 'cms/designer', keepDays: 90 } })).status).toBe(400);
        expect((await given.call('POST', '/v1/chats', { key: given.key, body: { id: 'a1b2c3d4', agent: 'cms/designer' } })).status).toBe(201);
        expect((await given.call('POST', '/v1/chats', { key: given.key, body: { id: 'a1b2c3d4', agent: 'cms/other' } })).json).toMatchObject({ error: 'exists' });
        expect((await given.call('POST', '/v1/chats', { key: given.key, body: { id: 'a1b2c3d4', agent: 'cms/designer' } })).json).toMatchObject({ id: 'a1b2c3d4', resumed: true });

        const off = await start();
        await ready(off, [], { chat: false });
        // 2.21.1: an agent the apps do not offer in their chats (chat: false) is opened on purpose.
        expect((await off.call('POST', '/v1/chats', { key: off.key, body: { id: 'a1b2c3d4', agent: 'cms/designer' } }))).toMatchObject({ status: 201, json: { id: 'a1b2c3d4' } });
    });

    it('asks with choices: a question event, the answers with the next message', async () => {
        const given = await start(async ({ call, prompt }) => {
            if (prompt.startsWith('Which')) {
                const asked = await call('question', { questions: [{ question: 'Which trigger?', header: 'Trigger', options: [{ label: 'Issue' }, { label: 'Schedule' }] }, { question: 'Which labels?', multiple: true, options: [{ label: 'bug' }, { label: 'cr' }] }] });
                return `asked: ${String(asked.result)}`;
            }
            return `heard: ${prompt}`;
        });
        await ready(given);
        await given.call('POST', '/v1/chats', { key: given.key, body: { id: 'a1b2c3d4', agent: 'cms/designer' } });
        const events = await given.message('a1b2c3d4', { text: 'Which one?' });
        const question = events.find((event) => event.type === 'question')!;
        expect(question).toMatchObject({ questions: [{ question: 'Which trigger?', header: 'Trigger', options: [{ label: 'Issue' }, { label: 'Schedule' }] }, { question: 'Which labels?', multiple: true }] });
        expect(events.find((event) => event.type === 'text')?.text).toContain('Asked. End your message now');
        expect(events.some((event) => event.type === 'tool-call')).toBe(false);

        const answered = await given.message('a1b2c3d4', { text: 'Go on.', answers: { [question.id]: [['Issue'], ['bug', 'cr']] } });
        expect(answered.find((event) => event.type === 'text')?.text).toBe('heard: The person answered your questions:\n- Which trigger?: Issue\n- Which labels?: bug, cr\n\nGo on.');

        // Unanswered: dropped, and the agent told.
        await given.message('a1b2c3d4', { text: 'Which again?' });
        const dropped = await given.message('a1b2c3d4', { text: 'Never mind.' });
        expect(dropped.find((event) => event.type === 'text')?.text).toContain('did not answer your questions');
    });

    it('uses the tools of its agent that read and, #36, those that write: each gets who wrote the message', async () => {
        const given = await start(async ({ call, tools }) => {
            const read = await call('cms__read_sitemap', { url: 'https://example.com' });
            const wrote = await call('cms__publish', {});
            return `${tools.join(',')} | ${JSON.stringify(read.result)} | ${wrote.isError ? 'refused' : 'published'}`;
        });
        await ready(given, ['read_sitemap', 'publish']);
        await given.call('POST', '/v1/chats', { key: given.key, body: { id: 'a1b2c3d4', agent: 'cms/designer' } });
        const events = await given.message('a1b2c3d4', { text: 'Read it.', by: { id: 'u-7', name: 'Ada' } });
        expect(events.find((event) => event.type === 'text')?.text).toBe('cms__read_sitemap,cms__publish,question | {"paths":["/a","/b"]} | published');
        expect(events.filter((event) => event.type === 'step').map((event) => event.status)).toEqual(['running', 'done', 'running', 'done']);
        expect(events.some((event) => event.type === 'approval' || event.type === 'tool-result')).toBe(false);
        expect(given.toolEnvs.map((env) => JSON.parse(env.RUNNER_CONTEXT!))).toEqual([
            expect.objectContaining({ user: 'u-7', userName: 'Ada' }), expect.objectContaining({ user: 'u-7', userName: 'Ada' }),
        ]);
        expect(given.lines.find((line) => line.msg === 'agent chat tool wrote')).toMatchObject({ tool: 'cms/publish', status: 'ok' });
        // Who wrote it must be a person as the app names them.
        const wrong = await given.call('POST', '/v1/chats/a1b2c3d4/messages', { key: given.key, body: { text: 'Again.', by: { name: 'Ada' } } });
        expect(wrong.text).toContain('invalid');
    });

    describe('#36: a tool that writes with the approval of a person', () => {
        const publish = async (extra: Partial<RuntimeDeps> = {}, tool: Record<string, unknown> = { approval: 'person' }) => {
            const given = await start(async ({ call }) => {
                const wrote = await call('cms__publish', { title: 'Hello' });
                return wrote.isError ? `refused: ${String(wrote.result)}` : `published ${JSON.stringify(wrote.result)}`;
            }, extra);
            await given.register('tool', 'publish', writeTool(tool));
            expect((await given.register('agent', 'designer', designer(['publish']))).status).toBe(201);
            await given.call('PUT', '/v1/tenant/packages', { key: given.key, body: { agents: ['cms/designer'], tools: ['cms/publish'] } });
            await given.call('POST', '/v1/chats', { key: given.key, body: { id: 'b1b2c3d4', agent: 'cms/designer' } });
            return given;
        };
        /** The chat as its app sees it again, once its call waits for the person. */
        const waiting = async (given: Awaited<ReturnType<typeof start>>) => {
            for (let tries = 0; tries < 200; tries += 1) {
                const view = await given.call('GET', '/v1/chats/b1b2c3d4', { key: given.key });
                if (view.json.approval) return view.json;
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
            throw new Error('no approval');
        };

        it('waits for the person, who sees it again in the chat, and runs it as approved, with the input they gave', async () => {
            const given = await publish();
            const replying = given.message('b1b2c3d4', { text: 'Publish it.', by: { id: 'u-1', name: 'Bo' } });
            const view = await waiting(given);
            expect(view).toMatchObject({ id: 'b1b2c3d4', agent: 'cms/designer', open: true, busy: true, approval: { tool: 'cms/publish', input: { title: 'Hello' } } });
            expect(given.toolEnvs).toHaveLength(0);
            const answered = await given.call('POST', `/v1/chats/b1b2c3d4/approvals/${view.approval.id}`, { key: given.key, body: { approved: true, by: { id: 'u-2', name: 'Cy' }, input: { title: 'Hello, world' } } });
            expect(answered.json).toEqual({ answered: true });
            const events = await replying;
            expect(events.find((event) => event.type === 'approval')).toMatchObject({ id: view.approval.id, tool: 'cms/publish', input: { title: 'Hello' }, until: expect.any(String) });
            expect(events.find((event) => event.type === 'approval-decided')).toEqual({ type: 'approval-decided', id: view.approval.id, approved: true, by: { id: 'u-2', name: 'Cy' } });
            expect(events.find((event) => event.type === 'text')?.text).toBe('published {"paths":["/a","/b"]}');
            expect(JSON.parse(given.toolEnvs[0]!.RUNNER_CONTEXT!)).toMatchObject({ user: 'u-1', userName: 'Bo', approvedBy: 'u-2', approvedByName: 'Cy' });
            // Decided: nothing waits any more, a second answer finds none, and the log never has the input.
            expect((await given.call('GET', '/v1/chats/b1b2c3d4', { key: given.key })).json.approval).toBeUndefined();
            expect((await given.call('POST', `/v1/chats/b1b2c3d4/approvals/${view.approval.id}`, { key: given.key, body: { approved: true } })).json).toEqual({ answered: false });
            expect(JSON.stringify(given.lines)).not.toContain('Hello');
            expect(given.lines.find((line) => line.msg === 'agent chat approval decided')).toMatchObject({ approved: true, by: 'u-2' });
        });

        it('rejected: the agent is told why and the tool never runs; a decision that is not one is refused', async () => {
            const given = await publish();
            const replying = given.message('b1b2c3d4', { text: 'Publish it.' });
            const view = await waiting(given);
            expect((await given.call('POST', `/v1/chats/b1b2c3d4/approvals/${view.approval.id}`, { key: given.key, body: { approved: 'yes' } })).status).toBe(400);
            await given.call('POST', `/v1/chats/b1b2c3d4/approvals/${view.approval.id}`, { key: given.key, body: { approved: false, reason: 'not today' } });
            const events = await replying;
            expect(events.find((event) => event.type === 'approval-decided')).toMatchObject({ approved: false, reason: 'not today' });
            expect(events.find((event) => event.type === 'text')?.text).toContain('refused: The person did not approve it: not today');
            expect(given.toolEnvs).toHaveLength(0);
        });

        it('nobody answers in time: it is rejected as expired', async () => {
            const given = await publish({ approvalWaitMs: 50 });
            const events = await given.message('b1b2c3d4', { text: 'Publish it.' });
            expect(events.find((event) => event.type === 'approval-decided')).toMatchObject({ approved: false, expired: true });
            expect(events.find((event) => event.type === 'text')?.text).toContain('nobody answered in time');
            expect(given.toolEnvs).toHaveLength(0);
        });

        it('the person stops the reply: the call waiting is rejected and the reply ends at once', async () => {
            const given = await publish();
            const replying = given.message('b1b2c3d4', { text: 'Publish it.' });
            await waiting(given);
            expect((await given.call('POST', '/v1/chats/b1b2c3d4/stop', { key: given.key })).status).toBe(200);
            const events = await replying;
            expect(events.find((event) => event.type === 'approval-decided')).toMatchObject({ approved: false, reason: 'the person stopped the reply' });
            expect(given.toolEnvs).toHaveLength(0);
        });

        it('a tool shown as a card: its output in the chat too', async () => {
            const given = await publish({}, { display: 'card' });
            const events = await given.message('b1b2c3d4', { text: 'Publish it.' });
            expect(events.find((event) => event.type === 'tool-result')).toMatchObject({ tool: 'cms/publish', output: { paths: ['/a', '/b'] } });
            expect(events.some((event) => event.type === 'approval')).toBe(false);
        });
    });

    it('#36: a tool with GitHub gets a token of one call for the repository of the project, never the key of the App', async () => {
        const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
        const MINTED = `ghs_${'7'.repeat(36)}`;
        const asked: Array<{ url: string; body?: Record<string, unknown> }> = [];
        const fetchGitHub = (async (url: string | URL, init?: RequestInit) => {
            asked.push({ url: String(url), ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
            return new Response(JSON.stringify({ token: MINTED, expires_at: '2030-01-01T00:00:00Z' }), { status: 201 });
        }) as typeof fetch;
        const given = await start(async ({ call }) => {
            const wrote = await call('cms__open_cr', { title: 'A CR' });
            return wrote.isError ? `failed: ${String(wrote.result)}` : 'opened';
        }, { fetch: fetchGitHub });
        await given.register('tool', 'open_cr', toolFiles('open_cr', '1.0.0', {
            effect: 'write', inputSchema: object({ title: { type: 'string' } }), outputSchema: object({}),
            connections: ['github', 'memory'], github: { issues: 'write' }, network: ['api.github.com'], project: true,
        }));
        expect((await given.register('agent', 'designer', designer(['open_cr']))).status).toBe(201);
        await given.call('PUT', '/v1/tenant/packages', { key: given.key, body: { agents: ['cms/designer'], tools: ['cms/open_cr'] } });
        const headers = { 'x-runner-app': 'playbook', 'x-runner-project': 'acme/site' };
        await given.call('POST', '/v1/chats', { key: given.key, headers, body: { id: 'f1e2d3c4', agent: 'cms/designer' } });
        // No configuration of the project yet: the tool cannot run.
        expect((await given.message('f1e2d3c4', { text: 'Open it.' })).find((event) => event.type === 'text')?.text).toContain('needs-config');
        expect((await given.call('PUT', '/v1/tenant/projects/acme/site', { key: given.key, body: { repository: 'acme/site', branches: { work: 'develop' } } })).status).toBe(200);
        // Without the connections of the tenant it still cannot.
        expect((await given.message('f1e2d3c4', { text: 'Open it.' })).find((event) => event.type === 'text')?.text).toContain('needs-config');
        await given.call('PUT', '/v1/tenant/connections/github', { key: given.key, body: { appId: '12', privateKey, installationId: '77', webhookSecret: 'hook-secret' } });
        await given.call('PUT', '/v1/tenant/connections/memory', { key: given.key, body: { url: 'https://memory.example', key: 'memory-key' } });
        expect((await given.message('f1e2d3c4', { text: 'Open it.' })).find((event) => event.type === 'text')?.text).toBe('opened');
        expect(asked).toEqual([{ url: 'https://api.github.com/app/installations/77/access_tokens', body: { repositories: ['site'], permissions: { issues: 'write' } } }]);
        const env = given.toolEnvs.at(-1)!;
        expect(JSON.parse(env.RUNNER_TOOL_CONNECTIONS!)).toEqual({ github: { token: MINTED, repository: 'acme/site' }, memory: { url: 'https://memory.example', key: 'memory-key' } });
        expect(JSON.parse(env.RUNNER_PROJECT!)).toEqual({ name: 'acme/site', repository: 'acme/site', branches: { work: 'develop' } });
        expect(JSON.stringify(env)).not.toContain('PRIVATE KEY');
        expect(JSON.stringify(env)).not.toContain('hook-secret');
        const logged = JSON.stringify(given.lines);
        for (const secret of [MINTED, 'memory-key', 'PRIVATE KEY']) expect(logged).not.toContain(secret);
        expect(readFileSync(join(given.dataDir, 'tenants', 'acme', 'agent-chats', 'f1e2d3c4', 'meta.json'), 'utf8')).not.toContain(MINTED);
    });

    it('#36: the configuration of a project: set, read, taken away; no secrets; another tenant does not see it', async () => {
        const given = await start();
        const path = '/v1/tenant/projects/acme/site';
        expect((await given.call('GET', path, { key: given.key })).status).toBe(404);
        expect((await given.call('PUT', path, { key: given.key, body: { repository: 'acme/site', deploy: { secretName: 'DEPLOY_KEY' } } })).json).toMatchObject({ error: 'invalid', problems: ['no secrets in the configuration of a project: /deploy/secretName'] });
        expect((await given.call('PUT', path, { key: given.key, body: { repository: 'not a repository' } })).json).toMatchObject({ problems: ['repository must be owner/name'] });
        expect((await given.call('PUT', path, { key: given.key, body: { repository: 'acme/site', deploy: { name: 'production' } } })).status).toBe(200);
        expect((await given.call('GET', path, { key: given.key })).json).toEqual({ repository: 'acme/site', deploy: { name: 'production' } });
        expect(existsSync(join(given.dataDir, 'tenants', 'acme', 'config', 'projects', `${Buffer.from('acme/site').toString('base64url')}.json`))).toBe(true);
        expect((given.runtime.projects.get('other', 'acme/site'))).toBeUndefined();
        expect((await given.call('DELETE', path, { key: given.key })).json).toEqual({ removed: true });
        expect((await given.call('GET', path, { key: given.key })).status).toBe(404);
    });

    it('#30: its tools get the context of the chat: the app gave some, its app, project, chat and agent win', async () => {
        const given = await start(async ({ call }) => {
            await call('cms__read_sitemap', { url: 'https://example.com' });
            return 'Read.';
        });
        await ready(given, ['read_sitemap']);
        const headers = { 'x-runner-app': 'playbook', 'x-runner-project': 'acme/site' };
        const context = { session: 'design-1', project: 'acme/other', chat: 'zzz', marker: 'only-for-the-tool' };
        expect((await given.call('POST', '/v1/chats', { key: given.key, headers, body: { id: 'c1d2e3f4', agent: 'cms/designer', context } })).status).toBe(201);
        await given.message('c1d2e3f4', { text: 'Read it.' });
        expect(given.toolEnvs).toHaveLength(1);
        expect(JSON.parse(given.toolEnvs[0]!.RUNNER_CONTEXT!)).toEqual({ session: 'design-1', marker: 'only-for-the-tool', app: 'playbook', project: 'acme/site', chat: 'c1d2e3f4', agent: 'cms/designer' });
        expect(JSON.stringify(given.lines)).not.toContain('only-for-the-tool');
        expect(JSON.stringify(given.lines)).not.toContain('design-1');
        // A chat without context: still its chat and agent; one given wrong is refused.
        expect((await given.call('POST', '/v1/chats', { key: given.key, body: { id: 'd1e2f3a4', agent: 'cms/designer' } })).status).toBe(201);
        await given.message('d1e2f3a4', { text: 'Read it.' });
        expect(JSON.parse(given.toolEnvs[1]!.RUNNER_CONTEXT!)).toEqual({ chat: 'd1e2f3a4', agent: 'cms/designer' });
        for (const wrong of [{ nested: { a: 1 } }, { long: 'x'.repeat(201) }, Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`k${i}`, i])), 'text']) {
            expect((await given.call('POST', '/v1/chats', { key: given.key, body: { id: 'e1f2a3b4', agent: 'cms/designer', context: wrong } })).status).toBe(400);
        }
    });

    it('its files, while open and once closed; closing keeps it, its next message gives it back; forget takes it away', async () => {
        const given = await start(async ({ script }) => (script.includes('--continue') ? 'continued' : 'first'));
        await ready(given);
        await given.call('POST', '/v1/chats', { key: given.key, body: { id: 'a1b2c3d4', agent: 'cms/designer', keepDays: 3 } });
        expect((await given.message('a1b2c3d4', { text: 'Hi.' })).find((event) => event.type === 'text')?.text).toBe('first');

        const listed = await given.call('GET', '/v1/chats/a1b2c3d4/files', { key: given.key });
        expect(listed.json).toMatchObject({ live: true, cut: false, files: [{ path: 'src/a.ts', status: 'modified', bytes: 20 }, { path: 'docs/new.md', status: 'new', bytes: 6 }] });
        expect((await given.call('GET', '/v1/chats/a1b2c3d4/files/src/a.ts', { key: given.key })).json).toEqual({ path: 'src/a.ts', status: 'modified', content: 'export const a = 2;\n' });
        expect((await given.call('GET', '/v1/chats/a1b2c3d4/files/nope.ts', { key: given.key })).status).toBe(404);

        given.setFiles({ files: [{ path: 'src/a.ts', status: 'modified', content: 'export const a = 3;\n' }], cut: false });
        expect((await given.call('DELETE', '/v1/chats/a1b2c3d4', { key: given.key })).json).toEqual({ closed: true });
        expect(given.copiedOut.map((item) => item.dir)).toEqual(['/work/chat', '/home/agent/.claude/projects', '/home/agent/.local/share/opencode']);
        const kept = join(given.dataDir, 'tenants', 'acme', 'agent-chats', 'a1b2c3d4');
        expect(['work.tar', 'claude.tar', 'opencode.tar', 'files.json'].every((name) => existsSync(join(kept, name)))).toBe(true);
        // Closed: its files as last read.
        expect((await given.call('GET', '/v1/chats/a1b2c3d4/files', { key: given.key })).json).toMatchObject({ live: false, files: [{ path: 'src/a.ts', bytes: 20 }] });
        expect((await given.call('GET', '/v1/chats/a1b2c3d4/files/src/a.ts', { key: given.key })).json.content).toBe('export const a = 3;\n');

        // Its next message: opened again with what was kept, its conversation continued.
        const before = given.copiedIn.length;
        expect((await given.message('a1b2c3d4', { text: 'Again.' })).find((event) => event.type === 'text')?.text).toBe('continued');
        expect(given.copiedIn.slice(before).map((item) => [item.dir, item.tar.toString()])).toEqual([
            ['/work/chat', '/work/chat of runner-chat-acme-a1b2c3d4'],
            ['/home/agent/.claude/projects', '/home/agent/.claude/projects of runner-chat-acme-a1b2c3d4'],
            ['/home/agent/.local/share/opencode', '/home/agent/.local/share/opencode of runner-chat-acme-a1b2c3d4'],
            ['/work/chat/.claude', expect.any(String)],
        ]);

        expect((await given.call('DELETE', '/v1/chats/a1b2c3d4?forget=true', { key: given.key })).json).toEqual({ closed: true, forgotten: true });
        expect(existsSync(kept)).toBe(false);
        expect((await given.call('GET', '/v1/chats/a1b2c3d4/files', { key: given.key })).status).toBe(404);
    });

    it('what is kept goes past its days', async () => {
        let now = Date.parse('2026-12-01T10:00:00Z');
        const given = await start();
        (given.runtime.agentChats as any).now = () => now;
        await ready(given);
        await given.call('POST', '/v1/chats', { key: given.key, body: { id: 'a1b2c3d4', agent: 'cms/designer', keepDays: 2 } });
        await given.call('DELETE', '/v1/chats/a1b2c3d4', { key: given.key });
        const kept = join(given.dataDir, 'tenants', 'acme', 'agent-chats', 'a1b2c3d4');
        now += 86_400_000;
        given.runtime.agentChats.sweep(() => false);
        expect(existsSync(kept)).toBe(true);
        now += 2 * 86_400_000;
        given.runtime.agentChats.sweep(() => false);
        expect(existsSync(kept)).toBe(false);
    });
});
