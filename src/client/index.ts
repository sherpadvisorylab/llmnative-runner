// @llmnative/runner/client — the client of the API v1 of the LLMNative Runner, for the browser and for Node.
//
// A key never belongs in the browser of the people of a tenant: a host app talks to the runner from its backend
// (`createRunnerProxy` forwards the requests of its signed-in people, adding the key, the tenant and the person),
// and its pages use `RunnerClient` against that backend. The console of the runner and a personal app with a key of
// its own use `RunnerClient` directly.

/** The providers paid by use whose API key the runner keeps and opencode runs (ids of @llmnative/react). */
export const RUNNER_KEY_PROVIDERS = ['anthropic', 'openai', 'gemini', 'mistral', 'deepseek', 'openrouter'] as const;
export type RunnerKeyProvider = (typeof RUNNER_KEY_PROVIDERS)[number];
export type RunnerProvider = 'claude-code' | 'opencode-go' | 'opencode' | RunnerKeyProvider;
export type RunnerPermission = 'complete' | 'chat' | 'chat:tools' | 'accounts' | 'accounts:tenant' | 'act-as-user' | 'keys' | 'modules' | 'packages:tenant' | 'run';

export type RunnerAccount = {
    provider: RunnerProvider;
    id: string;
    label?: string;
    /** When it was connected. */
    at: string;
    scope: 'user' | 'tenant';
    /** Out of credit until then (the limit of a subscription); absent when it has credit. */
    noCreditUntil?: string;
};

export type RunnerModels = {
    /** `models`: what a subscription serves, read from its provider (2.29: families for Claude Code); empty for a provider by use, which runs any model the client names. */
    providers: Array<{ id: RunnerProvider; kind: 'subscription' | 'usage'; models: string[]; accounts: number; available: number; yours: number; tenant: number;
        /** 2.29 (#53), `claude-code` only: the latest id of each family, as Anthropic lists them to the account (`{ opus: 'claude-opus-5-6' }`). */
        resolved?: Record<string, string>;
        /** 2.29 (#53): the models of the subscription could not be read from its provider (`models` is then empty). */
        error?: 'models-unavailable' }>;
};

/** A tenant: an organization (2.0), shared by the apps that work for it. `platforms`: the platform keys that see it. */
export type RunnerTenant = { id: string; name: string; createdAt: string; usersWithAccounts?: number; platforms?: string[] };
export type RunnerKey = {
    id: string;
    kind: 'platform' | 'project';
    tenant?: string;
    /** Platform keys (2.0): the app that connected with it; it sees the tenants it made and those granted to it. */
    app?: string;
    /** Platform keys before 2.0: the project whose tenants (`<project>`, `<project>-…`) it owns. */
    project?: string;
    name: string;
    permissions: RunnerPermission[];
    createdAt: string;
    expiresAt: string | null;
};
/** An app asked for an organization another app made: the admin grants it in the console, or not. */
export type RunnerGrantRequest = { id: string; tenant: string; key: string; keyName: string; app?: string; createdAt: string };
/** The 2.0 migration of the tenants: what moves (`<app>-<org>` → `<org>`), what stays and why. */
export type RunnerTenantMigration = {
    applied: boolean;
    moves: Array<{ from: string; to: string; merge: boolean; platforms: string[] }>;
    skipped: Array<{ tenant: string; reason: 'needs-name' | 'invalid' | 'same' }>;
    keys: string[];
};
/** Who a platform key is for: an app (2.0), or, as a string, the project of the keys before 2.0. */
export type RunnerPlatformScope = string | { app?: string; project?: string };
const scopeOf = (scope?: RunnerPlatformScope) => (typeof scope === 'string' ? { project: scope } : { ...(scope?.app ? { app: scope.app } : {}), ...(scope?.project ? { project: scope.project } : {}) });

/** An update of the runner by itself (2.5): running, done, or failed with why (the previous version back). */
export type RunnerUpdate = { status: 'running' | 'done' | 'failed'; from: string; to: string; at: string; error?: 'pull' | 'unhealthy' | 'start' };

/** 2.18 (#13): the image of a runner built FROM llmnative-runner, with its own releases (`version`: its, not the base's). */
export type RunnerImage = { repository: string; version: string };

export type RunnerStatus = {
    version: string;
    /** 2.18: a runner built FROM llmnative-runner: its image; its updates take versions of it. */
    image?: RunnerImage;
    agentImage: string;
    /** 2.5: whether it can update itself (a compose install), and how its last update went. */
    updatable?: boolean;
    update?: RunnerUpdate;
    url?: string;
    /** The app of the platform key asking (2.0): the tenants listed are those it sees. */
    app?: string;
    /** The project of the platform key asking, before 2.0. */
    project?: string;
    /** 2.13: `runs`, the agents of the runs at work; `maxRuns`, MAX_RUNS when set. */
    load: { chats: number; answering: number; completions: number; maxChats: number; runs?: number; maxRuns?: number };
    machine: { totalBytes: number; availableBytes: number; cpus: number };
    /** Runner #25: the services of the machine the key sees. */
    services?: Array<{ name: string; state: string }>;
    /** 2.14: the limits of the machine in force. */
    limits?: RunnerLimits;
    tenants: RunnerTenant[];
};

/**
 * 2.14: the limits of the machine: the agents of the runs at once (MAX_RUNS), the memory (`512m`, `3g`) and the cores
 * (in halves) of each agent. `null`: no limit; `source`: saved by a platform, from the environment, or none.
 */
export type RunnerLimits = {
    maxRuns: number | null;
    agentMemory: string | null;
    agentCpus: number | null;
    source: Record<'maxRuns' | 'agentMemory' | 'agentCpus', 'saved' | 'environment' | 'none'>;
    environment: { maxRuns?: number; agentMemory?: string; agentCpus?: number };
};
/** What `setLimits` changes: a value saves it, `null` goes back to the environment, a field left out stays. */
export type RunnerLimitsPatch = { maxRuns?: number | null; agentMemory?: string | null; agentCpus?: number | null };

/** A pairing request made by a platform: `request` is its secret (keep it in the backend), `code` is shown on both sides. */
export type RunnerPairingRequest = { request: string; code: string; approveUrl: string; expiresAt: string; interval: number };
export type RunnerPairingPoll = { status: 'pending' | 'denied' | 'expired' } | { status: 'approved'; key: string; record: RunnerKey; version: string };
export type RunnerPairingRequestView = { code: string; name: string; app?: string; project?: string; from?: string; createdAt: string; expiresAt: string };
export type RunnerHealth = { ok: boolean; version: string; image?: RunnerImage; chats: number; answering: number; completions: number; maxChats: number; tools?: number };

// ── Packages (2.7) ─────────────────────────────────────────────────────────────────────────────────────────
export type RunnerPackageKind = 'agent' | 'tool' | 'workflow';
export type RunnerPackageConfigField = { name: string; label?: string; secret: boolean; required: boolean };
export type RunnerToolManifest = {
    kind: 'tool'; name: string; version: string; description: string; runtime: 'node24' | 'python3'; command: string[];
    inputSchema: Record<string, unknown>; outputSchema: Record<string, unknown>; effect: 'read' | 'write'; network: string[];
    config: RunnerPackageConfigField[]; timeoutSeconds: number;
    /** Runner #36: in an agent chat a person approves each call first (a tool that writes only). */
    approval?: 'person';
    /** Runner #36: the connections of the tenant it gets (RUNNER_TOOL_CONNECTIONS): GitHub as a token of one call. */
    connections?: Array<'github' | 'memory' | 'google'>;
    /** Runner #36: with `connections: ["github"]`, the permissions of its token, limited to the repository of the project. */
    github?: Record<string, 'read' | 'write'>;
    /** Runner #36: it gets the configuration of the project of its chat or run (RUNNER_PROJECT). */
    project?: true;
    /** Runner #36: its output shown in the chat as a card (`tool-result`). */
    display?: 'card';
};
export type RunnerAgentManifest = {
    kind: 'agent'; name: string; version: string; label: string; description: string; execution: 'model' | 'harness';
    defaults: { provider?: string; model?: string; effort?: string; threshold?: number };
    commands: Array<{ name: string; summary: string; instruction: string; inputSchema: Record<string, unknown>; outputSchema: Record<string, unknown> }>;
    tools: string[];
    /** 2.12: `false` = an agent of a workflow only: the apps do not offer it in their chats. */
    chat?: false;
};
/** 2.9: what starts a workflow. */
export type RunnerWorkflowTrigger =
    | { id: string; type: 'webhook' }
    | { id: string; type: 'schedule'; cron: string; timezone?: string }
    | { id: string; type: 'run' };
