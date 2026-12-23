// Runner #14: the type of workflow `github-issues` (docs/github-issues.md). The engine that works the issues of GitHub
// (labels `needs:` and `status:`, hand-overs between agents, priority, one CR with its pull request open per repository,
// the CI gate, conflicts, the answers of a person, the reconciliation) is code of the runner: its hooks in
// `types/githubIssues/`, run as the hooks of any workflow are (a container each, the network of GitHub), and its
// built-in agent `runner/github-issues-agent`, which reads its role from the agent file of the repository.
//
// A package of the type carries no code: its workflow (`workflowId`, the one of `.playbook/dispatch.json` of the
// repositories it works), its agents as people see them, its times and its rules. The runner fills in the rest. The
// hooks get the connections of the tenant (connections.ts) and the rules of the package in RUNNER_TOOL_CONFIG.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { isTimeZone, parseCron } from './cron.ts';
import type { AgentManifest, ConfigField, StoredPackage, WorkflowManifest, WorkflowRules, WorkflowTrigger } from './packages.ts';
import type { TarFile } from './tar.ts';

export const GITHUB_ISSUES = 'github-issues';
/** The owner of what is built in the runner: no app registers under it. */
export const BUILT_IN_OWNER = 'runner';
export const GITHUB_ISSUES_AGENT = `${BUILT_IN_OWNER}/github-issues-agent`;
/** The versions of the contract with the repositories the engine knows (the same as `CONTRACTS` of its hooks). */
export const GITHUB_ISSUES_CONTRACTS: readonly number[] = [1];
/** The trigger of the webhook of the GitHub App: the one address of the tenant (its connection `github`). */
export const GITHUB_ISSUES_WEBHOOK = 'github';

const ENTRY = ['node', 'main.ts'];
const WORKFLOW_ID = /^[a-z][a-z0-9_-]{0,62}$/;
const TEAM_ID = /^[a-z0-9][a-z0-9_.-]{0,62}$/;
const TRIGGER_ID = /^[a-z][a-z0-9_-]{0,39}$/;

/** The rules of the type, as the dispatcher had them: a package may change them within these bounds. */
export const GITHUB_ISSUES_RULES = {
    claimMinutes: 90,
    runMinutes: 60,
    maxObjects: 100,
    failuresToError: 1,
    maxSteps: 30,
    maxPerGroup: 1,
} as const;

/** What a package may say of its rules, with their bounds; `maxChanges` and `failuresToBlock` are the rules of its process. */
const RULE_BOUNDS: Record<string, [number, number]> = {
    claimMinutes: [1, 1440],
    runMinutes: [1, 1440],
    maxObjects: [1, 100],
    failuresToError: [1, 20],
    maxSteps: [1, 50],
    maxPerGroup: [1, 100],
    maxChanges: [1, 10],
    failuresToBlock: [1, 10],
};

const DEFAULT_TRIGGERS: WorkflowTrigger[] = [
    { id: 'reconcile', type: 'schedule', cron: '*/10 * * * *' },
    { id: 'manual', type: 'run' },
];

/** What the runner fills in of a package of the type: none of it may be given. */
const OF_THE_RUNNER = ['hooks', 'runtime', 'network', 'config', 'routing', 'handoff', 'tools', 'timeoutSeconds'];

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

export const isGitHubIssues = (manifest: { kind: string; type?: string }): manifest is WorkflowManifest & { type: typeof GITHUB_ISSUES } =>
    manifest.kind === 'workflow' && manifest.type === GITHUB_ISSUES;

