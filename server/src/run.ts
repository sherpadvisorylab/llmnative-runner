// A run of a package (2.7, runner #4, phase R1): `POST /v1/run`, synchronous. A tool runs in a container of its own,
// never in the process of the runner; an agent "model" is one answer of the model of the tenant, through the answers
// the runner already gives (accounts, credit, defaults). Input and output are checked against the schemas of the
// manifest. The log says who ran what and how it went, never the input, the output or a secret.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { CHAT_LABEL, CHAT_SILENCE_MS, ChatError, CHAT_WORK_DIR, silentAfter, type ChatEvent, type Keys, type ServerChats } from './chats.ts';
import { CLAUDE_CODE_MODELS, CompletionError, OPENCODE_GO_MODELS, offerOf, type CompletionProvider, type ServerCompletions } from './completions.ts';
import type { TenantDefaults } from './defaults.ts';
import type { LaunchContext } from './launch.ts';
import type { RunOutcome, RunUsage, PaidBy } from './outcome.ts';
import { PACKAGE_KINDS, PackageError, PackageStore, FULL_NAME, groupOf, type AgentManifest, type PackageKind, type PackageSnapshot, type TenantPackages, type ToolManifest, type ToolRuntime, type WorkflowManifest } from './packages.ts';
import { githubIssuesFiles, isGitHubIssues } from './githubIssues.ts';
import { validate } from './schema.ts';
import { writeTar } from './tar.ts';
import type { ToolEnv } from './toolConnections.ts';
import { OPENCODE_GO } from './accounts.ts';
import { CLAUDE_CODE, accountKey, connectedAccounts } from './providers.ts';

/** 2.11: a model of a run, on a provider: `options.models` names them in order, first the preferred. */
export type RunModel = { provider: string; model: string; effort?: string };
/** 2.11: the most models a run may name. */
export const RUN_MODELS_MAX = 10;
const RUN_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** 2.11: `options.models` as given: undefined when there is none, null when it is not a list of models. */
export function runModelsOf(value: unknown): RunModel[] | null | undefined {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || !value.length || value.length > RUN_MODELS_MAX) return null;
    const models: RunModel[] = [];
    for (const item of value) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
        const { provider, model, effort } = item as Record<string, unknown>;
        if (typeof provider !== 'string' || !/^[a-z][a-z0-9-]{0,39}$/.test(provider)) return null;
        if (typeof model !== 'string' || !model || model.length > 120) return null;
        if (effort !== undefined && (typeof effort !== 'string' || !RUN_EFFORTS.includes(effort))) return null;
        models.push({ provider, model, ...(typeof effort === 'string' ? { effort } : {}) });
    }
    return models;
}

export type RunRequest = {
    kind: PackageKind;
    name: string;
    command?: string;
    input: Record<string, unknown>;
    context?: LaunchContext;
    /** 2.11: `models`, in order: the first whose provider is connected with credit (it wins over `provider` and `model`). */
    options?: { provider?: string; model?: string; effort?: string; threshold?: number; models?: RunModel[] };
};

/** 2.8: `needs-approval` (writes held for a person) and `cancelled` too. */
export type RunStatus = 'ok' | 'below-threshold' | 'no-credit' | 'needs-approval' | 'cancelled' | 'error';

/** 2.8: a write a tool of an agent proposed, held for a person; `approve` runs it, `reject` skips it. */
export type HeldWrite = {
    id: string;
    /** The full name of the tool. */
    tool: string;
    input: Record<string, unknown>;
    status: 'pending' | 'done' | 'failed' | 'rejected';
    output?: unknown;
    error?: string;
    reason?: string;
    /** 2.9: a write of a run that does not stop for a person (`writes: "auto"`): approved by the runner. */
    approvedBy?: 'auto';
};

export type RunResult = {
    runId: string;
    status: RunStatus;
    output?: unknown;
    /** For `error`: what went wrong, a code (`timeout`, `exit`, `invalid-output`, `failed`); never what the tool printed. */
    error?: string;
    problems?: string[];
    usage?: RunUsage;
    paidBy?: PaidBy;
    model?: string;
    /** 2.28 (#51): for an alias of Claude Code, the model it ran as. */
    resolvedModel?: string;
    until?: string;
    /** 2.8: the writes of its tools held for a person (`needs-approval`), and what became of them. */
    writes?: HeldWrite[];
};

/** 2.8: what a run says as it goes (the events of `GET /v1/runs/<id>/events`). */
export type RunProgress =
    | { type: 'step'; id: string; label: string; status: 'running' | 'done' }
    | { type: 'text'; text: string }
    | { type: 'tool-call'; id: string; tool: string; input: Record<string, unknown> }
    | { type: 'tool-result'; id: string; tool: string; status: 'ok' | 'error' | 'held'; output?: unknown; error?: string; approvedBy?: 'auto' }
    | { type: 'approval-required'; write: HeldWrite };

/** 2.8: how a run is carried out, besides its request. */
export type RunHooks = {
    progress?: (event: RunProgress) => void;
    /** The writes of its tools wait for a person (a run in the background, or asked so). */
    holdWrites?: boolean;
    /** 2.9: with `holdWrites`, only the writes of these tools wait (full names); the others run as `auto`. */
    holdTools?: string[];
    /** 2.9: the writes that run without a person are kept in the run, approved by the runner (`writes: "auto"`). */
    recordWrites?: boolean;
    /** A person follows the run and approves each write as it comes (`approval-required`). */
    approve?: (write: HeldWrite) => Promise<{ approved: boolean; input?: Record<string, unknown>; reason?: string }>;
    /** The work area of a session (an agent "harness"): read before, kept after. */
    workspace?: { load(): Buffer | null; save(tar: Buffer): void };
    /** Set when the run is cancelled: what is running stops. */
    cancelled?: () => boolean;
    /** 2.10: the container of an agent "harness" prepared by its workflow (`prepare`): never kept, never said. */
    prepared?: PreparedContainer;
};

/**
 * 2.10: what `prepare` of a workflow gives the container of its agent: a repository cloned in the work area (its token
 * read from `tokenEnv` by a credential helper, never in a URL, `.git/config` or a log) and variables in its
 * environment; the values of those in `secret` are masked in all the run says.
 */
export type PreparedContainer = {
    repository?: { url: string; ref?: string; tokenEnv?: string; username?: string };
    env: Record<string, string>;
    secret: string[];
};

/** Every value of `secrets` in a value of the run (an event, its result) replaced by `***`. */
export function maskSecrets<T>(value: T, secrets: string[]): T {
    const given = secrets.filter((secret) => secret.length >= 4).sort((a, b) => b.length - a.length);
    if (!given.length || value === undefined) return value;
    let text = JSON.stringify(value);
    // As each one is written in JSON: a secret with a quote or a backslash is found as it is escaped.
    for (const secret of given) text = text.split(JSON.stringify(secret).slice(1, -1)).join('***');
    return JSON.parse(text) as T;
}

