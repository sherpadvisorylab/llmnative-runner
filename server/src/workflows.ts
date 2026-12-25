// The workflows of the packages (2.9, runner #6, phase R3): work in the background that starts by itself, from an event
// of a source (a webhook), a time of the tenant (a schedule) or a run asked. The engine is deterministic and generic: no
// model decides a step.
//
//   event → verify (a webhook) → select → for each object: its route (from the source, or the routing of the manifest
//   by its state) → a claim on its key → a run of the agent (R2, in the background, `writes: "auto"`) → apply → released
//
// The next step starts from the event the writes of `apply` make in the source (a label changed on an issue), as a
// dispatcher does; `rules.chain` chains the steps for a source without events. The hooks are the only code that reads
// and writes the source: each runs as a tool does, in a container of its own.
//
//   DATA_DIR/workflows/hooks.json                       the addresses of the webhooks: id → tenant, workflow, trigger
//   DATA_DIR/workflows/notify/<app>.json                where an app hears of the runs of its workflows (0600)
//   DATA_DIR/tenants/<t>/data/<owner>/<name>/state.json  what the hooks keep (cursors), 1 MB at most
//   …/claims.json                                       the objects being worked on, by key, with their expiry
//   …/schedules.json                                    the times of the tenant (instead of the manifest's) and its zone
//   …/steps/<runId>.json                                a step under way: event, object, route (it survives a restart)
//   …/failures.json                                     2.10: the failed runs in a row of each object (rules.failuresToError)
//   …/rules.json                                        2.15: the rules of the tenant (instead of the manifest's): runMinutes,
//                                                       failuresToError, maxPerGroup
//   …/contract.json                                     #14: the repositories of a workflow `github-issues` of another contract
//   DATA_DIR/workflows/connections.json                 #14: the address of the webhook of the GitHub App of each tenant
//   DATA_DIR/tenants/<t>/data/github-issues.json        #14: the events of that address no workflow switched on took
//
// 2.10 (runner #7, phase R4): `prepare` gives the container of the agent a repository and variables (never kept: not in
// a step, an event, a log); `group` and `rules.maxPerGroup` keep the runs of a group few; `rules.failuresToError`
// lets an object fail a few times before `apply` gets `onError`; `rules.runMinutes` stops a run too long.
//
// Runner #14: the workflows of the type `github-issues` (githubIssues.ts) share one address of webhook per tenant, the
// one of its connection `github`: `verify` says the workflow of the repository of the event, and the event goes to the
// package of the tenant switched on for it. A package may be of one tenant (`tenant`): only that one sees it.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isAgent, isProject, ModelChoices, tenantDefaultModel, type ChoiceKey } from './choices.ts';
import { cronMatches, isTimeZone, parseCron, partsIn } from './cron.ts';
import { FULL_NAME, PackageStore, groupOf, type ActivePackages, type PackageSnapshot, type TenantPackages, type WorkflowManifest, type WorkflowRules, type WorkflowTrigger } from './packages.ts';
import { GITHUB_ISSUES_CONTRACTS, GITHUB_ISSUES_WEBHOOK, isGitHubIssues } from './githubIssues.ts';
import type { ConnectionName, ConnectionView, TenantConnections } from './connections.ts';
import { runModelsOf, type PackageRunner, type PreparedContainer, type RunModel, type RunResult, type RunScope } from './run.ts';
import { offerOf } from './completions.ts';
import { RunService, type RunOrigin, type RunRecord } from './runs.ts';

export const WEBHOOK_ID = /^wh_[A-Za-z0-9_-]{20,64}$/;
export const WEBHOOK_MAX_BODY = 1024 * 1024;
const STATE_MAX = 1024 * 1024;
const OBJECT_KEY_MAX = 300;
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
/** 2.10: the variables `prepare` may give: a name of the environment, none of the runner or of the harness. */
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
const ENV_RESERVED = /^(RUNNER_|ANTHROPIC_|CLAUDE_|OPENCODE_|LD_|BASH_|DOCKER_)|^(PATH|HOME|USER|SHELL|ENV|PWD|NODE_OPTIONS|DISABLE_AUTOUPDATER|GIT_ASKPASS|GIT_CONFIG.*)$/;
const ENV_MAX = 50;
const ENV_VALUE_MAX = 10_000;
const REF = /^(?!-)[A-Za-z0-9._/-]{1,250}$/;
const GIT_USER = /^[A-Za-z0-9._-]{1,100}$/;

/** 2.10: what `prepare` answered, checked: the container of the agent, or null when it is not one. */
export function preparedOf(output: Record<string, unknown>): PreparedContainer | null {
    const env: Record<string, string> = {};
    if (output.env !== undefined) {
        if (!object(output.env) || Object.keys(output.env).length > ENV_MAX) return null;
        for (const [name, value] of Object.entries(output.env)) {
            if (!ENV_NAME.test(name) || ENV_RESERVED.test(name) || typeof value !== 'string' || value.length > ENV_VALUE_MAX) return null;
            env[name] = value;
        }
    }
    const secret = output.secret ?? [];
    if (!Array.isArray(secret) || !secret.every((name) => typeof name === 'string' && name in env)) return null;
    let repository: PreparedContainer['repository'];
    if (output.repository !== undefined) {
        const given = output.repository;
        if (!object(given) || typeof given.url !== 'string' || given.url.length > 2000) return null;
        let url: URL;
        try {
            url = new URL(given.url);
        } catch {
            return null;
        }
        // An address https without credentials in it: the token comes from its variable only.
        if (url.protocol !== 'https:' || url.username || url.password) return null;
        if (given.ref !== undefined && (typeof given.ref !== 'string' || !REF.test(given.ref))) return null;
        if (given.tokenEnv !== undefined && (typeof given.tokenEnv !== 'string' || !(given.tokenEnv in env))) return null;
        if (given.username !== undefined && (typeof given.username !== 'string' || !GIT_USER.test(given.username))) return null;
        repository = { url: given.url, ...(typeof given.ref === 'string' ? { ref: given.ref } : {}), ...(typeof given.tokenEnv === 'string' ? { tokenEnv: given.tokenEnv } : {}), ...(typeof given.username === 'string' ? { username: given.username } : {}) };
    }
    return { ...(repository ? { repository } : {}), env, secret: [...new Set(secret as string[])] };
}
/** The times a notification is tried again after it failed, ms (then it is given up: the app reads with `since`). */
/** Runner #20: how long before a repository with an issue still at the CI gate is looked at again. */
const GATE_AGAIN_MS = 60_000;
const NOTIFY_BACKOFF_MS = [1000, 5000, 30_000, 120_000, 600_000];

type Snapshot = PackageSnapshot & { manifest: WorkflowManifest };

/**
 * An object a `select` gives: its key in the source, its state, the input of the agent, the route the source says; 2.10:
 * its group (`rules.maxPerGroup`) and the model of its run.
 */
export type WorkflowObject = {
    key: string; state?: string | string[]; input: Record<string, unknown>; route?: { agent: string; command?: string }; priority?: number;
    /** 2.11: `provider` and `models` too, as in the request of a run. */
    group?: string; options?: { provider?: string; model?: string; effort?: string; models?: RunModel[] };
    /**
     * 2.16 (#11): the project and the agent whose model its run takes, resolved when it starts: the choice of the project
     * for the agent, then `options`, then the default of the tenant; with nothing, the run does not start (`no-default`).
     */
    choice?: ChoiceKey;
};

/** What an object's run starts with: its options, resolved (2.16); `null`: it names a choice and nothing resolves. */
type ResolvedOptions = WorkflowObject['options'] | null;

/** A step under way, kept until `apply` has run. */
type Step = {
    runId: string;
    tenant: string;
    workflow: string;
    trigger: string;
    event: unknown;
    object: WorkflowObject;
    agent: string;
    command?: string;
    step: number;
    status: 'running' | 'awaiting-apply';
    notified?: string[];
    /** Runner #20: when its run was asked (for `apply`: what the agent wrote on its object since). */
    startedAt?: string;
};

type Claim = { runId?: string; until: number; group?: string };

export type WorkflowLaunch = {
    launched: Array<{ key: string; runId: string; agent: string; command?: string }>;
    skipped: Array<{ key: string; reason: 'claimed' | 'no-route' | 'unknown-agent' | 'invalid' | 'limit' | 'group' | 'prepare-failed' }>;
};

export type WorkflowTriggerView = { id: string; type: WorkflowTrigger['type']; url?: string; path?: string; cron?: string; default?: string; timezone?: string; enabled: boolean };

