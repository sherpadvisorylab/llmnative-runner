import { TenantConnections } from './connections.ts';
import { TenantProjects } from './projects.ts';
import { toolConnections } from './toolConnections.ts';
import { builtInPackages, githubIssuesConfig, isPackageOfBefore } from './githubIssues.ts';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { AccountsRegistry } from './accounts.ts';
import { AgentChats } from './agentChats.ts';
import { MachineServices, type DockerRun } from './services.ts';
import { DefaultsRegistry } from './defaults.ts';
import { ModelChoices } from './choices.ts';
import type { Updater } from './update.ts';
import { ServerChats, type ChatHost } from './chats.ts';
import { ClaudeAccounts } from './claudeAccounts.ts';
import { ServerCompletions } from './completions.ts';
import type { RunnerConfig } from './config.ts';
import { Credit } from './credit.ts';
import type { RunnerModule } from './modules.ts';
import { PlatformLimits } from './limits.ts';
import { Registry } from './registry.ts';
import { PackageError, PackageStore, TenantPackages, groupOf } from './packages.ts';
import { PackageRunner, type RunScope, type ToolHost } from './run.ts';
import { RunService } from './runs.ts';
import { Workflows } from './workflows.ts';
import { Follows } from './follows.ts';
import { ProviderModels } from './providerModels.ts';

// Everything the runner holds while it runs: its tenants and keys (registry), the accounts of every scope, and for
// each tenant its chats, answers and credit. One object, created by main.ts (or by a test with fakes).

export type Log = (line: string, details?: Record<string, unknown>) => void;

export type TenantRuntime = { chats: ServerChats; completions: ServerCompletions; credit: Credit };

export type RuntimeDeps = {
    config: RunnerConfig;
    host: ChatHost;
    log: Log;
    /** 2.14: the limits of the machine set by the platform; by default in `limits.json` of DATA_DIR, the environment under them. */
    limits?: PlatformLimits;
    /** 2.29 (#53): how the models of the providers are read; by default from their APIs. */
    providerModels?: ProviderModels;
    /** How a Claude subscription is signed in; by default `claude setup-token` in a container of the agent image. */
    claude?: (file: string) => ClaudeAccounts;
    /** Where the containers call the tools of a chat back, from inside the network; none: chats without tools. */
    toolsBase?: string;
    /** 2.5: the update of the runner by itself; none: updates by hand only. */
    updater?: Updater;
    /** Runner #25: Docker for the services of the machine; none: no services. */
    docker?: DockerRun;
    /** 2.7: the containers of the tools of the packages; none: tools do not run (agents "model" do). */
    tools?: ToolHost;
    /** 2.9: the clock of the schedules of the workflows (off in the tests, which call `tick`). */
    workflowClock?: boolean;
    /** 2.9: how the notifications to the apps are sent (a fake in the tests), and their waits between tries. */
    fetch?: typeof fetch;
    notifyBackoffMs?: number[];
    /** 2.10: how long a minute of `rules.runMinutes` is, ms (short in the tests). */
    workflowMinuteMs?: number;
    /** Runner #20: the wait before a repository at the CI gate is looked at again, ms (short in the tests). */
    gateAgainMs?: number;
    /** Runner #36: how long the approval of a call of a tool in an agent chat waits (tests); by default approvalWaitMs. */
    approvalWaitMs?: number;
    /** Runner #39: the clock of the follow-ups (off in the tests, which call `follows.tick`), and how often it looks. */
    followClock?: boolean;
    followTickMs?: number;
    now?: () => number;
};

/** The admin token of the machine: made at the first start (0600), read by the installer and the console. */
export function adminTokenOf(file: string): string {
    if (existsSync(file)) {
        const token = readFileSync(file, 'utf8').trim();
        if (token.length >= 32) return token;
    }
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const token = randomBytes(32).toString('hex');
    writeFileSync(file, `${token}\n`, { mode: 0o600 });
    return token;
}