/** A container of a tool: started with its files, its input on stdin, its output from stdout, then removed. */
export type ToolSpec = {
    name: string;
    owner: string;
    image: string;
    /** A tar of the package under `pkg/`, copied to /tmp of the container (the working folder is /tmp/pkg). */
    files: Buffer;
    command: string[];
    env: Record<string, string>;
    network: boolean;
    stdin: Buffer;
    timeoutMs: number;
};

export type ToolRun = { code: number; stdout: string; timedOut: boolean };

export interface ToolHost {
    run(spec: ToolSpec): Promise<ToolRun>;
}

const MAX_TOOL_OUTPUT = 10 * 1024 * 1024;

/**
 * The containers of the tools, through the Docker socket: no network unless the tool declares one (and then not the
 * network of the runner), no capability, nobody as user, its limits; the values of the variables never on a command line.
 */
export function dockerToolHost(command = 'docker', limits: { memory?: string; cpus?: number } = {}): ToolHost {
    const docker = (args: string[], options: { env?: Record<string, string>; stdin?: Buffer; onStdout?: (chunk: Buffer) => void } = {}) => {
        const child = spawn(command, args, { env: { PATH: process.env.PATH, DOCKER_HOST: process.env.DOCKER_HOST, ...options.env }, stdio: ['pipe', 'pipe', 'ignore'] });
        const done = new Promise<number>((resolve) => {
            child.on('error', () => resolve(127));
            child.on('close', (code) => resolve(code ?? 1));
        });
        child.stdout.on('data', (chunk: Buffer) => options.onStdout?.(chunk));
        child.stdin.on('error', () => undefined);
        child.stdin.end(options.stdin ?? Buffer.alloc(0));
        return done;
    };
    return {
        async run(spec) {
            try {
                const created = await docker([
                    'create', '--name', spec.name, '--label', `${CHAT_LABEL}=${spec.owner}`, '-i',
                    '--network', spec.network ? 'bridge' : 'none',
                    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '256', '--user', '65534:65534',
                    ...(limits.memory ? ['--memory', limits.memory] : []),
                    ...(limits.cpus ? ['--cpus', String(limits.cpus)] : []),
                    '-w', '/tmp/pkg',
                    ...Object.keys(spec.env).flatMap((key) => ['-e', key]),
                    spec.image, ...spec.command,
                ], { env: spec.env });
                if (created !== 0) return { code: 125, stdout: '', timedOut: false };
                if (await docker(['cp', '-', `${spec.name}:/tmp`], { stdin: spec.files }) !== 0) return { code: 125, stdout: '', timedOut: false };
                let size = 0;
                const chunks: Buffer[] = [];
                let timedOut = false;
                const timer = setTimeout(() => {
                    timedOut = true;
                    void docker(['rm', '-f', spec.name]);
                }, spec.timeoutMs);
                const code = await docker(['start', '-a', '-i', spec.name], {
                    stdin: spec.stdin,
                    onStdout: (chunk) => {
                        size += chunk.length;
                        if (size <= MAX_TOOL_OUTPUT) chunks.push(chunk);
                    },
                }).finally(() => clearTimeout(timer));
                return { code: size > MAX_TOOL_OUTPUT ? 1 : code, stdout: Buffer.concat(chunks).toString('utf8'), timedOut };
            } finally {
                await docker(['rm', '-f', spec.name]);
            }
        },
    };
}

export type RunnerDeps = {
    store: PackageStore;
    tenants: TenantPackages;
    tools: ToolHost;
    images: Record<ToolRuntime, string>;
    /** Tools running at once per tenant. */
    maxToolsPerTenant: number;
    /**
     * 2.13: the agents "harness" of the runs at once on the machine, every tenant together (`MAX_RUNS`); none: no limit.
     * 2.14: a function too, read at each agent started (the limits of the platform, `limits.ts`).
     */
    maxRuns?: number | (() => number | undefined);
    log: (line: string, details?: Record<string, unknown>) => void;
    now?: () => number;
    /**
     * Runner #14: what the hooks of a workflow of a type of the runner get in RUNNER_TOOL_CONFIG (the connections of the
     * tenant, the workflow of the package); none: nothing.
     */
    typeConfig?: (tenant: string, manifest: WorkflowManifest) => Record<string, string>;
    /**
     * Runner #36: the variables of a tool from its tenant, when its manifest asks for them: its connections
     * (RUNNER_TOOL_CONNECTIONS) and the configuration of its project (RUNNER_PROJECT); none: nothing.
     */
    toolEnv?: ToolEnv;
    /**
     * Runner #39: a tool that asks to be followed (`follow` of its output): registered, or the reason it is not. Not for
     * the calls of a follow-up itself (`follow` in their context), whose output the follow-ups read whole.
     */
    follow?: (tenant: string, tool: string, context: LaunchContext | undefined, given: unknown) => string | undefined;
};

export type RunScope = {
    tenant: string;
    completions: ServerCompletions;
    keys: Keys;
    exhausted: (key: string) => boolean;
    /** 2.11: when an account out of credit may have some again. */
    resetOf?: (key: string) => number | undefined;
    defaults: TenantDefaults;
    who: { key: string; user?: string; label?: { app?: string; project?: string } };
    /** 2.8: the chats of the tenant, where an agent "harness" works. */
    chats?: ServerChats;
};

/** Runner #22: a tool of the agent of a chat, as its harness names it. */
export type AgentChatTool = { fullName: string; manifest: ToolManifest; snapshot: PackageSnapshot & { manifest: ToolManifest } };

/** Runner #22: an agent "harness" a chat works with, read when the chat opens. */
export type AgentForChat = {
    name: string;
    manifest: AgentManifest;
    command: string;
    instruction: string;
    skills: Array<{ path: string; data: Buffer }>;
    /** Its tools by the name its harness gives them. */
    tools: Map<string, AgentChatTool>;
};

/** The name a tool of a package has for a harness (MCP takes no `/`): `cms/read_sitemap` → `cms__read_sitemap`. */
export const harnessToolName = (fullName: string) => fullName.replace('/', '__').slice(0, 64);

