import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CHAT_LABEL, chatContainerArgs } from '../../../server/src/chats.ts';
import { LimitsError, PlatformLimits } from '../../../server/src/limits.ts';

const fileIn = () => join(mkdtempSync(join(tmpdir(), 'runner-limits-')), 'limits.json');

describe('the limits of the machine (2.14)', () => {
    it('the saved ones win over the environment; null takes them away', () => {
        const file = fileIn();
        const limits = new PlatformLimits(file, { maxRuns: 4, agentMemory: '2g' });
        expect(limits.current()).toEqual({ maxRuns: 4, agentMemory: '2g' });
        limits.set({ maxRuns: 2, agentCpus: 1 });
        expect(limits.current()).toEqual({ maxRuns: 2, agentMemory: '2g', agentCpus: 1 });
        expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ maxRuns: 2, agentCpus: 1 });
        // Read again from the file, as at a restart.
        expect(new PlatformLimits(file, { maxRuns: 4 }).view()).toMatchObject({ maxRuns: 2, agentCpus: 1, source: { maxRuns: 'saved', agentMemory: 'none', agentCpus: 'saved' } });
        limits.set({ maxRuns: null });
        expect(limits.view()).toMatchObject({ maxRuns: 4, source: { maxRuns: 'environment' } });
    });

    it('wrong values: refused whole, nothing saved', () => {
        const file = fileIn();
        const limits = new PlatformLimits(file);
        let problems: string[] = [];
        try {
            limits.set({ maxRuns: 2, agentMemory: '0m', agentCpus: 100 });
        } catch (error) {
            expect(error).toBeInstanceOf(LimitsError);
            problems = (error as LimitsError).problems;
        }
        expect(problems.map((problem) => problem.split(':')[0])).toEqual(['agentMemory', 'agentCpus']);
        expect(limits.current()).toEqual({});
        for (const wrong of [{ maxRuns: 1.5 }, { maxRuns: '2' }, { agentMemory: '3gb' }, { agentMemory: 512 }, { agentCpus: 0.25 }, { agentCpus: '1' }, { other: 1 }]) {
            expect(() => limits.set(wrong)).toThrow(LimitsError);
        }
        expect(limits.set({ agentMemory: ' 512M ', agentCpus: 0.5 }).agentMemory).toBe('512m');
    });

    it('a file changed by hand into something wrong: those values left out, the environment holds', () => {
        const file = fileIn();
        writeFileSync(file, JSON.stringify({ maxRuns: -1, agentMemory: '1g', agentCpus: 'all' }));
        expect(new PlatformLimits(file, { maxRuns: 3 }).current()).toEqual({ maxRuns: 3, agentMemory: '1g' });
        writeFileSync(file, 'not json');
        expect(new PlatformLimits(file, { maxRuns: 3 }).current()).toEqual({ maxRuns: 3 });
    });

    it('the container of an agent gets the memory and the cores in force', () => {
        expect(chatContainerArgs('chat-1', 'agent:2', 'acme', 'runner', { memory: '3g', cpus: 1.5 })).toEqual([
            'run', '-d', '--name', 'chat-1', '--label', `${CHAT_LABEL}=acme`, '--network', 'runner', '--memory', '3g', '--cpus', '1.5', '--entrypoint', 'sleep', 'agent:2', 'infinity',
        ]);
        expect(chatContainerArgs('chat-1', 'agent:2', 'acme', undefined, {})).not.toContain('--memory');
    });
});
