import { describe, expect, it } from 'vitest';
import { PROVIDER_MODELS_FRESH_MS, PROVIDER_MODELS_TTL_MS, ProviderModels, ProviderModelsError, latestByFamily } from '../../../server/src/providerModels.ts';

// 2.29 (#53): the models of the subscriptions read from their providers, never from a list of the code.

const answer = (status: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status });

describe('the models of the providers (#53)', () => {
    it('the families of Claude from the ids, the latest of each by its date; a new family with no change of the code', () => {
        expect(latestByFamily([
            { id: 'claude-opus-5-5', created: '2026-09-01T00:00:00Z' },
            { id: 'claude-opus-5-6', created: '2026-12-21T00:00:00Z' },
            { id: 'claude-fable-5-2', created: '2026-11-09T00:00:00Z' },
            { id: 'claude-haiku-4-5-20251001', created: '2025-10-01T00:00:00Z' },
            { id: 'not-claude', created: '2027-01-01T00:00:00Z' },
        ])).toEqual({ fable: 'claude-fable-5-2', haiku: 'claude-haiku-4-5-20251001', opus: 'claude-opus-5-6' });
    });

    it('reads Anthropic with the token, keeps the listing a while, resolves a family and leaves a full id as it is', async () => {
        const calls: Array<{ url: string; headers: Record<string, string> }> = [];
        let now = 0;
        const models = new ProviderModels({
            now: () => now,
            fetch: (async (url: string, init: RequestInit) => {
                calls.push({ url, headers: init.headers as Record<string, string> });
                return answer(200, { data: [{ id: 'claude-sonnet-5-6', created_at: '2026-12-21T00:00:00Z' }, { id: 'claude-sonnet-5-5', created_at: '2026-06-01T00:00:00Z' }, { id: 'claude-x; rm -rf /' }] });
            }) as typeof fetch,
        });
        expect(await models.resolveClaude('sonnet', 'tok-1')).toBe('claude-sonnet-5-6');
        expect(await models.resolveClaude('opus', 'tok-1')).toBeUndefined();
        expect(await models.resolveClaude('claude-sonnet-5-5', 'tok-1')).toBe('claude-sonnet-5-5');
        expect(calls).toHaveLength(1);
        expect(calls[0]!.url).toMatch(/^https:\/\/api\.anthropic\.com\/v1\/models/);
        expect(calls[0]!.headers.authorization).toBe('Bearer tok-1');
        // Another token, its own listing; past its time, read again.
        await models.claudeLatest('tok-2');
        now += PROVIDER_MODELS_TTL_MS;
        await models.claudeLatest('tok-1');
        expect(calls).toHaveLength(3);
    });

    it('a listing that fails is an error, never a list in its place', async () => {
        const failing = (response: () => Promise<Response>) => new ProviderModels({ fetch: response as unknown as typeof fetch });
        const detail = async (models: ProviderModels, provider = 'claude-code') => (await models.list(provider, 'tok').catch((error: ProviderModelsError) => error)) as ProviderModelsError;
        expect((await detail(failing(async () => answer(401)))).detail).toBe('401');
        expect((await detail(failing(async () => { throw new Error('down'); }))).detail).toBe('unreachable');
        expect((await detail(failing(async () => new Response('nope', { status: 200 })))).detail).toBe('invalid');
        expect((await detail(failing(async () => answer(200, { data: [] })))).detail).toBe('empty');
        expect((await detail(failing(async () => answer(200, { data: [] })), 'anthropic')).detail).toBe('not-listed');
        await expect(failing(async () => answer(200, { data: [{ id: 'gpt-5' }] })).claudeLatest('tok')).rejects.toMatchObject({ message: 'models-unavailable', detail: 'empty' });
    });

    it('2.30 (#55): fresh reads the provider again and keeps it; one of the last minute counts; a fresh read that fails is an error', async () => {
        let now = 0;
        let calls = 0;
        let answerWith: () => Response = () => answer(200, { data: [{ id: 'claude-opus-5-6', created_at: '2026-12-21T00:00:00Z' }] });
        const models = new ProviderModels({ now: () => now, fetch: (async () => { calls += 1; return answerWith(); }) as unknown as typeof fetch });
        await models.claudeLatest('tok');
        now += PROVIDER_MODELS_FRESH_MS - 1;
        await models.claudeLatest('tok', { fresh: true });
        expect(calls).toBe(1);
        now += 2;
        answerWith = () => answer(200, { data: [{ id: 'claude-opus-5-7', created_at: '2027-01-10T00:00:00Z' }] });
        expect(await models.claudeLatest('tok', { fresh: true })).toEqual({ opus: 'claude-opus-5-7' });
        // Kept: the next read without fresh sees it.
        expect(await models.claudeLatest('tok')).toEqual({ opus: 'claude-opus-5-7' });
        expect(calls).toBe(2);
        now += PROVIDER_MODELS_FRESH_MS + 1;
        answerWith = () => answer(503);
        await expect(models.claudeLatest('tok', { fresh: true })).rejects.toMatchObject({ detail: '503' });
        // Without fresh, the copy still serves.
        expect(await models.claudeLatest('tok')).toEqual({ opus: 'claude-opus-5-7' });
    });

    it('OpenCode Go: only its models of chat', async () => {
        const models = new ProviderModels({ fetch: (async () => answer(200, { data: [{ id: 'kimi-k3', type: 'chat' }, { id: 'glm-5.2' }, { id: 'embed-1', type: 'embedding' }] })) as unknown as typeof fetch });
        expect((await models.list('opencode-go', 'key')).map((model) => model.id)).toEqual(['kimi-k3', 'glm-5.2']);
    });
});