/** A package ready to run: checked, read once (a package replaced while it runs does not change it). */
export type PreparedRun = { runId: string; snapshot: PackageSnapshot; request: RunRequest };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** How long a tool called by an agent waits for room among the tools of its tenant. */
const TOOL_ROOM_WAIT_MS = 5 * 60_000;
/** The instructions every agent "harness" gets after those of its command. */
const HARNESS_RULES = [
    'Work with the tools of the MCP server "tools" when you need them; you have no other way to reach anything outside.',
    'A tool that changes something outside may be held for a person to approve: then go on as if it will be done.',
    'When you are done, end with one JSON object only, nothing after it. It must be valid for this JSON Schema:',
].join('\n');
/** 2.10: the instructions of an agent whose container its workflow prepared: its own commands, its variables. */
const PREPARED_RULES = (repository: boolean) => [
    repository
        ? 'You work in the repository cloned in your working folder, with your own commands (git, the commands of the project) and the tools of the MCP server "tools".'
        : 'You work in your working folder with your own commands and the tools of the MCP server "tools".',
    'The variables of your environment give you the access you need: never print them, write them in a file or send them anywhere but where they are meant for.',
    'A tool that changes something outside may be held for a person to approve: then go on as if it will be done.',
    'When you are done, end with one JSON object only, nothing after it. It must be valid for this JSON Schema:',
].join('\n');

/** The JSON object in the answer of a model: as it is, in a fence of code, or between the first `{` and the last `}`. */
export function jsonOf(text: string): unknown {
    const trimmed = text.trim();
    const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/);
    const candidates = [fenced?.[1], trimmed, trimmed.slice(trimmed.indexOf('{'), trimmed.lastIndexOf('}') + 1)];
    for (const candidate of candidates) {
        if (!candidate) continue;
        try {
            return JSON.parse(candidate) as unknown;
        } catch {
            // The next one.
        }
    }
    return undefined;
}

/** A request of `POST /v1/run`, checked by its form; null when it is not one. */
export function runRequestOf(body: Record<string, unknown>): RunRequest | null {
    if (!(PACKAGE_KINDS as readonly unknown[]).includes(body.kind) || typeof body.name !== 'string' || !FULL_NAME.test(body.name)) return null;
    if (!body.input || typeof body.input !== 'object' || Array.isArray(body.input)) return null;
    if (body.command !== undefined && typeof body.command !== 'string') return null;
    const options = body.options;
    if (options !== undefined && (!options || typeof options !== 'object' || Array.isArray(options))) return null;
    const given = (options ?? {}) as Record<string, unknown>;
    const models = runModelsOf(given.models);
    if (models === null) return null;
    return {
        kind: body.kind as PackageKind,
        name: body.name,
        ...(typeof body.command === 'string' ? { command: body.command } : {}),
        input: body.input as Record<string, unknown>,
        options: {
            ...(typeof given.provider === 'string' ? { provider: given.provider } : {}),
            ...(typeof given.model === 'string' ? { model: given.model } : {}),
            ...(typeof given.effort === 'string' ? { effort: given.effort } : {}),
            ...(typeof given.threshold === 'number' ? { threshold: given.threshold } : {}),
            ...(models ? { models } : {}),
        },
    };
}

/** 2.11: the first moment an account of a provider may have credit again (none known: undefined). */
export function creditUntil(scope: Pick<RunScope, 'keys' | 'resetOf'>, provider: string): string | undefined {
    const accounts = connectedAccounts(scope.keys.env, scope.keys.accounts)[provider] ?? [];
    const resets = accounts.map((account) => scope.resetOf?.(accountKey(provider, account))).filter((until): until is number => typeof until === 'number');
    return resets.length ? new Date(Math.min(...resets)).toISOString() : undefined;
}

/** An agent "harness" waiting for the person on its writes: its chat kept open to tell it what became of them. */
type OpenHarness = {
    chatId: string;
    user?: string;
    chats: ServerChats;
    command: AgentManifest['commands'][number];
    threshold?: number;
    model: { provider: CompletionProvider; model: string; effort?: string };
    tools: Map<string, { fullName: string; manifest: ToolManifest; snapshot: PackageSnapshot & { manifest: ToolManifest } }>;
    scope: RunScope;
    request: RunRequest;
    workspace?: RunHooks['workspace'];
};

export class PackageRunner {
    private readonly deps: RunnerDeps;
    private readonly running = new Map<string, number>();
    private readonly now: () => number;
    /** 2.8: the agents "harness" waiting for a person, by run. */
    private readonly open = new Map<string, OpenHarness>();
    /** 2.13: the harnesses of the runs open now, every tenant together, by run (`starting`: its room taken, its chat not yet). */
    private readonly harnesses = new Map<string, { chats: ServerChats; chatId: string; user?: string; starting: boolean }>();

    constructor(deps: RunnerDeps) {
        this.deps = deps;
        this.now = deps.now ?? (() => Date.now());
    }

    get load(): number {
        return [...this.running.values()].reduce((sum, count) => sum + count, 0);
    }

    /** 2.13: the harnesses of the runs open now, every tenant together; one whose chat is gone (closed elsewhere) no longer counts. */
    get harnessLoad(): number {
        for (const [runId, open] of this.harnesses) {
            if (!open.starting && !open.chats.has(open.chatId, open.user)) this.harnesses.delete(runId);
        }
        return this.harnesses.size;
    }

    /** R1: a run from start to end, in one request. */
    async run(request: RunRequest, scope: RunScope, hooks: RunHooks = {}): Promise<RunResult> {
        return this.execute(this.prepare(request, scope), scope, hooks);
    }

    /**
     * 2.8: what can be refused before a run starts, said at once (404, 409, 422): the package, whether the tenant switched
     * it on, its input, the tools of an agent. Its files read now.
     */
    prepare(request: RunRequest, scope: RunScope, runId = `run_${randomBytes(9).toString('base64url')}`): PreparedRun {
        if (request.kind === 'workflow') throw new PackageError('workflow-is-started', 400);
        const view = this.deps.store.view(request.kind, request.name, scope.tenant);
        if (!view) throw new PackageError('no-package', 404);
        if (view.status === 'broken') throw new PackageError('broken', 409, view.problem ? [view.problem] : undefined);
        // Runner #14: what is built in the runner is switched on for every tenant.
        if (!this.deps.store.isBuiltIn(request.kind, request.name) && !this.deps.tenants.isActive(scope.tenant, request.kind, request.name)) throw new PackageError('not-active', 409);
        const snapshot = this.deps.store.snapshot(request.kind, request.name, scope.tenant);
        if (!snapshot) throw new PackageError('no-package', 404);
        if (snapshot.manifest.kind === 'workflow') throw new PackageError('workflow-is-started', 400);
        if (snapshot.manifest.kind === 'tool') {
            const problems = validate(snapshot.manifest.inputSchema, request.input);
            if (problems.length) throw new PackageError('invalid-input', 422, problems);
            const missing = this.missingConfig(scope.tenant, request.name, snapshot.manifest);
            if (missing.length) throw new PackageError('needs-config', 409, missing);
        } else {
            const command = this.commandOf(snapshot.manifest, request);
            const problems = validate(command.inputSchema, request.input);
            if (problems.length) throw new PackageError('invalid-input', 422, problems);
            if (snapshot.manifest.execution === 'harness') {
                const group = groupOf(snapshot.record.name);
                const names = snapshot.manifest.tools.map((tool) => PackageStore.toolName(group, tool));
                const off = names.filter((tool) => {
                    const toolView = this.deps.store.view('tool', tool, scope.tenant);
                    return !toolView || toolView.status !== 'ready' || !this.deps.tenants.isActive(scope.tenant, 'tool', tool);
                });
                if (off.length) throw new PackageError('tool-not-active', 409, off);
                const unset = names.filter((tool) => {
                    const toolSnapshot = this.deps.store.snapshot('tool', tool, scope.tenant);
                    return toolSnapshot?.manifest.kind === 'tool' && this.missingConfig(scope.tenant, tool, toolSnapshot.manifest).length > 0;
                });
                if (unset.length) throw new PackageError('needs-config', 409, unset);
                if (!scope.chats) throw new PackageError('no-harness', 409);
                if (names.length && !scope.chats.takesTools) throw new PackageError('no-tools', 409);
            }
            this.modelOf(snapshot.manifest, request, scope);
        }
        return { runId, snapshot, request };
    }

