// @vitest-environment node
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Follows, type FollowCall, type FollowRecord } from '../../../server/src/follows.ts';

// Runner #39: the follow-ups on their own, with a fake call and the test's clock.

function follows(call: FollowCall, check: (tenant: string, tool: string) => string | undefined = () => undefined) {
    const clock = { now: Date.parse('2026-12-01T10:00:00Z') };
    const closed: FollowRecord[] = [];
    const dataDir = mkdtempSync(join(tmpdir(), 'runner-follows-unit-'));
    const made = new Follows({ dataDir, call, check, closed: (record) => closed.push(record), log: () => {}, now: () => clock.now });
    return { made, clock, closed, dataDir };
}
const FOLLOW = { tool: 'cms/check', input: { a: 1 }, everySeconds: 30, forMinutes: 10 };

describe('Follows', () => {
    it('a tool busy for its tenant is tried again in a few seconds, not counted as a failure', async () => {
        let answer: { status: string; error?: string; output?: unknown } = { status: 'error', error: 'busy' };
        const given = follows(async () => answer);
        expect(given.made.request('acme', 'cms/start', undefined, FOLLOW)).toBeUndefined();
        given.clock.now += 30_000;
        await given.made.tick();
        expect(given.made.list('acme')[0]).toMatchObject({ calls: 0, errors: 0, next: '2026-12-01T10:00:35.000Z' });
        answer = { status: 'ok', output: { settled: true } };
        given.clock.now += 5_000;
        await given.made.tick();
        expect(given.closed.map((record) => record.status)).toEqual(['settled']);
    });

    it('never calls one twice at once: a long call holds only its own', async () => {
        let release: () => void = () => {};
        let calls = 0;
        const given = follows(async () => {
            calls += 1;
            await new Promise<void>((resolve) => { release = resolve; });
            return { status: 'ok', output: {} };
        });
        given.made.request('acme', 'cms/start', undefined, FOLLOW);
        given.clock.now += 30_000;
        const first = given.made.tick();
        given.clock.now += 60_000;
        await given.made.tick();
        expect(calls).toBe(1);
        release();
        await first;
        expect(given.made.list('acme')[0]).toMatchObject({ calls: 1, status: 'open' });
    });

    it('stopped while its call is under way: what it answers changes nothing', async () => {
        let release: () => void = () => {};
        const given = follows(async () => {
            await new Promise<void>((resolve) => { release = resolve; });
            return { status: 'ok', output: { settled: true } };
        });
        given.made.request('acme', 'cms/start', undefined, FOLLOW);
        const id = given.made.list('acme')[0]!.id;
        given.clock.now += 30_000;
        const ticking = given.made.tick();
        expect(given.made.end('acme', id)).toBe(true);
        release();
        await ticking;
        expect(given.closed.map((record) => record.status)).toEqual(['stopped']);
        expect(given.made.end('acme', id)).toBe(false);
    });

    it('a tool the tenant cannot call is refused; one closed is listed 7 days, then it goes', async () => {
        const given = follows(async () => ({ status: 'ok', output: { settled: true } }), (_tenant, tool) => (tool === 'cms/off' ? 'not-active' : undefined));
        expect(given.made.request('acme', 'cms/start', undefined, { ...FOLLOW, tool: 'cms/off' })).toBe('follow.tool cms/off: not-active');
        expect(given.made.request('acme', 'cms/start', undefined, { ...FOLLOW, input: { big: 'x'.repeat(70_000) } })).toBe('follow.input: at most 64 KB');
        given.made.request('acme', 'cms/start', { app: 'playbook', project: 'acme/site', user: 'ada', approvedBy: 'bob' }, FOLLOW);
        given.clock.now += 30_000;
        await given.made.tick();
        expect(given.closed[0]).toMatchObject({ app: 'playbook', project: 'acme/site', user: 'ada', approvedBy: 'bob', status: 'settled' });
        given.clock.now += 6 * 86_400_000;
        expect(given.made.list('acme')).toHaveLength(1);
        given.clock.now += 2 * 86_400_000;
        expect(given.made.list('acme')).toEqual([]);
    });
});