export class Runtime {
    readonly registry: Registry;
    readonly accounts: AccountsRegistry;
    /** 2.4: the model and the effort of each provider a tenant starts with. */
    readonly defaults: DefaultsRegistry;
    /** 2.16: the models the tenants chose for the agents of their projects. */
    readonly choices: ModelChoices;
    /** 2.29 (#53): the models of the subscriptions, read from their providers (never a list in the code). */
    readonly providerModels: ProviderModels;
    /** 2.7: the packages of the apps, what each tenant switched on, and their runs. */
    readonly packages: PackageStore;
    readonly tenantPackages: TenantPackages;
    /** Runner #14: the connections of the tenants: their GitHub App, their memory. */
    readonly connections: TenantConnections;
    /** Runner #36: the configuration of the projects of the tenants, pushed by their apps for their tools. */
    readonly projects: TenantProjects;
    readonly runs: PackageRunner;
    /** 2.8: the runs in the background, their queue and their events. */
    readonly background: RunService;
    /** 2.9: the workflows: their triggers, their engine, what their apps hear. */
    readonly workflows: Workflows;
    /** Runner #22: the chats of the agents of the tenants, and what is kept of them. */
    readonly agentChats: AgentChats;
    /** Runner #39: the follow-ups (seguiti) of the tools. */
    readonly follows: Follows;
    /** Runner #25: the services of the machine (a memory next to the runner); none without Docker. */
    readonly services?: MachineServices;
    readonly deps: RuntimeDeps;
    /** 2.14: MAX_RUNS, AGENT_MEMORY, AGENT_CPUS as the platform set them (the environment under them). */
    readonly limits: PlatformLimits;
    private readonly tenants = new Map<string, TenantRuntime>();
    private readonly adminToken: string;
    /** The modules started (modules.ts): told when a tenant goes. */
    modules: RunnerModule[] = [];

