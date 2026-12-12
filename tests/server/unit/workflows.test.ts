import { describe, expect, it } from 'vitest';
import { cronMatches, isTimeZone, parseCron } from '../../../server/src/cron.ts';
import { manifestOf } from '../../../server/src/packages.ts';
import { maskSecrets } from '../../../server/src/run.ts';
import { preparedOf } from '../../../server/src/workflows.ts';
import { cloneScript } from '../../../server/src/chats.ts';
import { file } from '../packagesFixtures.ts';

// 2.9 (runner #6): the times of the schedules and the manifest of a workflow.

describe('cron', () => {
    it('reads five fields: lists, ranges, steps; refuses the rest', () => {
        expect(parseCron('*/15 9-17 * * 1-5')).not.toBeNull();
        expect(parseCron('0 0 1,15 * 7')!.sets[4]!.has(0)).toBe(true);
        for (const wrong of ['* * * *', '60 * * * *', '* 24 * * *', '* * 0 * *', '* * * 13 *', 'a * * * *', '5-1 * * * *', '*/0 * * * *']) expect(parseCron(wrong)).toBeNull();
    });

    it('matches a time in its zone', () => {
        const cron = parseCron('30 9 * * *')!;
        expect(cronMatches(cron, Date.parse('2026-01-15T09:30:00Z'), 'UTC')).toBe(true);
        expect(cronMatches(cron, Date.parse('2026-01-15T08:30:00Z'), 'Europe/Rome')).toBe(true);
        // Summer: Rome is UTC+2.
        expect(cronMatches(cron, Date.parse('2026-07-15T07:30:00Z'), 'Europe/Rome')).toBe(true);
        expect(cronMatches(cron, Date.parse('2026-07-15T08:30:00Z'), 'Europe/Rome')).toBe(false);
    });

    it('with both days given, either matches (as cron does)', () => {
        const cron = parseCron('0 12 1 * 1')!;
        expect(cronMatches(cron, Date.parse('2026-06-01T12:00:00Z'), 'UTC')).toBe(true); // the 1st, a Monday
        expect(cronMatches(cron, Date.parse('2026-06-08T12:00:00Z'), 'UTC')).toBe(true); // a Monday
        expect(cronMatches(cron, Date.parse('2026-06-02T12:00:00Z'), 'UTC')).toBe(false);
        expect(isTimeZone('Europe/Rome')).toBe(true);
        expect(isTimeZone('Mars/Olympus')).toBe(false);
    });
});

const manifest = (extra: Record<string, unknown> = {}) => [file('agentico.json', {
    kind: 'workflow', name: 'issues', version: '1.0.0', label: 'Issues', description: 'Works issues.', runtime: 'node24',
    hooks: { select: ['node', 'select.mjs'] }, triggers: [{ id: 'manual', type: 'run' }], agents: ['writer'], ...extra,
})];

describe('the manifest of a workflow', () => {
    it('is completed with its defaults', () => {
        expect(manifestOf('workflow', 'issues', manifest())).toEqual({
            manifest: {
                kind: 'workflow', name: 'issues', version: '1.0.0', label: 'Issues', description: 'Works issues.', runtime: 'node24',
                hooks: { select: ['node', 'select.mjs'] }, network: [], config: [], timeoutSeconds: 60,
                triggers: [{ id: 'manual', type: 'run' }], routing: [],
                rules: { claimMinutes: 60, maxObjects: 20, chain: false, maxSteps: 10, holdWrites: false, approveApply: false, failuresToError: 1 },
                agents: ['writer'], tools: [],
            },
        });
    });

    it('says what is wrong', () => {
        const checked = manifestOf('workflow', 'issues', manifest({
            hooks: { select: [], other: ['x'] },
            triggers: [{ id: 'github', type: 'webhook' }, { id: 'night', type: 'schedule', cron: 'nightly', timezone: 'Nowhere' }, { id: 'x', type: 'mail' }],
            routing: [{ state: 'needs:x', agent: 'stranger' }],
            rules: { chain: true, maxSteps: 99, holdWrites: 'yes' },
            agents: [],
        }));
        expect(checked).toEqual({
            problems: expect.arrayContaining([
                'hooks.select must be a command (a list of 1 to 20 words)',
                'hooks.other: only verify, select, apply and prepare',
                'agents must be a list of 1 to 20 names of agents',
                'triggers/0: a webhook needs hooks.verify',
                'triggers/1.cron must be an expression of 5 fields',
                'triggers/1.timezone must be a time zone (Europe/Rome)',
                'triggers/2.type must be webhook, schedule or run',
                'routing/0.agent must be one of agents',
                'rules.holdWrites must be true, false or a list of tools',
                'rules.chain needs handoff',
                'rules.maxSteps must be from 1 to 50',
            ]),
        });
    });
});

