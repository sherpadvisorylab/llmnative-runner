// The packages of the runner (2.7, runner #4, phase R1 of the runner by packages): what it can do, received from the
// apps. The runner is born empty; an app registers sub agents, tools and workflows here, one version each, and every
// tenant switches on those it wants. Runner #33: a package has an identity of its own (`<group>/<name>`), not the app's:
// more apps can install the same one, the apps that use it are kept with it, and a tenant can have its own copy. Agents and tools know nothing of an app's data: they get it in their input
// and give back an output the app applies.
//
//   DATA_DIR/packages/index.json                      kind, name, version, digest, installedBy of each package
//   DATA_DIR/packages/<agents|tools|workflows>/<group>/<name>/  its files: agentico.json (the manifest) and the rest
//   DATA_DIR/tenants/<t>/packages/                    runner #33: the copies of the tenant, with the same layout
//   DATA_DIR/tenants/<t>/packages.json                the packages active for the tenant (a copy of what Agentico keeps)
//   DATA_DIR/tenants/<t>/config/<group>/<name>.json   the configuration of a tool for the tenant (0600)
//
// A package is replaced at once: written in a folder of the same volume, checked, then renamed over the old one. A run
// reads what it needs of its package when it starts, so a package replaced while it runs does not change it.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { writeJson } from './accounts.ts';
import { isTimeZone, parseCron } from './cron.ts';
import { BUILT_IN_OWNER, GITHUB_ISSUES, githubIssuesManifest } from './githubIssues.ts';
import { isObjectSchema, type Schema } from './schema.ts';
import { readTar, TarError, type TarFile } from './tar.ts';

export const PACKAGE_KINDS = ['agent', 'tool', 'workflow'] as const;
export type PackageKind = (typeof PACKAGE_KINDS)[number];
/** The name of a package, unique in its group. */
export const PACKAGE_NAME = /^[a-z][a-z0-9_-]{0,62}$/;
/** The identity: `<group>/<name>` (runner #33: the group is the package's; before it was the app that registered it). */
export const FULL_NAME = /^([a-z0-9][a-z0-9-]{0,62})\/([a-z][a-z0-9_-]{0,62})$/;
export const PACKAGE_MAX_BYTES = 20 * 1024 * 1024;
export const PACKAGE_MAX_UNPACKED = 100 * 1024 * 1024;
export const PACKAGE_MAX_FILES = 2000;
export const TOOL_RUNTIMES = ['node24', 'python3'] as const;
export type ToolRuntime = (typeof TOOL_RUNTIMES)[number];
export const MANIFEST = 'agentico.json';

export type ConfigField = { name: string; label?: string; secret: boolean; required: boolean };

export type ToolManifest = {
    kind: 'tool';
    name: string;
    version: string;
    description: string;
    runtime: ToolRuntime;
    command: string[];
    inputSchema: Schema;
    outputSchema: Schema;
    effect: 'read' | 'write';
    network: string[];
    config: ConfigField[];
    timeoutSeconds: number;
    /** Runner #36: in an agent chat, a person approves each call before it runs (a tool that writes only). */
    approval?: 'person';
    /** Runner #36: the connections of the tenant it works with (RUNNER_TOOL_CONNECTIONS); never a private key. */
    connections?: ToolConnection[];
    /** Runner #36: with `connections: ["github"]`, the permissions of its token (limited to the repository of the project). */
    github?: Record<string, 'read' | 'write'>;
    /** Runner #36: it gets the configuration of the project of its chat or run (RUNNER_PROJECT). */
    project?: true;
    /** Runner #36: its output shown in the chat too, as a card (`tool-result`). */
    display?: 'card';
};

/** Runner #36: the connections of a tenant a tool may work with. */
export const TOOL_CONNECTIONS = ['github', 'memory', 'google'] as const;
export type ToolConnection = (typeof TOOL_CONNECTIONS)[number];
const GITHUB_PERMISSION = /^[a-z][a-z_]{0,49}$/;

export type AgentCommand = { name: string; summary: string; instruction: string; inputSchema: Schema; outputSchema: Schema };

export type AgentManifest = {
    kind: 'agent';
    name: string;
    version: string;
    label: string;
    description: string;
    /** 2.8: `harness` works in a harness of the runner with its tools; `model` is one answer of the model. */
    execution: 'model' | 'harness';
    defaults: { provider?: string; model?: string; effort?: string; threshold?: number };
    commands: AgentCommand[];
    tools: string[];
    /** 2.12: `false` = an agent of a workflow only: the apps do not offer it in their chats. Absent = offered. */
    chat?: false;
};

/** 2.9: what starts a workflow: a request on its address, a time of the tenant, a run asked. */
export type WorkflowTrigger =
    | { id: string; type: 'webhook' }
    | { id: string; type: 'schedule'; cron: string; timezone?: string }
    | { id: string; type: 'run' };

/** 2.9: the agent and command for an object in a state (the first whose `state` the object has). */
export type WorkflowRoute = { state: string; agent: string; command?: string };

export type WorkflowRules = {
    /** How long a claim on an object lasts at most, minutes. */
    claimMinutes: number;
    /** Objects launched for one event at most (the others wait for the next). */
    maxObjects: number;
    /** The state `apply` gives an object whose run failed or was interrupted. */
    onError?: string;
    /** A source without events: the next step starts from the handoff of the agent, up to `maxSteps`. */
    chain: boolean;
    maxSteps: number;
    /** The writes of the tools of its agents wait for a person: all, or those of the tools named. */
    holdWrites: boolean | string[];
    /** `apply` waits for a person. */
    approveApply: boolean;
    /** 2.10: runs at once on the objects of one group (`group` of `select`); none: no limit. */
    maxPerGroup?: number;
    /** 2.10: failed runs in a row on an object before `apply` gets `onError` (1: at the first, as in 2.9). */
    failuresToError: number;
    /** 2.10: how long a run of the workflow may last, minutes; none: no limit. */
    runMinutes?: number;
    /** Runner #14 (`github-issues`): CRs of a repository with their pull request open at once; none: 1. */
    maxChanges?: number;
    /** Runner #14 (`github-issues`): failed turns in a row on an issue before it goes to a person; none: 2. */
    failuresToBlock?: number;
};

