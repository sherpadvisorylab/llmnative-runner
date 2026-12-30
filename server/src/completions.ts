import { randomBytes } from 'node:crypto';
import type { ChatHost, Keys } from './chats.ts';
import { KEY_PROVIDERS, OPENCODE_GO, OPENCODE_ZEN } from './accounts.ts';
import { CLAUDE_CODE, accountKey, accountSecret, candidateEnv, connectedAccounts, opencodeModel, type Candidate } from './providers.ts';
import { CLAUDE_FAMILY, ProviderModelsError, type ProviderModels } from './providerModels.ts';
import { creditOf, paidByOf, readClaudeEvent, readOpencodeEvent, readSignals, type HarnessSignals, type RunOutcome, type RunUsage } from './outcome.ts';
import { SYSTEM_FILE, contextLabel, contextOf, opencodeConfigWith, systemOf, type LaunchContext } from './launch.ts';

// One answer with an account of the runner (Claude Code, OpenCode Go/Zen, or an API key opencode runs): the prompt in, the text out. No tool: a short-lived
// container of the image of the harnesses, removed at once. It runs with the accounts of the person (when the client
// says who asks), then those of the tenant, in their order; one out of credit is skipped until its reset.

export const COMPLETION_PROVIDERS = [CLAUDE_CODE, OPENCODE_GO, OPENCODE_ZEN, ...KEY_PROVIDERS] as const;
export type CompletionProvider = (typeof COMPLETION_PROVIDERS)[number];
const MODEL_PATTERN = /^[a-z0-9][a-z0-9.:/_-]{1,80}$/;
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export const COMPLETION_PROMPT_MAX = 200_000;
/** How long an answer may take. */
export const COMPLETION_TIMEOUT_MS = 5 * 60_000;
/** Answers at once for one tenant: the others are told to come back. */
export const COMPLETION_PARALLEL = 2;
/** Where the prompt is written in the container: a prompt of some hundred KB fits no variable. */
const PROMPT_FILE = '/tmp/runner-prompt.txt';
/** A prompt this long goes to opencode as its message; a longer one as a file it reads (one argument is at most 128 KB). */
const OPENCODE_ARGUMENT_MAX = 100_000;
/** Every tool of Claude Code: it only answers text. */
const NO_TOOLS = 'Edit Write NotebookEdit Bash WebFetch WebSearch Read Glob Grep Task';
/** opencode without tools that change or run anything, and without MCP servers. */
const OPENCODE_CONFIG = JSON.stringify({ permission: { edit: 'deny', bash: 'deny', webfetch: 'deny' } });

/** `context` and `system` (2.3): where the work is, passed to the harness and the log; the system prompt apart. */
export type CompletionRequest = { provider: CompletionProvider; model: string; prompt: string; effort?: (typeof EFFORTS)[number]; context?: LaunchContext; system?: string };
/** `outcome` (3.0): how it ended, its tokens (with the cache), the account that paid, the model. */
export type CompletionAnswer = { text: string; usage?: RunUsage; outcome?: RunOutcome };

export class CompletionError extends Error {
    readonly status: number;
    /** For `no-credit`: when the first account may have some again. */
    readonly until?: string;

    constructor(message: 'invalid' | 'no-provider' | 'no-credit' | 'busy' | 'failed' | 'timeout' | 'models-unavailable' | 'no-model', status: number, until?: number) {
        super(message);
        this.status = status;
        if (until) this.until = new Date(until).toISOString();
    }
}


/** The request of a client, checked: undefined when it is not one. */
export function completionRequestOf(body: unknown): CompletionRequest | undefined {
    const value = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const { provider, prompt, model, effort } = value;
    const context = contextOf(value.context);
    const system = systemOf(value.system);
    if (context === null || system === null) return undefined;
    if (typeof provider !== 'string' || !(COMPLETION_PROVIDERS as readonly string[]).includes(provider)) return undefined;
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > COMPLETION_PROMPT_MAX) return undefined;
    if (typeof model !== 'string' || !MODEL_PATTERN.test(model) || model.includes('..')) return undefined;
    // 2.29 (#53): Claude Code takes a family (`opus`, its latest model as Anthropic lists it) or a full id.
    if (provider === CLAUDE_CODE && !CLAUDE_FAMILY.test(model) && !/^claude-[a-z0-9.-]+$/.test(model)) return undefined;
    if (effort !== undefined && !(EFFORTS as readonly unknown[]).includes(effort)) return undefined;
    return { provider: provider as CompletionProvider, prompt, model, ...(effort ? { effort: effort as CompletionRequest['effort'] } : {}), ...(context ? { context } : {}), ...(system ? { system } : {}) };
}

