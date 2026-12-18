// The packages of the runner (2.7, runner #4, phase R1 of the runner by packages): what it can do, received from the
// apps that own it. The runner is born empty; an app registers its sub agents and tools here, one version each, and
// every tenant switches on those it wants. Agents and tools know nothing of an app's data: they get it in their input
// and give back an output the app applies.
//
//   DATA_DIR/packages/index.json                      kind, name, owner, version, digest of each package
//   DATA_DIR/packages/<agents|tools>/<owner>/<name>/  its files: agentico.json (the manifest) and the rest
//   DATA_DIR/tenants/<t>/packages.json                the packages active for the tenant (a copy of what Agentico keeps)
//   DATA_DIR/tenants/<t>/config/<owner>/<name>.json   the configuration of a tool for the tenant (0600)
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
/** The name of a package, unique for its owner. */
export const PACKAGE_NAME = /^[a-z][a-z0-9_-]{0,62}$/;
/** The full name: `<owner>/<name>` (the owner is the app of the platform key that registered it). */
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
};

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

export type PackageRecord = {
    kind: PackageKind;
    /** `<owner>/<name>`. */
    name: string;
    owner: string;
    version: string;
    digest: string;
    size: number;
    registeredAt: string;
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

const words = (value: unknown) => Array.isArray(value) && value.length > 0 && value.length <= 20 && value.every((part) => str(part, 1, 500));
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
        if (problems.length) return { problems };
        return {
            manifest: {
                kind: 'tool', name, version: String(given.version), description: String(given.description),
                runtime: given.runtime as ToolRuntime, command: (given.command as string[]).map(String),
                inputSchema: given.inputSchema as Schema, outputSchema: given.outputSchema as Schema,
                effect: given.effect as 'read' | 'write', network: ((given.network as string[] | undefined) ?? []).map(String),
                config, timeoutSeconds: timeout,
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

/** The packages of the runner, every owner. */
export class PackageStore {
    private readonly root: string;
    private readonly now: () => number;
    private records: StoredPackage[];
    /** Runner #14: the packages built in the runner (its agent of the workflows `github-issues`): in no catalog. */
    private readonly builtIns: Array<{ record: StoredPackage; files: TarFile[] }>;

    constructor(dataDir: string, now: () => number = () => Date.now(), builtIns: Array<{ record: StoredPackage; files: TarFile[] }> = []) {
        this.root = join(dataDir, 'packages');
        this.now = now;
        this.builtIns = builtIns;
        mkdirSync(this.root, { recursive: true, mode: 0o700 });
        // What a stop in the middle of a registration left: never visible, thrown away.
        for (const leftover of ['.tmp', '.old']) rmSync(join(this.root, leftover), { recursive: true, force: true });
        try {
            const index = join(this.root, 'index.json');
            this.records = existsSync(index) ? (JSON.parse(readFileSync(index, 'utf8')) as { packages: StoredPackage[] }).packages ?? [] : [];
        } catch {
            this.records = [];
        }
    }

    private dir(kind: PackageKind, fullName: string) {
        const [owner, name] = fullName.split('/');
        return join(this.root, folderOf(kind), owner, name);
    }

    private save() {
        writeJson(join(this.root, 'index.json'), { packages: this.records });
    }

    record(kind: PackageKind, fullName: string): StoredPackage | undefined {
        return this.records.find((item) => item.kind === kind && item.name === fullName) ?? this.builtIn(kind, fullName)?.record;
    }

    private builtIn(kind: PackageKind, fullName: string) {
        return this.builtIns.find((item) => item.record.kind === kind && item.record.name === fullName);
    }

    /** Runner #14: whether a package is built in the runner (the same for every tenant, switched on for all). */
    isBuiltIn(kind: PackageKind, fullName: string): boolean {
        return !!this.builtIn(kind, fullName);
    }

    /** Registers or replaces a package of `owner`: created, replaced, or the same as before (nothing written). */
    register(owner: string, kind: PackageKind, name: string, archive: Buffer, declared?: string): { result: 'created' | 'replaced' | 'unchanged'; record: StoredPackage } {
        if (!PACKAGE_NAME.test(name)) throw new PackageError('invalid name', 400);
        // Runner #14: what is built in the runner is the runner's.
        if (owner === BUILT_IN_OWNER) throw new PackageError('invalid owner', 400);
        const fullName = `${owner}/${name}`;
        if (!FULL_NAME.test(fullName)) throw new PackageError('invalid owner', 400);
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
        const existing = this.record(kind, fullName);
        if (existing && existing.digest === digest) return { result: 'unchanged', record: existing };
        // Written aside, then put in place with one rename: a half package is never seen.
        const temporary = join(this.root, '.tmp', randomBytes(8).toString('hex'));
        for (const file of files) {
            const target = join(temporary, ...file.path.split('/'));
            mkdirSync(dirname(target), { recursive: true });
            writeFileSync(target, file.data);
        }
        const target = this.dir(kind, fullName);
        mkdirSync(dirname(target), { recursive: true });
        if (existsSync(target)) {
            const old = join(this.root, '.old', randomBytes(8).toString('hex'));
            mkdirSync(dirname(old), { recursive: true });
            renameSync(target, old);
            renameSync(temporary, target);
            rmSync(old, { recursive: true, force: true });
        } else renameSync(temporary, target);
        const record: StoredPackage = {
            kind, name: fullName, owner, version: checked.manifest.version, digest,
            size: files.reduce((sum, file) => sum + file.data.length, 0), registeredAt: new Date(this.now()).toISOString(),
            manifest: checked.manifest,
        };
        this.records = [...this.records.filter((item) => item !== existing), record];
        this.save();
        return { result: existing ? 'replaced' : 'created', record };
    }

    /** Takes a package of `owner` away; false when there is none. */
    remove(owner: string, kind: PackageKind, name: string): boolean {
        const fullName = `${owner}/${name}`;
        const existing = this.record(kind, fullName);
        if (!existing) return false;
        rmSync(this.dir(kind, fullName), { recursive: true, force: true });
        this.records = this.records.filter((item) => item !== existing);
        this.save();
        return true;
    }

    /** Takes every package of `owner` away (an app that disconnects the runner); the ones removed. */
    removeAll(owner: string): StoredPackage[] {
        const removed = this.records.filter((item) => item.owner === owner);
        for (const record of removed) rmSync(this.dir(record.kind, record.name), { recursive: true, force: true });
        this.records = this.records.filter((item) => item.owner !== owner);
        if (removed.length) this.save();
        return removed;
    }

    /** The tool an agent names: `<name>` of its own owner, or `<owner>/<name>`. */
    static toolName(agentOwner: string, tool: string): string {
        return tool.includes('/') ? tool : `${agentOwner}/${tool}`;
    }

    /** The catalog: every package of every owner, with its manifest and whether it can run. */
    list(): PackageView[] {
        return this.records.map((record) => {
            const { manifest } = record;
            if (!existsSync(join(this.dir(record.kind, record.name), MANIFEST))) return { ...record, status: 'broken' as const, problem: 'files missing' };
            const missing = manifest.kind === 'agent' ? manifest.tools.map((tool) => PackageStore.toolName(record.owner, tool)).filter((tool) => !this.record('tool', tool)) : [];
            if (manifest.kind === 'workflow') {
                const agents = manifest.agents.map((agent) => PackageStore.toolName(record.owner, agent)).filter((agent) => !this.record('agent', agent));
                const tools = manifest.tools.map((tool) => PackageStore.toolName(record.owner, tool)).filter((tool) => !this.record('tool', tool));
                const problem = [agents.length ? `agents missing: ${agents.join(', ')}` : '', tools.length ? `tools missing: ${tools.join(', ')}` : ''].filter(Boolean).join('; ');
                return { ...record, ...(problem ? { status: 'broken' as const, problem } : { status: 'ready' as const }) };
            }
            return { ...record, ...(missing.length ? { status: 'broken' as const, problem: `tools missing: ${missing.join(', ')}` } : { status: 'ready' as const }) };
        });
    }

    view(kind: PackageKind, fullName: string): PackageView | undefined {
        const built = this.builtIn(kind, fullName);
        if (built) return { ...built.record, status: 'ready' };
        return this.list().find((item) => item.kind === kind && item.name === fullName);
    }

    /** A package as a run takes it, read now: replacing it later does not change this run. */
    snapshot(kind: PackageKind, fullName: string): PackageSnapshot | undefined {
        const built = this.builtIn(kind, fullName);
        if (built) return { record: built.record, manifest: built.record.manifest, files: built.files };
        const record = this.record(kind, fullName);
        if (!record) return undefined;
        try {
            return { record, manifest: record.manifest, files: readFolder(this.dir(kind, fullName)) };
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