export type WorkflowManifest = {
    kind: 'workflow';
    name: string;
    version: string;
    label: string;
    description: string;
    /** Runner #14: a workflow of a type of the runner, whose code is the runner's (githubIssues.ts). */
    type?: typeof GITHUB_ISSUES;
    /** Runner #14: only this tenant sees it and switches it on; none: every tenant. */
    tenant?: string;
    /** Runner #14 (`github-issues`): the workflow of the repositories it works (`workflowId` of their dispatch.json). */
    workflowId?: string;
    /** Runner #14 (`github-issues`): its agents as people see them; its turns run with the built-in agent. */
    team?: Array<{ id: string; name: string }>;
    /** The runtime of its hooks, which run as tools do: a container each, the network declared, the config of the tenant. */
    runtime: ToolRuntime;
    /** 2.10: `prepare` gives the container of the agent a repository and variables, just before its run. */
    hooks: { verify?: string[]; select: string[]; apply?: string[]; prepare?: string[] };
    network: string[];
    config: ConfigField[];
    timeoutSeconds: number;
    triggers: WorkflowTrigger[];
    routing: WorkflowRoute[];
    /** The fields of the output of an agent that say the next agent and the state of the object. */
    handoff?: { to: string; status?: string };
    rules: WorkflowRules;
    agents: string[];
    tools: string[];
};

export type Manifest = ToolManifest | AgentManifest | WorkflowManifest;

/** Runner #33: an app that uses a package, with the version it registered and when. */
export type Installation = { app: string; version: string; at: string };

export type PackageRecord = {
    kind: PackageKind;
    /** Runner #33: its identity, `<group>/<name>` (before: `<owner>/<name>`, the app that registered it). */
    name: string;
    version: string;
    digest: string;
    size: number;
    registeredAt: string;
    /** Runner #33: the apps that use it; it goes when none is left. */
    installedBy: Installation[];
    /** Runner #33: the tenant whose copy it is; none: common. */
    tenant?: string;
    /** Runner #14: built in the runner. */
    builtIn?: true;
};

/** As the index keeps it: the manifest checked and completed (defaults filled in), as runs read it. */
export type StoredPackage = PackageRecord & { manifest: Manifest };

export type PackageView = StoredPackage & { status: 'ready' | 'broken'; problem?: string };

export class PackageError extends Error {
    readonly status: number;
    readonly problems?: string[];

    constructor(message: string, status: number, problems?: string[]) {
        super(message);
        this.status = status;
        this.problems = problems;
    }
}

const SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const CONFIG_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const COMMAND_NAME = /^[a-z][a-z0-9_-]{0,62}$/;
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

const str = (value: unknown, min: number, max: number) => typeof value === 'string' && value.trim().length >= min && value.length <= max;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** The canonical digest of the files of a package: the same whatever archive carried them. */
export function digestOf(files: TarFile[]): string {
    const lines = files
        .map((file) => `${file.path}\0${createHash('sha256').update(file.data).digest('hex')}\n`)
        .sort();
    return `sha256:${createHash('sha256').update(lines.join('')).digest('hex')}`;
}

/** What runs in a container (a tool, the hooks of a workflow): its network, its configuration, its time. */
function containerOf(given: Record<string, unknown>, problems: string[]): { config: ConfigField[]; timeout: number } {
    if (given.network !== undefined && (!Array.isArray(given.network) || given.network.length > 50 || !given.network.every((item) => str(item, 1, 253)))) problems.push('network must be a list of hosts');
    const config: ConfigField[] = [];
    if (given.config !== undefined) {
        if (!Array.isArray(given.config) || given.config.length > 30) problems.push('config must be a list of 30 fields at most');
        else for (const field of given.config) {
            if (!object(field) || typeof field.name !== 'string' || !CONFIG_NAME.test(field.name)) problems.push('a field of config needs a name (letters, digits, _)');
            else if (config.some((item) => item.name === field.name)) problems.push(`config has ${field.name} twice`);
            else config.push({ name: field.name, ...(str(field.label, 1, 120) ? { label: String(field.label) } : {}), secret: field.secret === true, required: field.required !== false });
        }
    }
    const timeout = given.timeoutSeconds ?? 60;
    if (!Number.isInteger(timeout) || (timeout as number) < 1 || (timeout as number) > 300) problems.push('timeoutSeconds must be from 1 to 300');
    return { config, timeout: timeout as number };
}

/**
 * Runner #36: what a tool says of how it works with the tenant: its approval by a person (a tool that writes), the
 * connections it needs (GitHub with the permissions of its token), the configuration of the project, its card.
 */
