// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GITHUB_ISSUES_AGENT, GITHUB_ISSUES_CONTRACTS, builtInPackages, githubIssuesConfig, githubIssuesFiles, isPackageOfBefore } from '../../../server/src/githubIssues.ts';
import { manifestOf, type WorkflowManifest } from '../../../server/src/packages.ts';
import { CONTRACTS } from '../../../server/src/types/githubIssues/workflow.ts';
import { AGENT } from '../../../server/src/types/githubIssues/hooks.ts';
import { signed } from './githubIssues.hooks.test.ts';

// Runner #14: the type `github-issues`: a package of it carries no code, the runner fills it in; its hooks run the code of
// the runner with the connections of the tenant; its agent is built in.

const manifest = (extra: Record<string, unknown> = {}) => [{
    path: 'agentico.json',
    data: Buffer.from(JSON.stringify({
        kind: 'workflow', type: 'github-issues', name: 'acme--delivery', version: '4.0.0', label: 'Software delivery', description: 'The CRs of the repositories of Software delivery.',
        tenant: 'acme', workflowId: 'software_delivery', agents: [{ id: 'developer', name: 'Leo' }, { id: 'tester', name: 'Tess' }],
        ...extra,
    })),
}];

describe('a package of the type github-issues', () => {
    it('is completed by the runner: its hooks, its network, the built-in agent, the webhook of the App, its rules', () => {
        const checked = manifestOf('workflow', 'acme--delivery', manifest({ rules: { maxChanges: 2 } }));
        expect('manifest' in checked).toBe(true);
        const workflow = (checked as { manifest: WorkflowManifest }).manifest;
        expect(workflow).toMatchObject({
            type: 'github-issues', tenant: 'acme', workflowId: 'software_delivery', team: [{ id: 'developer', name: 'Leo' }, { id: 'tester', name: 'Tess' }],
            runtime: 'node24', hooks: { verify: ['node', 'main.ts'], select: ['node', 'main.ts'], prepare: ['node', 'main.ts'], apply: ['node', 'main.ts'] },
            network: ['api.github.com'], config: [], timeoutSeconds: 300, routing: [], handoff: { to: 'next' }, agents: [GITHUB_ISSUES_AGENT], tools: [],
            triggers: [{ id: 'github', type: 'webhook' }, { id: 'reconcile', type: 'schedule', cron: '*/10 * * * *' }, { id: 'manual', type: 'run' }],
            rules: { claimMinutes: 90, runMinutes: 60, maxObjects: 100, failuresToError: 1, maxSteps: 30, maxPerGroup: 1, onError: 'failed', chain: true, holdWrites: false, approveApply: false, maxChanges: 2 },
        });
        expect(workflow.rules.failuresToBlock).toBeUndefined();
        expect(AGENT).toBe(GITHUB_ISSUES_AGENT);
    });

    it('says none of what the runner fills in, its workflow, its agents; its times and rules within their bounds', () => {
        const problems = (extra: Record<string, unknown>) => {
            const checked = manifestOf('workflow', 'acme--delivery', manifest(extra));
            return 'problems' in checked ? checked.problems : [];
        };
        expect(problems({ hooks: { select: ['node', 'x.mjs'] }, network: ['*'] })).toEqual(['hooks: a workflow github-issues takes the runner\'s', 'network: a workflow github-issues takes the runner\'s']);
        expect(problems({ workflowId: 'Software Delivery' })).toEqual([expect.stringContaining('workflowId')]);
        expect(problems({ agents: [] })).toEqual([expect.stringContaining('agents')]);
        expect(problems({ triggers: [{ id: 'github', type: 'schedule', cron: '* * * * *' }] })).toEqual([expect.stringContaining('twice')]);
        expect(problems({ triggers: [{ id: 'hook', type: 'webhook' }] })).toEqual([expect.stringContaining("the webhook is the runner's")]);
        expect(problems({ rules: { maxChanges: 11, approveApply: true } })).toEqual(['rules.maxChanges must be from 1 to 10', expect.stringContaining('rules.approveApply: not a rule')]);
        expect(problems({ rules: { runMinutes: 120 } })).toEqual(['rules.runMinutes must not be over rules.claimMinutes']);
        expect(problems({ type: 'jira' })).toEqual(['type must be github-issues']);
        expect(problems({ tenant: 'Acme Inc' })).toEqual(['tenant must be the id of a tenant']);
        // Its own times instead of the reconciliation every ten minutes.
        const checked = manifestOf('workflow', 'acme--delivery', manifest({ triggers: [{ id: 'hourly', type: 'schedule', cron: '0 * * * *', timezone: 'Europe/Rome' }] }));
        expect((checked as { manifest: WorkflowManifest }).manifest.triggers).toEqual([{ id: 'github', type: 'webhook' }, { id: 'hourly', type: 'schedule', cron: '0 * * * *', timezone: 'Europe/Rome' }]);
    });

    it('its hooks get the connections of the tenant, its workflow, and the rules of the package over those of before', () => {
        const workflow = (manifestOf('workflow', 'acme--delivery', manifest({ rules: { failuresToBlock: 3 } })) as { manifest: WorkflowManifest }).manifest;
        const github = { appId: '7', privateKey: 'pem', webhookSecret: 'hook-secret', installationId: '9' };
        expect(githubIssuesConfig(workflow, github, { url: 'https://memory.example.com', key: 'sm-key' }, { maxChanges: '2', failuresToBlock: '5', appId: 'old' })).toEqual({
            appId: '7', privateKey: 'pem', installationId: '9', webhookSecret: 'hook-secret', memoryUrl: 'https://memory.example.com', memoryKey: 'sm-key',
            workflowId: 'software_delivery', maxChanges: '2', failuresToBlock: '3',
        });
        expect(githubIssuesConfig(workflow, {}, { url: 'https://memory.example.com' })).toEqual({ workflowId: 'software_delivery', failuresToBlock: '3' });
    });

    it('the package playbook of before is told by its name and its GitHub App', () => {
        expect(isPackageOfBefore({ kind: 'workflow', name: 'playbook/playbook', manifest: { kind: 'workflow', config: [{ name: 'appId', secret: false, required: true }] } })).toBe(true);
        expect(isPackageOfBefore({ kind: 'workflow', name: 'cms/playbook', manifest: { kind: 'workflow', config: [] } })).toBe(false);
        expect(isPackageOfBefore({ kind: 'workflow', name: 'playbook/delivery', manifest: { kind: 'workflow', config: [{ name: 'appId', secret: false, required: true }] } })).toBe(false);
    });

    it('the contracts the runner knows are those its hooks know, and those its client says', () => {
        expect(GITHUB_ISSUES_CONTRACTS).toEqual(CONTRACTS);
        const client = readFileSync(new URL('../../../src/client/index.ts', import.meta.url), 'utf8');
        expect(JSON.parse(/GITHUB_ISSUES_CONTRACTS: readonly number\[\] = (\[[\d, ]*\])/.exec(client)![1]!)).toEqual(CONTRACTS);
    });
});

