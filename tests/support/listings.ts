// 2.29 (#53): the listings of the providers the tests see, in place of Anthropic and OpenCode Go (never called from a
// test). A test may change what one answers; each test starts again from these.

export type Listing = { status: number; body?: unknown };

const anthropic = (): Listing => ({
    status: 200,
    body: {
        data: [
            { id: 'claude-opus-5-6', created_at: '2026-12-21T00:00:00Z' },
            { id: 'claude-sonnet-5-6', created_at: '2026-12-21T00:00:00Z' },
            { id: 'claude-opus-5-5', created_at: '2026-09-01T00:00:00Z' },
            { id: 'claude-haiku-5-5', created_at: '2026-10-07T00:00:00Z' },
        ],
    },
});
const opencodeGo = (): Listing => ({ status: 200, body: { data: [{ id: 'kimi-k3', type: 'chat' }, { id: 'glm-5.2', type: 'chat' }, { id: 'embed-1', type: 'embedding' }] } });

export const listings: { anthropic: Listing; opencodeGo: Listing } = { anthropic: anthropic(), opencodeGo: opencodeGo() };

export function resetListings(): void {
    listings.anthropic = anthropic();
    listings.opencodeGo = opencodeGo();
}

const LISTED: Record<string, () => Listing> = {
    'https://api.anthropic.com/v1/models': () => listings.anthropic,
    'https://opencode.ai/zen/go/v1/models': () => listings.opencodeGo,
};

/** The fetch of the tests: the listings above, anything else as it was. */
export function installListings(): void {
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const listing = LISTED[`${url.origin}${url.pathname}`];
        if (!listing) return real(input, init);
        const { status, body } = listing();
        return new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
}