export type WorkflowView = {
    name: string;
    version: string;
    label: string;
    active: boolean;
    triggers: WorkflowTriggerView[];
    config: { fields: Array<{ name: string; label?: string; secret: boolean; required: boolean; given: boolean }>; missing: string[] };
    /** Runs whose `apply` waits for a person (`rules.approveApply`). */
    pendingApplies: Array<{ runId: string; key: string; agent: string }>;
    /** 2.15: the rules a tenant may change, as they hold for it. */
    rules: WorkflowRulesView;
    /**
     * Runner #14: a workflow `github-issues`: the workflow of its repositories, its agents, and the repositories of it
     * written for a contract the runner does not know (never worked until updated).
     */
    githubIssues?: { workflowId: string; team: Array<{ id: string; name: string }>; contract: string[]; contracts: readonly number[] };
};

/** Runner #14: the events of the address of the GitHub App of a tenant that no workflow switched on took. */
export type GitHubIssuesEvents = { unrouted: number; contract: number; last?: { repository: string; reason: 'unrouted' | 'contract'; at: string } };

/** Runner #14: a connection of a tenant as it sees it; `github` with its address of webhook and what came there unworked. */
export type TenantConnectionView = ConnectionView & { webhook?: { path: string; url?: string } | null; events?: GitHubIssuesEvents };

/** 2.15: the rules of a workflow a tenant may change, for it (instead of the manifest's). */
export const TENANT_RULES = ['runMinutes', 'failuresToError', 'maxPerGroup'] as const;
export type TenantRule = typeof TENANT_RULES[number];
export type TenantRules = Partial<Record<TenantRule, number>>;

/**
 * 2.15: the rules of a workflow as they hold for a tenant: how long a run may last (minutes; null: no limit), the failed
 * runs in a row before `onError`, the runs at once in a group (null: no limit); where each comes from; the manifest's;
 * `claimMinutes`, the most `runMinutes` may be.
 */
export type WorkflowRulesView = {
    runMinutes: number | null;
    failuresToError: number;
    maxPerGroup: number | null;
    source: Record<TenantRule, 'tenant' | 'manifest'>;
    manifest: { runMinutes: number | null; failuresToError: number; maxPerGroup: number | null };
    claimMinutes: number;
};

export class WorkflowError extends Error {
    readonly status: number;
    readonly problems?: string[];

    constructor(message: string, status: number, problems?: string[]) {
        super(message);
        this.status = status;
        this.problems = problems;
    }
}

export type WorkflowsDeps = {
    dataDir: string;
    store: PackageStore;
    tenants: TenantPackages;
    /** Runner #14: the connections of the tenants (their GitHub App, their memory). */
    connections: TenantConnections;
    runner: PackageRunner;
    runs: RunService;
    /** What a run of a workflow of a tenant works with (no person: the tenant's accounts); none for a tenant gone. */
    scopeOf: (tenant: string, workflow: string) => RunScope | undefined;
    /** The tenants of the runner. */
    tenantIds: () => string[];
    publicUrl?: string;
    webhooksPerMinute: number;
    log: (line: string, details?: Record<string, unknown>) => void;
    now?: () => number;
    fetch?: typeof fetch;
    notifyBackoffMs?: number[];
    /** Runner #20: in place of a minute, the wait before a repository at the CI gate is looked at again (tests). */
    gateAgainMs?: number;
    /** How long a minute of `rules.runMinutes` is, ms (the tests make it short). */
    minuteMs?: number;
};

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * Runner #18: the repository an event of a workflow `github-issues` is about: one of GitHub (its payload), a run asked
 * for a repository, a chain or a retry for credit of an issue (`owner/repo#n`). None: the schedule, all of them.
 */
export function repositoryOfEvent(event: unknown): string | undefined {
    if (!object(event)) return undefined;
    if (typeof event.repository === 'string' && event.repository) return event.repository;
    if (object(event.payload) && object(event.payload.repository) && typeof event.payload.repository.full_name === 'string') return event.payload.repository.full_name;
    if (typeof event.object === 'string') {
        const hash = event.object.lastIndexOf('#');
        if (hash > 0) return event.object.slice(0, hash);
    }
    return undefined;
}

function readJson<T>(file: string, fallback: T): T {
    try {
        return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as T : fallback;
    } catch {
        return fallback;
    }
}

function writeJsonFile(file: string, value: unknown) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
}

export class Workflows {
    private readonly deps: WorkflowsDeps;
    private readonly now: () => number;
    /** 2.16: the models the tenants chose for the agents of their projects. */
    private readonly choices: ModelChoices;
    private readonly rate = new Map<string, { minute: number; count: number }>();
    private readonly fired = new Map<string, string>();
    private readonly pending = new Set<Promise<unknown>>();
    /** The notifications of each app, one after the other: in their order, even when one is tried again. */
    private readonly outbox = new Map<string, Promise<void>>();
    /** Runner #18: the `select` of a workflow `github-issues`, one at a time per repository (see `lane`). */
    /** Runner #20: the looks again at a repository with an issue at the CI gate, by tenant, workflow and repository. */
    private readonly gatesAgain = new Map<string, ReturnType<typeof setTimeout>>();
    private readonly lanes = new Map<string, Promise<unknown>>();
    private timer?: ReturnType<typeof setInterval>;
    private unwatch?: () => void;

    constructor(deps: WorkflowsDeps) {
        this.deps = deps;
        this.now = deps.now ?? (() => Date.now());
        this.choices = new ModelChoices(deps.dataDir);
    }

    /**
     * 2.16 (#11): the options a run of an object starts with. An object that names a choice: the choice of its project for
     * the agent first (then the models it carries, for when that one is out of credit); without one, the models it
     * carries; without those, the default of the tenant; none: null. An object without a choice: its options as they are.
     */
    private optionsFor(tenant: string, object: WorkflowObject, scope?: RunScope): ResolvedOptions {
        const own = object.options;
        if (!object.choice) return own;
        const chosen = this.choices.find(tenant, object.choice);
        if (chosen) {
            const first: RunModel = { provider: chosen.provider, model: chosen.model, ...(chosen.effort ?? own?.effort ? { effort: chosen.effort ?? own!.effort! } : {}) };
            const rest = (own?.models ?? []).filter((item) => item.provider !== first.provider || item.model !== first.model);
            return { models: [first, ...rest].slice(0, 10), ...(first.effort ? { effort: first.effort } : {}) };
        }
        if (own?.models?.length || own?.model) return own;
        const fallback = tenantDefaultModel(scope?.defaults ?? this.deps.scopeOf(tenant, '')?.defaults ?? {});
        if (!fallback) return null;
        const effort = own?.effort ?? fallback.effort;
        return { models: [{ provider: fallback.provider, model: fallback.model, ...(effort ? { effort } : {}) }], ...(effort ? { effort } : {}) };
    }

    // ── files ─────────────────────────────────────────────────────────────────────────────────────────────

    private hooksFile() {
        return join(this.deps.dataDir, 'workflows', 'hooks.json');
    }

    private notifyFile(app: string) {
        return join(this.deps.dataDir, 'workflows', 'notify', `${app}.json`);
    }

    private dir(tenant: string, workflow: string) {
        const [owner, name] = workflow.split('/');
        return join(this.deps.dataDir, 'tenants', tenant, 'data', owner!, name!);
    }

    private connectionHooksFile() {
        return join(this.deps.dataDir, 'workflows', 'connections.json');
    }

    /** Runner #14: the address of the webhook of the GitHub App of each tenant. */
    private connectionHooks(): Array<{ id: string; tenant: string; connection: 'github' }> {
        return readJson(this.connectionHooksFile(), { hooks: [] as Array<{ id: string; tenant: string; connection: 'github' }> }).hooks;
    }

    private eventsFile(tenant: string) {
        return join(this.deps.dataDir, 'tenants', tenant, 'data', 'github-issues.json');
    }

    private countEvent(tenant: string, repository: string, reason: 'unrouted' | 'contract') {
        const events = readJson<GitHubIssuesEvents>(this.eventsFile(tenant), { unrouted: 0, contract: 0 });
        events[reason] += 1;
        events.last = { repository, reason, at: new Date(this.now()).toISOString() };
        writeJsonFile(this.eventsFile(tenant), events);
    }

    /** Runner #14: whether a tenant sees a workflow: one of a tenant only for that one. */
    private sees(tenant: string, snapshot: Snapshot): boolean {
        return !snapshot.manifest.tenant || snapshot.manifest.tenant === tenant;
    }

    private webhooks(): Array<{ id: string; tenant: string; workflow: string; trigger: string }> {
        return readJson(this.hooksFile(), { hooks: [] as Array<{ id: string; tenant: string; workflow: string; trigger: string }> }).hooks;
    }

    private state(tenant: string, workflow: string): unknown {
        return readJson(join(this.dir(tenant, workflow), 'state.json'), {});
    }

    private keepState(tenant: string, workflow: string, output: Record<string, unknown>) {
        if (!('state' in output)) return;
        const text = JSON.stringify(output.state ?? {});
        if (Buffer.byteLength(text) > STATE_MAX) {
            this.deps.log('workflow state too large', { tenant, workflow });
            return;
        }
        writeJsonFile(join(this.dir(tenant, workflow), 'state.json'), output.state ?? {});
    }