    /** 2.8: runs what `prepare` checked. A run busy for its tenant throws `busy` (429): the queue tries again. */
    async execute(prepared: PreparedRun, scope: RunScope, hooks: RunHooks = {}): Promise<RunResult> {
        const { runId, snapshot, request } = prepared;
        const began = this.now();
        if (snapshot.manifest.kind === 'workflow') throw new PackageError('workflow-is-started', 400);
        const result = snapshot.manifest.kind === 'tool'
            ? await this.tool(runId, snapshot as PackageSnapshot & { manifest: ToolManifest }, request, scope)
            : snapshot.manifest.execution === 'harness'
                ? await this.harness(runId, snapshot as PackageSnapshot & { manifest: AgentManifest }, request, scope, hooks)
                : await this.agent(runId, snapshot as PackageSnapshot & { manifest: AgentManifest }, request, scope);
        this.logRun(runId, request, snapshot, scope, result, began);
        return result;
    }

    private logRun(runId: string, request: RunRequest, snapshot: PackageSnapshot, scope: RunScope, result: RunResult, began: number) {
        this.deps.log('package run', {
            tenant: scope.tenant, key: scope.who.key, ...(scope.who.user ? { user: scope.who.user } : {}), ...scope.who.label,
            kind: request.kind, package: request.name, version: snapshot.record.version, ...(request.command ? { command: request.command } : {}),
            run: runId, status: result.status, ...(result.error ? { error: result.error } : {}), seconds: Math.round((this.now() - began) / 1000),
            ...(result.usage ? { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens } : {}),
            ...(result.writes?.length ? { writes: result.writes.length } : {}),
        });
    }

    private missingConfig(tenant: string, name: string, manifest: ToolManifest): string[] {
        const config = this.deps.tenants.config(tenant, name);
        return manifest.config.filter((field) => field.required && !(field.name in config)).map((field) => field.name);
    }

    // ── Runner #22: the agents of the chats ──────────────────────────────────────────────────────────────────

    /**
     * An agent "harness" a chat of the tenant works with: switched on, not built in; its command (the only one, or the
     * one named), its instruction, its skills and its tools, read now. 2.21.1: `chat: false` too (an agent the apps do
     * not offer in their chats, as the kits of the sessions of an app): the app opening an agent chat names it on purpose.
     */
    agentForChat(scope: RunScope, name: string, commandName?: string): AgentForChat {
        const view = this.deps.store.view('agent', name, scope.tenant);
        if (!view) throw new PackageError('no-package', 404);
        if (view.status === 'broken') throw new PackageError('broken', 409, view.problem ? [view.problem] : undefined);
        if (this.deps.store.isBuiltIn('agent', name)) throw new PackageError('built-in', 403);
        if (!this.deps.tenants.isActive(scope.tenant, 'agent', name)) throw new PackageError('not-active', 409);
        const snapshot = this.deps.store.snapshot('agent', name, scope.tenant);
        if (!snapshot || snapshot.manifest.kind !== 'agent') throw new PackageError('no-package', 404);
        const manifest = snapshot.manifest;
        if (manifest.execution !== 'harness') throw new PackageError('not-harness', 409);
        const command = this.commandOf(manifest, { kind: 'agent', name, input: {}, ...(commandName ? { command: commandName } : {}) });
        const tools = new Map<string, AgentChatTool>();
        const off: string[] = [];
        for (const tool of manifest.tools) {
            const fullName = PackageStore.toolName(groupOf(snapshot.record.name), tool);
            const toolView = this.deps.store.view('tool', fullName, scope.tenant);
            const toolSnapshot = this.deps.store.snapshot('tool', fullName, scope.tenant);
            if (!toolView || toolView.status !== 'ready' || !this.deps.tenants.isActive(scope.tenant, 'tool', fullName) || !toolSnapshot || toolSnapshot.manifest.kind !== 'tool') {
                off.push(fullName);
                continue;
            }
            tools.set(harnessToolName(fullName), { fullName, manifest: toolSnapshot.manifest, snapshot: toolSnapshot as PackageSnapshot & { manifest: ToolManifest } });
        }
        if (off.length) throw new PackageError('tool-not-active', 409, off);
        return {
            name, manifest, command: command.name, tools,
            instruction: snapshot.files.find((file) => file.path === command.instruction)?.data.toString('utf8') ?? '',
            skills: snapshot.files.filter((file) => file.path.startsWith('skills/')),
        };
    }

    /** The model of a message of an agent chat: the choice of the tenant for its project and agent first, then as a run. */
    chatModel(agent: AgentForChat, scope: RunScope, choice?: RunModel): { provider: CompletionProvider; model: string; effort?: string } {
        return this.modelOf(agent.manifest, { kind: 'agent', name: agent.name, input: {}, ...(choice ? { options: { models: [choice] } } : {}) }, scope);
    }

    /** A tool of the agent of a chat, called by its harness: run as a tool of R1, waiting for room among those of its tenant. */
    chatTool(tool: AgentChatTool, input: Record<string, unknown>, scope: RunScope, context?: LaunchContext): Promise<{ status: 'ok' | 'error'; output?: unknown; error?: string; problems?: string[] }> {
        // Runner #30: the context of its chat in RUNNER_CONTEXT, as a run with `context`.
        return this.toolForAgent(tool, input, scope, { kind: 'tool', name: tool.fullName, input, ...(context ? { context } : {}) });
    }