    constructor(deps: RuntimeDeps) {
        this.deps = deps;
        const dir = deps.config.dataDir;
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        this.registry = new Registry(join(dir, 'registry.json'), deps.now);
        this.adminToken = adminTokenOf(join(dir, 'admin-token'));
        this.accounts = new AccountsRegistry(dir, deps.claude ?? ((file) => ClaudeAccounts.docker(file, deps.config.agentImage)));
        this.defaults = new DefaultsRegistry(dir);
        this.choices = new ModelChoices(dir);
        this.providerModels = deps.providerModels ?? new ProviderModels();
        this.packages = new PackageStore(dir, deps.now, builtInPackages(deps.config.version));
        this.tenantPackages = new TenantPackages(dir);
        this.connections = new TenantConnections(dir);
        this.projects = new TenantProjects(dir);
        this.limits = deps.limits ?? Runtime.limitsOf(deps.config);
        this.runs = new PackageRunner({
            store: this.packages,
            tenants: this.tenantPackages,
            tools: deps.tools ?? { run: async () => ({ code: 125, stdout: '', timedOut: false }) },
            images: deps.config.toolImages,
            maxToolsPerTenant: deps.config.maxToolsPerTenant,
            maxRuns: () => this.limits.current().maxRuns,
            // Runner #14: the hooks of a workflow `github-issues` get the connections of the tenant and the workflow of the package.
            typeConfig: (tenant, manifest) => githubIssuesConfig(manifest, this.connections.values(tenant, 'github'), this.connections.values(tenant, 'memory'), this.packageOfBefore(tenant)),
            // Runner #36: the tools get the connections and the project they ask for.
            toolEnv: toolConnections({ connections: this.connections, projects: this.projects, ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(deps.now ? { now: deps.now } : {}) }),
            // Runner #39: a tool that asks to be followed.
            follow: (tenant, tool, context, given) => this.follows.request(tenant, tool, context, given),
            log: deps.log,
            ...(deps.now ? { now: deps.now } : {}),
        });
        this.background = new RunService({
            dataDir: dir,
            runner: this.runs,
            log: deps.log,
            maxQueuedPerTenant: deps.config.maxQueuedPerTenant,
            retentionDays: deps.config.runRetentionDays,
            workspaceTtlHours: deps.config.workspaceTtlHours,
            ...(deps.now ? { now: deps.now } : {}),
        });
        if (deps.docker) {
            this.services = new MachineServices({
                docker: deps.docker, backupDir: deps.config.backupDir, keep: deps.config.backupKeep, image: deps.config.serviceImage, log: deps.log,
                ...(deps.now ? { now: deps.now } : {}),
            });
        }
        this.agentChats = new AgentChats({
            dataDir: dir,
            runner: this.runs,
            choice: (tenant, key) => this.choices.find(tenant, key),
            log: deps.log,
            ...(deps.now ? { now: deps.now } : {}),
            ...(deps.approvalWaitMs ? { approvalWaitMs: deps.approvalWaitMs } : {}),
        });
        this.workflows = new Workflows({
            dataDir: dir,
            store: this.packages,
            tenants: this.tenantPackages,
            connections: this.connections,
            runner: this.runs,
            runs: this.background,
            scopeOf: (tenant, workflow) => this.runScope(tenant, { key: `workflow:${workflow}`, label: { app: workflow.split('/')[0]! } }),
            tenantIds: () => this.registry.tenants().map((tenant) => tenant.id),
            ...(deps.config.publicUrl ? { publicUrl: deps.config.publicUrl } : {}),
            webhooksPerMinute: deps.config.webhooksPerMinute,
            log: deps.log,
            ...(deps.fetch ? { fetch: deps.fetch } : {}),
            ...(deps.notifyBackoffMs ? { notifyBackoffMs: deps.notifyBackoffMs } : {}),
            ...(deps.workflowMinuteMs ? { minuteMs: deps.workflowMinuteMs } : {}),
            ...(deps.gateAgainMs ? { gateAgainMs: deps.gateAgainMs } : {}),
            ...(deps.now ? { now: deps.now } : {}),
        });
        // Runner #14: the GitHub App and the memory a tenant gave the package `playbook` become its connections, once.
        for (const done of this.connections.fromPackageOfBefore(this.registry.tenants().map((tenant) => tenant.id), (tenant) => this.packageOfBefore(tenant))) {
            deps.log('connections from the package playbook', done);
        }
        this.follows = new Follows({
            dataDir: dir,
            call: async (record, context) => {
                const scope = this.runScope(record.tenant, { key: `follow:${record.id}`, label: { ...(record.app ? { app: record.app } : {}), ...(record.project ? { project: record.project } : {}) } });
                if (!scope) return { status: 'error', error: 'no-tenant' };
                try {
                    const ran = await this.runs.run({ kind: 'tool', name: record.tool, input: record.input, context }, scope);
                    return { status: ran.status, ...(ran.output !== undefined ? { output: ran.output } : {}), ...(ran.error ? { error: ran.error } : {}) };
                } catch (error) {
                    return { status: 'error', error: error instanceof PackageError ? error.message : 'failed' };
                }
            },
            check: (tenant, tool) => {
                const view = this.packages.view('tool', tool, tenant);
                if (!view) return 'no-package';
                if (view.status !== 'ready') return view.status;
                return this.packages.isBuiltIn('tool', tool) || this.tenantPackages.isActive(tenant, 'tool', tool) ? undefined : 'not-active';
            },
            // The apps of its tool (those that installed its package) hear when it closes, at their notify address.
            closed: (record) => {
                const stored = this.packages.record('tool', record.tool, record.tenant);
                const apps = new Set(stored?.installedBy.map((item) => item.app) ?? []);
                if (!apps.size) apps.add(groupOf(record.tool));
                for (const app of apps) this.workflows.tell(app, 'follow', { event: record.status, tenant: record.tenant, follow: this.follows.view(record) });
            },
            log: deps.log,
            ...(deps.now ? { now: deps.now } : {}),
            ...(deps.followTickMs ? { tickMs: deps.followTickMs } : {}),
        });
        this.workflows.start({ clock: deps.workflowClock !== false });
        if (deps.followClock !== false) this.follows.start();
    }

    /** Runner #14: what a tenant gave the package `playbook` of before (its GitHub App, its memory, its rules); none: nothing. */
    packageOfBefore(tenant: string): Record<string, string> | undefined {
        for (const record of this.packages.list().filter(isPackageOfBefore)) {
            const values = this.tenantPackages.config(tenant, record.name);
            if (values.appId) return values;
        }
        return undefined;
    }

    /** 2.9: what a run of a package works with, for a tenant (its accounts, no person) and who asked it. */
    runScope(tenant: string, who: RunScope['who']): RunScope | undefined {
        const runtime = this.tenant(tenant);
        if (!runtime) return undefined;
        const scope = { tenant, ...(who.user ? { user: who.user } : {}) };
        return { tenant, completions: runtime.completions, chats: runtime.chats, keys: this.accounts.keysFor(scope), exhausted: runtime.credit.exhausted, resetOf: runtime.credit.resetOf, defaults: this.defaults.of(tenant), who };
    }

    get config() {
        return this.deps.config;
    }

    isAdmin(bearer: string): boolean {
        const given = Buffer.from(bearer);
        const expected = Buffer.from(this.adminToken);
        return given.length === expected.length && timingSafeEqual(given, expected);
    }