/** Claude Code once, on the prompt in its file (else in RUNNER_PROMPT), every tool refused, the subscription only. */
export function completionScript(fromFile: boolean, system = false): string {
    const input = fromFile ? `cat ${PROMPT_FILE}` : `printf '%s' "$RUNNER_PROMPT"`;
    // The system prompt (2.3) from its file, apart from the message.
    const instructions = system ? ` --append-system-prompt-file ${SYSTEM_FILE}` : '';
    return `cd /tmp && ${input} | env -u ANTHROPIC_API_KEY -u RUNNER_PROMPT DISABLE_AUTOUPDATER=1 claude -p --output-format stream-json --verbose --model "$RUNNER_MODEL"\${RUNNER_EFFORT:+ --effort "$RUNNER_EFFORT"}${instructions} --disallowedTools ${NO_TOOLS}`;
}

/**
 * opencode once with OpenCode Go, without tools nor MCP: the prompt as its message (from its file when it is
 * written there), or the file attached when the prompt is too long for one argument.
 */
export function opencodeCompletionScript(fromFile: boolean, attach: boolean, system = false): string {
    const message = !fromFile ? '"$RUNNER_PROMPT"' : attach ? `-f ${PROMPT_FILE} "Answer the request in the attached file."` : `"$(cat ${PROMPT_FILE})"`;
    // Its JSON events (3.0): the text, the tokens and the cost of each step, an error said as one.
    // The system prompt (2.3): the prompt of an agent of its own (see opencodeConfigWith).
    return `cd /tmp && env -u RUNNER_PROMPT opencode run --format json${system ? ' --agent runner' : ''} --model "$RUNNER_MODEL"\${RUNNER_VARIANT:+ --variant "$RUNNER_VARIANT"} ${message}`;
}

/** The answer in the stream-json of Claude Code: its result event, with the tokens it used. */
export function completionResultOf(output: string): { ok: true; answer: CompletionAnswer } | { ok: false; message: string } | undefined {
    let found: { ok: true; answer: CompletionAnswer } | { ok: false; message: string } | undefined;
    for (const line of output.split('\n')) {
        if (!line.startsWith('{')) continue;
        let event: Record<string, unknown>;
        try {
            event = JSON.parse(line) as Record<string, unknown>;
        } catch {
            continue;
        }
        if (event.type !== 'result') continue;
        if (event.is_error || typeof event.result !== 'string') {
            found = { ok: false, message: typeof event.result === 'string' ? event.result : String(event.subtype ?? 'error') };
            continue;
        }
        const usage = event.usage as Record<string, unknown> | undefined;
        const number = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
        found = {
            ok: true,
            answer: {
                text: event.result,
                ...(usage ? {
                    usage: {
                        inputTokens: number(usage.input_tokens) + number(usage.cache_creation_input_tokens) + number(usage.cache_read_input_tokens),
                        outputTokens: number(usage.output_tokens),
                    },
                } : {}),
            },
        };
    }
    return found;
}