function toolExtrasOf(given: Record<string, unknown>, problems: string[]): Pick<ToolManifest, 'approval' | 'connections' | 'github' | 'project' | 'display'> {
    const extras: Pick<ToolManifest, 'approval' | 'connections' | 'github' | 'project' | 'display'> = {};
    if (given.approval !== undefined) {
        if (given.approval !== 'person') problems.push('approval must be "person"');
        else if (given.effect !== 'write') problems.push('approval is for a tool that writes (effect "write")');
        else extras.approval = 'person';
    }
    if (given.connections !== undefined) {
        const list = given.connections;
        if (!Array.isArray(list) || !list.length || !list.every((item) => (TOOL_CONNECTIONS as readonly unknown[]).includes(item)) || new Set(list).size !== list.length) {
            problems.push(`connections must be a list of ${TOOL_CONNECTIONS.join(', ')}`);
        } else {
            extras.connections = list as ToolConnection[];
            if (!Array.isArray(given.network) || !given.network.length) problems.push('a tool with connections needs network (the hosts it reaches)');
        }
    }
    const github = given.github;
    if (github !== undefined) {
        const entries = object(github) ? Object.entries(github) : [];
        if (!entries.length || entries.length > 30 || !entries.every(([name, level]) => GITHUB_PERMISSION.test(name) && (level === 'read' || level === 'write'))) problems.push('github must name its permissions, each "read" or "write"');
        else extras.github = Object.fromEntries(entries) as Record<string, 'read' | 'write'>;
    }
    if (extras.connections?.includes('github') && github === undefined) problems.push('a tool with the connection github needs github (the permissions of its token)');
    if (github !== undefined && !extras.connections?.includes('github')) problems.push('github is for a tool with the connection github');
    if (given.project !== undefined) {
        if (given.project !== true) problems.push('project must be true');
        else extras.project = true;
    }
    if (given.display !== undefined) {
        if (given.display !== 'card') problems.push('display must be "card"');
        else extras.display = 'card';
    }
    return extras;
}

const words =(value: unknown) => Array.isArray(value) && value.length > 0 && value.length <= 20 && value.every((part) => str(part, 1, 500));
const TRIGGER_ID = /^[a-z][a-z0-9_-]{0,39}$/;
const packageRef = (value: unknown) => typeof value === 'string' && (PACKAGE_NAME.test(value) || FULL_NAME.test(value));
const whole = (value: unknown, min: number, max: number, fallback: number, where: string, problems: string[]) => {
    const given = value ?? fallback;
    if (!Number.isInteger(given) || (given as number) < min || (given as number) > max) problems.push(`${where} must be from ${min} to ${max}`);
    return given as number;
};