    private claims(tenant: string, workflow: string): Record<string, Claim> {
        return readJson(join(this.dir(tenant, workflow), 'claims.json'), {} as Record<string, Claim>);
    }

    private saveClaims(tenant: string, workflow: string, claims: Record<string, Claim>) {
        writeJsonFile(join(this.dir(tenant, workflow), 'claims.json'), claims);
    }

    private stepFile(tenant: string, workflow: string, runId: string) {
        return join(this.dir(tenant, workflow), 'steps', `${runId}.json`);
    }

    private steps(tenant: string, workflow: string): Step[] {
        const dir = join(this.dir(tenant, workflow), 'steps');
        if (!existsSync(dir)) return [];
        return readdirSync(dir).filter((name) => name.endsWith('.json')).map((name) => readJson<Step | null>(join(dir, name), null)).filter((step): step is Step => !!step);
    }

    // ── start ─────────────────────────────────────────────────────────────────────────────────────────────

    /** Listens to the runs of the workflows, ends the steps a runner before this one left, and starts the clock. */
    start(options: { clock?: boolean } = {}) {
        this.unwatch = this.deps.runs.watch((record) => this.track(this.changed(record)));
        for (const tenant of this.deps.tenantIds()) {
            for (const workflow of this.deps.tenants.active(tenant).workflows) {
                for (const step of this.steps(tenant, workflow)) {
                    const record = this.deps.runs.get(tenant, step.runId);
                    if (!record) rmSync(this.stepFile(tenant, workflow, step.runId), { force: true });
                    else if (step.status === 'running' && RunService.isFinal(record.status)) this.track(this.changed(record));
                }
            }
        }
        if (options.clock !== false) {
            this.timer = setInterval(() => this.tick(), 20_000);
            this.timer.unref?.();
        }
    }

    stop() {
        this.unwatch?.();
        if (this.timer) clearInterval(this.timer);
        for (const timer of this.gatesAgain.values()) clearTimeout(timer);
        this.gatesAgain.clear();
    }

    /** Waits for the work started in the background (a webhook, a time) to be done: for the tests. */
    async idle(): Promise<void> {
        while (this.pending.size) await Promise.allSettled([...this.pending]);
    }

    private track<T>(promise: Promise<T>): Promise<T> {
        this.pending.add(promise);
        void promise.finally(() => this.pending.delete(promise)).catch(() => undefined);
        return promise;
    }

    // ── activation ────────────────────────────────────────────────────────────────────────────────────────

    /** Runner #33: the tenant's copy of a workflow first, then the common one. */
    private snapshot(tenant: string, workflow: string): Snapshot | undefined {
        const snapshot = this.deps.store.snapshot('workflow', workflow, tenant);
        return snapshot?.manifest.kind === 'workflow' ? snapshot as Snapshot : undefined;
    }

    private agentName(snapshot: Snapshot, agent: string): string | undefined {
        const group = groupOf(snapshot.record.name);
        const full = PackageStore.toolName(group, agent);
        return snapshot.manifest.agents.map((item) => PackageStore.toolName(group, item)).find((item) => item === full);
    }

    /** What a tenant misses to switch on the workflows of `active`: their agents, tools and configuration. */
    problems(tenant: string, active: ActivePackages): string[] {
        const problems: string[] = [];
        for (const workflow of active.workflows) {
            const view = this.deps.store.view('workflow', workflow, tenant);
            const snapshot = this.snapshot(tenant, workflow);
            if (!view || !snapshot) {
                problems.push(`${workflow}: no workflow`);
                continue;
            }
            if (!this.sees(tenant, snapshot)) {
                problems.push(`${workflow}: of another tenant`);
                continue;
            }
            if (view.status === 'broken') problems.push(`${workflow}: ${view.problem ?? 'broken'}`);
            const group = groupOf(snapshot.record.name);
            // Runner #14: a workflow `github-issues` works with the GitHub App of the tenant.
            if (isGitHubIssues(snapshot.manifest)) {
                const github = this.deps.connections.view(tenant, 'github');
                if (!github.complete) problems.push(`${workflow}: connection github missing: ${github.missing.join(', ')}`);
            }
            for (const agent of snapshot.manifest.agents.map((item) => PackageStore.toolName(group, item))) {
                if (this.deps.store.isBuiltIn('agent', agent)) continue;
                if (!active.agents.includes(agent)) problems.push(`${workflow}: agent ${agent} not active`);
                const manifest = this.deps.store.record('agent', agent, tenant)?.manifest;
                if (manifest?.kind === 'agent') for (const tool of manifest.tools.map((item) => PackageStore.toolName(groupOf(agent), item))) {
                    if (!active.tools.includes(tool)) problems.push(`${workflow}: tool ${tool} of ${agent} not active`);
                }
            }
            for (const tool of snapshot.manifest.tools.map((item) => PackageStore.toolName(group, item))) if (!active.tools.includes(tool)) problems.push(`${workflow}: tool ${tool} not active`);
            const config = this.deps.tenants.config(tenant, workflow);
            const missing = snapshot.manifest.config.filter((field) => field.required && !(field.name in config)).map((field) => field.name);
            if (missing.length) problems.push(`${workflow}: config missing: ${missing.join(', ')}`);
        }
        return [...new Set(problems)];
    }

    /** The workflows of a tenant switched on: an address for each of their webhooks, when they have none. */
    activated(tenant: string) {
        const hooks = this.webhooks();
        let added = false;
        let github = false;
        for (const workflow of this.deps.tenants.active(tenant).workflows) {
            const snapshot = this.snapshot(tenant, workflow);
            // Runner #14: a workflow `github-issues` has the address of the GitHub App of its tenant.
            if (snapshot && isGitHubIssues(snapshot.manifest)) {
                github = true;
                continue;
            }
            for (const trigger of snapshot?.manifest.triggers ?? []) {
                if (trigger.type !== 'webhook' || hooks.some((hook) => hook.tenant === tenant && hook.workflow === workflow && hook.trigger === trigger.id)) continue;
                hooks.push({ id: `wh_${randomBytes(24).toString('base64url')}`, tenant, workflow, trigger: trigger.id });
                added = true;
            }
        }
        if (added) writeJsonFile(this.hooksFile(), { hooks });
        const connections = this.connectionHooks();
        if (github && !connections.some((hook) => hook.tenant === tenant)) {
            connections.push({ id: `wh_${randomBytes(24).toString('base64url')}`, tenant, connection: 'github' });
            writeJsonFile(this.connectionHooksFile(), { hooks: connections });
        }
    }

    /** Runner #14: a new address for the webhook of the GitHub App of a tenant (the old one answers 404 from now). */
    rotateConnection(tenant: string): TenantConnectionView {
        const hooks = this.connectionHooks().filter((hook) => hook.tenant !== tenant);
        hooks.push({ id: `wh_${randomBytes(24).toString('base64url')}`, tenant, connection: 'github' });
        writeJsonFile(this.connectionHooksFile(), { hooks });
        this.deps.log('webhook rotated', { tenant, connection: 'github' });
        return this.connection(tenant, 'github');
    }

    private connectionAddress(tenant: string): { path: string; url?: string } | null {
        const hook = this.connectionHooks().find((item) => item.tenant === tenant);
        return hook ? { path: `/hooks/${hook.id}`, ...(this.deps.publicUrl ? { url: `${this.deps.publicUrl}/hooks/${hook.id}` } : {}) } : null;
    }

    /** Runner #14: a connection of a tenant: names only; `github` with its address and the events no workflow took. */
    connection(tenant: string, name: ConnectionName): TenantConnectionView {
        const view = this.deps.connections.view(tenant, name);
        if (name !== 'github') return view;
        return { ...view, webhook: this.connectionAddress(tenant), events: readJson<GitHubIssuesEvents>(this.eventsFile(tenant), { unrouted: 0, contract: 0 }) };
    }

    /** A new address for a webhook (the old one answers 404 from now). */
    rotate(tenant: string, workflow: string, trigger: string): WorkflowView {
        const snapshot = this.activeSnapshot(tenant, workflow);
        if (!snapshot.manifest.triggers.some((item) => item.id === trigger && item.type === 'webhook')) throw new WorkflowError('no-trigger', 404);
        const hooks = this.webhooks().filter((hook) => !(hook.tenant === tenant && hook.workflow === workflow && hook.trigger === trigger));
        hooks.push({ id: `wh_${randomBytes(24).toString('base64url')}`, tenant, workflow, trigger });
        writeJsonFile(this.hooksFile(), { hooks });
        this.deps.log('webhook rotated', { tenant, workflow, trigger });
        return this.view(tenant, workflow);
    }

