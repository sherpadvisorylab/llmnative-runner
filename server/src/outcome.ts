// The outcome of a run (an answer, a message of a chat), said so that a machine can read it (3.0, runner #3): how it
// ended, the tokens it used, the account that paid for it, the model. Read from what the harnesses say in a structured
// way — the stream-json of Claude Code, the JSON events of opencode — and only as a last resort from their text.
import { KEY_PROVIDERS } from './accounts.ts';
import { EXHAUSTED_MS, outOfCredit, type Account } from './providers.ts';

export type RunStatus = 'ok' | 'no-credit' | 'failed' | 'stopped';

/** The tokens of a run. `inputTokens` holds those read from and written to the cache too (as before 3.0). */
export type RunUsage = {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    reasoningTokens?: number;
    /** What the harness says it cost, in dollars (opencode, Claude Code): an estimate, never a bill. */
    costUsd?: number;
};

/** Who paid: the id of the account on the runner and its kind; never a key, a label or an email. */
export type PaidBy = { provider: string; account: string; kind: 'subscription' | 'key' };

export type RunOutcome = {
    status: RunStatus;
    usage?: RunUsage;
    paidBy?: PaidBy;
    model?: string;
    /** 2.28 (#51): for an alias of Claude Code, the model it ran as in this turn (`claude-opus-5-6`); else absent. */
    resolvedModel?: string;
    /** For `no-credit`: when the account may have some again (ISO). */
    until?: string;
};

/** What a harness said in a structured way during a run, gathered event by event. */
export type HarnessSignals = {
    usage?: RunUsage;
    /** Claude Code: a limit of the subscription that refused the run, and when it resets (ms). */
    rejectedUntil?: number;
    /** The HTTP status of the error of the provider, as the harness reports it. */
    apiErrorStatus?: number;
    /** The harness says the run failed. */
    isError?: boolean;
    /** What it said of the error (never shown as is to a person: it may hold what the model wrote). */
    errorMessage?: string;
    /** opencode: the text of its answer, part by part. */
    text?: string;
    /**
     * 2.13.1: the last thing the harness said it did: a step of the model started (`model`), a command running
     * (`running`, Claude Code says it as it starts) or ended (`ran`, opencode says it once ended), a step ended. Said when
     * a harness silent too long is stopped: what it was doing.
     */
    last?: { what: 'model' | 'running' | 'ran' | 'step-end'; label?: string };
    /** 2.27 (#45), Claude Code: the model it runs (its `init` event), the version of Claude Code, the models of its result. */
    model?: string;
    claudeCode?: string;
    modelsUsed?: string[];
};

const finite = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
const seconds = (value: unknown) => {
    const n = finite(value);
    return n ? (n < 1e12 ? n * 1000 : n) : undefined;
};

/** One line of the stream-json of Claude Code into the signals of its run. */
export function readClaudeEvent(event: Record<string, any>, signals: HarnessSignals): void {
    if (event.type === 'system' && event.subtype === 'init') {
        if (typeof event.model === 'string') signals.model = event.model;
        if (typeof event.claude_code_version === 'string') signals.claudeCode = event.claude_code_version;
        return;
    }
    if (event.type === 'rate_limit_event') {
        const info = event.rate_limit_info as Record<string, unknown> | undefined;
        if (info?.status === 'rejected') signals.rejectedUntil = seconds(info.resetsAt) ?? signals.rejectedUntil ?? 0;
        return;
    }
    if (event.type !== 'result') return;
    if (event.modelUsage && typeof event.modelUsage === 'object') signals.modelsUsed = Object.keys(event.modelUsage);
    const usage = event.usage as Record<string, unknown> | undefined;
    if (usage) {
        const read = finite(usage.cache_read_input_tokens);
        const written = finite(usage.cache_creation_input_tokens);
        signals.usage = {
            inputTokens: finite(usage.input_tokens) + read + written,
            outputTokens: finite(usage.output_tokens),
            ...(read ? { cacheReadTokens: read } : {}),
            ...(written ? { cacheWriteTokens: written } : {}),
            ...(finite(event.total_cost_usd) ? { costUsd: finite(event.total_cost_usd) } : {}),
        };
    }
    if (event.is_error || typeof event.result !== 'string') {
        signals.isError = true;
        signals.errorMessage = typeof event.result === 'string' ? event.result : String(event.subtype ?? 'error');
    }
    if (finite(event.api_error_status)) signals.apiErrorStatus = finite(event.api_error_status);
}