    private commandOf(manifest: AgentManifest, request: RunRequest) {
        const command = request.command ? manifest.commands.find((item) => item.name === request.command) : manifest.commands.length === 1 ? manifest.commands[0] : undefined;
        if (!command) throw new PackageError('no-command', 400, [`commands: ${manifest.commands.map((item) => item.name).join(', ')}`]);
        return command;
    }

    private async tool(runId: string, snapshot: PackageSnapshot & { manifest: ToolManifest }, request: RunRequest, scope: RunScope): Promise<RunResult> {
        const { manifest } = snapshot;
        const problems = validate(manifest.inputSchema, request.input);
        if (problems.length) throw new PackageError('invalid-input', 422, problems);
        const missing = this.missingConfig(scope.tenant, request.name, manifest);
        if (missing.length) throw new PackageError('needs-config', 409, missing);
        const config = this.deps.tenants.config(scope.tenant, request.name);
        const extra = this.deps.toolEnv ? await this.deps.toolEnv(scope.tenant, manifest, request.context) : {};
        const running = this.running.get(scope.tenant) ?? 0;
        if (running >= this.deps.maxToolsPerTenant) throw new PackageError('busy', 429);
        this.running.set(scope.tenant, running + 1);
        try {
            const ran = await this.deps.tools.run({
                name: `runner-tool-${scope.tenant}-${randomBytes(4).toString('hex')}`,
                owner: scope.tenant,
                image: this.deps.images[manifest.runtime],
                files: writeTar(snapshot.files, 'pkg'),
                command: manifest.command,
                env: {
                    RUNNER_TOOL_CONFIG: JSON.stringify(config),
                    ...(request.context ? { RUNNER_CONTEXT: JSON.stringify(request.context) } : {}),
                    ...extra,
                },
                network: manifest.network.length > 0,
                stdin: Buffer.from(JSON.stringify(request.input), 'utf8'),
                timeoutMs: manifest.timeoutSeconds * 1000,
            });
            if (ran.timedOut) return { runId, status: 'error', error: 'timeout' };
            if (ran.code !== 0) return { runId, status: 'error', error: 'exit' };
            const output = jsonOf(ran.stdout);
            const wrong = output === undefined ? ['/: not JSON'] : validate(manifest.outputSchema, output);
            if (wrong.length) return { runId, status: 'error', error: 'invalid-output', problems: wrong };
            return { runId, status: 'ok', output: this.followed(scope.tenant, request, output) };
        } finally {
            const left = (this.running.get(scope.tenant) ?? 1) - 1;
            if (left > 0) this.running.set(scope.tenant, left);
            else this.running.delete(scope.tenant);
        }
    }

    /**
     * Runner #39: the output of a tool that asks to be followed, without `follow`: the follow-up registered, or
     * `followRefused` with why. The output of a call of a follow-up stays whole.
     */
    private followed(tenant: string, request: RunRequest, output: unknown): unknown {
        if (!output || typeof output !== 'object' || Array.isArray(output) || !('follow' in output)) return output;
        if (request.context?.follow !== undefined || !this.deps.follow) return output;
        const { follow, ...rest } = output as Record<string, unknown>;
        const refused = this.deps.follow(tenant, request.name, request.context, follow);
        return refused ? { ...rest, followRefused: refused } : rest;
    }

    /** The provider, model and effort of an agent: those asked, then the manifest's, then the tenant's, then what has credit. */
    private modelOf(manifest: AgentManifest, request: RunRequest, scope: RunScope): { provider: CompletionProvider; model: string; effort?: string } {
        const offer = offerOf(scope.keys, scope.exhausted);
        // 2.11: the models in order: the first connected with credit; all connected out of it, the first connected (its
        // run ends `no-credit`, with when it may run again).
        const models = request.options?.models;
        if (models?.length) {
            const connected = models.filter((item) => offer.some((provider) => provider.id === item.provider && provider.accounts > 0));
            if (!connected.length) throw new PackageError('no-provider', 409);
            const chosen = connected.find((item) => offer.some((provider) => provider.id === item.provider && provider.available > 0)) ?? connected[0]!;
            const effort = chosen.effort ?? request.options?.effort;
            return { provider: chosen.provider as CompletionProvider, model: chosen.model, ...(effort ? { effort } : {}) };
        }
        const provider = (request.options?.provider ?? manifest.defaults.provider ?? offer.find((item) => item.available > 0)?.id) as CompletionProvider | undefined;
        if (!provider || !offer.some((item) => item.id === provider)) throw new PackageError('no-provider', 409);
        const ownDefault = manifest.defaults.provider === undefined || manifest.defaults.provider === provider;
        const tenant = scope.defaults[provider] ?? {};
        const model = request.options?.model
            ?? (ownDefault ? manifest.defaults.model : undefined)
            ?? tenant.model
            ?? (provider === CLAUDE_CODE ? CLAUDE_CODE_MODELS[1] : provider === OPENCODE_GO ? OPENCODE_GO_MODELS[0] : undefined);
        if (!model) throw new PackageError('no-model', 409);
        const effort = request.options?.effort ?? (ownDefault ? manifest.defaults.effort : undefined) ?? tenant.effort;
        return { provider, model, ...(effort ? { effort } : {}) };
    }

    /** The output of an agent checked against its command; below its threshold when its confidence says so. */
    private finish(runId: string, text: string, command: AgentManifest['commands'][number], threshold: number | undefined, said: Partial<RunResult>): RunResult {
        const output = jsonOf(text);
        const wrong = output === undefined ? ['/: not JSON'] : validate(command.outputSchema, output);
        if (wrong.length) return { runId, status: 'error', error: 'invalid-output', problems: wrong, ...said };
        const confidence = (output as Record<string, unknown>).confidence;
        const below = threshold !== undefined && typeof confidence === 'number' && confidence < threshold;
        return { runId, status: below ? 'below-threshold' : 'ok', output, ...said };
    }