    /** Forgets what a tenant had of its workflows (it is gone). */
    forgetTenant(tenant: string) {
        const hooks = this.webhooks();
        const left = hooks.filter((hook) => hook.tenant !== tenant);
        if (left.length !== hooks.length) writeJsonFile(this.hooksFile(), { hooks: left });
        const connections = this.connectionHooks();
        const kept = connections.filter((hook) => hook.tenant !== tenant);
        if (kept.length !== connections.length) writeJsonFile(this.connectionHooksFile(), { hooks: kept });
    }

    private activeSnapshot(tenant: string, workflow: string): Snapshot {
        if (!FULL_NAME.test(workflow)) throw new WorkflowError('no-package', 404);
        const snapshot = this.snapshot(tenant, workflow);
        if (!snapshot || !this.sees(tenant, snapshot)) throw new WorkflowError('no-package', 404);
        if (!this.deps.tenants.isActive(tenant, 'workflow', workflow)) throw new WorkflowError('not-active', 409);
        return snapshot;
    }

    // ── what the tenant sees ──────────────────────────────────────────────────────────────────────────────

    private schedulesOf(tenant: string, workflow: string): { timezone?: string; schedules: Record<string, string | false> } {
        return readJson(join(this.dir(tenant, workflow), 'schedules.json'), { schedules: {} as Record<string, string | false> });
    }

    private triggerViews(tenant: string, workflow: string, snapshot: Snapshot): WorkflowTriggerView[] {
        const hooks = this.webhooks();
        const set = this.schedulesOf(tenant, workflow);
        return snapshot.manifest.triggers.map((trigger) => {
            if (trigger.type === 'webhook' && isGitHubIssues(snapshot.manifest)) {
                const address = this.connectionAddress(tenant);
                return { id: trigger.id, type: trigger.type, enabled: !!address, ...(address ?? {}) };
            }
            if (trigger.type === 'webhook') {
                const hook = hooks.find((item) => item.tenant === tenant && item.workflow === workflow && item.trigger === trigger.id);
                return { id: trigger.id, type: trigger.type, enabled: !!hook, ...(hook ? { path: `/hooks/${hook.id}`, ...(this.deps.publicUrl ? { url: `${this.deps.publicUrl}/hooks/${hook.id}` } : {}) } : {}) };
            }
            if (trigger.type === 'schedule') {
                const own = set.schedules[trigger.id];
                return {
                    id: trigger.id, type: trigger.type, default: trigger.cron, enabled: own !== false,
                    ...(own !== false ? { cron: own ?? trigger.cron } : {}),
                    timezone: set.timezone ?? trigger.timezone ?? 'UTC',
                };
            }
            return { id: trigger.id, type: trigger.type, enabled: true };
        });
    }

    view(tenant: string, workflow: string): WorkflowView {
        if (!FULL_NAME.test(workflow)) throw new WorkflowError('no-package', 404);
        const snapshot = this.snapshot(tenant, workflow);
        if (!snapshot || !this.sees(tenant, snapshot)) throw new WorkflowError('no-package', 404);
        const active = this.deps.tenants.isActive(tenant, 'workflow', workflow);
        const { manifest } = snapshot;
        return {
            name: workflow, version: snapshot.record.version, label: snapshot.manifest.label, active,
            triggers: active ? this.triggerViews(tenant, workflow, snapshot) : snapshot.manifest.triggers.map((trigger) => ({ id: trigger.id, type: trigger.type, enabled: false })),
            config: this.deps.tenants.configView(tenant, workflow, snapshot.manifest.config),
            pendingApplies: this.steps(tenant, workflow).filter((step) => step.status === 'awaiting-apply').map((step) => ({ runId: step.runId, key: step.object.key, agent: step.agent })),
            rules: this.rulesView(tenant, workflow, snapshot.manifest),
            ...(isGitHubIssues(manifest) ? {
                githubIssues: {
                    workflowId: manifest.workflowId ?? '', team: manifest.team ?? [],
                    contract: readJson<{ repositories?: string[] }>(join(this.dir(tenant, workflow), 'contract.json'), {}).repositories ?? [],
                    contracts: GITHUB_ISSUES_CONTRACTS,
                },
            } : {}),
        };
    }

    list(tenant: string): WorkflowView[] {
        return this.deps.store.list(tenant)
            .filter((item) => item.kind === 'workflow' && (!(item.manifest as WorkflowManifest).tenant || (item.manifest as WorkflowManifest).tenant === tenant))
            .map((item) => this.view(tenant, item.name));
    }

    /** The times of a workflow for the tenant: a new expression, `false` (off), `null` (the manifest's again); its zone. */
    setSchedules(tenant: string, workflow: string, given: unknown): WorkflowTriggerView[] {
        const snapshot = this.activeSnapshot(tenant, workflow);
        if (!object(given)) throw new WorkflowError('invalid', 400);
        const set = this.schedulesOf(tenant, workflow);
        if (given.timezone !== undefined) {
            if (given.timezone === null) delete set.timezone;
            else if (typeof given.timezone === 'string' && isTimeZone(given.timezone)) set.timezone = given.timezone;
            else throw new WorkflowError('invalid', 400, ['timezone must be a time zone (Europe/Rome)']);
        }
        if (given.schedules !== undefined) {
            if (!object(given.schedules)) throw new WorkflowError('invalid', 400);
            for (const [id, value] of Object.entries(given.schedules)) {
                if (!snapshot.manifest.triggers.some((trigger) => trigger.id === id && trigger.type === 'schedule')) throw new WorkflowError('invalid', 400, [`no schedule ${id}`]);
                if (value === null) delete set.schedules[id];
                else if (value === false) set.schedules[id] = false;
                else if (typeof value === 'string' && parseCron(value)) set.schedules[id] = value.trim();
                else throw new WorkflowError('invalid', 400, [`${id}: an expression of 5 fields, false or null`]);
            }
        }
        writeJsonFile(join(this.dir(tenant, workflow), 'schedules.json'), set);
        this.deps.log('workflow schedules set', { tenant, workflow });
        return this.triggerViews(tenant, workflow, snapshot).filter((trigger) => trigger.type === 'schedule');
    }

    schedules(tenant: string, workflow: string): WorkflowTriggerView[] {
        return this.triggerViews(tenant, workflow, this.activeSnapshot(tenant, workflow)).filter((trigger) => trigger.type === 'schedule');
    }

    // ── 2.15: the rules of the tenant ───────────────────────────────────────────────────────────────────

    private ownRules(tenant: string, workflow: string): TenantRules {
        const saved = readJson<Record<string, unknown>>(join(this.dir(tenant, workflow), 'rules.json'), {});
        const kept: TenantRules = {};
        for (const rule of TENANT_RULES) if (typeof saved[rule] === 'number') kept[rule] = saved[rule] as number;
        return kept;
    }

    /** The rules of a workflow as they hold for a tenant: its own over the manifest's (runMinutes never past a claim). */
    rulesFor(tenant: string, workflow: string, manifest: WorkflowManifest): WorkflowRules {
        const own = this.ownRules(tenant, workflow);
        const runMinutes = own.runMinutes !== undefined ? Math.min(own.runMinutes, manifest.rules.claimMinutes) : manifest.rules.runMinutes;
        const maxPerGroup = own.maxPerGroup ?? manifest.rules.maxPerGroup;
        return {
            ...manifest.rules,
            failuresToError: own.failuresToError ?? manifest.rules.failuresToError,
            ...(runMinutes !== undefined ? { runMinutes } : {}),
            ...(maxPerGroup !== undefined ? { maxPerGroup } : {}),
        };
    }

    private rulesView(tenant: string, workflow: string, manifest: WorkflowManifest): WorkflowRulesView {
        const own = this.ownRules(tenant, workflow);
        const rules = this.rulesFor(tenant, workflow, manifest);
        return {
            runMinutes: rules.runMinutes ?? null,
            failuresToError: rules.failuresToError,
            maxPerGroup: rules.maxPerGroup ?? null,
            source: Object.fromEntries(TENANT_RULES.map((rule) => [rule, own[rule] !== undefined ? 'tenant' : 'manifest'])) as WorkflowRulesView['source'],
            manifest: { runMinutes: manifest.rules.runMinutes ?? null, failuresToError: manifest.rules.failuresToError, maxPerGroup: manifest.rules.maxPerGroup ?? null },
            claimMinutes: manifest.rules.claimMinutes,
        };
    }

    rules(tenant: string, workflow: string): WorkflowRulesView {
        return this.rulesView(tenant, workflow, this.activeSnapshot(tenant, workflow).manifest);
    }

