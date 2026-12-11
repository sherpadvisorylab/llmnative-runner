// A run of a package (2.7, runner #4, phase R1): `POST /v1/run`, synchronous. A tool runs in a container of its own,
// never in the process of the runner; an agent "model" is one answer of the model of the tenant, through the answers
// the runner already gives (accounts, credit, defaults). Input and output are checked against the schemas of the
// manifest. The log says who ran what and how it went, never the input, the output or a secret.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { CHAT_LABEL, type Keys } from './chats.ts';
import { CLAUDE_CODE_MODELS, CompletionError, OPENCODE_GO_MODELS, offerOf, type CompletionProvider, type ServerCompletions } from './completions.ts';
import type { TenantDefaults } from './defaults.ts';
import type { LaunchContext } from './launch.ts';
import type { RunUsage, PaidBy } from './outcome.ts';
import { PACKAGE_KINDS, PackageError, PackageStore, FULL_NAME, type AgentManifest, type PackageKind, type PackageSnapshot, type TenantPackages, type ToolManifest, type ToolRuntime } from './packages.ts';
import { validate } from './schema.ts';
import { writeTar } from './tar.ts';
import { OPENCODE_GO } from './accounts.ts';
import { CLAUDE_CODE } from './providers.ts';

export type RunRequest = {
    kind: PackageKind;
    name: string;
    command?: string;
    input: Record<string, unknown>;
    context?: LaunchContext;
    options?: { provider?: string; model?: string; effort?: string; threshold?: number };
};

export type RunStatus = 'ok' | 'below-threshold' | 'no-credit' | 'error';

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
    until?: string;
};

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
    log: (line: string, details?: Record<string, unknown>) => void;
    now?: () => number;
};

export type RunScope = {
    tenant: string;
    completions: ServerCompletions;
    keys: Keys;
    exhausted: (key: string) => boolean;
    defaults: TenantDefaults;
    who: { key: string; user?: string; label?: { app?: string; project?: string } };
};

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
        },
    };
}

export class PackageRunner {
    private readonly deps: RunnerDeps;
    private readonly running = new Map<string, number>();
    private readonly now: () => number;

    constructor(deps: RunnerDeps) {
        this.deps = deps;
        this.now = deps.now ?? (() => Date.now());
    }

    get load(): number {
        return [...this.running.values()].reduce((sum, count) => sum + count, 0);
    }

    async run(request: RunRequest, scope: RunScope): Promise<RunResult> {
        const view = this.deps.store.view(request.kind, request.name);
        if (!view) throw new PackageError('no-package', 404);
        if (view.status === 'broken') throw new PackageError('broken', 409, view.problem ? [view.problem] : undefined);
        if (!this.deps.tenants.isActive(scope.tenant, request.kind, request.name)) throw new PackageError('not-active', 409);
        // Read now: a package replaced while this runs does not change it.
        const snapshot = this.deps.store.snapshot(request.kind, request.name);
        if (!snapshot) throw new PackageError('no-package', 404);
        const runId = `run_${randomBytes(9).toString('base64url')}`;
        const began = this.now();
        const result = snapshot.manifest.kind === 'tool'
            ? await this.tool(runId, snapshot as PackageSnapshot & { manifest: ToolManifest }, request, scope)
            : await this.agent(runId, snapshot as PackageSnapshot & { manifest: AgentManifest }, request, scope);
        this.deps.log('package run', {
            tenant: scope.tenant, key: scope.who.key, ...(scope.who.user ? { user: scope.who.user } : {}), ...scope.who.label,
            kind: request.kind, package: request.name, version: snapshot.record.version, ...(request.command ? { command: request.command } : {}),
            run: runId, status: result.status, ...(result.error ? { error: result.error } : {}), seconds: Math.round((this.now() - began) / 1000),
            ...(result.usage ? { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens } : {}),
        });
        return result;
    }

    private async tool(runId: string, snapshot: PackageSnapshot & { manifest: ToolManifest }, request: RunRequest, scope: RunScope): Promise<RunResult> {
        const { manifest } = snapshot;
        const problems = validate(manifest.inputSchema, request.input);
        if (problems.length) throw new PackageError('invalid-input', 422, problems);
        const config = this.deps.tenants.config(scope.tenant, request.name);
        const missing = manifest.config.filter((field) => field.required && !(field.name in config)).map((field) => field.name);
        if (missing.length) throw new PackageError('needs-config', 409, missing);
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
            return { runId, status: 'ok', output };
        } finally {
            const left = (this.running.get(scope.tenant) ?? 1) - 1;
            if (left > 0) this.running.set(scope.tenant, left);
            else this.running.delete(scope.tenant);
        }
    }

    /** The provider, model and effort of an agent: those asked, then the manifest's, then the tenant's, then what has credit. */
    private modelOf(manifest: AgentManifest, request: RunRequest, scope: RunScope): { provider: CompletionProvider; model: string; effort?: string } {
        const offer = offerOf(scope.keys, scope.exhausted);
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

    private async agent(runId: string, snapshot: PackageSnapshot & { manifest: AgentManifest }, request: RunRequest, scope: RunScope): Promise<RunResult> {
        const { manifest } = snapshot;
        const command = request.command ? manifest.commands.find((item) => item.name === request.command) : manifest.commands.length === 1 ? manifest.commands[0] : undefined;
        if (!command) throw new PackageError('no-command', 400, [`commands: ${manifest.commands.map((item) => item.name).join(', ')}`]);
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
        const said = { ...(answer.usage ? { usage: answer.usage } : {}), ...(outcome?.paidBy ? { paidBy: outcome.paidBy } : {}), ...(outcome?.model ? { model: outcome.model } : {}) };
        const output = jsonOf(answer.text);
        const wrong = output === undefined ? ['/: not JSON'] : validate(command.outputSchema, output);
        if (wrong.length) return { runId, status: 'error', error: 'invalid-output', problems: wrong, ...said };
        const threshold = request.options?.threshold ?? manifest.defaults.threshold;
        const confidence = (output as Record<string, unknown>).confidence;
        const below = threshold !== undefined && typeof confidence === 'number' && confidence < threshold;
        return { runId, status: below ? 'below-threshold' : 'ok', output, ...said };
    }
}