/** Runner #14: the id of a tenant, as the registry has it. */
const TENANT = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** 2.9: the manifest of a workflow, checked (its label already). */
function workflowOf(name: string, given: Record<string, unknown>, problems: string[]): { manifest: Manifest } | { problems: string[] } {
    if (given.tenant !== undefined && (typeof given.tenant !== 'string' || !TENANT.test(given.tenant))) problems.push('tenant must be the id of a tenant');
    const tenant = typeof given.tenant === 'string' ? given.tenant : undefined;
    // Runner #14: a workflow of a type of the runner carries no code; the runner fills it in.
    if (given.type !== undefined) {
        if (given.type !== GITHUB_ISSUES) {
            problems.push(`type must be ${GITHUB_ISSUES}`);
            return { problems };
        }
        const manifest = githubIssuesManifest({ name, version: String(given.version), label: String(given.label), description: String(given.description), ...(tenant ? { tenant } : {}) }, given, problems);
        return manifest && !problems.length ? { manifest } : { problems };
    }
    if (!(TOOL_RUNTIMES as readonly unknown[]).includes(given.runtime)) problems.push(`runtime must be one of ${TOOL_RUNTIMES.join(', ')}`);
    const hooks = object(given.hooks) ? given.hooks : {};
    if (!object(given.hooks)) problems.push('hooks must be an object');
    if (!words(hooks.select)) problems.push('hooks.select must be a command (a list of 1 to 20 words)');
    for (const hook of ['verify', 'apply', 'prepare'] as const) if (hooks[hook] !== undefined && !words(hooks[hook])) problems.push(`hooks.${hook} must be a command (a list of 1 to 20 words)`);
    for (const hook of Object.keys(hooks)) if (!['verify', 'select', 'apply', 'prepare'].includes(hook)) problems.push(`hooks.${hook}: only verify, select, apply and prepare`);
    const { config, timeout } = containerOf(given, problems);
    const agents = given.agents;
    if (!Array.isArray(agents) || !agents.length || agents.length > 20 || !agents.every(packageRef)) problems.push('agents must be a list of 1 to 20 names of agents');
    const tools = given.tools ?? [];
    if (!Array.isArray(tools) || tools.length > 20 || !tools.every(packageRef)) problems.push('tools must be a list of names of tools (20 at most)');
    const named = Array.isArray(agents) ? agents.map(String) : [];
    const knows = (agent: unknown) => typeof agent === 'string' && named.some((item) => item === agent || item.endsWith(`/${agent}`) || agent.endsWith(`/${item}`));
    const triggers: WorkflowTrigger[] = [];
    if (!Array.isArray(given.triggers) || !given.triggers.length || given.triggers.length > 10) problems.push('triggers must be a list of 1 to 10 triggers');
    else for (const [index, trigger] of given.triggers.entries()) {
        const where = `triggers/${index}`;
        if (!object(trigger) || typeof trigger.id !== 'string' || !TRIGGER_ID.test(trigger.id)) {
            problems.push(`${where}.id must be a name (a-z, 0-9, _ -)`);
            continue;
        }
        if (triggers.some((item) => item.id === trigger.id)) problems.push(`${where}.id is there twice`);
        if (trigger.type === 'webhook') {
            if (!hooks.verify) problems.push(`${where}: a webhook needs hooks.verify`);
            triggers.push({ id: trigger.id, type: 'webhook' });
        } else if (trigger.type === 'schedule') {
            if (typeof trigger.cron !== 'string' || !parseCron(trigger.cron)) problems.push(`${where}.cron must be an expression of 5 fields`);
            if (trigger.timezone !== undefined && (typeof trigger.timezone !== 'string' || !isTimeZone(trigger.timezone))) problems.push(`${where}.timezone must be a time zone (Europe/Rome)`);
            triggers.push({ id: trigger.id, type: 'schedule', cron: String(trigger.cron), ...(typeof trigger.timezone === 'string' ? { timezone: trigger.timezone } : {}) });
        } else if (trigger.type === 'run') triggers.push({ id: trigger.id, type: 'run' });
        else problems.push(`${where}.type must be webhook, schedule or run`);
    }
    const routing: WorkflowRoute[] = [];
    if (given.routing !== undefined && (!Array.isArray(given.routing) || given.routing.length > 50)) problems.push('routing must be a list of 50 routes at most');
    else for (const [index, route] of ((given.routing as unknown[] | undefined) ?? []).entries()) {
        const where = `routing/${index}`;
        if (!object(route) || !str(route.state, 1, 200)) problems.push(`${where}.state is required`);
        else if (!knows(route.agent)) problems.push(`${where}.agent must be one of agents`);
        else if (route.command !== undefined && (typeof route.command !== 'string' || !COMMAND_NAME.test(route.command))) problems.push(`${where}.command must be a name`);
        else routing.push({ state: String(route.state), agent: String(route.agent), ...(typeof route.command === 'string' ? { command: route.command } : {}) });
    }
    let handoff: WorkflowManifest['handoff'];
    if (given.handoff !== undefined) {
        const value = given.handoff;
        if (!object(value) || !str(value.to, 1, 100) || (value.status !== undefined && !str(value.status, 1, 100))) problems.push('handoff must be { to, status }: fields of the output');
        else handoff = { to: String(value.to), ...(typeof value.status === 'string' ? { status: value.status } : {}) };
    }
    const rules = object(given.rules) ? given.rules : {};
    if (given.rules !== undefined && !object(given.rules)) problems.push('rules must be an object');
    const holdWrites = rules.holdWrites ?? false;
    if (typeof holdWrites !== 'boolean' && (!Array.isArray(holdWrites) || !holdWrites.every(packageRef))) problems.push('rules.holdWrites must be true, false or a list of tools');
    if (rules.onError !== undefined && !str(rules.onError, 1, 200)) problems.push('rules.onError must be a state');
    const chain = rules.chain === true;
    if (chain && !handoff) problems.push('rules.chain needs handoff');
    const checkedRules: WorkflowRules = {
        claimMinutes: whole(rules.claimMinutes, 1, 1440, 60, 'rules.claimMinutes', problems),
        maxObjects: whole(rules.maxObjects, 1, 100, 20, 'rules.maxObjects', problems),
        ...(typeof rules.onError === 'string' ? { onError: rules.onError } : {}),
        chain,
        maxSteps: whole(rules.maxSteps, 1, 50, 10, 'rules.maxSteps', problems),
        holdWrites: Array.isArray(holdWrites) ? holdWrites.map(String) : holdWrites === true,
        approveApply: rules.approveApply === true,
        ...(rules.maxPerGroup !== undefined ? { maxPerGroup: whole(rules.maxPerGroup, 1, 100, 1, 'rules.maxPerGroup', problems) } : {}),
        failuresToError: whole(rules.failuresToError, 1, 20, 1, 'rules.failuresToError', problems),
        ...(rules.runMinutes !== undefined ? { runMinutes: whole(rules.runMinutes, 1, 1440, 60, 'rules.runMinutes', problems) } : {}),
    };
    // A claim shorter than its run would let a second run take the object while the first works.
    if (checkedRules.runMinutes !== undefined && checkedRules.runMinutes > checkedRules.claimMinutes) problems.push('rules.runMinutes must not be over rules.claimMinutes');
    if (problems.length) return { problems };
    const commandOf = (value: unknown) => (value as string[]).map(String);
    return {
        manifest: {
            kind: 'workflow', name, version: String(given.version), label: String(given.label), description: String(given.description),
            ...(tenant ? { tenant } : {}),
            runtime: given.runtime as ToolRuntime,
            hooks: { select: commandOf(hooks.select), ...(hooks.verify ? { verify: commandOf(hooks.verify) } : {}), ...(hooks.apply ? { apply: commandOf(hooks.apply) } : {}), ...(hooks.prepare ? { prepare: commandOf(hooks.prepare) } : {}) },
            network: ((given.network as string[] | undefined) ?? []).map(String), config, timeoutSeconds: timeout,
            triggers, routing, ...(handoff ? { handoff } : {}), rules: checkedRules,
            agents: named, tools: (tools as string[]).map(String),
        },
    };
}