    /**
     * The rules of a workflow for the tenant: a whole number of its own, `null` (the manifest's again); those not given
     * stay. runMinutes 1 to `claimMinutes`, failuresToError 1-20, maxPerGroup 1-100; anything wrong: refused whole.
     */
    setRules(tenant: string, workflow: string, given: unknown): WorkflowRulesView {
        const { manifest } = this.activeSnapshot(tenant, workflow);
        if (!object(given)) throw new WorkflowError('invalid', 400);
        const bounds: Record<TenantRule, [number, number]> = { runMinutes: [1, manifest.rules.claimMinutes], failuresToError: [1, 20], maxPerGroup: [1, 100] };
        const problems = Object.keys(given).filter((rule) => !(TENANT_RULES as readonly string[]).includes(rule)).map((rule) => `${rule}: not a rule a tenant may change (${TENANT_RULES.join(', ')})`);
        const own = this.ownRules(tenant, workflow);
        for (const rule of TENANT_RULES) {
            if (!(rule in given)) continue;
            const value = given[rule];
            const [min, max] = bounds[rule];
            if (value === null) delete own[rule];
            else if (typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max) own[rule] = value;
            else problems.push(`${rule}: a whole number from ${min} to ${max}, or null`);
        }
        if (problems.length) throw new WorkflowError('invalid', 400, problems);
        writeJsonFile(join(this.dir(tenant, workflow), 'rules.json'), own);
        this.deps.log('workflow rules set', { tenant, workflow, ...own });
        return this.rulesView(tenant, workflow, manifest);
    }

    // ── triggers ──────────────────────────────────────────────────────────────────────────────────────────

    /**
     * A request on the address of a webhook: answered at once (202, or 404 for an address unknown or a workflow off, 429
     * over the limit of the tenant), then checked by `verify` and carried out in the background.
     */
    webhook(id: string, request: { method: string; headers: Record<string, string>; query: Record<string, string>; body: string }): 202 | 404 | 429 {
        const hook = WEBHOOK_ID.test(id) ? this.webhooks().find((item) => item.id === id) : undefined;
        if (!hook && WEBHOOK_ID.test(id)) {
            const github = this.connectionHooks().find((item) => item.id === id);
            if (github) return this.githubWebhook(github.tenant, request);
        }
        if (!hook || !this.deps.tenantIds().includes(hook.tenant) || !this.deps.tenants.isActive(hook.tenant, 'workflow', hook.workflow)) return 404;
        const snapshot = this.snapshot(hook.tenant, hook.workflow);
        if (!snapshot?.manifest.triggers.some((trigger) => trigger.id === hook.trigger && trigger.type === 'webhook')) return 404;
        const minute = Math.floor(this.now() / 60_000);
        const used = this.rate.get(hook.tenant);
        const count = used && used.minute === minute ? used.count + 1 : 1;
        if (count > this.deps.webhooksPerMinute) return 429;
        this.rate.set(hook.tenant, { minute, count });
        this.track((async () => {
            const verified = await this.deps.runner.hook(hook.tenant, snapshot, 'verify', { hook: 'verify', trigger: hook.trigger, request, state: this.state(hook.tenant, hook.workflow) });
            if (!verified.ok) {
                this.deps.log('webhook not verified', { tenant: hook.tenant, workflow: hook.workflow, trigger: hook.trigger, error: verified.error });
                return;
            }
            this.keepState(hook.tenant, hook.workflow, verified.output);
            if (verified.output.accept !== true) {
                this.deps.log('webhook refused', { tenant: hook.tenant, workflow: hook.workflow, trigger: hook.trigger });
                return;
            }
            await this.launch(hook.tenant, hook.workflow, hook.trigger, verified.output.event ?? {});
        })().catch((error: Error) => this.deps.log('webhook failed', { tenant: hook.tenant, workflow: hook.workflow, error: error.message })));
        return 202;
    }

    private overLimit(tenant: string): boolean {
        const minute = Math.floor(this.now() / 60_000);
        const used = this.rate.get(tenant);
        const count = used && used.minute === minute ? used.count + 1 : 1;
        if (count > this.deps.webhooksPerMinute) return true;
        this.rate.set(tenant, { minute, count });
        return false;
    }

    /**
     * Runner #14: a request on the address of the GitHub App of a tenant. `verify` (of any of its workflows
     * `github-issues`: one code) checks it and says the workflow of the repository; the event goes to the package
     * switched on for that workflow. One of a repository without such a package, or of a contract the runner does
     * not know, is counted and dropped. Runner #16: with every package of the type off the address still answers and
     * counts (`unrouted`): verified with one the tenant sees, switched on or not; 404 only without any.
     */
    private githubWebhook(tenant: string, request: { method: string; headers: Record<string, string>; query: Record<string, string>; body: string }): 202 | 404 | 429 {
        if (!this.deps.tenantIds().includes(tenant)) return 404;
        const seen = this.deps.store.list(tenant)
            .filter((view) => view.kind === 'workflow')
            .map((view) => this.snapshot(tenant, view.name))
            .filter((snapshot): snapshot is Snapshot => !!snapshot && isGitHubIssues(snapshot.manifest) && this.sees(tenant, snapshot));
        if (!seen.length) return 404;
        const active = new Set(this.deps.tenants.active(tenant).workflows);
        const packages = seen.filter((snapshot) => active.has(snapshot.record.name));
        if (this.overLimit(tenant)) return 429;
        this.track((async () => {
            const verified = await this.deps.runner.hook(tenant, packages[0] ?? seen[0]!, 'verify', { hook: 'verify', trigger: GITHUB_ISSUES_WEBHOOK, request });
            if (!verified.ok) {
                this.deps.log('webhook not verified', { tenant, connection: 'github', error: verified.error });
                return;
            }
            if (verified.output.accept !== true) {
                this.deps.log('webhook refused', { tenant, connection: 'github' });
                return;
            }
            const route = object(verified.output.route) ? verified.output.route : {};
            const repository = typeof route.repository === 'string' ? route.repository : '';
            // An event of no repository (none of those the workflow listens to has one): nothing to do.
            if (!repository || route.none === true) return;
            if (route.error === true) {
                this.deps.log('webhook route unknown', { tenant, repository });
                return;
            }
            const contract = typeof route.contract === 'number' ? route.contract : 1;
            if (!GITHUB_ISSUES_CONTRACTS.includes(contract)) {
                this.countEvent(tenant, repository, 'contract');
                return;
            }
            const target = packages.find((snapshot) => snapshot.manifest.workflowId === route.workflowId);
            if (!target) {
                this.countEvent(tenant, repository, 'unrouted');
                return;
            }
            await this.launch(tenant, target.record.name, GITHUB_ISSUES_WEBHOOK, verified.output.event ?? {});
        })().catch((error: Error) => this.deps.log('webhook failed', { tenant, connection: 'github', error: error.message })));
        return 202;
    }

    /** A run asked (`POST /v1/run` with `kind: "workflow"`): the event given, through `select`, as a trigger `run`. */
    async run(tenant: string, workflow: string, trigger: string | undefined, event: unknown): Promise<WorkflowLaunch> {
        const snapshot = this.activeSnapshot(tenant, workflow);
        const chosen = trigger ? snapshot.manifest.triggers.find((item) => item.id === trigger) : snapshot.manifest.triggers.find((item) => item.type === 'run');
        if (!chosen || chosen.type !== 'run') throw new WorkflowError('no-trigger', 400, [`triggers run: ${snapshot.manifest.triggers.filter((item) => item.type === 'run').map((item) => item.id).join(', ') || 'none'}`]);
        return this.launch(tenant, workflow, chosen.id, event);
    }

    /** The clock: every schedule of every workflow switched on whose minute it is, in the zone of its tenant, once. */
    tick(at = this.now()) {
        for (const tenant of this.deps.tenantIds()) {
            for (const workflow of this.deps.tenants.active(tenant).workflows) {
                const snapshot = this.snapshot(tenant, workflow);
                if (!snapshot) continue;
                const set = this.schedulesOf(tenant, workflow);
                for (const trigger of snapshot.manifest.triggers) {
                    if (trigger.type !== 'schedule') continue;
                    const own = set.schedules[trigger.id];
                    if (own === false) continue;
                    const cron = parseCron(own ?? trigger.cron);
                    const zone = set.timezone ?? trigger.timezone ?? 'UTC';
                    if (!cron || !cronMatches(cron, at, zone)) continue;
                    const key = `${tenant}|${workflow}|${trigger.id}`;
                    const minute = partsIn(at, zone).key;
                    if (this.fired.get(key) === minute) continue;
                    this.fired.set(key, minute);
                    this.deps.log('schedule fired', { tenant, workflow, trigger: trigger.id });
                    this.track(this.launch(tenant, workflow, trigger.id, { type: 'schedule', trigger: trigger.id, at: new Date(at).toISOString(), timezone: zone })
                        .catch((error: Error) => this.deps.log('schedule failed', { tenant, workflow, trigger: trigger.id, error: error.message })));
                }
            }
        }
    }

    // ── the engine ────────────────────────────────────────────────────────────────────────────────────────