// 2.10 (runner #7, phase R4): prepare, groups, failures in a row, the time of a run.
describe('the manifest of a workflow (2.10)', () => {
    it('AC8: takes prepare and the new rules; refuses prepare not a command, maxPerGroup and failuresToError under 1', () => {
        const checked = manifestOf('workflow', 'issues', manifest({ hooks: { select: ['node', 'select.mjs'], prepare: ['node', 'prepare.mjs'] }, rules: { maxPerGroup: 1, failuresToError: 3, runMinutes: 30 } }));
        expect(checked).toMatchObject({ manifest: { hooks: { prepare: ['node', 'prepare.mjs'] }, rules: { maxPerGroup: 1, failuresToError: 3, runMinutes: 30 } } });
        const wrong = manifestOf('workflow', 'issues', manifest({ hooks: { select: ['node', 'select.mjs'], prepare: 'node prepare.mjs' }, rules: { maxPerGroup: 0, failuresToError: 0, runMinutes: 90 } }));
        expect(wrong).toEqual({
            problems: expect.arrayContaining([
                'hooks.prepare must be a command (a list of 1 to 20 words)',
                'rules.maxPerGroup must be from 1 to 100',
                'rules.failuresToError must be from 1 to 20',
                'rules.runMinutes must not be over rules.claimMinutes',
            ]),
        });
    });
});

describe('what prepare gives (2.10)', () => {
    const token = 'ghs_abcdefghijklmnopqrstuvwxyz0123456789';
    it('takes a repository https, variables of its own and the names of its secrets', () => {
        expect(preparedOf({ repository: { url: 'https://github.com/acme/shop.git', ref: 'playbook', tokenEnv: 'GITHUB_TOKEN' }, env: { GITHUB_TOKEN: token, GITHUB_REPOSITORY: 'acme/shop' }, secret: ['GITHUB_TOKEN'] }))
            .toEqual({ repository: { url: 'https://github.com/acme/shop.git', ref: 'playbook', tokenEnv: 'GITHUB_TOKEN' }, env: { GITHUB_TOKEN: token, GITHUB_REPOSITORY: 'acme/shop' }, secret: ['GITHUB_TOKEN'] });
        expect(preparedOf({})).toEqual({ env: {}, secret: [] });
    });

    it('refuses a token in the address, another protocol, a branch that is an option, variables of the runner or of the harness', () => {
        const env = { GITHUB_TOKEN: token };
        for (const wrong of [
            { repository: { url: `https://x-access-token:${token}@github.com/acme/shop.git` }, env },
            { repository: { url: 'ssh://git@github.com/acme/shop.git' }, env },
            { repository: { url: 'https://github.com/acme/shop.git', ref: '--upload-pack=x' }, env },
            { repository: { url: 'https://github.com/acme/shop.git', tokenEnv: 'OTHER' }, env },
            { repository: { url: 'https://github.com/acme/shop.git', username: 'a b' }, env },
            { env: { RUNNER_MODEL: 'x' } }, { env: { PATH: '/tmp' } }, { env: { CLAUDE_CODE_OAUTH_TOKEN: 'x' } }, { env: { NODE_OPTIONS: '--require x' } }, { env: { lower: 'x' } },
            { env, secret: ['NOT_THERE'] }, { env: 'x' },
        ]) expect(preparedOf(wrong as Record<string, unknown>)).toBeNull();
    });

    it('the clone reads the token from its variable: never its value, nor the address, in the script', () => {
        const script = cloneScript({ url: 'https://github.com/acme/shop.git', ref: 'playbook', tokenEnv: 'GITHUB_TOKEN' });
        expect(script).toContain('password=$GITHUB_TOKEN');
        expect(script).toContain('--branch "$RUNNER_REPO_REF" -- "$RUNNER_REPO_URL" .');
        expect(script).not.toContain('github.com/acme');
        expect(script).not.toContain(token);
        // `git config --global`: the helper in the home of the harness, not in .git/config of the repository.
        expect(script).toMatch(/git config --global credential\.helper/);
        expect(cloneScript({ url: 'https://example.com/r.git' })).not.toContain('credential');
    });

    it('masks the secrets in a value, also as JSON writes them', () => {
        expect(maskSecrets({ text: `token ${token} and q"xy\\z end`, list: [token] }, [token, 'q"xy\\z'])).toEqual({ text: 'token *** and *** end', list: ['***'] });
        expect(maskSecrets({ a: 'ab' }, ['ab'])).toEqual({ a: 'ab' });
    });
});
