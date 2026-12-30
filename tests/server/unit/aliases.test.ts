import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ModelAliases, resolvedOf } from '../../../server/src/aliases.ts';
import { readClaudeEvent, readSignals, type HarnessSignals } from '../../../server/src/outcome.ts';

const fileOf = () => join(mkdtempSync(join(tmpdir(), 'aliases-')), 'model-aliases.json');
const IMAGE = 'ghcr.io/sherpadvisorylab/llmnative-runner-agent:2.27.0';
const init = (model: string, version = '2.1.318') => JSON.stringify({ type: 'system', subtype: 'init', model, claude_code_version: version, session_id: 's' });
const result = (modelUsage: Record<string, unknown>) => JSON.stringify({ type: 'result', result: 'ok', usage: { input_tokens: 1, output_tokens: 1 }, modelUsage });

describe('the versions of the aliases of Claude Code (#45)', () => {
    it('reads the model and the version of Claude Code from the init event, the models used from the result', () => {
        const signals: HarnessSignals = {};
        readSignals([init('claude-opus-5-5'), result({ 'claude-opus-5-5': {}, 'claude-haiku-4-5': {} })].join('\n'), readClaudeEvent, signals);
        expect(signals).toMatchObject({ model: 'claude-opus-5-5', claudeCode: '2.1.318', modelsUsed: ['claude-opus-5-5', 'claude-haiku-4-5'] });
    });

    it('takes only a model of the family of the alias: a run of opus using haiku for small tasks is no version of opus', () => {
        expect(resolvedOf('opus', { model: 'claude-opus-5-5[1m]' })).toBe('claude-opus-5-5');
        expect(resolvedOf('opus', { modelsUsed: ['claude-haiku-4-5', 'claude-opus-5-5'] })).toBe('claude-opus-5-5');
        expect(resolvedOf('opus', { model: 'claude-haiku-4-5', modelsUsed: ['claude-haiku-4-5'] })).toBeUndefined();
        expect(resolvedOf('claude-opus-5-5', { model: 'claude-opus-5-5' })).toBeUndefined();
        expect(resolvedOf('sonnet', { model: 'not a model; rm -rf' })).toBeUndefined();
    });

    it('an alias never run has no version; one run is kept across a restart', () => {
        const file = fileOf();
        const aliases = new ModelAliases(file, IMAGE);
        expect(aliases.resolved()).toEqual({});
        aliases.learn('opus', { model: 'claude-opus-5-5', claudeCode: '2.1.318' });
        expect(aliases.resolved()).toEqual({ opus: 'claude-opus-5-5' });
        expect(new ModelAliases(file, IMAGE).resolved()).toEqual({ opus: 'claude-opus-5-5' });
    });

    it('2.27.1: another version of Claude Code, or a run that teaches nothing, forgets no alias', () => {
        const file = fileOf();
        const aliases = new ModelAliases(file, IMAGE);
        aliases.learn('opus', { model: 'claude-opus-5-5', claudeCode: '2.1.318' });
        aliases.learn('sonnet', { model: 'claude-sonnet-5-6', claudeCode: '2.1.318' });
        // A run with a full id, in another image with another Claude Code: it teaches nothing and forgets nothing.
        aliases.learn('claude-haiku-5-5', { model: 'claude-haiku-5-5', claudeCode: '2.0.9' });
        aliases.learn('haiku', { model: 'claude-opus-5-5', claudeCode: '2.0.9' });
        expect(aliases.resolved()).toEqual({ opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-6' });
        // Another version of Claude Code: this alias takes its new version, the others stay.
        aliases.learn('sonnet', { model: 'claude-sonnet-5-7', claudeCode: '2.2.0' });
        expect(aliases.resolved()).toEqual({ opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-7' });
        expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ claudeCode: '2.2.0', resolved: { opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-7' } });
    });

    it('2.27.2: a restart with another agent image keeps every alias until it runs again; a broken file is learned anew', () => {
        const file = fileOf();
        const aliases = new ModelAliases(file, IMAGE);
        aliases.learn('opus', { model: 'claude-opus-5-5', claudeCode: '2.1.318' });
        aliases.learn('sonnet', { model: 'claude-sonnet-5-5', claudeCode: '2.1.318' });
        const next = new ModelAliases(file, 'ghcr.io/sherpadvisorylab/llmnative-runner-agent:2.28.0');
        expect(next.resolved()).toEqual({ opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5' });
        next.learn('sonnet', { model: 'claude-sonnet-5-6', claudeCode: '2.2.0' });
        expect(next.resolved()).toEqual({ opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-6' });
        expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ image: 'ghcr.io/sherpadvisorylab/llmnative-runner-agent:2.28.0', claudeCode: '2.2.0' });
        writeFileSync(file, JSON.stringify({ image: IMAGE, resolved: { opus: 'claude-haiku-4-5', sonnet: 'not a model; rm -rf', haiku: 'claude-haiku-5-5' } }));
        expect(new ModelAliases(file, IMAGE).resolved()).toEqual({ haiku: 'claude-haiku-5-5' });
        writeFileSync(file, '{ broken');
        expect(new ModelAliases(file, IMAGE).resolved()).toEqual({});
    });
});