/** The manifest of a package, checked against its files: the manifest, or what is wrong with it. */
export function manifestOf(kind: PackageKind, name: string, files: TarFile[]): { manifest: Manifest } | { problems: string[] } {
    const problems: string[] = [];
    const file = files.find((item) => item.path === MANIFEST);
    if (!file) return { problems: [`${MANIFEST} is missing`] };
    let given: Record<string, unknown>;
    try {
        const parsed = JSON.parse(file.data.toString('utf8')) as unknown;
        if (!object(parsed)) return { problems: [`${MANIFEST} is not an object`] };
        given = parsed;
    } catch {
        return { problems: [`${MANIFEST} is not JSON`] };
    }
    if (given.kind !== kind) problems.push(`kind must be "${kind}"`);
    if (given.name !== name) problems.push(`name must be "${name}", as in the address`);
    if (typeof given.version !== 'string' || !SEMVER.test(given.version)) problems.push('version must be a version (1.2.3)');
    if (!str(given.description, 1, 1000)) problems.push('description is required (1000 characters at most)');
    const schema = (value: unknown, where: string) => {
        if (!isObjectSchema(value)) problems.push(`${where} must be a JSON Schema of an object`);
    };
    if (kind === 'tool') {
        if (!(TOOL_RUNTIMES as readonly unknown[]).includes(given.runtime)) problems.push(`runtime must be one of ${TOOL_RUNTIMES.join(', ')}`);
        if (!Array.isArray(given.command) || !given.command.length || given.command.length > 20 || !given.command.every((part) => str(part, 1, 500))) problems.push('command must be a list of 1 to 20 words');
        schema(given.inputSchema, 'inputSchema');
        schema(given.outputSchema, 'outputSchema');
        if (given.effect !== 'read' && given.effect !== 'write') problems.push('effect must be "read" or "write"');
        const { config, timeout } = containerOf(given, problems);
        const extras = toolExtrasOf(given, problems);
        if (problems.length) return { problems };
        return {
            manifest: {
                kind: 'tool', name, version: String(given.version), description: String(given.description),
                runtime: given.runtime as ToolRuntime, command: (given.command as string[]).map(String),
                inputSchema: given.inputSchema as Schema, outputSchema: given.outputSchema as Schema,
                effect: given.effect as 'read' | 'write', network: ((given.network as string[] | undefined) ?? []).map(String),
                config, timeoutSeconds: timeout, ...extras,
            },
        };
    }
    if (!str(given.label, 1, 120)) problems.push('label is required (120 characters at most)');
    if (kind === 'workflow') return workflowOf(name, given, problems);
    if (given.execution !== 'model' && given.execution !== 'harness') problems.push('execution must be "model" or "harness"');
    const defaults = given.defaults ?? {};
    if (!object(defaults)) problems.push('defaults must be an object');
    else {
        if (defaults.provider !== undefined && !str(defaults.provider, 1, 40)) problems.push('defaults.provider must be a provider');
        if (defaults.model !== undefined && !str(defaults.model, 1, 120)) problems.push('defaults.model must be a model');
        if (defaults.effort !== undefined && !EFFORTS.includes(String(defaults.effort))) problems.push(`defaults.effort must be one of ${EFFORTS.join(', ')}`);
        if (defaults.threshold !== undefined && (typeof defaults.threshold !== 'number' || defaults.threshold < 0 || defaults.threshold > 1)) problems.push('defaults.threshold must be from 0 to 1');
    }
    const commands: AgentCommand[] = [];
    if (!Array.isArray(given.commands) || !given.commands.length || given.commands.length > 20) problems.push('commands must be a list of 1 to 20 commands');
    else for (const [index, command] of given.commands.entries()) {
        const where = `commands/${index}`;
        if (!object(command)) {
            problems.push(`${where} must be an object`);
            continue;
        }
        if (typeof command.name !== 'string' || !COMMAND_NAME.test(command.name)) problems.push(`${where}.name must be a name (a-z, 0-9, _ -)`);
        else if (commands.some((item) => item.name === command.name)) problems.push(`${where}.name is there twice`);
        if (!str(command.summary, 1, 300)) problems.push(`${where}.summary is required`);
        if (typeof command.instruction !== 'string' || !files.some((item) => item.path === String(command.instruction).replace(/^\.\/+/, ''))) problems.push(`${where}.instruction must name a file of the package`);
        schema(command.inputSchema, `${where}.inputSchema`);
        schema(command.outputSchema, `${where}.outputSchema`);
        commands.push({ name: String(command.name), summary: String(command.summary), instruction: String(command.instruction).replace(/^\.\/+/, ''), inputSchema: command.inputSchema as Schema, outputSchema: command.outputSchema as Schema });
    }
    const tools = given.tools ?? [];
    if (!Array.isArray(tools) || !tools.every((tool) => typeof tool === 'string' && (PACKAGE_NAME.test(tool) || FULL_NAME.test(tool)))) problems.push('tools must be a list of names of tools');
    else if (tools.length && given.execution === 'model') problems.push('an agent "model" uses no tools: execution "harness" for an agent with tools');
    else if (tools.length > 20) problems.push('tools: 20 at most');
    if (given.chat !== undefined && typeof given.chat !== 'boolean') problems.push('chat must be true or false');
    if (problems.length) return { problems };
    const preset = defaults as Record<string, unknown>;
    return {
        manifest: {
            kind: 'agent', name, version: String(given.version), label: String(given.label), description: String(given.description), execution: given.execution as 'model' | 'harness',
            defaults: {
                ...(typeof preset.provider === 'string' ? { provider: preset.provider } : {}),
                ...(typeof preset.model === 'string' ? { model: preset.model } : {}),
                ...(typeof preset.effort === 'string' ? { effort: preset.effort } : {}),
                ...(typeof preset.threshold === 'number' ? { threshold: preset.threshold } : {}),
            },
            commands,
            tools: (tools as string[]).map(String),
            ...(given.chat === false ? { chat: false as const } : {}),
        },
    };
}

/** A package as a run takes it: its manifest and its files, read once when the run starts. */
export type PackageSnapshot = { record: StoredPackage; manifest: Manifest; files: TarFile[] };

const folderOf = (kind: PackageKind) => (kind === 'agent' ? 'agents' : kind === 'workflow' ? 'workflows' : 'tools');

function readFolder(root: string, base = ''): TarFile[] {
    const files: TarFile[] = [];
    for (const entry of readdirSync(join(root, base), { withFileTypes: true })) {
        const path = base ? `${base}/${entry.name}` : entry.name;
        if (entry.isDirectory()) files.push(...readFolder(root, path));
        else if (entry.isFile()) files.push({ path, data: readFileSync(join(root, path)) });
    }
    return files;
}

/** Runner #33: the order of two versions (SemVer, the pre-release before its release): < 0, 0, > 0. */
export function compareVersions(left: string, right: string): number {
    const parse = (version: string) => {
        const [core = '', pre] = version.split('+')[0]!.split(/-(.*)/s);
        return { parts: core.split('.').map((part) => Number(part) || 0), pre };
    };
    const a = parse(left);
    const b = parse(right);
    for (let index = 0; index < 3; index++) {
        const difference = (a.parts[index] ?? 0) - (b.parts[index] ?? 0);
        if (difference) return difference;
    }
    if (a.pre === b.pre) return 0;
    if (a.pre === undefined) return 1;
    if (b.pre === undefined) return -1;
    return a.pre < b.pre ? -1 : 1;
}