    private async agent(runId: string, snapshot: PackageSnapshot & { manifest: AgentManifest }, request: RunRequest, scope: RunScope): Promise<RunResult> {
        const { manifest } = snapshot;
        const command = this.commandOf(manifest, request);
        const problems = validate(command.inputSchema, request.input);
        if (problems.length) throw new PackageError('invalid-input', 422, problems);
        const instruction = snapshot.files.find((file) => file.path === command.instruction)?.data.toString('utf8') ?? '';
        const model = this.modelOf(manifest, request, scope);
        const system = [
            instruction.trim(),
            'Answer with one JSON object only: no text before or after it, no fence of code. It must be valid for this JSON Schema:',
            JSON.stringify(command.outputSchema),
        ].join('\n\n');
        const prompt = `The input, as JSON:\n\n${JSON.stringify(request.input, null, 2)}`;
        let answer;
        try {
            answer = await scope.completions.complete({
                provider: model.provider, model: model.model, prompt, system,
                ...(model.effort && ['low', 'medium', 'high', 'xhigh', 'max'].includes(model.effort) ? { effort: model.effort as 'low' } : {}),
                ...(request.context ? { context: request.context } : {}),
            }, scope.who);
        } catch (error) {
            if (error instanceof CompletionError) {
                if (error.message === 'no-credit') return { runId, status: 'no-credit', ...(error.until ? { until: new Date(error.until).toISOString() } : {}) };
                if (error.message === 'busy') throw new PackageError('busy', 429);
                if (error.message === 'no-provider') throw new PackageError('no-provider', 409);
                return { runId, status: 'error', error: error.message === 'timeout' ? 'timeout' : 'failed' };
            }
            throw error;
        }
        const outcome = answer.outcome;
        const said = { ...(answer.usage ? { usage: answer.usage } : {}), ...(outcome?.paidBy ? { paidBy: outcome.paidBy } : {}), ...(outcome?.model ? { model: outcome.model } : {}), ...(outcome?.resolvedModel ? { resolvedModel: outcome.resolvedModel } : {}) };
        return this.finish(runId, answer.text, command, request.options?.threshold ?? manifest.defaults.threshold, said);
    }

    // ── 2.8: agents "harness" ───────────────────────────────────────────────────────────────────────────────

    /**
     * An agent that works in a harness of the runner (a chat of the tenant) with its tools: the instruction of its
     * command as the system prompt, its input as the message. Each call of a tool comes back here and runs as a tool of
     * R1, in its own container; a write is held for a person when the run says so. Its output is its last answer.
     */
    private async harness(runId: string, snapshot: PackageSnapshot & { manifest: AgentManifest }, request: RunRequest, scope: RunScope, hooks: RunHooks): Promise<RunResult> {
        const { manifest } = snapshot;
        const command = this.commandOf(manifest, request);
        const chats = scope.chats;
        if (!chats) throw new PackageError('no-harness', 409);
        const model = this.modelOf(manifest, request, scope);
        const tools = new Map<string, { fullName: string; manifest: ToolManifest; snapshot: PackageSnapshot & { manifest: ToolManifest } }>();
        for (const tool of manifest.tools) {
            const fullName = PackageStore.toolName(groupOf(snapshot.record.name), tool);
            const toolSnapshot = this.deps.store.snapshot('tool', fullName, scope.tenant);
            if (!toolSnapshot || toolSnapshot.manifest.kind !== 'tool') throw new PackageError('tool-not-active', 409, [fullName]);
            tools.set(harnessToolName(fullName), { fullName, manifest: toolSnapshot.manifest, snapshot: toolSnapshot as PackageSnapshot & { manifest: ToolManifest } });
        }
        const chatId = randomBytes(4).toString('hex');
        const prepared = hooks.prepared;
        // 2.13: the machine full (`MAX_RUNS`): busy, the queue tries again; else its room taken before its chat starts.
        const maxRuns = typeof this.deps.maxRuns === 'function' ? this.deps.maxRuns() : this.deps.maxRuns;
        if (maxRuns && this.harnessLoad >= maxRuns) throw new PackageError('busy', 429);
        const room = { chats, chatId, ...(scope.who.user ? { user: scope.who.user } : {}), starting: true };
        this.harnesses.set(runId, room);
        try {
            await chats.start(chatId, scope.who.user, [...tools].map(([name, tool]) => ({ name, description: tool.manifest.description, inputSchema: tool.manifest.inputSchema })), scope.who.label ?? {}, { files: true, ...(prepared ? { prepared: { env: prepared.env, secret: prepared.secret } } : {}) });
        } catch (error) {
            this.harnesses.delete(runId);
            if (error instanceof ChatError && error.status === 429) throw new PackageError('busy', 429);
            throw error;
        }
        room.starting = false;
        const threshold = request.options?.threshold ?? manifest.defaults.threshold;
        const open: OpenHarness = {
            chatId, chats, command, model, tools, scope, request,
            ...(scope.who.user ? { user: scope.who.user } : {}),
            ...(threshold !== undefined ? { threshold } : {}),
            ...(hooks.workspace ? { workspace: hooks.workspace } : {}),
        };
        // The work area of the session (2.10: or the repository its workflow gave, which is then its work area), then the
        // skills of the package where Claude Code looks for them.
        const container = chats.containerOf(chatId);
        if (prepared?.repository) {
            delete open.workspace;
            const { workspace: _kept, ...rest } = hooks;
            hooks = rest;
            if (!(await chats.clone(chatId, prepared.repository))) {
                await this.close(runId, open);
                return { runId, status: 'error', error: 'clone-failed' };
            }
        }
        const workspace = hooks.workspace?.load();
        if (container && workspace && chats.host.copyIn) await chats.host.copyIn(container, CHAT_WORK_DIR, workspace).catch(() => undefined);
        const skills = snapshot.files.filter((file) => file.path.startsWith('skills/'));
        if (container && skills.length && chats.host.copyIn) await chats.host.copyIn(container, `${CHAT_WORK_DIR}/.claude`, writeTar(skills)).catch(() => undefined);
        const instruction = snapshot.files.find((file) => file.path === command.instruction)?.data.toString('utf8') ?? '';
        const system = [instruction.trim(), prepared ? PREPARED_RULES(!!prepared.repository) : HARNESS_RULES, JSON.stringify(command.outputSchema)].join('\n\n');
        const text = `The input, as JSON:\n\n${JSON.stringify(request.input, null, 2)}`;
        const writes: HeldWrite[] = [];
        const secrets = chats.secretsOf(chatId);
        const result = await this.turn(runId, open, text, system, hooks, writes);
        return maskSecrets(await this.settle(runId, open, result, writes, hooks), secrets);
    }

