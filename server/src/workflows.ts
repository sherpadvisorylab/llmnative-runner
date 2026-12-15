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
//
// 2.10 (runner #7, phase R4): `prepare` gives the container of the agent a repository and variables (never kept: not in
// a step, an event, a log); `group` and `rules.maxPerGroup` keep the runs of a group few; `rules.failuresToError`
// lets an object fail a few times before `apply` gets `onError`; `rules.runMinutes` stops a run too long.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isAgent, isProject, ModelChoices, tenantDefaultModel, type ChoiceKey } from './choices.ts';
import { cronMatches, isTimeZone, parseCron, partsIn } from './cron.ts';
import { FULL_NAME, PackageStore, type ActivePackages, type PackageSnapshot, type TenantPackages, type WorkflowManifest, type WorkflowRules, type WorkflowTrigger } from './packages.ts';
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
};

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
    /** How long a minute of `rules.runMinutes` is, ms (the tests make it short). */
    minuteMs?: number;
};

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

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

    private snapshot(workflow: string): Snapshot | undefined {
        const snapshot = this.deps.store.snapshot('workflow', workflow);
        return snapshot?.manifest.kind === 'workflow' ? snapshot as Snapshot : undefined;
    }

    private agentName(snapshot: Snapshot, agent: string): string | undefined {
        const owner = snapshot.record.owner;
        const full = PackageStore.toolName(owner, agent);
        return snapshot.manifest.agents.map((item) => PackageStore.toolName(owner, item)).find((item) => item === full);
    }

    /** What a tenant misses to switch on the workflows of `active`: their agents, tools and configuration. */
    problems(tenant: string, active: ActivePackages): string[] {
        const problems: string[] = [];
        for (const workflow of active.workflows) {
            const view = this.deps.store.view('workflow', workflow);
            const snapshot = this.snapshot(workflow);
            if (!view || !snapshot) {
                problems.push(`${workflow}: no workflow`);
                continue;
            }
            if (view.status === 'broken') problems.push(`${workflow}: ${view.problem ?? 'broken'}`);
            const owner = snapshot.record.owner;
            for (const agent of snapshot.manifest.agents.map((item) => PackageStore.toolName(owner, item))) {
                if (!active.agents.includes(agent)) problems.push(`${workflow}: agent ${agent} not active`);
                const manifest = this.deps.store.record('agent', agent)?.manifest;
                if (manifest?.kind === 'agent') for (const tool of manifest.tools.map((item) => PackageStore.toolName(this.deps.store.record('agent', agent)!.owner, item))) {
                    if (!active.tools.includes(tool)) problems.push(`${workflow}: tool ${tool} of ${agent} not active`);
                }
            }
            for (const tool of snapshot.manifest.tools.map((item) => PackageStore.toolName(owner, item))) if (!active.tools.includes(tool)) problems.push(`${workflow}: tool ${tool} not active`);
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
        for (const workflow of this.deps.tenants.active(tenant).workflows) {
            const snapshot = this.snapshot(workflow);
            for (const trigger of snapshot?.manifest.triggers ?? []) {
                if (trigger.type !== 'webhook' || hooks.some((hook) => hook.tenant === tenant && hook.workflow === workflow && hook.trigger === trigger.id)) continue;
                hooks.push({ id: `wh_${randomBytes(24).toString('base64url')}`, tenant, workflow, trigger: trigger.id });
                added = true;
            }
        }
        if (added) writeJsonFile(this.hooksFile(), { hooks });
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
    }

    private activeSnapshot(tenant: string, workflow: string): Snapshot {
        if (!FULL_NAME.test(workflow)) throw new WorkflowError('no-package', 404);
        const snapshot = this.snapshot(workflow);
        if (!snapshot) throw new WorkflowError('no-package', 404);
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
        const snapshot = this.snapshot(workflow);
        if (!snapshot) throw new WorkflowError('no-package', 404);
        const active = this.deps.tenants.isActive(tenant, 'workflow', workflow);
        return {
            name: workflow, version: snapshot.record.version, label: snapshot.manifest.label, active,
            triggers: active ? this.triggerViews(tenant, workflow, snapshot) : snapshot.manifest.triggers.map((trigger) => ({ id: trigger.id, type: trigger.type, enabled: false })),
            config: this.deps.tenants.configView(tenant, workflow, snapshot.manifest.config),
            pendingApplies: this.steps(tenant, workflow).filter((step) => step.status === 'awaiting-apply').map((step) => ({ runId: step.runId, key: step.object.key, agent: step.agent })),
            rules: this.rulesView(tenant, workflow, snapshot.manifest),
        };
    }

    list(tenant: string): WorkflowView[] {
        return this.deps.store.list().filter((item) => item.kind === 'workflow').map((item) => this.view(tenant, item.name));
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
        if (!hook || !this.deps.tenantIds().includes(hook.tenant) || !this.deps.tenants.isActive(hook.tenant, 'workflow', hook.workflow)) return 404;
        const snapshot = this.snapshot(hook.workflow);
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
                const snapshot = this.snapshot(workflow);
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

    /** An event of a trigger: `select`, then for each object its route, its claim and the run of its agent. */
    async launch(tenant: string, workflow: string, trigger: string, event: unknown, chain?: { key: string; agent: string; step: number }): Promise<WorkflowLaunch> {
        const snapshot = this.activeSnapshot(tenant, workflow);
        const { manifest } = snapshot;
        const scope = this.deps.scopeOf(tenant, workflow);
        if (!scope) throw new WorkflowError('no-tenant', 404);
        const selected = await this.deps.runner.hook(tenant, snapshot, 'select', {
            hook: 'select', trigger, event, state: this.state(tenant, workflow), ...(chain ? { step: chain.step } : {}),
        });
        if (!selected.ok) {
            this.deps.log('workflow select failed', { tenant, workflow, trigger, error: selected.error });
            throw new WorkflowError('select-failed', 502, [selected.error]);
        }
        this.keepState(tenant, workflow, selected.output);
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
                ...(Array.isArray(hold) ? { holdTools: hold.map((tool) => PackageStore.toolName(snapshot.record.owner, tool)) } : {}),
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
        writeJsonFile(this.stepFile(tenant, workflow, record.runId), { ...step, runId: record.runId });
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
        const snapshot = this.snapshot(step.workflow);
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
        const snapshot = this.snapshot(workflow);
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
                    run: { runId: result.runId, status: result.status, ...(result.output !== undefined ? { output: result.output } : {}), ...(result.error ? { error: result.error } : {}), ...(result.writes ? { writes: result.writes } : {}), ...(result.until ? { until: result.until } : {}) },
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
        const app = workflow.split('/')[0]!;
        const target = readJson<{ url?: string; secret?: string } | null>(this.notifyFile(app), null);
        if (!target?.url || !target.secret) return;
        const body = JSON.stringify({
            type: 'run', event, tenant: record.tenant, runId: record.runId, status: record.status, origin: record.origin, at: new Date(this.now()).toISOString(),
            ...(event === 'finished' || event === 'needs-approval' || event === 'apply-approval' ? { result: record.result } : {}),
        });
        const backoff = this.deps.notifyBackoffMs ?? NOTIFY_BACKOFF_MS;
        const send = async (attempt: number): Promise<void> => {
            const timestamp = String(Math.floor(this.now() / 1000));
            const signature = createHmac('sha256', target.secret!).update(`${timestamp}.${body}`).digest('hex');
            let ok = false;
            try {
                const response = await (this.deps.fetch ?? fetch)(target.url!, {
                    method: 'POST', body,
                    headers: { 'content-type': 'application/json', 'x-runner-event': 'run', 'x-runner-timestamp': timestamp, 'x-runner-signature': `sha256=${signature}` },
                    signal: AbortSignal.timeout(10_000),
                });
                ok = response.ok;
            } catch {
                ok = false;
            }
            if (ok) return;
            if (attempt >= backoff.length) {
                this.deps.log('notify given up', { app, tenant: record.tenant, run: record.runId, event });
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