    /**
     * An event of a trigger: `select`, then for each object its route, its claim and the run of its agent.
     * Runner #18: the events of a repository move its issues on GitHub in `select` (the CI gate, the conflicts), and
     * two of them at once would each move the same issue. For a workflow `github-issues` the launches of a repository
     * go one at a time, from `select` to the claims of its objects (the next `select` is told them); those of other
     * repositories, and the schedule, side by side.
     */
    async launch(tenant: string, workflow: string, trigger: string, event: unknown, chain?: { key: string; agent: string; step: number }): Promise<WorkflowLaunch> {
        const lane = isGitHubIssues(this.activeSnapshot(tenant, workflow).manifest) ? `${tenant}|${workflow}|${repositoryOfEvent(event) ?? '*'}` : undefined;
        const release = await this.enterLane(lane);
        try {
            return await this.launchNow(tenant, workflow, trigger, event, chain, release);
        } finally {
            release();
        }
    }

    /** Runner #20: a look at `repository` again after a while, once at a time; a workflow switched off meanwhile: none. */
    private gateAgain(tenant: string, workflow: string, trigger: string, repository: string): void {
        const key = `${tenant}|${workflow}|${repository}`;
        if (this.gatesAgain.has(key)) return;
        const timer = setTimeout(() => {
            this.gatesAgain.delete(key);
            this.launch(tenant, workflow, trigger, { type: 'run', repository }).catch((error) => {
                this.deps.log('workflow ci gate not looked at again', { tenant, workflow, repository, error: error instanceof Error ? error.message : String(error) });
            });
        }, this.deps.gateAgainMs ?? GATE_AGAIN_MS);
        timer.unref?.();
        this.gatesAgain.set(key, timer);
    }

    /** Waits for the launches before it in the lane; the function it gives lets the next one go (once). */
    private async enterLane(lane: string | undefined): Promise<() => void> {
        if (!lane) return () => undefined;
        const before = this.lanes.get(lane);
        let open!: () => void;
        const mine = new Promise<void>((resolve) => { open = resolve; });
        this.lanes.set(lane, mine);
        if (before) await before;
        let left = false;
        return () => {
            if (left) return;
            left = true;
            if (this.lanes.get(lane) === mine) this.lanes.delete(lane);
            open();
        };
    }

    private async launchNow(tenant: string, workflow: string, trigger: string, event: unknown, chain: { key: string; agent: string; step: number } | undefined, release: () => void): Promise<WorkflowLaunch> {
        const snapshot = this.activeSnapshot(tenant, workflow);
        const { manifest } = snapshot;
        const scope = this.deps.scopeOf(tenant, workflow);
        if (!scope) throw new WorkflowError('no-tenant', 404);
        // Runner #14: a workflow `github-issues` is told the objects it has a run on, which its rules leave alone.
        const claimed = isGitHubIssues(manifest) ? Object.entries(this.claims(tenant, workflow)).filter(([, claim]) => this.holds(tenant, workflow, claim)).map(([key]) => key) : undefined;
        const selected = await this.deps.runner.hook(tenant, snapshot, 'select', {
            hook: 'select', trigger, event, state: this.state(tenant, workflow), ...(chain ? { step: chain.step } : {}), ...(claimed ? { claimed } : {}),
        });
        if (!selected.ok) {
            this.deps.log('workflow select failed', { tenant, workflow, trigger, error: selected.error });
            throw new WorkflowError('select-failed', 502, [selected.error]);
        }
        this.keepState(tenant, workflow, selected.output);
        // Runner #14: the repositories it found of a contract the runner does not know, after a look at all of them.
        if (isGitHubIssues(manifest) && object(selected.output.repositories) && Array.isArray(selected.output.repositories.contract)) {
            const contract = selected.output.repositories.contract.filter((item): item is string => typeof item === 'string').slice(0, 500);
            const file = join(this.dir(tenant, workflow), 'contract.json');
            const before = readJson<{ repositories?: string[] }>(file, {}).repositories ?? [];
            // One event looks at one repository: what the schedule looks at is all of them.
            const next = trigger === GITHUB_ISSUES_WEBHOOK || (object(event) && typeof event.repository === 'string') ? [...new Set([...before, ...contract])].sort() : contract;
            if (JSON.stringify(next) !== JSON.stringify(before)) writeJsonFile(file, { repositories: next });
        }
        // Runner #20: the repositories with an issue still at the CI gate: looked at again in a minute, by the runner (the
        // timer of the container of the hook is lost with it).
        if (isGitHubIssues(manifest) && object(selected.output.repositories) && Array.isArray(selected.output.repositories.again)) {
            for (const repository of selected.output.repositories.again.filter((item): item is string => typeof item === 'string' && /^[\w.-]+\/[\w.-]+$/.test(item)).slice(0, 100)) this.gateAgain(tenant, workflow, trigger, repository);
        }
        const done: WorkflowLaunch = { launched: [], skipped: [] };
        const given = Array.isArray(selected.output.objects) ? selected.output.objects : [];
        const objects: WorkflowObject[] = [];
        for (const item of given) {
            if (!object(item) || typeof item.key !== 'string' || !item.key || item.key.length > OBJECT_KEY_MAX || !object(item.input)) {
                done.skipped.push({ key: object(item) && typeof item.key === 'string' ? item.key.slice(0, OBJECT_KEY_MAX) : '', reason: 'invalid' });
                continue;
            }
            const route = object(item.route) && typeof item.route.agent === 'string' ? { agent: item.route.agent, ...(typeof item.route.command === 'string' ? { command: item.route.command } : {}) } : undefined;
            const state = typeof item.state === 'string' || (Array.isArray(item.state) && item.state.every((value) => typeof value === 'string')) ? item.state as string | string[] : undefined;
            const group = typeof item.group === 'string' && item.group && item.group.length <= OBJECT_KEY_MAX ? item.group : undefined;
            // 2.11: the models in order of the object; a list that is not one makes it invalid.
            const models = object(item.options) ? runModelsOf(item.options.models) : undefined;
            if (models === null) {
                done.skipped.push({ key: item.key, reason: 'invalid' });
                continue;
            }
            const options = object(item.options) ? {
                ...(typeof item.options.provider === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(item.options.provider) ? { provider: item.options.provider } : {}),
                ...(models ? { models } : {}),
                ...(typeof item.options.model === 'string' && item.options.model && item.options.model.length <= 120 ? { model: item.options.model } : {}),
                ...(typeof item.options.effort === 'string' && EFFORTS.includes(item.options.effort) ? { effort: item.options.effort } : {}),
            } : {};
            // 2.16: the project and agent whose choice its run takes.
            const choice = object(item.choice) && isProject(item.choice.project) && isAgent(item.choice.agent) ? { project: item.choice.project, agent: item.choice.agent } : undefined;
            objects.push({
                key: item.key, input: item.input, ...(state !== undefined ? { state } : {}), ...(route ? { route } : {}), ...(typeof item.priority === 'number' ? { priority: item.priority } : {}),
                ...(group ? { group } : {}), ...(Object.keys(options).length ? { options } : {}), ...(choice ? { choice } : {}),
            });
        }
        // 2.15: the rules of the tenant over the manifest's.
        const rules = this.rulesFor(tenant, workflow, manifest);
        const ordered = (chain ? objects.filter((item) => item.key === chain.key) : objects).sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
        const steps: Array<Omit<Step, 'runId'>> = [];
        for (const [index, item] of ordered.entries()) {
            if (index >= manifest.rules.maxObjects) {
                done.skipped.push({ key: item.key, reason: 'limit' });
                continue;
            }
            // The route: the one the source says (its dispatch), the one the chain says, or the routing of the manifest.
            const states = item.state === undefined ? [] : Array.isArray(item.state) ? item.state : [item.state];
            const fromRouting = manifest.routing.find((route) => states.includes(route.state));
            const route = item.route ?? (chain ? { agent: chain.agent } : fromRouting ? { agent: fromRouting.agent, ...(fromRouting.command ? { command: fromRouting.command } : {}) } : undefined);
            if (!route) {
                done.skipped.push({ key: item.key, reason: 'no-route' });
                continue;
            }
            const agent = this.agentName(snapshot, route.agent);
            if (!agent) {
                done.skipped.push({ key: item.key, reason: 'unknown-agent' });
                continue;
            }
            // 2.10: a group full (as many runs as `rules.maxPerGroup`) waits for the next event or time.
            if (item.group && rules.maxPerGroup !== undefined && this.inGroup(tenant, workflow, item.group, item.key) >= rules.maxPerGroup) {
                done.skipped.push({ key: item.key, reason: 'group' });
                continue;
            }
            if (!this.claim(tenant, workflow, item.key, manifest.rules.claimMinutes, item.group)) {
                done.skipped.push({ key: item.key, reason: 'claimed' });
                continue;
            }
            steps.push({ tenant, workflow, trigger, event, object: item, agent, ...(route.command ? { command: route.command } : {}), step: chain?.step ?? 1, status: 'running' });
        }
        // Its objects claimed: the next launch of the lane may go.
        release();
        // 2.10: the container of each agent prepared, all together, just before its run; one that fails is no run.
        const started = await Promise.all(steps.map(async (step) => {
            let prepared: PreparedContainer | undefined;
            if (manifest.hooks.prepare) {
                const answer = await this.deps.runner.hook(tenant, snapshot, 'prepare', {
                    hook: 'prepare', trigger, event: step.event, object: step.object, agent: step.agent, ...(step.command ? { command: step.command } : {}), step: step.step,
                });
                prepared = answer.ok ? preparedOf(answer.output) ?? undefined : undefined;
                if (!prepared) {
                    this.deps.log('workflow prepare failed', { tenant, workflow, object: step.object.key, error: answer.ok ? 'invalid-output' : answer.error });
                    const runId = RunService.newId();
                    this.track(this.applyStep({ ...step, runId }, { runId, status: 'error', error: 'prepare-failed' }));
                    return { step, runId: undefined };
                }
            }
            return { step, runId: this.submit(snapshot, scope, step, prepared) };
        }));
        for (const { step, runId } of started) {
            if (runId) done.launched.push({ key: step.object.key, runId, agent: step.agent, ...(step.command ? { command: step.command } : {}) });
            else done.skipped.push({ key: step.object.key, reason: 'prepare-failed' });
        }
        this.deps.log('workflow launched', { tenant, workflow, trigger, launched: done.launched.length, skipped: done.skipped.length });
        return done;
    }

