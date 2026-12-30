import { createHash } from 'node:crypto';
import { CLAUDE_CODE } from './providers.ts';
import { OPENCODE_GO } from './accounts.ts';

// 2.29 (#53): the models of the subscriptions read from their provider, as every provider of the framework reads its
// own (an adapter per provider, its `/models`): never a list written in the code, never a fallback. Claude Code: the
// models of Anthropic with the token of the subscription; a family (`opus`) is the latest model of that family in the
// listing, and Claude Code runs it by its full id, whatever version of Claude Code is installed. OpenCode Go: its
// listing with the key of the subscription. A listing that cannot be read is an error, said as such: an inconsistency
// is seen, never hidden behind models of before.

const ANTHROPIC_MODELS_URL = 'https://api.anthropic.com/v1/models?limit=1000';
const OPENCODE_GO_MODELS_URL = 'https://opencode.ai/zen/go/v1/models';
/** How long a listing is kept: a new model shows within this time. */
export const PROVIDER_MODELS_TTL_MS = 6 * 60 * 60 * 1000;
/** 2.30 (#55): a read asked fresh (the menu opened) takes one of the last minute as fresh, so reopening is not a call. */
export const PROVIDER_MODELS_FRESH_MS = 60 * 1000;
const LISTING_TIMEOUT_MS = 15_000;
/** A model id of Claude as Anthropic lists it; its family the word after `claude-` (`claude-opus-5-6` → opus). */
const CLAUDE_ID = /^claude-([a-z]+)-[a-z0-9.-]{1,80}$/;
/** What a client names for Claude Code: a family (`opus`) or a full id. */
export const CLAUDE_FAMILY = /^[a-z]{2,20}$/;

/** The providers whose models the runner reads from the provider. */
export const LISTED_PROVIDERS = [CLAUDE_CODE, OPENCODE_GO] as const;

export type ListedModel = { id: string; created?: string };

/** The listing of a provider could not be read: `detail` says how (an HTTP status, `unreachable`, `invalid`). */
export class ProviderModelsError extends Error {
    readonly provider: string;
    readonly detail: string;
    constructor(provider: string, detail: string) {
        super('models-unavailable');
        this.provider = provider;
        this.detail = detail;
    }
}

/** The family of a model id of Claude, or undefined. */
export const claudeFamilyOf = (id: string) => CLAUDE_ID.exec(id)?.[1];

/** The latest model of each family of Claude in a listing (by its date, then by its id). */
export function latestByFamily(models: readonly ListedModel[]): Record<string, string> {
    const best: Record<string, ListedModel> = {};
    for (const model of models) {
        const family = claudeFamilyOf(model.id);
        if (!family) continue;
        const kept = best[family];
        const newer = !kept || (model.created ?? '') > (kept.created ?? '') || ((model.created ?? '') === (kept.created ?? '') && model.id > kept.id);
        if (newer) best[family] = model;
    }
    return Object.fromEntries(Object.entries(best).sort(([a], [b]) => a.localeCompare(b)).map(([family, model]) => [family, model.id]));
}

export class ProviderModels {
    private readonly fetchImpl: typeof fetch;
    private readonly now: () => number;
    private readonly cache = new Map<string, { at: number; models: ListedModel[] }>();

    constructor(deps: { fetch?: typeof fetch; now?: () => number } = {}) {
        // The global one when called (a test may replace it after this is made).
        this.fetchImpl = deps.fetch ?? ((input, init) => fetch(input, init));
        this.now = deps.now ?? (() => Date.now());
    }

    /**
     * The models of a provider as it lists them to this secret (its token, its key); cached. 2.30 (#55): `fresh` reads
     * the provider again (one read of the last minute counts) and keeps it; a fresh read that fails is an error, never
     * the copy of before.
     */
    async list(provider: string, secret: string, options: { fresh?: boolean } = {}): Promise<ListedModel[]> {
        // The secret never kept: the cache by its digest.
        const key = `${provider}:${createHash('sha256').update(secret).digest('hex')}`;
        const cached = this.cache.get(key);
        if (cached && this.now() - cached.at < (options.fresh ? PROVIDER_MODELS_FRESH_MS : PROVIDER_MODELS_TTL_MS)) return cached.models;
        const models = await this.read(provider, secret);
        this.cache.set(key, { at: this.now(), models });
        return models;
    }

    /** The families of Claude and the latest model of each, for this token. */
    async claudeLatest(token: string, options: { fresh?: boolean } = {}): Promise<Record<string, string>> {
        const latest = latestByFamily(await this.list(CLAUDE_CODE, token, options));
        if (!Object.keys(latest).length) throw new ProviderModelsError(CLAUDE_CODE, 'empty');
        return latest;
    }

    /**
     * The full id Claude Code runs for what a client named: a full id as it is, a family as its latest model.
     * Undefined for a family Anthropic does not list.
     */
    async resolveClaude(model: string, token: string): Promise<string | undefined> {
        if (!CLAUDE_FAMILY.test(model)) return model;
        return (await this.claudeLatest(token))[model];
    }

    private async read(provider: string, secret: string): Promise<ListedModel[]> {
        const request = provider === CLAUDE_CODE
            ? { url: ANTHROPIC_MODELS_URL, headers: { authorization: `Bearer ${secret}`, 'anthropic-version': '2023-06-01', 'anthropic-beta': 'oauth-2025-04-20' } }
            : provider === OPENCODE_GO
                ? { url: OPENCODE_GO_MODELS_URL, headers: { authorization: `Bearer ${secret}` } }
                : undefined;
        if (!request) throw new ProviderModelsError(provider, 'not-listed');
        let response: Response;
        try {
            response = await this.fetchImpl(request.url, { headers: request.headers, signal: AbortSignal.timeout(LISTING_TIMEOUT_MS) });
        } catch {
            throw new ProviderModelsError(provider, 'unreachable');
        }
        if (!response.ok) throw new ProviderModelsError(provider, String(response.status));
        let data: unknown;
        try {
            data = ((await response.json()) as { data?: unknown }).data;
        } catch {
            throw new ProviderModelsError(provider, 'invalid');
        }
        if (!Array.isArray(data)) throw new ProviderModelsError(provider, 'invalid');
        const models = data.flatMap((item): ListedModel[] => {
            const entry = (item ?? {}) as { id?: unknown; created_at?: unknown; created?: unknown; type?: unknown };
            // An id goes to the harness as it is: only one of plain characters.
            if (typeof entry.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(entry.id)) return [];
            // OpenCode lists what a model does: only those of chat (absent in an older listing).
            if (provider === OPENCODE_GO && entry.type !== undefined && entry.type !== 'chat') return [];
            const created = typeof entry.created_at === 'string' ? entry.created_at : typeof entry.created === 'number' ? new Date(entry.created * 1000).toISOString() : undefined;
            return [{ id: entry.id, ...(created ? { created } : {}) }];
        });
        if (!models.length) throw new ProviderModelsError(provider, 'empty');
        return models;
    }
}