/** Runner #33: the group of an identity `<group>/<name>`, the one a name without `/` in its manifest belongs to. */
export const groupOf = (fullName: string): string => fullName.split('/')[0] ?? '';

/** Runner #33: the app a package is shown as of to `app`: itself when it installed it, else the first that did. */
export function ownerFor(record: StoredPackage, app?: string): string {
    if (record.builtIn) return BUILT_IN_OWNER;
    if (app && record.installedBy.some((item) => item.app === app)) return app;
    return record.installedBy[0]?.app ?? groupOf(record.name);
}

/** The packages of one scope: the common ones, or those of a tenant (runner #33). */
type Scope = { root: string; records: StoredPackage[] };

/** What registering gave: created, replaced, or the same files as before. */
export type Registered = { result: 'created' | 'replaced' | 'unchanged'; record: StoredPackage; previous?: string };

/** What taking an app off a package gave: its files deleted (no other app uses it), or kept for the others. */
export type Removed = { kind: PackageKind; name: string; tenant?: string; deleted: boolean };

/**
 * The packages of the runner. Runner #33: a package has an identity of its own, `<group>/<name>`, not the app that
 * registered it; the apps that use it (`installedBy`) are kept with it. The copy of a tenant has the same identity and,
 * for that tenant, takes the place of the common one.
 */
export class PackageStore {
    private readonly dataDir: string;
    private readonly now: () => number;
    private readonly common: Scope;
    private readonly tenants = new Map<string, Scope>();
    /** Runner #14: the packages built in the runner (its agent of the workflows `github-issues`): in no catalog. */
    private readonly builtIns: Array<{ record: StoredPackage; files: TarFile[] }>;

    constructor(dataDir: string, now: () => number = () => Date.now(), builtIns: Array<{ record: StoredPackage; files: TarFile[] }> = []) {
        this.dataDir = dataDir;
        this.now = now;
        this.builtIns = builtIns;
        this.common = this.open(join(dataDir, 'packages'));
    }

    private open(root: string): Scope {
        mkdirSync(root, { recursive: true, mode: 0o700 });
        // What a stop in the middle of a registration left: never visible, thrown away.
        for (const leftover of ['.tmp', '.old']) rmSync(join(root, leftover), { recursive: true, force: true });
        let records: Array<StoredPackage & { owner?: string }> = [];
        try {
            const index = join(root, 'index.json');
            records = existsSync(index) ? (JSON.parse(readFileSync(index, 'utf8')) as { packages: Array<StoredPackage & { owner?: string }> }).packages ?? [] : [];
        } catch {
            records = [];
        }
        // Runner #33: an index of before has the app as `owner`: it becomes the one app that installed the package.
        return {
            root,
            records: records.map(({ owner, ...record }) => ({
                ...record,
                installedBy: Array.isArray(record.installedBy) ? record.installedBy : owner ? [{ app: owner, version: record.version, at: record.registeredAt }] : [],
            })),
        };
    }

    /** The scope of a tenant, read once; `create` makes its folder (a tenant with no package of its own has none). */
    private scope(tenant?: string, create = false): Scope | undefined {
        if (!tenant) return this.common;
        const known = this.tenants.get(tenant);
        if (known) return known;
        const root = join(this.dataDir, 'tenants', tenant, 'packages');
        if (!create && !existsSync(root)) return undefined;
        const scope = this.open(root);
        this.tenants.set(tenant, scope);
        return scope;
    }

