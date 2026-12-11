import { describe, expect, it } from 'vitest';
import { cronMatches, isTimeZone, parseCron } from '../../../server/src/cron.ts';
import { manifestOf } from '../../../server/src/packages.ts';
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
                rules: { claimMinutes: 60, maxObjects: 20, chain: false, maxSteps: 10, holdWrites: false, approveApply: false },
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
                'hooks.other: only verify, select and apply',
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
