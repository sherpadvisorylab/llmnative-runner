// 3.0 (runner #3): the outcome of a run, read from what the harnesses say in a structured way.
import { describe, expect, it } from 'vitest';
import { creditOf, paidByOf, readClaudeEvent, readOpencodeEvent, readSignals, type HarnessSignals } from '../../../server/src/outcome.ts';
import { chatReader, silentAfter } from '../../../server/src/chats.ts';

const NOW = Date.UTC(2026, 11, 3, 12);
const lines = (...events: unknown[]) => events.map((event) => JSON.stringify(event)).join('\n');

describe('Claude Code', () => {
    it('the tokens of its result, with those of the cache apart, and its cost', () => {
        const signals: HarnessSignals = {};
        readSignals(lines({ type: 'result', result: 'hi', usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200 }, total_cost_usd: 0.012 }), readClaudeEvent, signals);
        expect(signals.usage).toEqual({ inputTokens: 1210, outputTokens: 5, cacheReadTokens: 1000, cacheWriteTokens: 200, costUsd: 0.012 });
        expect(signals.isError).toBeUndefined();
    });

    it('a limit of the subscription that refused the run: out of credit until its reset, from the harness', () => {
        const signals: HarnessSignals = {};
        const resets = Math.floor(NOW / 1000) + 3600;
        readSignals(lines(
            { type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', resetsAt: resets, rateLimitType: 'five_hour' } },
            { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: resets, rateLimitType: 'five_hour' } },
            { type: 'result', is_error: true, result: 'Il limite è stato raggiunto', subtype: 'error_during_execution' },
        ), readClaudeEvent, signals);
        expect(creditOf(signals, '', NOW)).toEqual({ until: resets * 1000, from: 'harness' });
    });

    it('a warning of the limit is no refusal; a 402 of the provider is out of credit', () => {
        const warned: HarnessSignals = {};
        readSignals(lines({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', resetsAt: 1 } }, { type: 'result', is_error: true, result: 'boom' }), readClaudeEvent, warned);
        expect(creditOf(warned, 'boom', NOW)).toBeUndefined();
        const paying: HarnessSignals = {};
        readSignals(lines({ type: 'result', is_error: true, result: 'x', api_error_status: 402 }), readClaudeEvent, paying);
        expect(creditOf(paying, '', NOW)).toEqual({ until: NOW + 60 * 60_000, from: 'harness' });
    });

    it('in a chat: the text before a tool and the one after it as two paragraphs, never glued', () => {
        const events: unknown[] = [];
        const reader = chatReader('claude-code', (event) => events.push(event));
        const block = (type: string) => ({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type } } });
        const delta = (text: string) => ({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
        reader.push(`${lines(
            block('text'), delta('Preparo la bozza.'),
            block('tool_use'),
            block('text'), delta('Ecco la bozza.'),
            block('text'), delta('Fine.\n'),
            block('text'), delta('Altro.'),
            { type: 'result', result: 'ignored' },
        )}\n`);
        reader.end(0, '');
        const text = events.filter((event: any) => event.type === 'text').map((event: any) => event.text).join('');
        expect(text).toBe('Preparo la bozza.\n\nEcco la bozza.\n\nFine.\n\nAltro.');
        expect(events.at(-1)).toEqual({ type: 'done' });
    });

    it('a harness that says nothing structured: its text, as a fallback that says so', () => {
        expect(creditOf({}, 'Error: credit balance is too low', NOW)).toMatchObject({ from: 'text' });
        expect(creditOf({}, 'Error: something else', NOW)).toBeUndefined();
    });
});

describe('opencode', () => {
    const run = lines(
        { type: 'step_start', part: { type: 'step-start' } },
        { type: 'text', part: { type: 'text', text: 'Hello ' } },
        { type: 'step_finish', part: { type: 'step-finish', tokens: { input: 5997, output: 3, reasoning: 2, cache: { read: 1792, write: 10 } }, cost: 0.001 } },
        { type: 'text', part: { type: 'text', text: 'world' } },
        { type: 'step_finish', part: { type: 'step-finish', tokens: { input: 100, output: 7, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0.002 } },
    );

    it('its text part by part, the tokens of every step summed, its cost', () => {
        const signals: HarnessSignals = {};
        expect(readSignals(run, readOpencodeEvent, signals)).toBe(true);
        expect(signals.text).toBe('Hello world');
        expect(signals.usage).toEqual({ inputTokens: 5997 + 1792 + 10 + 100, outputTokens: 10, cacheReadTokens: 1792, cacheWriteTokens: 10, reasoningTokens: 2, costUsd: 0.003 });
    });

    it('an error with the status of the provider: a 402 is out of credit, another one is a failure', () => {
        const paying: HarnessSignals = {};
        readSignals(lines({ type: 'error', error: { name: 'APIError', data: { message: 'Payment needed', statusCode: 402 } } }), readOpencodeEvent, paying);
        expect(paying).toMatchObject({ isError: true, apiErrorStatus: 402, errorMessage: 'Payment needed' });
        expect(creditOf(paying, '', NOW)?.from).toBe('harness');
        const broken: HarnessSignals = {};
        readSignals(lines({ type: 'error', error: { name: 'UnknownError', data: { message: 'Unexpected server error.' } } }), readOpencodeEvent, broken);
        expect(creditOf(broken, '', NOW)).toBeUndefined();
    });

    it('in a chat: its text as it comes, its error said as one, its tokens kept for the outcome', () => {
        const events: unknown[] = [];
        const reader = chatReader('opencode', (event) => events.push(event));
        reader.push(`${run}\n`);
        reader.end(0, '');
        expect(events).toEqual([{ type: 'text', text: 'Hello ' }, { type: 'text', text: 'world' }, { type: 'done' }]);
        expect(reader.signals.usage?.outputTokens).toBe(10);

        const failed: unknown[] = [];
        const broken = chatReader('opencode', (event) => failed.push(event));
        broken.push(`${lines({ type: 'error', error: { name: 'UnknownError', data: { message: 'Unexpected server error.' } } })}\n`);
        broken.end(1, '');
        expect(failed).toEqual([{ type: 'error', message: 'Unexpected server error.' }]);
    });

    it('2.13.1: its commands as steps, said once ended, the command by its first line and no token; what it did last kept', () => {
        const events: unknown[] = [];
        const reader = chatReader('opencode', (event) => events.push(event));
        const token = 'ghs_' + 'a'.repeat(36);
        reader.push(`${lines(
            { type: 'step_start', part: { type: 'step-start' } },
            { type: 'tool_use', part: { type: 'tool', tool: 'bash', callID: 'c1', state: { status: 'completed', input: { command: `node .playbook/playbook.mjs pr 5 --token ${token}\nsecond line` } } } },
        )}\n`);
        expect(events).toEqual([
            { type: 'step', id: 'c1', label: 'bash node .playbook/playbook.mjs pr 5 --token ***', status: 'running' },
            { type: 'step', id: 'c1', label: '', status: 'done' },
        ]);
        expect(silentAfter(reader.signals.last)).toBe('after bash node .playbook/playbook.mjs pr 5 --token *** ended (then nothing: the model, or a command that says nothing until it ends)');
        reader.push(`${lines({ type: 'step_finish', part: { type: 'step-finish', tokens: {} } }, { type: 'step_start', part: { type: 'step-start' } })}\n`);
        expect(silentAfter(reader.signals.last)).toBe('waiting for the model (a step started, nothing came back)');
        expect(silentAfter(undefined)).toBe('before it said anything');
    });

    it('an older opencode without JSON: its plain text, as before', () => {
        const events: unknown[] = [];
        const reader = chatReader('opencode', (event) => events.push(event));
        reader.push('plain answer\n');
        reader.end(0, '');
        expect(events).toEqual([{ type: 'text', text: 'plain answer\n' }, { type: 'done' }]);
    });
});

describe('who paid', () => {
    it('the id of the account and its kind, never its label', () => {
        expect(paidByOf('claude-code', { id: 'u:ab12' })).toEqual({ provider: 'claude-code', account: 'u:ab12', kind: 'subscription' });
        expect(paidByOf('opencode-go', { id: 't:cd34' })).toEqual({ provider: 'opencode-go', account: 't:cd34', kind: 'subscription' });
        expect(paidByOf('anthropic', { id: 't:ef56' })).toEqual({ provider: 'anthropic', account: 't:ef56', kind: 'key' });
    });
});