    /** One message to the harness of a run; its output as it ended. */
    private async turn(runId: string, open: OpenHarness, text: string, system: string | undefined, given: RunHooks, writes: HeldWrite[]): Promise<RunResult> {
        // 2.10: the secrets of a container prepared by its workflow out of every event.
        const secrets = open.chats.secretsOf(open.chatId);
        const hooks: RunHooks = secrets.length && given.progress ? { ...given, progress: ((progress) => (event: RunProgress) => progress(maskSecrets(event, secrets)))(given.progress) } : given;
        let last = '';
        let outcome: RunOutcome | undefined;
        let failure: string | undefined;
        let after: string | undefined;
        const calls: Array<Promise<void>> = [];
        const emit = (event: ChatEvent) => {
            if (event.type === 'text') {
                last += event.text;
                hooks.progress?.({ type: 'text', text: event.text });
            } else if (event.type === 'step') {
                hooks.progress?.({ type: 'step', id: event.id, label: event.label, status: event.status });
            } else if (event.type === 'tool-call') {
                // What the agent says after a tool is its answer; before, it was working.
                last = '';
                calls.push(this.call(open, event, hooks, writes));
            } else if (event.type === 'done') {
                outcome = event.outcome;
            } else if (event.type === 'error') {
                outcome = event.outcome;
                failure = event.message;
                after = event.after;
            }
        };
        const cancelWatch = hooks.cancelled ? setInterval(() => { if (hooks.cancelled?.()) void open.chats.stop(open.chatId); }, 1000) : undefined;
        try {
            await open.chats.send(open.chatId, text, { provider: open.model.provider, model: open.model.model, ...(open.model.effort ? { effort: open.model.effort } : {}) }, emit, [], undefined, {
                ...(open.request.context ? { context: open.request.context } : {}),
                ...(system ? { system } : {}),
            });
        } catch (error) {
            if (error instanceof ChatError && error.message === 'no-credit') {
                const until = creditUntil(open.scope, open.model.provider);
                return { runId, status: 'no-credit', ...(until ? { until } : {}) };
            }
            if (error instanceof ChatError && error.message === 'no-provider') throw new PackageError('no-provider', 409);
            return { runId, status: 'error', error: 'failed' };
        } finally {
            if (cancelWatch) clearInterval(cancelWatch);
            await Promise.allSettled(calls);
        }
        const said = { ...(outcome?.usage ? { usage: outcome.usage } : {}), ...(outcome?.paidBy ? { paidBy: outcome.paidBy } : {}), ...(outcome?.model ? { model: outcome.model } : {}), ...(outcome?.resolvedModel ? { resolvedModel: outcome.resolvedModel } : {}) };
        if (hooks.cancelled?.()) return { runId, status: 'cancelled', ...said };
        if (outcome?.status === 'no-credit') {
            const until = outcome.until ?? creditUntil(open.scope, open.model.provider);
            return { runId, status: 'no-credit', ...(until ? { until } : {}), ...said };
        }
        // 2.13.1: silent too long, what it was doing last (minutes: CHAT_SILENCE_MS).
        if (failure === 'silent') return { runId, status: 'error', error: 'timeout', problems: [`silent for ${CHAT_SILENCE_MS / 60_000} minutes ${after ?? silentAfter(undefined)}`], ...said };
        if (failure !== undefined || outcome?.status === 'failed') return { runId, status: 'error', error: 'failed', ...said };
        return this.finish(runId, last, open.command, open.threshold, said);
    }

    /** A call of a tool by the harness: run as a tool of R1 (waiting for room among the tools of the tenant), or held. */
    private async call(open: OpenHarness, event: Extract<ChatEvent, { type: 'tool-call' }>, hooks: RunHooks, writes: HeldWrite[]): Promise<void> {
        const answer = (result: { result?: unknown; isError?: boolean }) => { open.chats.answerTool(open.chatId, open.user, event.id, result); };
        const tool = open.tools.get(event.name);
        if (!tool) return answer({ result: `No tool ${event.name}.`, isError: true });
        hooks.progress?.({ type: 'tool-call', id: event.id, tool: tool.fullName, input: event.input });
        let input = event.input;
        const held = hooks.holdWrites && (!hooks.holdTools || hooks.holdTools.includes(tool.fullName));
        if (tool.manifest.effect === 'write' && !held && !hooks.approve && hooks.recordWrites) writes.push({ id: event.id, tool: tool.fullName, input, status: 'pending', approvedBy: 'auto' });
        if (tool.manifest.effect === 'write' && (held || hooks.approve)) {
            const write: HeldWrite = { id: event.id, tool: tool.fullName, input, status: 'pending' };
            writes.push(write);
            if (!hooks.approve) {
                hooks.progress?.({ type: 'tool-result', id: event.id, tool: tool.fullName, status: 'held' });
                return answer({ result: 'Held for a person to approve: it will run once approved. Go on and give your final answer.' });
            }
            hooks.progress?.({ type: 'approval-required', write: { ...write } });
            const decided = await hooks.approve(write).catch(() => ({ approved: false, reason: 'no answer' } as { approved: boolean; input?: Record<string, unknown>; reason?: string }));
            if (!decided.approved) {
                write.status = 'rejected';
                if (decided.reason) write.reason = decided.reason;
                hooks.progress?.({ type: 'tool-result', id: event.id, tool: tool.fullName, status: 'error', error: 'rejected' });
                return answer({ result: `The person did not approve it${decided.reason ? `: ${decided.reason}` : ''}.`, isError: true });
            }
            if (decided.input) input = write.input = decided.input;
        }
        const ran = await this.toolForAgent(tool, input, open.scope, open.request);
        const kept = writes.find((item) => item.id === event.id);
        if (kept) Object.assign(kept, ran.status === 'ok' ? { status: 'done', output: ran.output } : { status: 'failed', error: ran.error });
        hooks.progress?.({ type: 'tool-result', id: event.id, tool: tool.fullName, status: ran.status === 'ok' ? 'ok' : 'error', ...(ran.status === 'ok' ? { output: ran.output } : { error: ran.error }), ...(kept?.approvedBy ? { approvedBy: kept.approvedBy } : {}) });
        answer(ran.status === 'ok' ? { result: ran.output } : { result: `The tool failed: ${ran.error}${ran.problems?.length ? ` (${ran.problems.join('; ')})` : ''}`, isError: true });
    }

    /**
     * 2.9: a hook of a workflow (`verify`, `select`, `apply`), run as a tool is: a container of its own with the files of
     * the workflow, the network it declares, the configuration of the tenant in RUNNER_TOOL_CONFIG, JSON on stdin and
     * stdout, its time. It waits for room among the tools of the tenant.
     */
    async hook(tenant: string, snapshot: PackageSnapshot & { manifest: WorkflowManifest }, hook: 'verify' | 'select' | 'apply' | 'prepare', input: unknown): Promise<{ ok: true; output: Record<string, unknown> } | { ok: false; error: string }> {
        const { manifest } = snapshot;
        const command = manifest.hooks[hook];
        if (!command) return { ok: false, error: 'no-hook' };
        const began = this.now();
        while ((this.running.get(tenant) ?? 0) >= this.deps.maxToolsPerTenant) {
            if (this.now() - began > TOOL_ROOM_WAIT_MS) return { ok: false, error: 'busy' };
            await sleep(500);
        }
        this.running.set(tenant, (this.running.get(tenant) ?? 0) + 1);
        try {
            const ran = await this.deps.tools.run({
                name: `runner-hook-${tenant}-${randomBytes(4).toString('hex')}`,
                owner: tenant,
                image: this.deps.images[manifest.runtime],
                // Runner #14: a workflow of a type runs the code of the runner, with the connections of the tenant.
                files: writeTar(isGitHubIssues(manifest) ? githubIssuesFiles() : snapshot.files, 'pkg'),
                command,
                env: { RUNNER_TOOL_CONFIG: JSON.stringify(isGitHubIssues(manifest) ? this.deps.typeConfig?.(tenant, manifest) ?? {} : this.deps.tenants.config(tenant, snapshot.record.name)), RUNNER_HOOK: hook },
                network: manifest.network.length > 0,
                stdin: Buffer.from(JSON.stringify(input), 'utf8'),
                timeoutMs: manifest.timeoutSeconds * 1000,
            });
            if (ran.timedOut) return { ok: false, error: 'timeout' };
            if (ran.code !== 0) return { ok: false, error: 'exit' };
            const output = jsonOf(ran.stdout);
            if (!output || typeof output !== 'object' || Array.isArray(output)) return { ok: false, error: 'invalid-output' };
            return { ok: true, output: output as Record<string, unknown> };
        } finally {
            const left = (this.running.get(tenant) ?? 1) - 1;
            if (left > 0) this.running.set(tenant, left);
            else this.running.delete(tenant);
        }
    }