/** The colours and moves of a terminal, out of a text. */
const ESCAPES = /\u001b\][^\u0007]*\u0007|\u001b\[[0-?]*[ -/]*[@-~]|\u001b[()][0-9A-Za-z]|\u001b[@-_]|\r/g;

/** The text opencode printed: its colours out, the lines of its mode (`> build`) left out. */
export function opencodeTextOf(output: string): string {
    return output.replace(ESCAPES, '').split('\n').filter((line) => !/^\s*>\s*(build|plan)\b/.test(line)).join('\n').trim();
}

export type CompletionDeps = {
    tenant: string;
    /** 2.29 (#53): the models of the subscriptions, read from their provider (a family of Claude → its latest model). */
    models?: Pick<ProviderModels, 'resolveClaude'>;
    image: string;
    host: ChatHost;
    /** The keys an answer for this person runs with (theirs first, then the tenant's). */
    keys: (user?: string) => Keys;
    log: (line: string, details?: Record<string, unknown>) => void;
    /** The accounts out of credit (`provider#account`), shared with the chats. */
    credit?: { exhausted: (key: string) => boolean; spent: (key: string, until: number) => void; until?: (key: string) => number | undefined };
    now?: () => number;
    timeoutMs?: number;
    parallel?: number;
};

/** The models a person can use now, per provider: those with an account, and whether each is a subscription. */
export function offerOf(keys: Keys, exhausted: (key: string) => boolean = () => false) {
    const connected = connectedAccounts(keys.env, keys.accounts);
    return COMPLETION_PROVIDERS.map((id) => {
        const accounts = connected[id] ?? [];
        return {
            id,
            // 2.29 (#53): the models of a subscription are read from its provider (GET /v1/models); a provider by use any
            // of its models, named by the client.
            models: [] as string[],
            kind: (KEY_PROVIDERS as readonly string[]).includes(id) ? 'usage' : 'subscription',
            accounts: accounts.length,
            available: accounts.filter((account) => !exhausted(accountKey(id, account))).length,
        };
    });
}

/** The answers of one tenant. */
export class ServerCompletions {
    private running = 0;
    private readonly now: () => number;
    private readonly deps: CompletionDeps;

    constructor(deps: CompletionDeps) {
        this.deps = deps;
        this.now = deps.now ?? (() => Date.now());
    }

    get load(): number {
        return this.running;
    }

    /** The full id Claude Code runs for a family or an id; the errors of the listing as errors of the answer. */
    private async claudeModel(model: string, token: string | undefined): Promise<string> {
        if (!CLAUDE_FAMILY.test(model)) return model;
        if (!this.deps.models || !token) throw new CompletionError('models-unavailable', 502);
        let launched: string | undefined;
        try {
            launched = await this.deps.models.resolveClaude(model, token);
        } catch (error) {
            if (error instanceof ProviderModelsError) {
                this.deps.log('models unavailable', { tenant: this.deps.tenant, provider: error.provider, detail: error.detail });
                throw new CompletionError('models-unavailable', 502);
            }
            throw error;
        }
        if (!launched) throw new CompletionError('no-model', 409);
        return launched;
    }

    async complete(request: CompletionRequest, who: { key: string; user?: string; label?: { app?: string; project?: string } }): Promise<CompletionAnswer> {
        const { env, accounts } = this.deps.keys(who.user);
        const all = connectedAccounts(env, accounts)[request.provider] ?? [];
        if (!all.length) throw new CompletionError('no-provider', 409);
        // Its accounts in their order, those out of credit left out: the next one when one runs out.
        const usable = all.filter((account) => !this.deps.credit?.exhausted(accountKey(request.provider, account)));
        if (!usable.length) {
            const resets = all.map((account) => this.deps.credit?.until?.(accountKey(request.provider, account)) ?? 0).filter(Boolean);
            throw new CompletionError('no-credit', 409, resets.length ? Math.min(...resets) : undefined);
        }
        if (this.running >= (this.deps.parallel ?? COMPLETION_PARALLEL)) throw new CompletionError('busy', 429);
        this.running += 1;
        const container = `runner-complete-${this.deps.tenant}-${randomBytes(4).toString('hex')}`;
        const began = this.now();
        const claude = request.provider === CLAUDE_CODE;
        const model = claude ? request.model : opencodeModel(request.provider, request.model);
        let lastUntil: number | undefined;
        try {
            await this.deps.host.start(container, this.deps.image, this.deps.tenant).catch(() => {
                throw new CompletionError('failed', 502);
            });
            const fromFile = !!this.deps.host.write;
            if (fromFile) await this.deps.host.write!(container, PROMPT_FILE, Buffer.from(request.prompt, 'utf8')).catch(() => {
                throw new CompletionError('failed', 502);
            });
            // The system prompt in its file: a host that cannot write one cannot take it.
            const system = !!request.system;
            if (system) {
                if (!this.deps.host.write) throw new CompletionError('invalid', 400);
                await this.deps.host.write(container, SYSTEM_FILE, Buffer.from(request.system!, 'utf8')).catch(() => {
                    throw new CompletionError('failed', 502);
                });
            }
            const script = claude ? completionScript(fromFile, system) : opencodeCompletionScript(fromFile, Buffer.byteLength(request.prompt, 'utf8') > OPENCODE_ARGUMENT_MAX, system);
            const opencodeConfig = JSON.stringify(opencodeConfigWith(JSON.parse(OPENCODE_CONFIG) as Record<string, unknown>, system));
            for (const account of usable) {
                // 2.29 (#53): a family of Claude runs as its latest model, read from Anthropic with this account; never a
                // version known by the installed Claude Code, never a fallback.
                const launched = claude ? await this.claudeModel(request.model, accountSecret(CLAUDE_CODE, account, env)) : model;
                const candidate: Candidate = { provider: request.provider, model: launched, name: launched, account };
                const keys = candidateEnv(candidate, claude ? request.effort : undefined, env);
                let output = '';
                let timedOut = false;
                const timer = setTimeout(() => {
                    timedOut = true;
                    void this.deps.host.interrupt?.(container);
                }, this.deps.timeoutMs ?? COMPLETION_TIMEOUT_MS);
                const variables = {
                    ...keys, ...(claude ? {} : { OPENCODE_CONFIG_CONTENT: opencodeConfig }), ...(fromFile ? {} : { RUNNER_PROMPT: request.prompt }),
                    // The context of the launch (2.3), for the harness and what runs in it; the runner does not read it.
                    ...(request.context ? { RUNNER_CONTEXT: JSON.stringify(request.context) } : {}),
                };
                const code = await this.deps.host.exec(container, script, variables, (chunk) => {
                    output = (output + chunk).slice(-2_000_000);
                }).finally(() => clearTimeout(timer));
                const seconds = Math.round((this.now() - began) / 1000);
                // What the harness said in a structured way: the tokens, a limit that refused the run, the error.
                const signals: HarnessSignals = {};
                const structured = readSignals(output, claude ? readClaudeEvent : readOpencodeEvent, signals);
                const paidBy = paidByOf(request.provider, account);
                // 2.28 (#51): the model a family of Claude ran as in this answer.
                const resolvedModel = claude && launched !== model ? launched : undefined;
                const ok = (text: string, usage?: RunUsage): CompletionAnswer => ({
                    text, ...(usage ? { usage } : {}), outcome: { status: 'ok', ...(usage ? { usage } : {}), paidBy, model, ...(resolvedModel ? { resolvedModel } : {}) },
                });
                let answer: CompletionAnswer | undefined;
                if (!timedOut && claude) {
                    const result = completionResultOf(output);
                    if (result?.ok) answer = ok(result.answer.text, signals.usage ?? result.answer.usage);
                } else if (!timedOut) {
                    const text = structured ? (signals.text ?? '').trim() : opencodeTextOf(output);
                    if (code === 0 && text && !signals.isError) answer = ok(text, signals.usage);
                }
                const credit = answer || timedOut ? undefined : creditOf(signals, output, this.now());
                // Never the prompt nor the answer nor the key: which key, which model, how it went, how long, the tokens.
                this.deps.log('completion', {
                    tenant: this.deps.tenant, key: who.key, ...(who.user ? { user: who.user } : {}), ...who.label, ...contextLabel(request.context), provider: request.provider, model, seconds, code, account: account.id,
                    ...(timedOut ? { timeout: true } : {}),
                    ...(signals.usage ? { inputTokens: signals.usage.inputTokens, outputTokens: signals.usage.outputTokens } : {}),
                    ...(credit ? { outOfCreditUntil: new Date(credit.until).toISOString(), creditFrom: credit.from } : {}),
                });
                if (timedOut) throw new CompletionError('timeout', 504);
                if (answer) return answer;
                if (credit) {
                    // Out of credit: this account skipped (by the chats too) until it may have some again; the next one.
                    this.deps.credit?.spent(accountKey(request.provider, account), credit.until);
                    lastUntil = lastUntil === undefined ? credit.until : Math.min(lastUntil, credit.until);
                    continue;
                }
                throw new CompletionError('failed', 502);
            }
            throw new CompletionError('no-credit', 409, lastUntil);
        } finally {
            this.running -= 1;
            await this.deps.host.remove(container).catch(() => undefined);
        }
    }
}