    /** Whether a claim holds: its time is not over, and its run is not over with its `apply` lost to a restart. */
    private holds(tenant: string, workflow: string, held: Claim | undefined): boolean {
        if (!held || held.until <= this.now()) return false;
        const record = held.runId ? this.deps.runs.get(tenant, held.runId) : undefined;
        return !held.runId || !record || !RunService.isFinal(record.status) || existsSync(this.stepFile(tenant, workflow, held.runId));
    }

    /** Takes the claim on an object: false when another run holds it (and its time is not over). */
    private claim(tenant: string, workflow: string, key: string, minutes: number, group?: string): boolean {
        const claims = this.claims(tenant, workflow);
        if (this.holds(tenant, workflow, claims[key])) return false;
        claims[key] = { until: this.now() + minutes * 60_000, ...(group ? { group } : {}) };
        this.saveClaims(tenant, workflow, claims);
        return true;
    }

    /** 2.10: the objects of a group being worked on (their claims hold), but `key`. */
    private inGroup(tenant: string, workflow: string, group: string, key: string): number {
        return Object.entries(this.claims(tenant, workflow)).filter(([other, claim]) => other !== key && claim.group === group && this.holds(tenant, workflow, claim)).length;
    }

    private failuresFile(tenant: string, workflow: string) {
        return join(this.dir(tenant, workflow), 'failures.json');
    }

    /** 2.10: the failed runs in a row of an object, after this outcome: one more when it failed, none when it went well. */
    private countFailure(tenant: string, workflow: string, key: string, failed: boolean): number {
        const file = this.failuresFile(tenant, workflow);
        const failures = readJson(file, {} as Record<string, number>);
        const count = failed ? (failures[key] ?? 0) + 1 : 0;
        if (count === (failures[key] ?? 0)) return count;
        if (count) failures[key] = count;
        else delete failures[key];
        writeJsonFile(file, failures);
        return count;
    }

    private forgetFailures(tenant: string, workflow: string, key: string) {
        const file = this.failuresFile(tenant, workflow);
        const failures = readJson(file, {} as Record<string, number>);
        if (!(key in failures)) return;
        delete failures[key];
        writeJsonFile(file, failures);
    }

    private release(tenant: string, workflow: string, key: string, runId: string) {
        const claims = this.claims(tenant, workflow);
        if (claims[key] && (!claims[key]!.runId || claims[key]!.runId === runId)) {
            delete claims[key];
            this.saveClaims(tenant, workflow, claims);
        }
    }

    /** The run of the agent of a step, in the background; refused at once, it goes to `apply` as an error. */
    private submit(snapshot: Snapshot, scope: RunScope, step: Omit<Step, 'runId'>, prepared?: PreparedContainer): string {
        const { manifest } = snapshot;
        const { tenant, workflow } = step;
        const hold = manifest.rules.holdWrites;
        // 2.15: how long a run may last, the tenant's over the manifest's.
        const runMinutes = this.rulesFor(step.tenant, step.workflow, manifest).runMinutes;
        // 2.17 (#12): the project and the agent of its choice, for the app that keeps the log of the runs.
        const origin: RunOrigin = { workflow, trigger: step.trigger, object: step.object.key, step: step.step, ...(step.object.choice ? { choice: { ...step.object.choice } } : {}) };
        const session = `w${createHash('sha256').update(`${workflow}|${step.object.key}`).digest('hex').slice(0, 40)}`;
        let record: RunRecord;
        try {
            // 2.16: the model resolved now, as the tenant chose it for the project; nothing to run with, no run.
            const options = this.optionsFor(tenant, step.object, scope);
            if (options === null) throw new Error('no-default');
            record = this.deps.runs.submit({
                kind: 'agent', name: step.agent, ...(step.command ? { command: step.command } : {}), input: step.object.input,
                // 2.10: the model of the object, among those of the tenant.
                ...(options ? { options } : {}),
            }, scope, {
                writes: hold === false ? 'auto' : 'hold',
                ...(Array.isArray(hold) ? { holdTools: hold.map((tool) => PackageStore.toolName(groupOf(snapshot.record.name), tool)) } : {}),
                origin,
                session,
                ...(prepared ? { prepared } : {}),
                ...(runMinutes ? { timeoutMs: runMinutes * (this.deps.minuteMs ?? 60_000) } : {}),
            });
        } catch (error) {
            const runId = RunService.newId();
            const code = error instanceof Error ? error.message : 'failed';
            this.deps.log('workflow run refused', { tenant, workflow, object: step.object.key, error: code });
            this.track(this.applyStep({ ...step, runId }, { runId, status: 'error', error: code }));
            return runId;
        }
        writeJsonFile(this.stepFile(tenant, workflow, record.runId), { ...step, runId: record.runId, startedAt: record.createdAt });
        const claims = this.claims(tenant, workflow);
        claims[step.object.key] = { runId: record.runId, until: claims[step.object.key]?.until ?? this.now() + manifest.rules.claimMinutes * 60_000, ...(step.object.group ? { group: step.object.group } : {}) };
        this.saveClaims(tenant, workflow, claims);
        // It may have started, or ended, before its step was written: its watcher found nothing then.
        const now = this.deps.runs.get(tenant, record.runId);
        if (now && now.status !== 'queued') this.track(this.changed(now));
        return record.runId;
    }

    /** A run of a workflow changed status: the app told; once over, its `apply` (or its wait for a person). */
    private async changed(record: RunRecord): Promise<void> {
        if (!record.origin) return;
        const file = this.stepFile(record.tenant, record.origin.workflow, record.runId);
        const step = readJson<Step | null>(file, null);
        if (!step) return;
        const event = record.status === 'running' ? 'started' : record.status === 'needs-approval' ? 'needs-approval' : RunService.isFinal(record.status) ? 'finished' : undefined;
        if (!event) return;
        if (event !== 'finished') {
            // Told once for each status: a run back in the queue and started again is not news.
            if (step.notified?.includes(event) && event === 'started') return;
            writeJsonFile(file, { ...step, notified: [...(step.notified ?? []), event] });
            this.notify(record, event);
            return;
        }
        if (step.status !== 'running') return;
        const snapshot = this.snapshot(step.tenant, step.workflow);
        const result = record.result ?? { runId: record.runId, status: 'error' as const, error: 'no outcome' };
        if (snapshot?.manifest.rules.approveApply && (result.status === 'ok' || result.status === 'below-threshold')) {
            writeJsonFile(file, { ...step, status: 'awaiting-apply' });
            this.notify(record, 'apply-approval');
            return;
        }
        // Written before `apply` runs: a second status of the same run does not apply it twice.
        writeJsonFile(file, { ...step, status: 'awaiting-apply' });
        await this.applyStep(step, result);
        this.notify(record, 'finished');
    }

    /** A person decided on an `apply` that waits (`rules.approveApply`): it runs, or the object is released as it is. */
    async decideApply(tenant: string, workflow: string, runId: string, approved: boolean, reason?: string): Promise<WorkflowView> {
        this.activeSnapshot(tenant, workflow);
        const file = this.stepFile(tenant, workflow, runId);
        const step = readJson<Step | null>(file, null);
        if (!step || step.status !== 'awaiting-apply') throw new WorkflowError('nothing-to-apply', 409);
        const record = this.deps.runs.get(tenant, runId);
        if (approved) await this.applyStep(step, record?.result ?? { runId, status: 'error', error: 'no outcome' });
        else {
            rmSync(file, { force: true });
            this.release(tenant, workflow, step.object.key, runId);
        }
        this.deps.log(approved ? 'workflow apply approved' : 'workflow apply rejected', { tenant, workflow, run: runId, ...(reason ? { reason: reason.slice(0, 200) } : {}) });
        return this.view(tenant, workflow);
    }