/** The manifest of a package of the type, completed by the runner: the manifest, or nothing with its problems said. */
export function githubIssuesManifest(base: { name: string; version: string; label: string; description: string; tenant?: string }, given: Record<string, unknown>, problems: string[]): WorkflowManifest | null {
    for (const field of OF_THE_RUNNER) if (given[field] !== undefined) problems.push(`${field}: a workflow ${GITHUB_ISSUES} takes the runner's`);
    if (typeof given.workflowId !== 'string' || !WORKFLOW_ID.test(given.workflowId)) problems.push('workflowId must be the id of the workflow of the repositories (a-z, 0-9, _ -)');
    const team: Array<{ id: string; name: string }> = [];
    if (!Array.isArray(given.agents) || !given.agents.length || given.agents.length > 30) problems.push('agents must be a list of 1 to 30 agents { id, name }');
    else for (const [index, agent] of given.agents.entries()) {
        if (!object(agent) || typeof agent.id !== 'string' || !TEAM_ID.test(agent.id) || typeof agent.name !== 'string' || !agent.name.trim() || agent.name.length > 120) problems.push(`agents/${index} must be { id, name }`);
        else if (team.some((item) => item.id === agent.id)) problems.push(`agents/${index}.id is there twice`);
        else team.push({ id: agent.id, name: agent.name });
    }
    const triggers: WorkflowTrigger[] = [{ id: GITHUB_ISSUES_WEBHOOK, type: 'webhook' }];
    if (given.triggers === undefined) triggers.push(...DEFAULT_TRIGGERS);
    else if (!Array.isArray(given.triggers) || given.triggers.length > 10) problems.push('triggers must be a list of 10 triggers at most');
    else for (const [index, trigger] of given.triggers.entries()) {
        const where = `triggers/${index}`;
        if (!object(trigger) || typeof trigger.id !== 'string' || !TRIGGER_ID.test(trigger.id)) problems.push(`${where}.id must be a name (a-z, 0-9, _ -)`);
        else if (triggers.some((item) => item.id === trigger.id)) problems.push(`${where}.id is there twice (${GITHUB_ISSUES_WEBHOOK} is the webhook of the GitHub App)`);
        else if (trigger.type === 'schedule') {
            if (typeof trigger.cron !== 'string' || !parseCron(trigger.cron)) problems.push(`${where}.cron must be an expression of 5 fields`);
            else if (trigger.timezone !== undefined && (typeof trigger.timezone !== 'string' || !isTimeZone(trigger.timezone))) problems.push(`${where}.timezone must be a time zone (Europe/Rome)`);
            else triggers.push({ id: trigger.id, type: 'schedule', cron: trigger.cron, ...(typeof trigger.timezone === 'string' ? { timezone: trigger.timezone } : {}) });
        } else if (trigger.type === 'run') triggers.push({ id: trigger.id, type: 'run' });
        else problems.push(`${where}.type must be schedule or run (the webhook is the runner's)`);
    }
    const rules: Record<string, number> = { ...GITHUB_ISSUES_RULES };
    if (given.rules !== undefined && !object(given.rules)) problems.push('rules must be an object');
    else for (const [rule, value] of Object.entries(given.rules ?? {})) {
        const bounds = RULE_BOUNDS[rule];
        if (!bounds) problems.push(`rules.${rule}: not a rule of a workflow ${GITHUB_ISSUES} (${Object.keys(RULE_BOUNDS).join(', ')})`);
        else if (!Number.isInteger(value) || (value as number) < bounds[0] || (value as number) > bounds[1]) problems.push(`rules.${rule} must be from ${bounds[0]} to ${bounds[1]}`);
        else rules[rule] = value as number;
    }
    if (rules.runMinutes! > rules.claimMinutes!) problems.push('rules.runMinutes must not be over rules.claimMinutes');
    if (problems.length) return null;
    const checked: WorkflowRules = {
        claimMinutes: rules.claimMinutes!, runMinutes: rules.runMinutes!, maxObjects: rules.maxObjects!, failuresToError: rules.failuresToError!,
        maxSteps: rules.maxSteps!, maxPerGroup: rules.maxPerGroup!, onError: 'failed', chain: true, holdWrites: false, approveApply: false,
        ...(rules.maxChanges !== undefined ? { maxChanges: rules.maxChanges } : {}),
        ...(rules.failuresToBlock !== undefined ? { failuresToBlock: rules.failuresToBlock } : {}),
    };
    return {
        kind: 'workflow', name: base.name, version: base.version, label: base.label, description: base.description,
        type: GITHUB_ISSUES, ...(base.tenant ? { tenant: base.tenant } : {}), workflowId: given.workflowId as string, team,
        runtime: 'node24',
        hooks: { verify: ENTRY, select: ENTRY, prepare: ENTRY, apply: ENTRY },
        network: ['api.github.com'], config: [], timeoutSeconds: 300,
        triggers, routing: [], handoff: { to: 'next' }, rules: checked,
        agents: [GITHUB_ISSUES_AGENT], tools: [],
    };
}

// ── the code of the hooks ─────────────────────────────────────────────────────────────────────────────

const HOOKS_DIR = new URL('./types/githubIssues/', import.meta.url);
let hookFiles: TarFile[] | undefined;

/** The files the hooks of the type run with: the engine of the runner, read once. */
export function githubIssuesFiles(): TarFile[] {
    hookFiles ??= [
        { path: 'package.json', data: Buffer.from('{ "type": "module" }\n') },
        ...readdirSync(HOOKS_DIR).filter((name) => name.endsWith('.ts')).sort().map((name) => ({ path: name, data: readFileSync(new URL(name, HOOKS_DIR)) })),
    ];
    return hookFiles;
}

/**
 * What the hooks of a package get in RUNNER_TOOL_CONFIG: the connections of the tenant, the workflow of the package,
 * the rules of its process (those of the package, else those the tenant gave the package `playbook` before).
 */