    /** The chats, answers and credit of a tenant of the registry; none for an unknown one. */
    tenant(id: string): TenantRuntime | undefined {
        if (!this.registry.tenant(id)) return undefined;
        let runtime = this.tenants.get(id);
        if (!runtime) {
            const { config, host, log, toolsBase, now } = this.deps;
            const credit = new Credit(join(config.dataDir, 'tenants', id, 'credit.json'), now);
            const keys = (user?: string) => this.accounts.keysFor({ tenant: id, ...(user ? { user } : {}) });
            const chats = new ServerChats({
                tenant: id,
                models: this.providerModels,
                image: config.agentImage,
                host,
                keys,
                log,
                credit,
                ...(now ? { now } : {}),
                maxChats: config.maxChatsPerTenant,
                ...(toolsBase ? { toolsUrl: (chat: string) => `${toolsBase}/v1/internal/${id}/chats/${chat}/tool` } : {}),
            });
            const completions = new ServerCompletions({
                tenant: id,
                models: this.providerModels,
                image: config.agentImage,
                host,
                keys,
                log,
                credit: { exhausted: credit.exhausted, spent: credit.spent, until: credit.resetOf },
                ...(now ? { now } : {}),
                parallel: config.maxCompletionsPerTenant,
            });
            this.tenants.set(id, runtime = { chats, completions, credit });
        }
        return runtime;
    }

    /** Takes a tenant off: its chats closed, its keys gone, its accounts kept on disk until removed by hand. */
    async removeTenant(id: string): Promise<boolean> {
        for (const module of this.modules) await Promise.resolve(module.removeTenant?.(id)).catch((error: Error) => this.deps.log('module removeTenant failed', { module: module.name, error: error.message }));
        await this.tenants.get(id)?.chats.closeAll();
        this.tenants.delete(id);
        this.accounts.forget(id);
        this.workflows.forgetTenant(id);
        this.follows.forgetTenant(id);
        return this.registry.removeTenant(id);
    }

    /** Lets a tenant go from memory (its chats closed), keeping it in the registry and on disk: before it moves. */
    async release(id: string): Promise<void> {
        await this.tenants.get(id)?.chats.closeAll();
        this.tenants.delete(id);
        this.accounts.forget(id);
    }

    /** 2.14: the limits of the machine of a config: those saved in its DATA_DIR over those of its environment. */
    static limitsOf(config: RunnerConfig): PlatformLimits {
        return new PlatformLimits(join(config.dataDir, 'limits.json'), {
            ...(config.maxRuns ? { maxRuns: config.maxRuns } : {}),
            ...(config.agentMemory ? { agentMemory: config.agentMemory } : {}),
            ...(config.agentCpus ? { agentCpus: config.agentCpus } : {}),
        });
    }

    /** How busy the runner is, every tenant together. */
    load() {
        const all = [...this.tenants.values()];
        return {
            chats: all.reduce((sum, tenant) => sum + tenant.chats.load.open, 0),
            answering: all.reduce((sum, tenant) => sum + tenant.chats.load.busy, 0),
            completions: all.reduce((sum, tenant) => sum + tenant.completions.load, 0),
            tools: this.runs.load,
            maxChats: this.deps.config.maxChats,
            // 2.13: the agents of the runs at work, against MAX_RUNS (none: no limit of the machine).
            runs: this.runs.harnessLoad,
            ...(this.limits.current().maxRuns ? { maxRuns: this.limits.current().maxRuns } : {}),
        };
    }

    /** How many people of a tenant have accounts of their own here. */
    usersWithAccounts(tenant: string): number {
        const dir = join(this.deps.config.dataDir, 'tenants', tenant, 'accounts', 'users');
        if (!existsSync(dir)) return 0;
        return readdirSync(dir).filter((user) => this.accounts.of({ tenant, user: Buffer.from(user, 'base64url').toString() }).list().length > 0).length;
    }

    /** Closes the chats idle for long, of every tenant. */
    async sweep() {
        for (const tenant of this.tenants.values()) await tenant.chats.sweep();
        this.background.sweep();
        this.agentChats.sweep((tenant, id) => !!this.tenants.get(tenant)?.chats.has(id, undefined));
    }

    async stop() {
        this.workflows.stop();
        this.follows.stop();
        for (const tenant of this.tenants.values()) await tenant.chats.closeAll();
    }
}