    /** `apply` with the outcome of the run (the state `onError` for one that failed), then the claim released; the chain. */
    private async applyStep(step: Step, result: RunResult): Promise<void> {
        const { tenant, workflow } = step;
        const snapshot = this.snapshot(tenant, workflow);
        // 2.11: out of credit is no failure: not counted, `apply` told without `onError`, the object released.
        const noCredit = result.status === 'no-credit';
        const failed = result.status !== 'ok' && result.status !== 'below-threshold' && !noCredit;
        // 2.10: under `rules.failuresToError` failures in a row the object is released as it is, to be tried again at
        // the next event; at that many `apply` gets `onError`, and the count starts again. A run that went well ends it.
        const failures = noCredit ? 0 : this.countFailure(tenant, workflow, step.object.key, failed);
        const threshold = snapshot ? this.rulesFor(tenant, workflow, snapshot.manifest).failuresToError : 1;
        if (failed && failures < threshold) {
            rmSync(this.stepFile(tenant, workflow, step.runId), { force: true });
            this.release(tenant, workflow, step.object.key, step.runId);
            this.deps.log('workflow run failed, object released', { tenant, workflow, run: result.runId, failures, of: threshold });
            return;
        }
        if (failed) this.forgetFailures(tenant, workflow, step.object.key);
        try {
            if (snapshot?.manifest.hooks.apply) {
                const applied = await this.deps.runner.hook(tenant, snapshot, 'apply', {
                    hook: 'apply', trigger: step.trigger, event: step.event, object: step.object, agent: step.agent, ...(step.command ? { command: step.command } : {}), step: step.step,
                    run: { runId: result.runId, status: result.status, ...(step.startedAt ? { startedAt: step.startedAt } : {}), ...(result.output !== undefined ? { output: result.output } : {}), ...(result.error ? { error: result.error } : {}), ...(result.writes ? { writes: result.writes } : {}), ...(result.until ? { until: result.until } : {}) },
                    ...(failed && snapshot.manifest.rules.onError ? { onError: snapshot.manifest.rules.onError } : {}),
                    ...(failed ? { failures } : {}),
                    state: this.state(tenant, workflow),
                });
                if (applied.ok) this.keepState(tenant, workflow, applied.output);
                this.deps.log(applied.ok ? 'workflow applied' : 'workflow apply failed', { tenant, workflow, run: result.runId, status: result.status, ...(applied.ok ? {} : { error: applied.error }) });
            }
        } finally {
            rmSync(this.stepFile(tenant, workflow, step.runId), { force: true });
            this.release(tenant, workflow, step.object.key, step.runId);
        }
        const manifest = snapshot?.manifest;
        // 2.11: out of credit, another of its models with credit: the object again at once, as a chain, up to `maxSteps`.
        if (noCredit && manifest && step.step < manifest.rules.maxSteps && this.hasCredit(tenant, workflow, this.optionsFor(tenant, step.object)?.models)) {
            this.deps.log('workflow run out of credit, launched again', { tenant, workflow, object: step.object.key });
            const route = step.agent.includes('/') ? step.agent.split('/').slice(1).join('/') : step.agent;
            await this.launch(tenant, workflow, step.trigger, { type: 'credit', object: step.object.key, agent: route, ...(result.until ? { until: result.until } : {}) }, { key: step.object.key, agent: route, step: step.step + 1 })
                .catch((error: Error) => this.deps.log('workflow launch after credit failed', { tenant, workflow, error: error.message }));
            return;
        }
        // A source without events: the next step from the handoff of the agent, up to `maxSteps`.
        if (!manifest?.rules.chain || failed || !manifest.handoff || !object(result.output)) return;
        const next = result.output[manifest.handoff.to];
        if (typeof next !== 'string' || !next) return;
        if (step.step >= manifest.rules.maxSteps) {
            this.deps.log('workflow chain at its limit', { tenant, workflow, object: step.object.key, steps: step.step });
            return;
        }
        await this.launch(tenant, workflow, step.trigger, {
            type: 'chain', object: step.object.key, agent: next, output: result.output,
            ...(manifest.handoff.status && result.output[manifest.handoff.status] !== undefined ? { status: result.output[manifest.handoff.status] } : {}),
        }, { key: step.object.key, agent: next, step: step.step + 1 }).catch((error: Error) => this.deps.log('workflow chain failed', { tenant, workflow, error: error.message }));
    }

    /** 2.11: whether one of the models of an object is on a provider of the tenant with an account with credit. */
    private hasCredit(tenant: string, workflow: string, models: RunModel[] | undefined): boolean {
        if (!models?.length) return false;
        const scope = this.deps.scopeOf(tenant, workflow);
        if (!scope) return false;
        return offerOf(scope.keys, scope.exhausted).some((provider) => provider.available > 0 && models.some((item) => item.provider === provider.id));
    }

    // ── what the app hears ────────────────────────────────────────────────────────────────────────────────

    /** Where an app hears of the runs of its workflows; a secret made when none is given (said only now). */
    setNotify(app: string, given: unknown): { url: string | null; secret?: string } {
        if (!object(given)) throw new WorkflowError('invalid', 400);
        if (given.url === null) {
            rmSync(this.notifyFile(app), { force: true });
            return { url: null };
        }
        let url: URL;
        try {
            url = new URL(String(given.url ?? ''));
        } catch {
            throw new WorkflowError('invalid', 400, ['url must be an address https']);
        }
        if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))) throw new WorkflowError('invalid', 400, ['url must be an address https']);
        if (given.secret !== undefined && (typeof given.secret !== 'string' || given.secret.length < 32 || given.secret.length > 200)) throw new WorkflowError('invalid', 400, ['secret: 32 to 200 characters']);
        const made = typeof given.secret === 'string' ? undefined : randomBytes(32).toString('hex');
        writeJsonFile(this.notifyFile(app), { url: url.toString(), secret: given.secret ?? made });
        return { url: url.toString(), ...(made ? { secret: made } : {}) };
    }

    notifyOf(app: string): { url: string | null } {
        const saved = readJson<{ url?: string } | null>(this.notifyFile(app), null);
        return { url: saved?.url ?? null };
    }

    /** A change of a run of a workflow, to the app that owns it: signed (HMAC), tried again when it fails, in order. */
    private notify(record: RunRecord, event: 'started' | 'needs-approval' | 'apply-approval' | 'finished') {
        const workflow = record.origin?.workflow;
        if (!workflow) return;
        this.tell(workflow.split('/')[0]!, 'run', {
            event, tenant: record.tenant, runId: record.runId, status: record.status, origin: record.origin, at: new Date(this.now()).toISOString(),
            ...(event === 'finished' || event === 'needs-approval' || event === 'apply-approval' ? { result: record.result } : {}),
        });
    }

    /**
     * Something for an app at the address where it hears of the runner (`/v1/platform/notify`): signed (HMAC), tried
     * again when it fails, in order. `type` is the kind (`run` of a workflow, #39 `follow` of a follow-up closed).
     */
    tell(app: string, type: string, payload: Record<string, unknown>) {
        const target = readJson<{ url?: string; secret?: string } | null>(this.notifyFile(app), null);
        if (!target?.url || !target.secret) return;
        const event = typeof payload.event === 'string' ? payload.event : type;
        const body = JSON.stringify({ type, ...payload, ...(payload.at ? {} : { at: new Date(this.now()).toISOString() }) });
        const backoff = this.deps.notifyBackoffMs ?? NOTIFY_BACKOFF_MS;
        const send = async (attempt: number): Promise<void> => {
            const timestamp = String(Math.floor(this.now() / 1000));
            const signature = createHmac('sha256', target.secret!).update(`${timestamp}.${body}`).digest('hex');
            let ok = false;
            try {
                const response = await (this.deps.fetch ?? fetch)(target.url!, {
                    method: 'POST', body,
                    headers: { 'content-type': 'application/json', 'x-runner-event': type, 'x-runner-timestamp': timestamp, 'x-runner-signature': `sha256=${signature}` },
                    signal: AbortSignal.timeout(10_000),
                });
                ok = response.ok;
            } catch {
                ok = false;
            }
            if (ok) return;
            if (attempt >= backoff.length) {
                this.deps.log('notify given up', { app, type, event, ...(typeof payload.tenant === 'string' ? { tenant: payload.tenant } : {}), ...(typeof payload.runId === 'string' ? { run: payload.runId } : {}) });
                return;
            }
            await new Promise((resolve) => setTimeout(resolve, backoff[attempt]).unref?.());
            return send(attempt + 1);
        };
        const previous = this.outbox.get(app) ?? Promise.resolve();
        const next = previous.then(() => send(0));
        this.outbox.set(app, next);
        void next.finally(() => { if (this.outbox.get(app) === next) this.outbox.delete(app); });
        this.track(next);
    }
}