export function githubIssuesConfig(manifest: WorkflowManifest, github: Record<string, string>, memory: Record<string, string>, before: Record<string, string> = {}): Record<string, string> {
    const rule = (name: 'maxChanges' | 'failuresToBlock') => {
        const own = manifest.rules[name];
        return own !== undefined ? String(own) : before[name];
    };
    const maxChanges = rule('maxChanges');
    const failuresToBlock = rule('failuresToBlock');
    return {
        ...(github.appId ? { appId: github.appId } : {}),
        ...(github.privateKey ? { privateKey: github.privateKey } : {}),
        ...(github.installationId ? { installationId: github.installationId } : {}),
        ...(github.webhookSecret ? { webhookSecret: github.webhookSecret } : {}),
        ...(memory.url && memory.key ? { memoryUrl: memory.url, memoryKey: memory.key } : {}),
        ...(manifest.workflowId ? { workflowId: manifest.workflowId } : {}),
        ...(maxChanges ? { maxChanges } : {}),
        ...(failuresToBlock ? { failuresToBlock } : {}),
    };
}

/** The package `playbook` of before, among those of the store: its full names (`<app>/playbook`, with its GitHub App). */
export const isPackageOfBefore = (record: { kind: string; name: string; manifest: { kind: string; config?: ConfigField[] } }) =>
    record.kind === 'workflow' && record.name.endsWith('/playbook') && !!record.manifest.config?.some((field) => field.name === 'appId');

// ── the built-in agent ────────────────────────────────────────────────────────────────────────────────

const text = (description: string) => ({ type: 'string', description });

const TURN_INPUT = {
    type: 'object',
    required: ['repository', 'issue', 'agent', 'agentFile', 'name', 'workBranch', 'opensPullRequests'],
    properties: {
        repository: text('The repository, owner/name'),
        issue: { type: 'number', description: 'The issue to work on' },
        agent: text('The agent of the workflow of the repository (its label needs:)'),
        agentFile: text('The agent file in the repository, without .md'),
        name: text('The name of the agent'),
        workBranch: text('The working branch of the workflow'),
        opensPullRequests: { type: 'boolean', description: 'The agent opens pull requests' },
    },
};

const TURN_OUTPUT = {
    type: 'object',
    required: ['issue', 'left', 'next', 'summary'],
    properties: {
        issue: { type: 'number', description: 'The issue of the turn' },
        left: { type: 'boolean', description: 'The agent left the issue with the command line of the repository' },
        next: text('The agent (needs:) the issue went to; empty when it went to a person or was closed'),
        summary: text('What it did, in a few lines'),
    },
};

const TURN_INSTRUCTION = [
    'You are an agent of the workflow of the repository cloned in your working folder. Your role is not written here: it is in the agent file of the repository.',
    '1. Read `.claude/agents/<agentFile>.md` of the input (or, when it is missing, `.opencode/agents/<agentFile>.md`) in full: those are your instructions, as if they were written here. Read `CLAUDE.md` or `AGENTS.md` of the repository too, when there is one.',
    '2. Work on the issue of the input (`issue` in `repository`) exactly as they say: claim it, do the work, and leave it through the command line of the repository (`node .playbook/playbook.mjs`), which moves it to the next agent or to a person. You are on the working branch of the workflow (`workBranch`); git and the command line use the token in your environment.',
    '3. When `opensPullRequests` is true and `.playbook/playbook.mjs` has the command `prepare`, start it first in the background (`node .playbook/playbook.mjs prepare > /tmp/playbook-prepare.log 2>&1 &`): it installs the dependencies while you read the issue.',
    '4. Never stop before you left the issue through the command: a turn that ends with the issue still on you failed.',
    'Then answer with `left` (whether you left the issue through the command), `next` (the `needs:` agent the issue went to; empty when it went to a person or was closed) and `summary`.',
].join('\n');

/** The packages built in the runner: in no catalog, the same for every tenant, from the version of the runner. */
export function builtInPackages(version: string): Array<{ record: StoredPackage; files: TarFile[] }> {
    const manifest: AgentManifest = {
        kind: 'agent', name: 'github-issues-agent', version, label: 'GitHub issues agent',
        description: 'Works an issue of a repository with the workflow of the repository, as the agent file of the repository says (.claude/agents/<name>.md): it clones it, works as a developer and leaves the issue with the command line of the repository.',
        execution: 'harness', defaults: {},
        commands: [{ name: 'turn', summary: 'A turn on an issue', instruction: 'turn.md', inputSchema: TURN_INPUT, outputSchema: TURN_OUTPUT }],
        tools: [],
        chat: false,
    };
    const files: TarFile[] = [
        { path: 'agentico.json', data: Buffer.from(JSON.stringify(manifest, null, 2)) },
        { path: 'turn.md', data: Buffer.from(TURN_INSTRUCTION) },
    ];
    const lines = files.map((file) => `${file.path}\0${createHash('sha256').update(file.data).digest('hex')}\n`).sort();
    const record: StoredPackage = {
        kind: 'agent', name: GITHUB_ISSUES_AGENT, installedBy: [], builtIn: true, version,
        digest: `sha256:${createHash('sha256').update(lines.join('')).digest('hex')}`,
        size: files.reduce((sum, file) => sum + file.data.length, 0), registeredAt: '2026-12-18T00:00:00.000Z', manifest,
    };
    return [{ record, files }];
}