describe('the built-in agent', () => {
    it('is a harness agent of the workflows only, with the command turn, the version of the runner', () => {
        const [agent] = builtInPackages('2.19.0');
        expect(agent!.record).toMatchObject({ kind: 'agent', name: 'runner/github-issues-agent', builtIn: true, installedBy: [], version: '2.19.0', manifest: { execution: 'harness', chat: false, tools: [] } });
        const checked = manifestOf('agent', 'github-issues-agent', agent!.files);
        expect(checked).toEqual({ manifest: agent!.record.manifest });
        expect(agent!.files.find((file) => file.path === 'turn.md')!.data.toString()).toContain('node .playbook/playbook.mjs');
    });
});

describe('the code of the hooks', () => {
    let dir: string | undefined;
    afterEach(() => {
        if (dir) rmSync(dir, { recursive: true, force: true });
        dir = undefined;
    });

    it('is the engine of the runner, no test and no file of another kind', () => {
        const paths = githubIssuesFiles().map((file) => file.path);
        expect(paths).toEqual(expect.arrayContaining(['package.json', 'main.ts', 'hooks.ts', 'dispatcher.ts', 'ciGate.ts', 'turn.ts', 'workflow.ts']));
        expect(paths.every((path) => path === 'package.json' || path.endsWith('.ts'))).toBe(true);
    });

    it('runs as the runner runs it: node on its files, the hook in RUNNER_HOOK, JSON on stdout, out at once', () => {
        dir = mkdtempSync(join(tmpdir(), 'github-issues-hooks-'));
        for (const file of githubIssuesFiles()) {
            mkdirSync(dirname(join(dir, file.path)), { recursive: true });
            writeFileSync(join(dir, file.path), file.data);
        }
        const config = { webhookSecret: 'hook-secret' };
        const body = JSON.stringify({ action: 'opened', issue: { number: 3 }, repository: { full_name: 'acme/app' } });
        const run = (hook: string, input: unknown, given: object = config) => spawnSync(process.execPath, ['main.ts'], {
            cwd: dir, input: JSON.stringify(input), encoding: 'utf8', timeout: 20_000, env: { ...process.env, RUNNER_HOOK: hook, RUNNER_TOOL_CONFIG: JSON.stringify(given) },
        });
        // Without the GitHub App: the event checked, no route.
        const verified = run('verify', { hook: 'verify', ...signed(body, 'issues') });
        expect(verified.status).toBe(0);
        expect(JSON.parse(verified.stdout)).toEqual({ accept: true, event: expect.objectContaining({ name: 'issues', payload: expect.objectContaining({ issue: { number: 3 } }) }) });
        // The other hooks fail, saying why and nothing of the configuration.
        const failed = run('select', { hook: 'select', event: {} });
        expect(failed.status).toBe(1);
        expect(failed.stderr).toContain('GitHub connection');
        expect(failed.stderr).not.toContain('hook-secret');
    });
});