/** One JSON event of opencode (`opencode run --format json`) into the signals of its run. */
export function readOpencodeEvent(event: Record<string, any>, signals: HarnessSignals): void {
    if (event.type === 'text' && typeof event.part?.text === 'string') {
        signals.text = (signals.text ?? '') + event.part.text;
    } else if (event.type === 'step_finish') {
        const tokens = (event.part?.tokens ?? {}) as Record<string, any>;
        const before = signals.usage ?? { inputTokens: 0, outputTokens: 0 };
        const read = finite(tokens.cache?.read);
        const written = finite(tokens.cache?.write);
        const sum = (a: number | undefined, b: number) => (a ?? 0) + b;
        signals.usage = {
            inputTokens: before.inputTokens + finite(tokens.input) + read + written,
            outputTokens: before.outputTokens + finite(tokens.output),
            ...(read || before.cacheReadTokens ? { cacheReadTokens: sum(before.cacheReadTokens, read) } : {}),
            ...(written || before.cacheWriteTokens ? { cacheWriteTokens: sum(before.cacheWriteTokens, written) } : {}),
            ...(finite(tokens.reasoning) || before.reasoningTokens ? { reasoningTokens: sum(before.reasoningTokens, finite(tokens.reasoning)) } : {}),
            ...(finite(event.part?.cost) || before.costUsd ? { costUsd: sum(before.costUsd, finite(event.part?.cost)) } : {}),
        };
    } else if (event.type === 'error') {
        signals.isError = true;
        const data = (event.error?.data ?? {}) as Record<string, unknown>;
        signals.errorMessage = String(data.message ?? event.error?.name ?? 'error');
        if (finite(data.statusCode)) signals.apiErrorStatus = finite(data.statusCode);
    }
}

/** Reads every JSON line of an output; false when there was none (an older harness, a plain text). */
export function readSignals(output: string, read: (event: Record<string, any>, signals: HarnessSignals) => void, signals: HarnessSignals = {}): boolean {
    let any = false;
    for (const line of output.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
            read(JSON.parse(trimmed) as Record<string, any>, signals);
            any = true;
        } catch {
            // A line that is not an event.
        }
    }
    return any;
}

/**
 * Whether a run that failed did so because its account ran out of credit, and until when: first from what the harness
 * said in a structured way (a limit of the subscription that refused it, a 402 of the provider), then — for a harness
 * that says nothing of it — from its text. `from` tells which, for the log.
 */
export function creditOf(signals: HarnessSignals, tail: string, now: number): { until: number; from: 'harness' | 'text' } | undefined {
    if (signals.rejectedUntil !== undefined) return { until: signals.rejectedUntil > now ? signals.rejectedUntil : now + EXHAUSTED_MS, from: 'harness' };
    if (signals.apiErrorStatus === 402) return { until: now + EXHAUSTED_MS, from: 'harness' };
    const until = outOfCredit([tail, signals.errorMessage ?? ''].join('\n'), now);
    return until === undefined ? undefined : { until, from: 'text' };
}

/** The account that ran: its id and whether it is a subscription or a key by use. */
export function paidByOf(provider: string, account: Pick<Account, 'id'>): PaidBy {
    return { provider, account: account.id, kind: (KEY_PROVIDERS as readonly string[]).includes(provider) ? 'key' : 'subscription' };
}
