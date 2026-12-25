// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { isRolloutCheck, pendingRollout, rolloutReport, rolloutVerdict } from '../../../server/src/types/githubIssues/rollout.ts';
import { actionOf } from '../../../server/src/types/githubIssues/webhook.ts';

// Runner #42: the rollout of a release, from the check runs of the commit of its merge.

const CHECKS = ['App Hosting - Rollout', 'Deploy'];
const run = (name: string, conclusion: string | null, status = 'completed') => ({ name, status, conclusion });

describe('runner #42: the verdict of a rollout', () => {
    it('a check counts by its name, or its name with what it rolls out in brackets', () => {
        expect(isRolloutCheck('App Hosting - Rollout (p/europe-west4/b)', CHECKS)).toBe(true);
        expect(isRolloutCheck('Deploy', CHECKS)).toBe(true);
        expect(isRolloutCheck('Deploy preview', CHECKS)).toBe(false);
    });

    it('failed at the first check that counts ended badly; passed when every name passed; else it waits until the timeout', () => {
        const hosting = 'App Hosting - Rollout (p/r/b)';
        expect(rolloutVerdict([run(hosting, 'failure', 'completed'), run('Deploy', null, 'in_progress')], CHECKS, 0, 60)).toBe('failed');
        expect(rolloutVerdict([run(hosting, 'success'), run('Deploy', 'skipped'), run('CI', 'failure')], CHECKS, 0, 60)).toBe('passed');
        expect(rolloutVerdict([run(hosting, 'success')], CHECKS, 0, 60)).toBe('wait');
        expect(rolloutVerdict([run(hosting, 'success'), run('Deploy', null, 'in_progress')], CHECKS, 61 * 60_000, 60)).toBe('timeout');
        expect(rolloutVerdict([], CHECKS, 61 * 60_000, 60)).toBe('timeout');
        expect(rolloutVerdict([run(hosting, 'cancelled')], CHECKS, 0, 60)).toBe('failed');
    });

    it('what it says: the checks that failed with their output; at the timeout, those missing and running', () => {
        expect(rolloutReport([{ name: 'Deploy', status: 'completed', conclusion: 'failure', html_url: 'https://x/1', output: { title: 'Quota', summary: 'retry' } }], CHECKS, 'failed', 60)).toBe('**Deploy** · failure · [details](https://x/1)\n\nQuota\n\nretry');
        expect(rolloutReport([run('Deploy', null, 'in_progress')], CHECKS, 'timeout', 60)).toBe('No outcome of the rollout in 60 minutes. Never arrived: `App Hosting - Rollout`. Still running: `Deploy`. Check that the hosting rolls out this branch and writes its checks on GitHub.');
    });

    it('the rollout an issue waits on: the last marker, unless an outcome came after', () => {
        const marker = (data: object, at = '2026-12-25T10:00:00Z') => ({ body: `<!-- playbook ${JSON.stringify(data)} -->\ntext`, created_at: at });
        expect(pendingRollout([marker({ event: 'rollout', sha: 'abc1234' })])).toEqual({ sha: 'abc1234', at: Date.parse('2026-12-25T10:00:00Z') });
        expect(pendingRollout([marker({ event: 'rollout', sha: 'abc1234', at: '2026-12-25T11:00:00Z' }), marker({ event: 'note' })])).toEqual({ sha: 'abc1234', at: Date.parse('2026-12-25T11:00:00Z') });
        expect(pendingRollout([marker({ event: 'rollout', sha: 'abc1234' }), marker({ event: 'rollout-result', result: 'failed' })])).toBeNull();
        expect(pendingRollout([marker({ event: 'rollout', sha: 'not a sha' })])).toBeNull();
        expect(pendingRollout([])).toBeNull();
    });

    it('a check run that ended is an action on its commit and branch; one that started is none', () => {
        const repository = { full_name: 'acme/app' };
        expect(actionOf('check_run', { action: 'completed', repository, check_run: { head_sha: 'abc', check_suite: { head_branch: 'main' } } })).toEqual({ kind: 'rollout', repository: 'acme/app', sha: 'abc', branch: 'main' });
        expect(actionOf('check_run', { action: 'created', repository, check_run: { head_sha: 'abc' } })).toEqual({ kind: 'none' });
    });
});