    /** The tenants that have packages of their own. */
    private tenantIds(): string[] {
        const dir = join(this.dataDir, 'tenants');
        if (!existsSync(dir)) return [];
        return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory() && existsSync(join(dir, entry.name, 'packages'))).map((entry) => entry.name).sort();
    }

    private dir(scope: Scope, kind: PackageKind, fullName: string) {
        const [group, name] = fullName.split('/');
        return join(scope.root, folderOf(kind), group!, name!);
    }

    private save(scope: Scope) {
        writeJson(join(scope.root, 'index.json'), { packages: scope.records });
    }

    private find(scope: Scope | undefined, kind: PackageKind, fullName: string) {
        return scope?.records.find((item) => item.kind === kind && item.name === fullName);
    }

    /** The package of an identity: the tenant's copy first, then the common one (runner #33), then a built-in one. */
    record(kind: PackageKind, fullName: string, tenant?: string): StoredPackage | undefined {
        return (tenant ? this.find(this.scope(tenant), kind, fullName) : undefined) ?? this.find(this.common, kind, fullName) ?? this.builtIn(kind, fullName)?.record;
    }

    private builtIn(kind: PackageKind, fullName: string) {
        return this.builtIns.find((item) => item.record.kind === kind && item.record.name === fullName);
    }

    /** Runner #14: whether a package is built in the runner (the same for every tenant, switched on for all). */
    isBuiltIn(kind: PackageKind, fullName: string): boolean {
        return !!this.builtIn(kind, fullName);
    }

    /**
     * Registers or replaces the package `fullName` (`<group>/<name>`) for `app`, common or of `tenant`. Runner #33: any
     * app may, and is added to `installedBy`; a version older than the one another app installed is refused. A name
     * without a group is `<app>/<name>`, as before.
     */
    register(app: string, kind: PackageKind, given: string, archive: Buffer, declared?: string, tenant?: string): Registered {
        const fullName = PackageStore.toolName(app, given);
        const [group, name] = fullName.split('/');
        if (!name || !PACKAGE_NAME.test(name)) throw new PackageError('invalid name', 400);
        if (!FULL_NAME.test(fullName)) throw new PackageError('invalid group', 400);
        // Runner #14: what is built in the runner is the runner's.
        if (group === BUILT_IN_OWNER || app === BUILT_IN_OWNER || this.isBuiltIn(kind, fullName)) throw new PackageError('invalid owner', 400);
        if (archive.length > PACKAGE_MAX_BYTES) throw new PackageError('too large', 413);
        let files: TarFile[];
        try {
            files = readTar(gunzipSync(archive, { maxOutputLength: PACKAGE_MAX_UNPACKED }), PACKAGE_MAX_FILES);
        } catch (error) {
            if (error instanceof TarError) throw new PackageError('invalid archive', 422, [error.message]);
            throw new PackageError('invalid archive', 422, ['not a tar in gzip, or larger than 100 MB unpacked']);
        }
        const digest = digestOf(files);
        if (declared && declared.replace(/^sha256:/, '') !== digest.replace(/^sha256:/, '')) throw new PackageError('digest mismatch', 422, [`the digest of the files is ${digest}`]);
        const checked = manifestOf(kind, name, files);
        if ('problems' in checked) throw new PackageError('invalid manifest', 422, checked.problems);
        // The copy of a tenant says so in its manifest, as a workflow of one tenant did before (CR-078 of Agentico).
        const manifest = (tenant ? { ...checked.manifest, tenant } : checked.manifest) as Manifest;
        const scope = this.scope(tenant, true)!;
        const existing = this.find(scope, kind, fullName);
        const at = new Date(this.now()).toISOString();
        const others = existing?.installedBy.filter((item) => item.app !== app) ?? [];
        const installedBy = [...others, { app, version: manifest.version, at }];
        if (existing && existing.digest === digest) {
            const updated = { ...existing, installedBy };
            scope.records = scope.records.map((item) => (item === existing ? updated : item));
            this.save(scope);
            return { result: 'unchanged', record: updated };
        }
        if (existing && others.length && compareVersions(manifest.version, existing.version) < 0) {
            throw new PackageError('newer-installed', 409, [`${existing.version} is installed by ${others.map((item) => item.app).join(', ')}`]);
        }
        // Written aside, then put in place with one rename: a half package is never seen.
        const temporary = join(scope.root, '.tmp', randomBytes(8).toString('hex'));
        for (const file of files) {
            const target = join(temporary, ...file.path.split('/'));
            mkdirSync(dirname(target), { recursive: true });
            writeFileSync(target, file.data);
        }
        const target = this.dir(scope, kind, fullName);
        mkdirSync(dirname(target), { recursive: true });
        if (existsSync(target)) {
            const old = join(scope.root, '.old', randomBytes(8).toString('hex'));
            mkdirSync(dirname(old), { recursive: true });
            renameSync(target, old);
            renameSync(temporary, target);
            rmSync(old, { recursive: true, force: true });
        } else renameSync(temporary, target);
        const record: StoredPackage = {
            kind, name: fullName, version: manifest.version, digest,
            size: files.reduce((sum, file) => sum + file.data.length, 0), registeredAt: at, installedBy,
            ...(tenant ? { tenant } : {}),
            manifest,
        };
        scope.records = [...scope.records.filter((item) => item !== existing), record];
        this.save(scope);
        return { result: existing ? 'replaced' : 'created', record, ...(existing ? { previous: existing.version } : {}) };
    }

    private takeOff(scope: Scope, record: StoredPackage, app: string, tenant?: string): Removed {
        const installedBy = record.installedBy.filter((item) => item.app !== app);
        const deleted = !installedBy.length;
        if (deleted) {
            rmSync(this.dir(scope, record.kind, record.name), { recursive: true, force: true });
            scope.records = scope.records.filter((item) => item !== record);
        } else scope.records = scope.records.map((item) => (item === record ? { ...record, installedBy } : item));
        return { kind: record.kind, name: record.name, ...(tenant ? { tenant } : {}), deleted };
    }

    /**
     * Takes `app` off a package (runner #33): its files go only when no other app uses it. `none`: there is no such
     * package; `not-installed`: `app` does not use it.
     */
    remove(app: string, kind: PackageKind, given: string, tenant?: string): Removed | 'none' | 'not-installed' {
        const fullName = PackageStore.toolName(app, given);
        const scope = this.scope(tenant);
        const existing = this.find(scope, kind, fullName);
        if (!scope || !existing) return 'none';
        if (!existing.installedBy.some((item) => item.app === app)) return 'not-installed';
        const removed = this.takeOff(scope, existing, app, tenant);
        this.save(scope);
        return removed;
    }

    /** Takes `app` off every package it uses, common and of every tenant (an app that disconnects the runner). */
    removeAll(app: string): Removed[] {
        const removed: Removed[] = [];
        for (const tenant of [undefined, ...this.tenantIds()]) {
            const scope = this.scope(tenant)!;
            const mine = scope.records.filter((item) => item.installedBy.some((entry) => entry.app === app));
            for (const record of mine) removed.push(this.takeOff(scope, record, app, tenant));
            if (mine.length) this.save(scope);
        }
        return removed;
    }

    /** The tool an agent names: `<name>` of its own group, or `<group>/<name>`. */
    static toolName(group: string, tool: string): string {
        return tool.includes('/') ? tool : `${group}/${tool}`;
    }

    private viewOf(scope: Scope, record: StoredPackage, tenant?: string): PackageView {
        const { manifest } = record;
        const group = groupOf(record.name);
        const has = (kind: PackageKind, name: string) => !!this.record(kind, name, tenant);
        if (!existsSync(join(this.dir(scope, record.kind, record.name), MANIFEST))) return { ...record, status: 'broken' as const, problem: 'files missing' };
        const missing = manifest.kind === 'agent' ? manifest.tools.map((tool) => PackageStore.toolName(group, tool)).filter((tool) => !has('tool', tool)) : [];
        if (manifest.kind === 'workflow') {
            const agents = manifest.agents.map((agent) => PackageStore.toolName(group, agent)).filter((agent) => !has('agent', agent));
            const tools = manifest.tools.map((tool) => PackageStore.toolName(group, tool)).filter((tool) => !has('tool', tool));
            const problem = [agents.length ? `agents missing: ${agents.join(', ')}` : '', tools.length ? `tools missing: ${tools.join(', ')}` : ''].filter(Boolean).join('; ');
            return { ...record, ...(problem ? { status: 'broken' as const, problem } : { status: 'ready' as const }) };
        }
        return { ...record, ...(missing.length ? { status: 'broken' as const, problem: `tools missing: ${missing.join(', ')}` } : { status: 'ready' as const }) };
    }

    /**
     * The catalog, with each manifest and whether it can run. Without a tenant: the common packages. With one
     * (runner #33): its own, then the common ones it has no copy of.
     */
    list(tenant?: string): PackageView[] {
        const own = tenant ? this.scope(tenant) : undefined;
        const mine = own ? own.records.map((record) => this.viewOf(own, record, tenant)) : [];
        const common = this.common.records.filter((record) => !mine.some((item) => item.kind === record.kind && item.name === record.name)).map((record) => this.viewOf(this.common, record, tenant));
        return [...mine, ...common];
    }

    /** Runner #33: every package, the common ones and those of every tenant (for the platform). */
    listAll(): PackageView[] {
        return [
            ...this.common.records.map((record) => this.viewOf(this.common, record)),
            ...this.tenantIds().flatMap((tenant) => {
                const scope = this.scope(tenant)!;
                return scope.records.map((record) => this.viewOf(scope, record, tenant));
            }),
        ];
    }

    view(kind: PackageKind, fullName: string, tenant?: string): PackageView | undefined {
        const built = this.builtIn(kind, fullName);
        if (built) return { ...built.record, status: 'ready' };
        const own = tenant ? this.scope(tenant) : undefined;
        const record = this.find(own, kind, fullName);
        if (own && record) return this.viewOf(own, record, tenant);
        const common = this.find(this.common, kind, fullName);
        return common ? this.viewOf(this.common, common, tenant) : undefined;
    }

    /** A package as a run takes it, read now: replacing it later does not change this run. */
    snapshot(kind: PackageKind, fullName: string, tenant?: string): PackageSnapshot | undefined {
        const built = this.builtIn(kind, fullName);
        if (built) return { record: built.record, manifest: built.record.manifest, files: built.files };
        const own = tenant ? this.scope(tenant) : undefined;
        const found = this.find(own, kind, fullName);
        const scope = own && found ? own : this.common;
        const record = found ?? this.find(this.common, kind, fullName);
        if (!record) return undefined;
        try {
            return { record, manifest: record.manifest, files: readFolder(this.dir(scope, kind, fullName)) };
        } catch {
            return undefined;
        }
    }
}