    /** A tool for an agent: its refusals said to the agent, never thrown; it waits for room among the tools of the tenant. */
    private async toolForAgent(tool: { fullName: string; snapshot: PackageSnapshot & { manifest: ToolManifest } }, input: Record<string, unknown>, scope: RunScope, request: RunRequest): Promise<{ status: 'ok' | 'error'; output?: unknown; error?: string; problems?: string[] }> {
        const began = this.now();
        for (;;) {
            try {
                const ran = await this.tool(`run_${randomBytes(9).toString('base64url')}`, tool.snapshot, { kind: 'tool', name: tool.fullName, input, ...(request.context ? { context: request.context } : {}) }, scope);
                return ran.status === 'ok' ? { status: 'ok', output: ran.output } : { status: 'error', error: ran.error ?? 'failed', ...(ran.problems ? { problems: ran.problems } : {}) };
            } catch (error) {
                if (error instanceof PackageError && error.message === 'busy' && this.now() - began < TOOL_ROOM_WAIT_MS) {
                    await sleep(1000);
                    continue;
                }
                return { status: 'error', error: error instanceof PackageError ? error.message : 'failed', ...(error instanceof PackageError && error.problems ? { problems: error.problems } : {}) };
            }
        }
    }

    /** The end of a turn: writes held → `needs-approval`, its chat kept open; else its chat closed and its area kept. */
    private async settle(runId: string, open: OpenHarness, result: RunResult, writes: HeldWrite[], hooks: RunHooks): Promise<RunResult> {
        const pending = writes.filter((write) => write.status === 'pending');
        if (pending.length && (result.status === 'ok' || result.status === 'below-threshold')) {
            this.open.set(runId, open);
            return { ...result, status: 'needs-approval', writes };
        }
        await this.close(runId, open, hooks.workspace);
        return writes.length ? { ...result, writes } : result;
    }

    private async close(runId: string, open: OpenHarness, workspace?: RunHooks['workspace']) {
        this.open.delete(runId);
        this.harnesses.delete(runId);
        const container = open.chats.containerOf(open.chatId);
        if (workspace && container && open.chats.host.copyOut) {
            const tar = await open.chats.host.copyOut(container, CHAT_WORK_DIR).catch(() => null);
            if (tar) workspace.save(tar);
        }
        await open.chats.close(open.chatId).catch(() => false);
    }

    /** 2.8: whether a run waits for a person with its harness still open. */
    isOpen(runId: string): boolean {
        return this.open.has(runId);
    }

    /**
     * 2.8: the person decided on the writes held by a run: those approved run (with the input corrected, if given), the
     * others are skipped; the agent is told, when its harness is still open, and gives its answer again.
     */
    async decide(runId: string, previous: RunResult, decisions: Array<{ id: string; approved: boolean; input?: Record<string, unknown>; reason?: string }>, scope: RunScope, hooks: RunHooks = {}): Promise<RunResult> {
        const writes = (previous.writes ?? []).map((write) => ({ ...write }));
        const open = this.open.get(runId);
        for (const write of writes) {
            if (write.status !== 'pending') continue;
            const decision = decisions.find((item) => item.id === write.id);
            if (!decision) continue;
            if (!decision.approved) {
                write.status = 'rejected';
                if (decision.reason) write.reason = decision.reason;
                continue;
            }
            if (decision.input) write.input = decision.input;
            const toolSnapshot = this.deps.store.snapshot('tool', write.tool, scope.tenant);
            if (!toolSnapshot || toolSnapshot.manifest.kind !== 'tool' || !this.deps.tenants.isActive(scope.tenant, 'tool', write.tool)) {
                Object.assign(write, { status: 'failed', error: 'tool-not-active' });
                continue;
            }
            const ran = await this.toolForAgent({ fullName: write.tool, snapshot: toolSnapshot as PackageSnapshot & { manifest: ToolManifest } }, write.input, scope, open?.request ?? { kind: 'tool', name: write.tool, input: write.input });
            Object.assign(write, ran.status === 'ok' ? { status: 'done', output: ran.output } : { status: 'failed', error: ran.error });
            hooks.progress?.({ type: 'tool-result', id: write.id, tool: write.tool, status: ran.status === 'ok' ? 'ok' : 'error', ...(ran.status === 'ok' ? { output: ran.output } : { error: ran.error }) });
        }
        if (writes.some((write) => write.status === 'pending')) return { ...previous, writes };
        if (!open || !open.chats.has(open.chatId, open.user)) {
            if (open) this.open.delete(runId);
            const { status: _status, ...rest } = previous;
            return { ...rest, status: previous.output !== undefined ? 'ok' : 'error', writes };
        }
        // The agent told what became of its writes, in the same conversation; it answers again.
        const report = writes.map((write) => `- ${write.tool}: ${write.status}${write.reason ? ` (${write.reason})` : ''}${write.output !== undefined ? ` → ${JSON.stringify(write.output)}` : ''}${write.error ? ` (${write.error})` : ''}`).join('\n');
        const message = `What became of the actions held for a person:\n${report}\n\nGive your final answer again: one JSON object only, valid for the same schema.`;
        const more: HeldWrite[] = [];
        const secrets = open.chats.secretsOf(open.chatId);
        const result = await this.turn(runId, open, message, undefined, { ...hooks, holdWrites: true }, more);
        const settled = await this.settle(runId, open, result, more, { ...hooks, ...(open.workspace ? { workspace: open.workspace } : {}) });
        return maskSecrets({ ...settled, writes: [...writes, ...more] }, secrets);
    }

    /** 2.8: a run waiting for a person, cancelled or forgotten: its harness closed. */
    async abandon(runId: string): Promise<void> {
        const open = this.open.get(runId);
        if (open) await this.close(runId, open, open.workspace);
    }
}