/** 2.9: a workflow: hooks (`verify`, `select`, `apply`) in containers, triggers, routing, rules. */
export type RunnerWorkflowManifest = {
    kind: 'workflow'; name: string; version: string; label: string; description: string; runtime: 'node24' | 'python3';
    /** 2.10: `prepare` gives the container of the agent a repository and variables. */
    hooks: { verify?: string[]; select: string[]; apply?: string[]; prepare?: string[] }; network: string[]; config: RunnerPackageConfigField[]; timeoutSeconds: number;
    triggers: RunnerWorkflowTrigger[];
    routing: Array<{ state: string; agent: string; command?: string }>;
    handoff?: { to: string; status?: string };
    rules: {
        claimMinutes: number; maxObjects: number; onError?: string; chain: boolean; maxSteps: number; holdWrites: boolean | string[]; approveApply: boolean;
        /** 2.10: runs at once per group of objects; failed runs in a row before `onError`; the longest run, minutes. */
        maxPerGroup?: number; failuresToError?: number; runMinutes?: number;
    };
    agents: string[]; tools: string[];
};
/** Runner #33: an app that uses a package, with the version it registered and when. */
export type RunnerPackageInstallation = { app: string; version: string; at: string };
/**
 * A package of the catalog. Runner #33: `name` is its identity, `<group>/<name>`; `installedBy` the apps that use it;
 * `tenant` the tenant whose copy it is. `owner` (deprecated): the asking app when it uses it, else the first that does.
 */
export type RunnerPackage = {
    kind: RunnerPackageKind; name: string; owner: string; version: string; digest: string; size: number; registeredAt: string;
    installedBy: RunnerPackageInstallation[]; tenant?: string;
    status: 'ready' | 'broken'; problem?: string; manifest: RunnerToolManifest | RunnerAgentManifest | RunnerWorkflowManifest;
};
/** Runner #33: the path of a package name, `<name>` or `<group>/<name>`, each part encoded. */
const packagePath = (name: string) => name.split('/').map(encodeURIComponent).join('/');
/** `workflows` from 2.9 (the runner gives it always; a list without it switches every workflow off). */
export type RunnerActivePackages = { agents: string[]; tools: string[]; workflows?: string[] };
/** 2.9: a workflow for the tenant: whether it is on, the address of its webhooks, its times, an `apply` waiting. */
export type RunnerWorkflowTriggerView = { id: string; type: RunnerWorkflowTrigger['type']; url?: string; path?: string; cron?: string; default?: string; timezone?: string; enabled: boolean };
export type RunnerWorkflowView = {
    name: string; version: string; label: string; active: boolean; triggers: RunnerWorkflowTriggerView[]; config: RunnerToolConfigView;
    pendingApplies: Array<{ runId: string; key: string; agent: string }>;
    /** 2.15: the rules the tenant may change, as they hold for it. */
    rules?: RunnerWorkflowRules;
    /**
     * #14: a workflow `github-issues`: the workflow of its repositories, its agents, the repositories of it written for a
     * contract the runner does not know (never worked until updated), the contracts it knows.
     */
    githubIssues?: { workflowId: string; team: Array<{ id: string; name: string }>; contract: string[]; contracts: number[] };
};

/** #14: the type of workflow of the runner that works the issues of GitHub (docs/github-issues.md). */
export const GITHUB_ISSUES = 'github-issues';
/** #14: the versions of the contract with the repositories (`contract` of `.playbook/dispatch.json`; none: 1) the runner knows. */
export const GITHUB_ISSUES_CONTRACTS: readonly number[] = [1];
/** #14: the connections of a tenant: its GitHub App, its memory; #39 a Google service account, read only. */
export type RunnerConnectionName = 'github' | 'memory' | 'google';
/** #14: a connection of the tenant: names only, never a value; `github` with its one address and the events no workflow took. */
export type RunnerConnectionView = {
    name: RunnerConnectionName;
    fields: Array<{ name: string; label?: string; secret: boolean; required: boolean; given: boolean }>;
    missing: string[];
    complete: boolean;
    webhook?: { path: string; url?: string } | null;
    events?: { unrouted: number; contract: number; last?: { repository: string; reason: 'unrouted' | 'contract'; at: string } };
};
/**
 * 2.15: the rules of a workflow for a tenant: how long a run may last (minutes; null: no limit), the failed runs in a row
 * before `onError`, the runs at once in a group (null: no limit); where each comes from; the manifest's; `claimMinutes`,
 * the most `runMinutes` may be.
 */
export type RunnerWorkflowRules = {
    runMinutes: number | null;
    failuresToError: number;
    maxPerGroup: number | null;
    source: Record<'runMinutes' | 'failuresToError' | 'maxPerGroup', 'tenant' | 'manifest'>;
    manifest: { runMinutes: number | null; failuresToError: number; maxPerGroup: number | null };
    claimMinutes: number;
};
/** 2.15: a whole number of the tenant, `null` the manifest's again; a rule left out stays. */
export type RunnerWorkflowRulesPatch = { runMinutes?: number | null; failuresToError?: number | null; maxPerGroup?: number | null };
/** 2.9: what a run of a workflow started: a run for each object, or why not. */
export type RunnerWorkflowLaunch = {
    launched: Array<{ key: string; runId: string; agent: string; command?: string }>;
    /** 2.10: `group` (its group full, `rules.maxPerGroup`), `prepare-failed` (no run: `apply` got `onError`). */
    skipped: Array<{ key: string; reason: 'claimed' | 'no-route' | 'unknown-agent' | 'invalid' | 'limit' | 'group' | 'prepare-failed' }>;
};
/** 2.9: where a run of a workflow comes from. */
/** 2.17: `choice`, the project and the agent whose model choice the run takes (a workflow object that names one). */
export type RunnerRunOrigin = { workflow: string; trigger: string; object?: string; step?: number; choice?: { project: string; agent: string } };
/** 2.9: what the app hears at its address (a POST, `x-runner-signature: sha256=<HMAC of "<x-runner-timestamp>.<body>">`). */
export type RunnerNotification = {
    type: 'run'; event: 'started' | 'needs-approval' | 'apply-approval' | 'finished'; tenant: string; runId: string;
    status: RunnerRunRecord['status']; origin: RunnerRunOrigin; at: string; result?: RunnerRun;
};
/**
 * Runner #39: a follow-up (seguito) of a tool: the runner calls `tool` again every `everySeconds` until it answers
 * `settled: true`, its time is over (`until`, one last call with `followExpired`) or it failed 5 times in a row.
 */