export type ActivePackages = { agents: string[]; tools: string[]; workflows: string[] };

/** What a tenant has switched on, and the configuration of its tools. */
export class TenantPackages {
    private readonly dataDir: string;

    constructor(dataDir: string) {
        this.dataDir = dataDir;
    }

    private file(tenant: string) {
        return join(this.dataDir, 'tenants', tenant, 'packages.json');
    }

    private configFile(tenant: string, fullName: string) {
        const [owner, name] = fullName.split('/');
        return join(this.dataDir, 'tenants', tenant, 'config', owner, `${name}.json`);
    }

    active(tenant: string): ActivePackages {
        try {
            const file = this.file(tenant);
            const read = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as Partial<ActivePackages> : {};
            return { agents: read.agents ?? [], tools: read.tools ?? [], workflows: read.workflows ?? [] };
        } catch {
            return { agents: [], tools: [], workflows: [] };
        }
    }

    /** Replaces the list (Agentico keeps the true one, per organization); names only checked by their form. */
    setActive(tenant: string, given: unknown): ActivePackages {
        const value = object(given) ? given : {};
        const list = (items: unknown) => {
            if (items === undefined) return [];
            if (!Array.isArray(items) || items.length > 2000 || !items.every((item) => typeof item === 'string' && FULL_NAME.test(item))) throw new PackageError('invalid', 400);
            return [...new Set(items as string[])].sort();
        };
        const active = { agents: list(value.agents), tools: list(value.tools), workflows: list(value.workflows) };
        mkdirSync(dirname(this.file(tenant)), { recursive: true });
        writeJson(this.file(tenant), active);
        return active;
    }

    isActive(tenant: string, kind: PackageKind, fullName: string): boolean {
        const active = this.active(tenant);
        return (kind === 'agent' ? active.agents : kind === 'workflow' ? active.workflows : active.tools).includes(fullName);
    }

    /** The values of a tool (2.9: or of a workflow) for the tenant: for its run only, never in an answer. */
    config(tenant: string, fullName: string): Record<string, string> {
        try {
            const file = this.configFile(tenant, fullName);
            return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as Record<string, string> : {};
        } catch {
            return {};
        }
    }

    /** Sets the values given (a string), takes away those given as null; the others stay. */
    setConfig(tenant: string, fullName: string, fields: ConfigField[], given: unknown): Record<string, string> {
        if (!object(given)) throw new PackageError('invalid', 400);
        const values = { ...this.config(tenant, fullName) };
        for (const [name, value] of Object.entries(given)) {
            if (!fields.some((field) => field.name === name)) throw new PackageError(`unknown field: ${name}`, 400);
            if (value === null) delete values[name];
            else if (typeof value === 'string' && value.length <= 10_000) values[name] = value;
            else throw new PackageError('invalid', 400);
        }
        const file = this.configFile(tenant, fullName);
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        writeJson(file, values);
        return values;
    }

    /** What is given and what is still missing of the configuration of a tool: names only. */
    configView(tenant: string, fullName: string, fields: ConfigField[]) {
        const values = this.config(tenant, fullName);
        return {
            fields: fields.map((field) => ({ ...field, given: field.name in values })),
            missing: fields.filter((field) => field.required && !(field.name in values)).map((field) => field.name),
        };
    }
}