export type RunnerFollowStatus = 'open' | 'settled' | 'expired' | 'failed' | 'stopped';
export type RunnerFollow = {
    id: string; tenant: string; tool: string; everySeconds: number; since: string; until: string; next?: string;
    calls: number; errors: number; status: RunnerFollowStatus;
    app?: string; project?: string; user?: string; approvedBy?: string; closedAt?: string;
    /** What the tool said when it settled it. */
    outcome?: unknown;
    /** The code of the last error of a call (`exit`, `timeout`, `invalid-output`, `needs-config`, `no-project`…). */
    error?: string;
};
/** Runner #39: what a tool answers to be followed (`follow` of its output, taken off what the agent sees). */
export type RunnerFollowRequest = { tool: string; input?: Record<string, unknown>; everySeconds: number; forMinutes: number };
/** Runner #39: a follow-up closed, to the app it comes from (`x-runner-event: follow`), signed as RunnerNotification. */
export type RunnerFollowNotification = { type: 'follow'; event: Exclude<RunnerFollowStatus, 'open'>; tenant: string; follow: RunnerFollow; at: string };
/** What the app hears at its address: a run of a workflow, or (#39) a follow-up closed. */
export type RunnerAppNotification = RunnerNotification | RunnerFollowNotification;
export type RunnerToolConfigView = { fields: Array<RunnerPackageConfigField & { given: boolean }>; missing: string[] };
/** 2.11: a model of a run, on a provider. */
export type RunnerRunModel = { provider: string; model: string; effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' };
export type RunnerRunRequest = {
    kind: Exclude<RunnerPackageKind, 'workflow'>; name: string; command?: string; input: Record<string, unknown>; context?: RunnerLaunchContext;
    options?: {
        provider?: string; model?: string; effort?: string; threshold?: number;
        /**
         * 2.11: the models of the run in order, first the preferred (1 to 10): the first whose provider is connected with
         * credit; all of them out of credit, the run ends `no-credit` with `until`. It wins over `provider` and `model`.
         */
        models?: RunnerRunModel[];
        /** 2.8: the writes of its tools wait for a person (with `wait` or `async` only; there, so by default unless `false`). */
        holdWrites?: boolean;
        /**
         * 2.9, instead of `holdWrites`: `auto`, the run does not stop for a person (its writes run at once and stay in
         * `writes` with `approvedBy: "auto"`); `hold`, they wait for a person (with `wait` or `async` only).
         */
        writes?: 'auto' | 'hold';
        /** 2.8: a person follows the run and approves each write as it comes (with `wait` or `async` only). */
        interactive?: boolean;
        /** 2.8: the work area of an agent "harness" kept between the runs of this session. */
        session?: string;
    };
};
/** 2.8: a write a tool of an agent proposed, held for a person. */
export type RunnerHeldWrite = { id: string; tool: string; input: Record<string, unknown>; status: 'pending' | 'done' | 'failed' | 'rejected'; output?: unknown; error?: string; reason?: string; approvedBy?: 'auto' };
export type RunnerRunStatus = 'ok' | 'below-threshold' | 'no-credit' | 'needs-approval' | 'cancelled' | 'error';
export type RunnerRun = {
    runId: string; status: RunnerRunStatus; output?: unknown; error?: string; problems?: string[];
    usage?: RunnerUsage; paidBy?: RunnerPaidBy; model?: string; resolvedModel?: string; until?: string;
    /** 2.8: the writes held for a person, and what became of them. */
    writes?: RunnerHeldWrite[];
};
/** 2.8: a run in the background, as the runner keeps it. */
export type RunnerRunRecord = {
    runId: string; tenant: string; user?: string; kind: RunnerPackageKind; name: string; command?: string;
    status: 'queued' | 'running' | RunnerRunStatus; createdAt: string; startedAt?: string; endedAt?: string; result?: RunnerRun; session?: string;
    /** 2.9: a run of a workflow; when its status last changed. */
    origin?: RunnerRunOrigin; updatedAt?: string;
};
/** 2.8: what a run in the background says as it goes. */
export type RunnerRunEvent = { seq: number; at: string } & (
    | { type: 'status'; status: RunnerRunRecord['status']; result?: RunnerRun }
    | { type: 'step'; id: string; label: string; status: 'running' | 'done' }
    | { type: 'text'; text: string }
    | { type: 'tool-call'; id: string; tool: string; input: Record<string, unknown> }
    | { type: 'tool-result'; id: string; tool: string; status: 'ok' | 'error' | 'held'; output?: unknown; error?: string; approvedBy?: 'auto' }
    | { type: 'approval-required'; write: RunnerHeldWrite }
);

/** The default of a provider for a tenant (2.4). */
export type RunnerProviderDefault = { model?: string; effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' };
export type RunnerDefaults = Record<string, RunnerProviderDefault>;
/** 2.16: the model chosen for an agent of a project. */
export type RunnerModelChoice = { provider: string; model: string; effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' };
/** 2.16: the choices of a tenant (project → agent → choice) and its default on the runner (null: none). */
export type RunnerChoices = { projects: Record<string, Record<string, RunnerModelChoice>>; default: RunnerModelChoice | null };
/** The context of a launch (2.3): a few short fields (organization, project, memory, runId…), passed to the harness and the log. */
export type RunnerLaunchContext = Record<string, string | number | boolean>;
/** `context` and `system` (2.3): where the work is, and the system prompt apart from the message. */
export type RunnerCompletionRequest = { provider: RunnerProvider; model: string; prompt: string; effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'; context?: RunnerLaunchContext; system?: string };
/** The tokens of a run; `inputTokens` holds those of the cache too. */
export type RunnerUsage = { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number; reasoningTokens?: number; costUsd?: number };
/** Who paid for a run: the id of the account on the runner and its kind (never a key, a label or an email). */
export type RunnerPaidBy = { provider: string; account: string; kind: 'subscription' | 'key' };
/** The outcome of a run (3.0): how it ended, its tokens, the account that paid, the model; for `no-credit`, until when. */
export type RunnerOutcome = { status: 'ok' | 'no-credit' | 'failed' | 'stopped'; usage?: RunnerUsage; paidBy?: RunnerPaidBy; model?: string; /** 2.28: for an alias of Claude Code, the model it ran as (`claude-opus-5-6`). */ resolvedModel?: string; until?: string };
export type RunnerCompletion = { text: string; usage?: RunnerUsage; outcome?: RunnerOutcome };

export type RunnerChatTool = { name: string; description: string; inputSchema: Record<string, unknown>; endsTurn?: boolean };
export type RunnerChatModel = { provider: string; model: string; variant?: string; name?: string; effort?: string };
export type RunnerChatEvent =
    | { type: 'text'; text: string }
    | { type: 'reasoning'; text: string }
    | { type: 'step'; id: string; label: string; status: 'running' | 'done' }
    | { type: 'tool-call'; id: string; name: string; input: Record<string, unknown> }
    /** Runner #22: questions of the agent of a chat, answered with the next message (`answers`, by this id). */
    | { type: 'question'; id: string; questions: RunnerChatQuestion[] }
    /** Runner #36: a tool of the agent that writes waits for a person (`chats.approve`) until `until`. */
    | { type: 'approval'; id: string; tool: string; input: Record<string, unknown>; until: string }
    /** Runner #36: how it was decided: approved (by whom), rejected, or nobody answered in time (`expired`). */
    | { type: 'approval-decided'; id: string; approved: boolean; by?: RunnerChatPerson; reason?: string; expired?: true }
    /** Runner #36: the output of a tool shown as a card (`display: "card"` in its manifest). */
    | { type: 'tool-result'; id: string; tool: string; output: unknown }
    | { type: 'done'; outcome?: RunnerOutcome }
    | { type: 'error'; message: string; outcome?: RunnerOutcome };

/** Runner #36: a person as the app names them: who wrote a message of an agent chat, who decided a call. */
export type RunnerChatPerson = { id: string; name?: string };
/** Runner #36: how a person decides a call waiting: `input` runs it with another input. */
export type RunnerApproval = { approved: boolean; by?: RunnerChatPerson; reason?: string; input?: Record<string, unknown> };
/** Runner #36: an agent chat as an app shows it again: what waits for the person. */
export type RunnerAgentChatView = {
    id: string; agent: string; label: { app?: string; project?: string }; createdAt: string; lastActive: string; messages: number;
    open: boolean; busy: boolean;
    question?: { id: string; questions: RunnerChatQuestion[] };
    approval?: { id: string; tool: string; input: Record<string, unknown>; until: string };
};
/**
 * Runner #36: the configuration of a project of the tenant, for the tools of its chats and runs (`project: true` gets it
 * in RUNNER_PROJECT); `repository` (owner/name) is the one a GitHub token of a tool of the project reaches. No secrets.
 */
export type RunnerProjectConfig = { repository?: string } & Record<string, unknown>;

/** Runner #22: a question of the agent of a chat, with its choices. */
export type RunnerChatQuestion = { question: string; header?: string; options?: Array<{ label: string; description?: string }>; multiple?: boolean };

/**
 * Runner #22: a chat of an agent of the tenant (a key of the tenant, not of a person): the agent of a package switched
 * on, the repository cloned at its start (its token in `env`, named by `tokenEnv`: for the clone only, never kept), what
 * it did kept for `keepDays` after it closes. `choice`: the model the tenant chose for this project and agent (2.16).
 */
export type RunnerAgentChatOptions = {
    agent: string;
    command?: string;
    repository?: { url: string; ref?: string; tokenEnv?: string; username?: string };
    env?: Record<string, string>;
    secret?: string[];
    keepDays?: number;
    choice?: { project: string; agent: string };
    /** Runner #30: given to its tools in RUNNER_CONTEXT, with its app, project, chat and agent (which win); never in the log. */
    context?: RunnerLaunchContext;
};
/** Runner #22: a file written or changed in the work area of an agent chat (text only). */
export type RunnerAgentChatFile = { path: string; status: 'new' | 'modified'; content: string };
/** Runner #22: its files; `live`: read from its container now, else as they were when it closed; `cut`: some left out. */
export type RunnerAgentChatFiles = { files: Array<{ path: string; status: 'new' | 'modified'; bytes: number }>; cut: boolean; live: boolean; at?: string };

/** Runner #25: a backup of a service of the machine, a file of the host. */
export type RunnerServiceBackup = { file: string; bytes: number; at: string };
/** Runner #25: a service of the machine as its labels declare it; `problems`: labels that could not be used. */
export type RunnerService = { name: string; image: string; state: string; startedAt?: string; data: boolean; secret: boolean; problems?: string[]; backups: RunnerServiceBackup[] };

/** An error of the runner: its status and code (`no-credit`, `busy`…), and for `no-credit` until when. */
export class RunnerError extends Error {
    readonly status: number;
    readonly code: string;
    readonly until?: string;
    readonly detail?: string;

    /** 2.7: what is wrong with a package, an input or a configuration. */
    readonly problems?: string[];

    constructor(status: number, code: string, extra: { until?: string; detail?: string; problems?: string[] } = {}) {
        super(code);
        this.name = 'RunnerError';
        this.status = status;
        this.code = code;
        if (extra.until) this.until = extra.until;
        if (extra.detail) this.detail = extra.detail;
        if (extra.problems) this.problems = extra.problems;
    }
}

/** When a chat event says the accounts ran out of credit: until when (`no-credit:<iso>`). */
export const noCreditUntil = (event: RunnerChatEvent): string | undefined =>
    event.type === 'error' && event.message.startsWith('no-credit:') ? event.message.slice('no-credit:'.length) : undefined;

export type RunnerClientOptions = {
    /** The address of the runner (`https://runner.example.com`), or of the backend of the host that forwards to it. */
    url: string;
    /** A key of the runner (or the admin token in the console); none when the backend of the host adds it. */
    key?: string;
    /** With a platform key or the admin token: the tenant the requests are for. */
    tenant?: string;
    /** The person the requests are for (needs `act-as-user` with a project key). */
    user?: string;
    /** The app and the project of completions and chats (2.0): a label in the log of the runner, never a scope. */
    app?: string;
    project?: string;
    fetch?: typeof fetch;
    /** More headers for each request (the session of the host, for its backend). */
    headers?: () => Record<string, string> | Promise<Record<string, string>>;
};

export class RunnerClient {
    readonly options: RunnerClientOptions;

    constructor(options: RunnerClientOptions) {
        this.options = { ...options, url: options.url.replace(/\/+$/, '') };
    }

    /** The same runner for another tenant or person. */
    as(scope: { tenant?: string; user?: string; app?: string; project?: string }): RunnerClient {
        return new RunnerClient({ ...this.options, ...scope });
    }

    private async headers(json: boolean): Promise<Record<string, string>> {
        const { key, tenant, user, app, project, headers } = this.options;
        return {
            ...(json ? { 'content-type': 'application/json' } : {}),
            ...(key ? { authorization: `Bearer ${key}` } : {}),
            ...(tenant ? { 'x-runner-tenant': tenant } : {}),
            ...(user ? { 'x-runner-user': user } : {}),
            ...(app ? { 'x-runner-app': app } : {}),
            ...(project ? { 'x-runner-project': project } : {}),
            ...(await headers?.()),
        };
    }

    /** One request; its JSON, or a RunnerError. */
    async request<T>(method: string, path: string, body?: unknown): Promise<T> {
        const response = await (this.options.fetch ?? fetch)(`${this.options.url}${path}`, {
            method,
            headers: await this.headers(body !== undefined),
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        const text = await response.text();
        let data: Record<string, unknown> = {};
        try {
            data = text ? JSON.parse(text) as Record<string, unknown> : {};
        } catch {
            // Not JSON (a proxy in between): said by its status.
        }
        if (!response.ok) {
            throw new RunnerError(response.status, typeof data.error === 'string' ? data.error : `http-${response.status}`, {
                ...(typeof data.until === 'string' ? { until: data.until } : {}),
                ...(typeof data.detail === 'string' ? { detail: data.detail } : {}),
                ...(Array.isArray(data.problems) ? { problems: data.problems.map(String) } : {}),
            });
        }
        return data as T;
    }

    // ── Public ──────────────────────────────────────────────────────────────────────────────────────────────
    health(): Promise<RunnerHealth> {
        return this.request('GET', '/health');
    }

    /** A pairing code (printed by the installer) → a platform key, seen once. */
    /**
     * `{ app }` (2.0): the platform key sees the organizations it makes and those the admin grants it. A string: the
     * project of the keys before 2.0, owning `<project>` and `<project>-…`.
     */
    pair(code: string, name?: string, scope?: RunnerPlatformScope): Promise<{ key: string; record: RunnerKey; version: string }> {
        return this.request('POST', '/v1/pair', { code, ...(name ? { name } : {}), ...scopeOf(scope) });
    }

    /**
     * Asks to connect (device flow): the admin of the runner approves it in the console at `approveUrl`, where the
     * same `code` is shown; meanwhile `pollPairing(request)` every `interval` seconds, until it gives the key.
     */
    requestPairing(name: string, scope?: RunnerPlatformScope): Promise<RunnerPairingRequest> {
        return this.request('POST', '/v1/pair/requests', { name, ...scopeOf(scope) });
    }

    pollPairing(request: string): Promise<RunnerPairingPoll> {
        return this.request('POST', '/v1/pair/requests/poll', { request });
    }

    info(): Promise<{ version: string; harnesses: string[]; capabilities: Record<string, boolean>; modules?: string[]; permissions: RunnerPermission[]; tenant?: string }> {
        return this.request('GET', '/v1/info');
    }

    // ── Admin token ─────────────────────────────────────────────────────────────────────────────────────────
    createPairing(): Promise<{ code: string; expiresAt: string }> {
        return this.request('POST', '/v1/admin/pairing');
    }

    async pairingRequests(): Promise<RunnerPairingRequestView[]> {
        return (await this.request<{ requests: RunnerPairingRequestView[] }>('GET', '/v1/admin/pairing/requests')).requests;
    }

    async answerPairing(code: string, approve: boolean): Promise<RunnerPairingRequestView> {
        return (await this.request<{ request: RunnerPairingRequestView }>('POST', `/v1/admin/pairing/requests/${encodeURIComponent(code)}/${approve ? 'approve' : 'deny'}`)).request;
    }

    /** The apps waiting for an organization another app made. */
    async grantRequests(): Promise<RunnerGrantRequest[]> {
        return (await this.request<{ grants: RunnerGrantRequest[] }>('GET', '/v1/admin/grants')).grants;
    }

    async answerGrant(id: string, approve: boolean): Promise<RunnerGrantRequest> {
        return (await this.request<{ grant: RunnerGrantRequest }>('POST', `/v1/admin/grants/${encodeURIComponent(id)}/${approve ? 'approve' : 'deny'}`)).grant;
    }

    /** A platform key sees a tenant, or (`allow: false`) no longer. */
    async grantTenant(tenant: string, key: string, allow = true): Promise<RunnerTenant> {
        return (await this.request<{ tenant: RunnerTenant }>(allow ? 'PUT' : 'DELETE', `/v1/admin/tenants/${encodeURIComponent(tenant)}/platforms/${encodeURIComponent(key)}`)).tenant;
    }

    /** The 2.0 migration of the tenants (`<app>-<org>` → `<org>`): a dry run unless `apply`; `map` names the others. */
    migrateTenants(options: { apply?: boolean; map?: Record<string, string> } = {}): Promise<RunnerTenantMigration> {
        return this.request('POST', '/v1/admin/migrate-tenants', options);
    }

    /** The project of a platform key before 2.0 (null: every tenant, as keys made before 1.2). */
    async setKeyProject(id: string, project: string | null): Promise<RunnerKey> {
        return (await this.request<{ record: RunnerKey }>('PUT', `/v1/admin/keys/${encodeURIComponent(id)}/project`, { project })).record;
    }

    // ── Platform key ────────────────────────────────────────────────────────────────────────────────────────
    readonly platform = {
        status: (): Promise<RunnerStatus> => this.request('GET', '/v1/platform/status'),
        /** 2.14: the limits of the machine in force. */
        limits: (): Promise<RunnerLimits> => this.request('GET', '/v1/platform/limits'),
        /** 2.14: sets the limits of the machine, for the next agents (no restart); wrong values: 400 `invalid` with `problems`. */
        setLimits: (patch: RunnerLimitsPatch): Promise<RunnerLimits> => this.request('PUT', '/v1/platform/limits', patch),
        /** 2.5: the runner updates itself to `version` (refused: busy, running, same, not-compose…); then `updateState`. */
        update: async (version: string): Promise<RunnerUpdate> => (await this.request<{ update: RunnerUpdate }>('POST', '/v1/platform/update', { version })).update,
        updateState: async (): Promise<RunnerUpdate | null> => (await this.request<{ update: RunnerUpdate | null }>('GET', '/v1/platform/update')).update,
        tenants: async (): Promise<RunnerTenant[]> => (await this.request<{ tenants: RunnerTenant[] }>('GET', '/v1/platform/tenants')).tenants,
        /**
         * A tenant, with its first project key unless `key: false` (seen once: keep it in the backend). An organization
         * another app made answers RunnerError `needs-grant` (409): the admin of the runner grants it in the console.
         */
        createTenant: (id: string, options: { name?: string; key?: boolean; keyPermissions?: RunnerPermission[] } = {}): Promise<{ tenant: RunnerTenant; key?: string; keyRecord?: RunnerKey }> =>
            this.request('POST', '/v1/platform/tenants', { id, ...options }),
        removeTenant: async (id: string): Promise<boolean> => (await this.request<{ removed: boolean }>('DELETE', `/v1/platform/tenants/${encodeURIComponent(id)}`)).removed,
        keys: async (tenant: string): Promise<RunnerKey[]> => (await this.request<{ keys: RunnerKey[] }>('GET', `/v1/platform/tenants/${encodeURIComponent(tenant)}/keys`)).keys,
        createKey: (tenant: string, input: { name?: string; permissions?: RunnerPermission[]; expiresAt?: string | null } = {}): Promise<{ key: string; record: RunnerKey }> =>
            this.request('POST', `/v1/platform/tenants/${encodeURIComponent(tenant)}/keys`, input),
        revokeKey: async (tenant: string, id: string): Promise<boolean> => (await this.request<{ removed: boolean }>('DELETE', `/v1/platform/tenants/${encodeURIComponent(tenant)}/keys/${encodeURIComponent(id)}`)).removed,
        platformKeys: async (): Promise<RunnerKey[]> => (await this.request<{ keys: RunnerKey[] }>('GET', '/v1/platform/keys')).keys,
        /** Runner #25: the services of the machine (containers labelled llmnative.service) the key sees, with their backups. */
        services: async (): Promise<RunnerService[]> => (await this.request<{ services: RunnerService[] }>('GET', '/v1/platform/services')).services,
        /** Runner #25: stops a service and saves its data in BACKUP_DIR (minutes for a large one); `restart` starts it again after. */
        backupService: (name: string, options: { restart?: boolean } = {}): Promise<RunnerServiceBackup & { restarted: boolean }> =>
            this.request('POST', `/v1/platform/services/${encodeURIComponent(name)}/backup`, options),
        /** Runner #25: the secret a service declares (the API key of a memory): keep it in the backend, never in a log. */
        revealServiceSecret: async (name: string): Promise<string> => (await this.request<{ value: string }>('POST', `/v1/platform/services/${encodeURIComponent(name)}/secret/reveal`)).value,
        revokePlatformKey: async (id: string): Promise<boolean> => (await this.request<{ removed: boolean }>('DELETE', `/v1/platform/keys/${encodeURIComponent(id)}`)).removed,
    };

    // ── Accounts of the person (or of the tenant) ───────────────────────────────────────────────────────────
    /** 2.4: the defaults of the tenant (model and effort of each provider), the same for every app of it. */
    readonly defaults = {
        get: async (): Promise<RunnerDefaults> => (await this.request<{ defaults: RunnerDefaults }>('GET', '/v1/defaults')).defaults,
        /** Sets the default of a provider (who administers the accounts of the tenant); empty takes it away. */
        set: async (provider: string, value: RunnerProviderDefault): Promise<RunnerDefaults> => (await this.request<{ defaults: RunnerDefaults }>('PUT', `/v1/defaults/${encodeURIComponent(provider)}`, value)).defaults,
    };

    /**
     * 2.16 (#11): the models the tenant chose for the agents of its projects, which a workflow resolves when a run starts,
     * and its default on the runner (the first provider of its defaults with a model).
     */
    readonly choices = {
        get: async (): Promise<RunnerChoices> => this.request('GET', '/v1/choices'),
        /** Sets the choices of a project (they replace its own; none takes them away): who administers the tenant. */
        set: async (project: string, agents: Record<string, RunnerModelChoice>): Promise<RunnerChoices> => this.request('PUT', '/v1/choices', { project, agents }),
    };

    readonly accounts = {
        list: async (): Promise<{ scope: 'user' | 'tenant'; accounts: RunnerAccount[] }> => this.request('GET', '/v1/accounts'),
        /** The sign-in of a Claude subscription: open `url`, then give the code Anthropic shows to `finishClaudeLogin`. */
        startClaudeLogin: (): Promise<{ url: string }> => this.request('POST', '/v1/accounts/claude-code/login'),
        finishClaudeLogin: async (code: string, label?: string): Promise<RunnerAccount> =>
            (await this.request<{ account: RunnerAccount }>('POST', '/v1/accounts/claude-code/login/code', { code, ...(label ? { label } : {}) })).account,
        /** A token made elsewhere with `claude setup-token`. */
        addClaudeToken: async (token: string, label?: string): Promise<RunnerAccount> =>
            (await this.request<{ account: RunnerAccount }>('POST', '/v1/accounts/claude-code', { token, ...(label ? { label } : {}) })).account,
        /** A key: OpenCode Go/Zen, or the API key of a provider by use the runner keeps (opencode runs it). */
        addKey: async (provider: Exclude<RunnerProvider, 'claude-code'>, key: string, label?: string): Promise<RunnerAccount> =>
            (await this.request<{ account: RunnerAccount }>('POST', `/v1/accounts/${provider}`, { key, ...(label ? { label } : {}) })).account,
        remove: async (provider: RunnerProvider, id: string): Promise<boolean> =>
            (await this.request<{ removed: boolean }>('DELETE', `/v1/accounts/${provider}/${encodeURIComponent(id)}`)).removed,
        /** The name of an account (its email, say); empty: none. */
        rename: async (provider: RunnerProvider, id: string, label: string): Promise<RunnerAccount[]> =>
            (await this.request<{ accounts: RunnerAccount[] }>('PATCH', `/v1/accounts/${provider}/${encodeURIComponent(id)}`, { label })).accounts,
        order: async (provider: RunnerProvider, ids: string[]): Promise<RunnerAccount[]> =>
            (await this.request<{ accounts: RunnerAccount[] }>('PUT', '/v1/accounts/order', { provider, ids })).accounts,
    };

    // ── Packages (2.7) ──────────────────────────────────────────────────────────────────────────────────────
    /** The catalog: the packages of every app on the runner. */
    async packages(): Promise<RunnerPackage[]> {
        return (await this.request<{ packages: RunnerPackage[] }>('GET', '/v1/packages')).packages;
    }

    /**
     * Registers or replaces a package for the app of the platform key: a tar in gzip, with the canonical digest of its
     * files. Runner #33: `name` is its identity, `<group>/<name>` (a name alone is `<app>/<name>`); any app may replace
     * it, but not with a version older than the one another app installed (409 `newer-installed`).
     */
    registerPackage(kind: RunnerPackageKind, name: string, archive: Uint8Array, digest?: string): Promise<{ result: 'created' | 'replaced' | 'unchanged'; package: RunnerPackage }> {
        return this.putPackage(`/v1/packages/${kind}/${packagePath(name)}`, archive, digest);
    }

    /** Runner #33: registers the copy of a package for the tenant of the client: for it, it takes the place of the common one. */
    registerTenantPackage(kind: RunnerPackageKind, name: string, archive: Uint8Array, digest?: string): Promise<{ result: 'created' | 'replaced' | 'unchanged'; package: RunnerPackage }> {
        return this.putPackage(`/v1/tenant/packages/${kind}/${packagePath(name)}`, archive, digest);
    }

    private async putPackage(path: string, archive: Uint8Array, digest?: string): Promise<{ result: 'created' | 'replaced' | 'unchanged'; package: RunnerPackage }> {
        const response = await (this.options.fetch ?? fetch)(`${this.options.url}${path}`, {
            method: 'PUT',
            headers: { ...(await this.headers(false)), 'content-type': 'application/gzip', ...(digest ? { 'x-package-digest': digest } : {}) },
            body: archive as BodyInit,
        });
        const data = await response.json().catch(() => ({})) as Record<string, unknown>;
        if (!response.ok) throw new RunnerError(response.status, typeof data.error === 'string' ? data.error : `http-${response.status}`, Array.isArray(data.problems) ? { problems: data.problems.map(String) } : {});
        return data as { result: 'created' | 'replaced' | 'unchanged'; package: RunnerPackage };
    }

    /** Takes the app off a package (runner #33): its files go only when no other app uses it. */
    async removePackage(kind: RunnerPackageKind, name: string): Promise<boolean> {
        return (await this.request<{ removed: boolean }>('DELETE', `/v1/packages/${kind}/${packagePath(name)}`)).removed;
    }

    /** Runner #33: takes the app off the copy of a package of the tenant of the client. */
    async removeTenantPackage(kind: RunnerPackageKind, name: string): Promise<boolean> {
        return (await this.request<{ removed: boolean }>('DELETE', `/v1/tenant/packages/${kind}/${packagePath(name)}`)).removed;
    }

    /** Takes the app off every package (when it disconnects the runner): the packages deleted, no other app using them. */
    async removeAllPackages(): Promise<Array<{ kind: RunnerPackageKind; name: string }>> {
        return (await this.request<{ removed: Array<{ kind: RunnerPackageKind; name: string }> }>('DELETE', '/v1/packages')).removed;
    }

    /** The packages switched on for the tenant (needs `packages:tenant`). */
    tenantPackages(): Promise<RunnerActivePackages> {
        return this.request('GET', '/v1/tenant/packages');
    }

    setTenantPackages(active: RunnerActivePackages): Promise<RunnerActivePackages> {
        return this.request('PUT', '/v1/tenant/packages', active);
    }

    /** Which values of a tool the tenant gave; never the values. */
    toolConfig(name: string): Promise<RunnerToolConfigView> {
        const [owner, tool] = name.split('/');
        return this.request('GET', `/v1/tenant/packages/tool/${encodeURIComponent(owner)}/${encodeURIComponent(tool)}/config`);
    }

    /** Sets the values given; null takes one away. */
    setToolConfig(name: string, values: Record<string, string | null>): Promise<RunnerToolConfigView> {
        const [owner, tool] = name.split('/');
        return this.request('PUT', `/v1/tenant/packages/tool/${encodeURIComponent(owner)}/${encodeURIComponent(tool)}/config`, values);
    }

    // ── Workflows (2.9) ─────────────────────────────────────────────────────────────────────────────────────
    private workflowPath(name: string, more = '') {
        const [owner, workflow] = name.split('/');
        return `/v1/tenant/workflows/${encodeURIComponent(owner)}/${encodeURIComponent(workflow)}${more}`;
    }

    /** 2.9: the workflows of the catalog for the tenant: on or off, their triggers (needs `packages:tenant`). */
    async tenantWorkflows(): Promise<RunnerWorkflowView[]> {
        return (await this.request<{ workflows: RunnerWorkflowView[] }>('GET', '/v1/tenant/workflows')).workflows;
    }

    /** 2.9: a workflow for the tenant: the address of its webhooks (`url`), its times, an `apply` waiting. */
    tenantWorkflow(name: string): Promise<RunnerWorkflowView> {
        return this.request('GET', this.workflowPath(name));
    }

    /** 2.9: which values of a workflow the tenant gave (the secret of its webhook, the access to its source); never the values. */
    workflowConfig(name: string): Promise<RunnerToolConfigView> {
        const [owner, workflow] = name.split('/');
        return this.request('GET', `/v1/tenant/packages/workflow/${encodeURIComponent(owner)}/${encodeURIComponent(workflow)}/config`);
    }

    setWorkflowConfig(name: string, values: Record<string, string | null>): Promise<RunnerToolConfigView> {
        const [owner, workflow] = name.split('/');
        return this.request('PUT', `/v1/tenant/packages/workflow/${encodeURIComponent(owner)}/${encodeURIComponent(workflow)}/config`, values);
    }

    /** 2.9: the times of a workflow for the tenant. */
    async workflowSchedules(name: string): Promise<RunnerWorkflowTriggerView[]> {
        return (await this.request<{ schedules: RunnerWorkflowTriggerView[] }>('GET', this.workflowPath(name, '/schedules'))).schedules;
    }

    /** 2.15: the rules of a workflow for the tenant (runMinutes, failuresToError, maxPerGroup). */
    async workflowRules(name: string): Promise<RunnerWorkflowRules> {
        return (await this.request<{ rules: RunnerWorkflowRules }>('GET', this.workflowPath(name, '/rules'))).rules;
    }

    /** 2.15: sets them for the next runs; `null` puts the manifest's back; wrong values: 400 `invalid` with `problems`. */
    async setWorkflowRules(name: string, patch: RunnerWorkflowRulesPatch): Promise<RunnerWorkflowRules> {
        return (await this.request<{ rules: RunnerWorkflowRules }>('PUT', this.workflowPath(name, '/rules'), patch)).rules;
    }

    /** 2.9: a schedule gets an expression of its own, `false` (off) or `null` (the manifest's again); `timezone` for all. */
    async setWorkflowSchedules(name: string, set: { timezone?: string | null; schedules?: Record<string, string | false | null> }): Promise<RunnerWorkflowTriggerView[]> {
        return (await this.request<{ schedules: RunnerWorkflowTriggerView[] }>('PUT', this.workflowPath(name, '/schedules'), set)).schedules;
    }

    /** 2.9: a new address for a webhook of a workflow; the old one answers 404 from now. */
    rotateWebhook(name: string, trigger: string): Promise<RunnerWorkflowView> {
        return this.request('POST', this.workflowPath(name, `/webhooks/${encodeURIComponent(trigger)}/rotate`));
    }

    /** Runner #36: the configuration of a project of the tenant, as its app pushed it. */
    project(project: string): Promise<RunnerProjectConfig> {
        return this.request('GET', `/v1/tenant/projects/${project.split('/').map(encodeURIComponent).join('/')}`);
    }

    /** Runner #36: the configuration of a project replaced (no secrets: it names them, never their values). */
    setProject(project: string, config: RunnerProjectConfig): Promise<RunnerProjectConfig> {
        return this.request('PUT', `/v1/tenant/projects/${project.split('/').map(encodeURIComponent).join('/')}`, config);
    }

    /** Runner #36: the configuration of a project taken away. */
    async removeProject(project: string): Promise<boolean> {
        return (await this.request<{ removed: boolean }>('DELETE', `/v1/tenant/projects/${project.split('/').map(encodeURIComponent).join('/')}`)).removed;
    }

    /** Runner #39: the follow-ups of the tools of the tenant: the open ones and those closed in the last 7 days. */
    async follows(): Promise<RunnerFollow[]> {
        return (await this.request<{ follows: RunnerFollow[] }>('GET', '/v1/tenant/follows')).follows;
    }

    /** Runner #39: a follow-up stopped (`stopped`); false when it is no longer open. */
    async stopFollow(id: string): Promise<boolean> {
        try {
            return (await this.request<{ stopped: boolean }>('DELETE', `/v1/tenant/follows/${encodeURIComponent(id)}`)).stopped;
        } catch (error) {
            if (error instanceof RunnerError && error.status === 404) return false;
            throw error;
        }
    }

    /** #14: a connection of the tenant (its GitHub App, its memory): which values are given, never the values. */
    connection(name: RunnerConnectionName): Promise<RunnerConnectionView> {
        return this.request('GET', `/v1/tenant/connections/${name}`);
    }

    /** #14: sets its values (a string), takes away those given as `null`; the others stay. */
    setConnection(name: RunnerConnectionName, values: Record<string, string | null>): Promise<RunnerConnectionView> {
        return this.request('PUT', `/v1/tenant/connections/${name}`, values);
    }

    /** #14: a new address for the webhook of the GitHub App of the tenant; the old one answers 404 from now. */
    rotateConnectionWebhook(): Promise<RunnerConnectionView> {
        return this.request('POST', '/v1/tenant/connections/github/webhook/rotate');
    }

    /** 2.9: an `apply` waiting for a person (`rules.approveApply`): it runs, or the object is left as it is. */
    decideApply(name: string, runId: string, approved: boolean, reason?: string): Promise<RunnerWorkflowView> {
        return this.request('POST', this.workflowPath(name, `/applies/${encodeURIComponent(runId)}/${approved ? 'approve' : 'reject'}`), reason ? { reason } : {});
    }

    /** 2.9: starts a workflow by hand with an event (its trigger `run`, or the one named): a run for each object. */
    runWorkflow(name: string, event: Record<string, unknown>, trigger?: string): Promise<RunnerWorkflowLaunch> {
        return this.request('POST', '/v1/run', { kind: 'workflow', name, input: event, ...(trigger ? { command: trigger } : {}) });
    }

    /** 2.9: where the app of the platform key hears of the runs of its workflows. */
    notify(): Promise<{ url: string | null }> {
        return this.request('GET', '/v1/platform/notify');
    }

    /** 2.9: sets it (`url: null` takes it away); without `secret` the runner makes one and gives it only now. */
    setNotify(set: { url: string | null; secret?: string }): Promise<{ url: string | null; secret?: string }> {
        return this.request('PUT', '/v1/platform/notify', set);
    }

    /**
     * Runs a package switched on for the tenant (needs `run`). Without `how`, synchronously (as in 2.7). 2.8: with
     * `wait` (seconds, up to 600) or `async`, in the background: the outcome if it is there in time (or the run waits
     * for a person), else `{ runId, status }` to follow with `getRun` or `runEvents`.
     */
    run(request: RunnerRunRequest): Promise<RunnerRun>;
    run(request: RunnerRunRequest, how: { wait?: number; async?: boolean }): Promise<RunnerRun | { runId: string; status: 'queued' | 'running' }>;
    run(request: RunnerRunRequest, how: { wait?: number; async?: boolean } = {}): Promise<RunnerRun | { runId: string; status: 'queued' | 'running' }> {
        const query = how.wait !== undefined ? `?wait=${Math.max(0, Math.round(how.wait))}` : how.async ? '?async=true' : '';
        return this.request('POST', `/v1/run${query}`, request);
    }

    /** 2.8: the runs in the background of the tenant (or of the person), the latest first. 2.9: `origin` (`workflow`, or one). */
    async runs(filter: { status?: RunnerRunRecord['status']; since?: string; limit?: number; origin?: string } = {}): Promise<RunnerRunRecord[]> {
        const query = new URLSearchParams(Object.entries(filter).filter(([, value]) => value !== undefined).map(([name, value]) => [name, String(value)])).toString();
        return (await this.request<{ runs: RunnerRunRecord[] }>('GET', `/v1/runs${query ? `?${query}` : ''}`)).runs;
    }

    /** 2.8: a run in the background. */
    getRun(runId: string): Promise<RunnerRunRecord> {
        return this.request('GET', `/v1/runs/${encodeURIComponent(runId)}`);
    }

    /** 2.8: the events of a run, from `after` on, as they come; they end when it ends or waits for a person. */
    async *runEvents(runId: string, after?: number, signal?: AbortSignal): AsyncIterable<RunnerRunEvent> {
        const query = after !== undefined ? `?after=${after}` : '';
        const response = await (this.options.fetch ?? fetch)(`${this.options.url}/v1/runs/${encodeURIComponent(runId)}/events${query}`, { headers: await this.headers(false), ...(signal ? { signal } : {}) });
        if (!response.ok || !response.body) throw new RunnerError(response.status, await errorOf(response));
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        for (;;) {
            const { done, value } = await reader.read();
            buffer += decoder.decode(value ?? new Uint8Array(), { stream: !done });
            const blocks = buffer.split('\n\n');
            buffer = done ? '' : blocks.pop() ?? '';
            for (const block of blocks) {
                const data = block.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
                if (!data) continue;
                try {
                    yield JSON.parse(data) as RunnerRunEvent;
                } catch {
                    // Not an event.
                }
            }
            if (done) return;
        }
    }

    /** 2.8: runs the writes held by a run (all, or those named; `inputs` corrects the input of one by its id). */
    approveRun(runId: string, writes: { ids?: string[]; inputs?: Record<string, Record<string, unknown>> } = {}): Promise<RunnerRunRecord> {
        return this.request('POST', `/v1/runs/${encodeURIComponent(runId)}/approve`, writes);
    }

    /** 2.8: skips the writes held by a run (all, or those named), with why. */
    rejectRun(runId: string, writes: { ids?: string[]; reason?: string } = {}): Promise<RunnerRunRecord> {
        return this.request('POST', `/v1/runs/${encodeURIComponent(runId)}/reject`, writes);
    }

    /** 2.8: stops a run (queued, running or waiting for a person). */
    cancelRun(runId: string): Promise<RunnerRunRecord> {
        return this.request('POST', `/v1/runs/${encodeURIComponent(runId)}/cancel`);
    }

    /** 2.8: takes away the work area of a session. */
    async deleteSession(session: string): Promise<boolean> {
        return (await this.request<{ deleted: boolean }>('DELETE', `/v1/sessions/${encodeURIComponent(session)}`)).deleted;
    }

    /** 2.30 (#55): `fresh`, the models read again from the providers (a menu opened to pick one); else the copy of the runner. */
    models(options: { fresh?: boolean } = {}): Promise<RunnerModels> {
        return this.request('GET', options.fresh ? '/v1/models?fresh=1' : '/v1/models');
    }

    complete(request: RunnerCompletionRequest): Promise<RunnerCompletion> {
        return this.request('POST', '/v1/complete', request);
    }

    // ── Chats ───────────────────────────────────────────────────────────────────────────────────────────────
    readonly chats = {
        /**
         * A chat (id: 8 hex characters, chosen by the client), with the tools the harness may call; runner #22: or a chat
         * of an agent (`resumed` when it was there already).
         */
        start: (id: string, tools?: RunnerChatTool[] | RunnerAgentChatOptions): Promise<{ id: string; resumed?: true }> =>
            this.request('POST', '/v1/chats', { id, ...(Array.isArray(tools) ? { tools } : tools ?? {}) }),
        /** A message: its events as they come. Aborting the signal stops the harness. */
        /** With `tools` (2.1) the tools of the chat become these, for this message and the next ones; without, they stay. */
        /** Runner #22: an agent chat takes `answers` (by the id of a `question` event) and needs no `model`. */
        /** Runner #36: `by`, who wrote it (its tools get it in RUNNER_CONTEXT.user). */
        send: (id: string, message: { text: string; model?: RunnerChatModel; answers?: Record<string, string[][]>; attachments?: Array<{ name: string; mimeType: string; base64: string }>; tools?: RunnerChatTool[]; context?: RunnerLaunchContext; system?: string; by?: RunnerChatPerson }, signal?: AbortSignal): AsyncIterable<RunnerChatEvent> =>
            this.stream(`/v1/chats/${encodeURIComponent(id)}/messages`, message, signal),
        answerCall: async (id: string, callId: string, answer: { result?: unknown; isError?: boolean }): Promise<boolean> =>
            (await this.request<{ answered: boolean }>('POST', `/v1/chats/${encodeURIComponent(id)}/calls/${encodeURIComponent(callId)}`, answer)).answered,
        stop: async (id: string): Promise<boolean> => (await this.request<{ stopped: boolean }>('POST', `/v1/chats/${encodeURIComponent(id)}/stop`)).stopped,
        /** Runner #22: `forget`: an agent chat closed for good, nothing of it kept. */
        close: async (id: string, options: { forget?: boolean } = {}): Promise<boolean> => (await this.request<{ closed: boolean }>('DELETE', `/v1/chats/${encodeURIComponent(id)}${options.forget ? '?forget=true' : ''}`)).closed,
        /** Runner #22: the files an agent chat wrote or changed. */
        files: (id: string): Promise<RunnerAgentChatFiles> => this.request('GET', `/v1/chats/${encodeURIComponent(id)}/files`),
        file: (id: string, path: string): Promise<RunnerAgentChatFile> => this.request('GET', `/v1/chats/${encodeURIComponent(id)}/files/${path.split('/').map(encodeURIComponent).join('/')}`),
        /** Runner #36: an agent chat, with what waits for the person (its questions, a call to approve). */
        get: (id: string): Promise<RunnerAgentChatView> => this.request('GET', `/v1/chats/${encodeURIComponent(id)}`),
        /** Runner #36: a call of a tool waiting for a person, decided; false when none waits with that id. */
        approve: async (id: string, callId: string, decision: RunnerApproval): Promise<boolean> =>
            (await this.request<{ answered: boolean }>('POST', `/v1/chats/${encodeURIComponent(id)}/approvals/${encodeURIComponent(callId)}`, decision)).answered,
    };

    private async *stream(path: string, body: unknown, signal?: AbortSignal): AsyncIterable<RunnerChatEvent> {
        const response = await (this.options.fetch ?? fetch)(`${this.options.url}${path}`, { method: 'POST', headers: await this.headers(true), body: JSON.stringify(body), ...(signal ? { signal } : {}) });
        if (!response.ok || !response.body) throw new RunnerError(response.status, await errorOf(response));
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        for (;;) {
            const { done, value } = await reader.read();
            buffer += decoder.decode(value ?? new Uint8Array(), { stream: !done });
            const lines = buffer.split('\n');
            buffer = done ? '' : lines.pop() ?? '';
            for (const line of lines) {
                if (!line.trim()) continue;
                let event: RunnerChatEvent | { type: 'ping' };
                try {
                    event = JSON.parse(line) as RunnerChatEvent | { type: 'ping' };
                } catch {
                    continue;
                }
                if (event.type !== 'ping') yield event;
            }
            if (done) return;
        }
    }
}

/** The error code of an answer that is not ok: its `error`, else its status. */
async function errorOf(response: Response): Promise<string> {
    try {
        const data = await response.json() as { error?: string };
        if (data.error) return data.error;
    } catch {
        // Said by its status.
    }
    return `http-${response.status}`;
}

// ── For the backend of a host ───────────────────────────────────────────────────────────────────────────────

/** The routes the people of a tenant may reach through the backend of the host: never the platform ones. */
const PERSON_ROUTES = /^\/v1\/(info|models|complete|defaults|choices|accounts(\/[A-Za-z0-9_.:-]+){0,3}|chats(\/[a-f0-9]{8}(\/(messages|stop|calls\/[a-f0-9]{12}))?)?)$/;

export type RunnerProxyTarget = {
    /** The address of the runner of this tenant. */
    url: string;
    /** A project key of the tenant (with `act-as-user`), or a platform key with `tenant`. */
    key: string;
    tenant?: string;
    /** The signed-in person, verified by the host. */
    user: string;
    /** The app and the project the person works in: labels in the log of the runner. */
    app?: string;
    project?: string;
};

/**
 * Forwards a request of a signed-in person to their runner: only the routes of a person, with the key, tenant and
 * person added by the host (whatever the browser sent for them is dropped). Streams answers (chat replies) as they
 * come. `path` is the path of the runner, e.g. `/v1/models` (the host strips its own prefix).
 */
export async function forwardToRunner(request: Request, path: string, target: RunnerProxyTarget, fetchImpl: typeof fetch = fetch): Promise<Response> {
    if (!PERSON_ROUTES.test(path)) return new Response(JSON.stringify({ error: 'not found' }), { status: 404, headers: { 'content-type': 'application/json' } });
    if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) return new Response(JSON.stringify({ error: 'not found' }), { status: 404, headers: { 'content-type': 'application/json' } });
    const headers: Record<string, string> = {
        authorization: `Bearer ${target.key}`,
        'x-runner-user': target.user,
        ...(target.tenant ? { 'x-runner-tenant': target.tenant } : {}),
        ...(target.app ? { 'x-runner-app': target.app } : {}),
        ...(target.project ? { 'x-runner-project': target.project } : {}),
    };
    const type = request.headers.get('content-type');
    if (type) headers['content-type'] = type;
    const body = request.method === 'GET' || request.method === 'DELETE' ? undefined : await request.arrayBuffer();
    const url = new URL(request.url);
    const answer = await fetchImpl(`${target.url.replace(/\/+$/, '')}${path}${url.search}`, {
        method: request.method,
        headers,
        ...(body ? { body } : {}),
        signal: request.signal,
    });
    return new Response(answer.body, {
        status: answer.status,
        headers: {
            'content-type': answer.headers.get('content-type') ?? 'application/json',
            'cache-control': 'no-store',
            'x-accel-buffering': 'no',
        },
    });
}
