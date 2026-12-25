// Runner #14: the hooks of the type of workflow `github-issues` (docs/github-issues.md). They came from the workflow package
// `playbook` of Playbook, the dispatcher of its module run by the runner 2.10: the runner gives the event, claims each
// issue, launches its built-in agent `runner/github-issues-agent` in a container prepared with the repository and a
// token of the agent, and calls `apply` after. The rules of the work are those of the dispatcher (this folder): the
// hooks are the only code that reads and writes GitHub.
//
// One program, the hook in RUNNER_HOOK: the input on stdin, JSON on stdout. In RUNNER_TOOL_CONFIG the runner gives the
// connections of the tenant (its GitHub App and the secret of its webhook, its memory) and what the package says: its
// `workflowId` and the rules of its process. Plain TypeScript run by Node 24, in a container of the runtime `node24`.
import { Dispatcher, type Candidate } from './dispatcher.ts';
import { createGitHub, type GitHubApi } from './github.ts';
import { failuresInRow, interruptedClaim, leftInTurn, type IssueComment } from './answers.ts';
import { actionOf, validSignature } from './webhook.ts';
import { CONTRACTS, contractOf, readWorkflow, workOf, type Workflow } from './workflow.ts';

/** What the runner gives the hooks: the connections of the tenant and what the package of the workflow says. */
export type GitHubIssuesConfig = {
    appId: string;
    privateKey: string;
    installationId?: string;
    webhookSecret: string;
    /** The memory of the tenant, for the command line of the repository (`.playbook/memory.mjs`). */
    memoryUrl?: string;
    memoryKey?: string;
    /** The workflow of the package: only the repositories whose `dispatch.json` says it. None (`verify`): any. */
    workflowId?: string;
    /**
     * CRs of a repository with their pull request open at once (1); failed turns in a row before an issue goes to a
     * person (2): those of the package, else those the tenant gave the package `playbook` before.
     */
    maxChanges?: string;
    failuresToBlock?: string;
};

/** What the agent of an issue gets as input; the key of its object is `<owner>/<repo>#<issue>`. */
export type TurnInput = { repository: string; issue: number; agent: string; agentFile: string; name: string; workBranch: string; opensPullRequests: boolean };

type Issue = { number: number; state: string; pull_request?: unknown; comments?: number; labels: Array<string | { name?: string }> };

/** The events of GitHub the workflow listens to. */
const EVENTS = ['issues', 'issue_comment', 'workflow_run', 'push', 'check_run'];
/** The built-in agent that works every issue. */
export const AGENT = 'runner/github-issues-agent';
/** How long a run may last, minutes (the TURN_TIMEOUT of the dispatcher); a claim lasts longer. */
export const RUN_MINUTES = 60;
export const CLAIM_MINUTES = 90;
const PRIORITY_LEVELS = 3;

const number = (value: string | undefined, fallback: number) => {
    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

/** What the hooks say of what they did: on stderr, which the runner keeps out of the output. */
const stderr = (line: string, details?: Record<string, unknown>) => process.stderr.write(`${line}${details ? ` ${JSON.stringify(details)}` : ''}\n`);

/** A rule of the process as the runner gives it (the package's, else the tenant's of before), else the default. */
export function ruleOf(config: GitHubIssuesConfig, rule: 'maxChanges' | 'failuresToBlock', fallback: number): number {
    return number(config[rule], fallback);
}

/**
 * The dispatcher, used only for its rules: it never starts a turn here. `failures`: the failed turns in a row of the
 * issue at hand (the runner keeps no count the dispatcher could read). `claimed`: the issues the runner has a turn on.
 */
export function rulesOf(github: GitHubApi, config: GitHubIssuesConfig, failures = 0, log = stderr, claimed: string[] = []): Dispatcher {
    const rules = new Dispatcher({
        github,
        runTurn: async () => {
            throw new Error('the runner runs the turns');
        },
        failures: { get: () => failures, set: () => undefined },
        options: { maxParallel: 0, turnTimeout: RUN_MINUTES * 60, failuresToBlock: ruleOf(config, 'failuresToBlock', 2), agentEnv: {}, maxChanges: ruleOf(config, 'maxChanges', 1) },
        log,
        turnLog: { write: () => undefined },
    });
    rules.holdRunning(claimed);
    return rules;
}

const keyOf = (repository: string, issue: number) => `${repository}#${issue}`;
const parseKey = (key: string): { repository: string; issue: number } | null => {
    const match = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(key);
    return match ? { repository: match[1]!, issue: Number(match[2]) } : null;
};

/** Whether the workflow of a repository is the one of the package: by its id (a repository without one: never). */
export function ofPackage(config: Pick<GitHubIssuesConfig, 'workflowId'>, workflow: Pick<Workflow, 'workflowId'>): boolean {
    return !config.workflowId || workflow.workflowId === config.workflowId;
}

/** Whether this engine knows the contract a repository is written for. */
export const knownContract = (workflow: Pick<Workflow, 'contract'>) => CONTRACTS.includes(contractOf(workflow));

// ── verify ─────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The signature of GitHub on the webhook, and only the events the workflow listens to: the event, trimmed. Runner #14:
 * one address for every workflow of the tenant, so `route` says where the event goes: the `workflowId` and the contract
 * of the repository (its `dispatch.json`), `none` for a repository without a workflow.
 */
export async function verify(input: { request?: { headers?: Record<string, string>; body?: string } }, config: GitHubIssuesConfig, github?: GitHubApi): Promise<Record<string, unknown>> {
    const headers = Object.fromEntries(Object.entries(input.request?.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]));
    const body = input.request?.body ?? '';
    if (!config.webhookSecret || !validSignature(config.webhookSecret, body, headers['x-hub-signature-256'])) return { accept: false };
    const name = headers['x-github-event'];
    if (!name || !EVENTS.includes(name)) return { accept: false };
    let payload: Record<string, any>;
    try {
        payload = JSON.parse(body);
    } catch {
        return { accept: false };
    }
    // What `select` reads of it, not the whole payload (a push can be large).
    const event = {
        type: 'github',
        name,
        delivery: headers['x-github-delivery'],
        payload: {
            action: payload.action,
            ...(payload.issue ? { issue: { number: payload.issue.number, ...(payload.issue.pull_request ? { pull_request: true } : {}) } } : {}),
            ...(payload.comment ? { comment: { body: payload.comment.body ?? '', user: { login: payload.comment.user?.login ?? '', type: payload.comment.user?.type ?? '' } } } : {}),
            ...(payload.repository ? { repository: { full_name: payload.repository.full_name, default_branch: payload.repository.default_branch } } : {}),
            ...(payload.ref ? { ref: payload.ref } : {}),
            ...(Array.isArray(payload.commits) ? { commits: payload.commits.map((commit: { added?: string[] }) => ({ added: commit.added ?? [] })) } : {}),
            // Runner #42: a check run, enough to find the rollout of its commit.
            ...(payload.check_run ? {
                check_run: {
                    name: payload.check_run.name,
                    status: payload.check_run.status,
                    conclusion: payload.check_run.conclusion ?? null,
                    head_sha: payload.check_run.head_sha,
                    check_suite: { head_branch: payload.check_run.check_suite?.head_branch ?? null },
                },
            } : {}),
        },
    };
    const repository = typeof payload.repository?.full_name === 'string' ? payload.repository.full_name : undefined;
    return { accept: true, event, ...(repository && github ? { route: await routeOf(github, repository) } : {}) };
}

/** Where an event of a repository goes: the workflow of its `dispatch.json` and its contract; `none`: it runs none. */
export async function routeOf(github: GitHubApi, repository: string): Promise<{ repository: string; workflowId?: string; contract?: number; none?: true; error?: true }> {
    try {
        const workflow = await readWorkflow(github, repository);
        if (!workflow) return { repository, none: true };
        return { repository, ...(workflow.workflowId ? { workflowId: workflow.workflowId } : {}), contract: contractOf(workflow) };
    } catch {
        return { repository, error: true };
    }
}

// ── select ─────────────────────────────────────────────────────────────────────────────────────────────

/** An issue the runner may give a turn: its key, input, route, priority and group. */
export type SelectedObject = {
    key: string;
    state: string;
    input: TurnInput;
    route: { agent: string; command: string };
    priority: number;
    group?: string;
    /** The models of the agent in order, each on each provider that serves it (runner 2.11); its effort. */
    options?: { effort?: string; models?: Array<{ provider: string; model: string; effort?: string }> };
    /** Playbook #7 (runner 2.16): the project and the agent whose model, chosen in Agentico, the run takes. */
    choice?: { project: string; agent: string };
    created: number;
};

/**
 * The issues of an event that get a turn, as the dispatcher picks them (`candidate`: the workflow of the repository,
 * its `needs:`, the issues it is blocked by, the changes in flight), best first. Around them, what the reconciliation
 * of the dispatcher does on GitHub: the sources merged, the pull requests in conflict, the CI gate, the answers of a
 * person, the turns that stopped without ending.
 */
export async function select(input: { event?: any; claimed?: string[] }, github: GitHubApi, config: GitHubIssuesConfig, now = Date.now()): Promise<{ objects: Array<Omit<SelectedObject, 'created'>>; repositories: { contract: string[]; again?: string[] } }> {
    const rules = rulesOf(github, config, 0, stderr, Array.isArray(input.claimed) ? input.claimed.map(String) : []);
    const event = input.event ?? {};
    const found: SelectedObject[] = [];
    /** Runner #14: the repositories of the package written for a contract this engine does not know. */
    const contract = new Set<string>();
    /** The workflow of a repository when it is the package's, with a contract known; else nothing to do there. */
    const ours = async (repository: string): Promise<Workflow | null> => {
        const workflow = await rules.workflowOf(repository, true);
        if (!workflow || workflow.paused || !ofPackage(config, workflow)) return null;
        if (!knownContract(workflow)) {
            contract.add(repository);
            return null;
        }
        return workflow;
    };
    const issues = async (repository: string, numbers: number[]) => {
        const workflow = await ours(repository);
        if (!workflow) return;
        const own = rules;
        // The CI gate at each event too, not only at the reconciliation: an issue left at it in a repository without CI
        // (or whose CI already ended) goes on to its next agent now, not ten minutes later.
        const moved = await own.ciGates(repository, workflow).catch(() => [] as number[]);
        for (const issue of [...new Set([...numbers, ...moved])]) {
            const candidate = await own.candidate(repository, issue, false).catch(() => null);
            if (candidate) found.push(await objectOf(own, workflow, candidate));
        }
    };
    const repository = async (name: string, sources: string[] = []) => {
        const workflow = await ours(name);
        if (!workflow) return;
        if (sources.length) await rules.openSources(name, sources);
        await rules.conflicts(name, workflow);
        await rules.ciGates(name, workflow);
        await rules.rollouts(name, workflow);
        const open: Issue[] = [];
        for (let page = 1; ; page += 1) {
            const batch = await github.request<Issue[]>('GET', `/repos/${name}/issues?state=open&per_page=100&page=${page}`);
            open.push(...batch);
            if (batch.length < 100) break;
        }
        const waiting = open.filter((issue) => !issue.pull_request && workflow.agents[workOf(workflow, issue.labels).needs ?? '']);
        for (const issue of waiting) await resumeStale(github, name, workflow, issue, now);
        await issues(name, waiting.map((issue) => issue.number));
    };
    const everyRepository = async () => {
        for (let page = 1; ; page += 1) {
            const body = await github.request<{ repositories: Array<{ full_name: string; archived?: boolean }> }>('GET', `/installation/repositories?per_page=100&page=${page}`);
            for (const item of body.repositories.filter((candidate) => !candidate.archived)) {
                await repository(item.full_name).catch(() => undefined);
            }
            if (body.repositories.length < 100) break;
        }
    };

    if (event.type === 'github') {
        const action = actionOf(event.name, event.payload ?? {});
        if (action.kind === 'issue') await issues(action.repository, [action.number]);
        else if (action.kind === 'comment') {
            await rules.handBack(action.repository, action.number, action.comment).catch(() => false);
            await issues(action.repository, [action.number]);
        } else if (action.kind === 'repository') await repository(action.repository, action.sources);
        else if (action.kind === 'rollout') {
            // Runner #42: only the rollout of that commit; a failed one goes to its agent, whose turn starts now.
            const workflow = await ours(action.repository);
            const moved = workflow ? await rules.rollouts(action.repository, workflow, { sha: action.sha, branch: action.branch }) : [];
            if (moved.length) await issues(action.repository, moved);
        }
    } else if ((event.type === 'chain' || event.type === 'credit') && typeof event.object === 'string') {
        // The agent left the issue to another: its next turn now, not at the next event. Or its run was out of credit
        // and another of its models has some (runner 2.11): again at once.
        const key = parseKey(event.object);
        if (key) await issues(key.repository, [key.issue]);
    } else if (event.type === 'run' || event.repository) {
        // Asked by hand: one issue, one repository, or all of them.
        if (typeof event.repository === 'string' && Number.isInteger(event.issue)) await issues(event.repository, [event.issue]);
        else if (typeof event.repository === 'string') await repository(event.repository);
        else await everyRepository();
    } else {
        // The schedule: the reconciliation of every repository of the installation.
        await everyRepository();
    }
    // The project of higher priority first, then the Priority of the issue, then the oldest (the runner keeps the order of equals).
    const objects = found
        .filter((item, index) => found.findIndex((other) => other.key === item.key) === index)
        .sort((a, b) => b.priority - a.priority || a.created - b.created)
        .map(({ created: _created, ...item }) => item);
    // Runner #20: an issue still at the CI gate: the runner looks at its repository again in a minute (a timer here is
    // lost with the container of the event).
    const again = [...rules.gatesWaiting].sort();
    return { objects, repositories: { contract: [...contract].sort(), ...(again.length ? { again } : {}) } };
}

/** The object of an issue that gets a turn. */
async function objectOf(rules: Dispatcher, workflow: Workflow, candidate: Candidate): Promise<SelectedObject> {
    const settings = workflow.agents[candidate.agent];
    // A CR that would open a new pull request starts one at a time in its repository; one in flight always goes on.
    const starts = settings.opensPullRequests && !(await rules.changesInFlight(candidate.repository, workflow)).includes(candidate.number);
    return {
        key: keyOf(candidate.repository, candidate.number),
        state: candidate.agent,
        input: {
            repository: candidate.repository,
            issue: candidate.number,
            agent: candidate.agent,
            agentFile: settings.opencodeAgent,
            name: settings.name,
            workBranch: workflow.workBranch,
            opensPullRequests: !!settings.opensPullRequests,
        },
        route: { agent: AGENT, command: 'turn' },
        priority: (PRIORITY_LEVELS - 1 - candidate.rank) * PRIORITY_LEVELS + (PRIORITY_LEVELS - 1 - candidate.priority),
        ...(starts ? { group: `${candidate.repository}:changes` } : {}),
        ...(optionsOf(settings) ? { options: optionsOf(settings)! } : {}),
        ...(choiceOf(workflow, settings) ? { choice: choiceOf(workflow, settings)! } : {}),
        created: candidate.created,
    };
}

/**
 * Playbook #7: the project and the agent whose model the runner resolves when the run starts (runner 2.16): the choice
 * of the project in Agentico, else the default of the organization on the runner. None for a package of before.
 */
export function choiceOf(workflow: Pick<Workflow, 'project'>, settings: Workflow['agents'][string]): SelectedObject['choice'] | undefined {
    return workflow.project && settings.choice ? { project: workflow.project, agent: settings.choice } : undefined;
}

/** The most models a run takes (runner 2.11). */
const MODELS_MAX = 10;
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/**
 * What the run of an agent is given: its models in order (each model of the package, first the preferred, on each provider
 * that serves it, as the dispatcher tries them; the runner takes the first connected with credit), and its effort.
 */
export function optionsOf(settings: Workflow['agents'][string]): SelectedObject['options'] | undefined {
    const effort = settings.effort && EFFORTS.includes(settings.effort) ? settings.effort : undefined;
    const models = (settings.models ?? [])
        .flatMap((model) => model.offers.map((offer) => ({ provider: offer.provider, model: offer.model, ...(effort ? { effort } : {}) })))
        .filter((item) => /^[a-z][a-z0-9-]{0,39}$/.test(item.provider) && item.model && item.model.length <= 120)
        .filter((item, index, all) => all.findIndex((other) => other.provider === item.provider && other.model === item.model) === index)
        .slice(0, MODELS_MAX);
    if (!effort && !models.length) return undefined;
    return { ...(effort ? { effort } : {}), ...(models.length ? { models } : {}) };
}

/**
 * An issue claimed by a turn that stopped without ending (the runner restarted, or its claim ran out): back to the
 * status it had before the claim, with a comment, as the dispatcher does. Only a claim older than a claim of the
 * runner: a younger one may be a turn still running.
 */
export async function resumeStale(github: GitHubApi, repository: string, workflow: Workflow, issue: Issue, now = Date.now()): Promise<boolean> {
    const { needs, status } = workOf(workflow, issue.labels);
    const agent = needs ? workflow.agents[needs] : undefined;
    if (!needs || !agent || status !== (agent.claim ?? `in-${needs}`)) return false;
    const base = `/repos/${repository}/issues/${issue.number}`;
    const last = Math.max(1, Math.ceil((typeof issue.comments === 'number' ? issue.comments : 0) / 100));
    const comments: Array<IssueComment & { created_at?: string }> = [];
    for (const page of last > 1 ? [last - 1, last] : [last]) comments.push(...await github.request<Array<IssueComment & { created_at?: string }>>('GET', `${base}/comments?per_page=100&page=${page}`));
    const interrupted = interruptedClaim(needs, comments);
    if (!interrupted) return false;
    const claim = [...comments].reverse().find((comment) => /<!-- playbook \{[^\n]*"event":"claim"/.test(comment.body ?? ''));
    const at = Date.parse(claim?.created_at ?? '');
    if (!Number.isFinite(at) || now - at < CLAIM_MINUTES * 60_000) return false;
    if (interrupted.from && interrupted.from !== status) {
        await github.request('DELETE', `${base}/labels/${encodeURIComponent(workflow.statusPrefix + status)}`).catch(() => undefined);
        await github.request('POST', `${base}/labels`, { labels: [workflow.statusPrefix + interrupted.from] });
    }
    const back = interrupted.from && interrupted.from !== status ? ` It goes back to ${workflow.statusPrefix}${interrupted.from}` : ' It';
    await github.request('POST', `${base}/comments`, {
        body: `<!-- playbook ${JSON.stringify({ event: 'interrupted', agent: needs, ...(interrupted.from ? { status: interrupted.from } : {}) })} -->
The turn of **${agent.name}** stopped without ending.${back} runs again when a worker is free.`,
    });
    return true;
}

// ── prepare ────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The container of the agent: the repository at the working branch, a token of the installation with the permissions
 * of the agent (an hour), and what the command line of the repository reads. The token and the memory are secret.
 */
export async function prepare(input: { object?: { key?: string; input?: Partial<TurnInput> } }, github: GitHubApi, config: GitHubIssuesConfig): Promise<Record<string, unknown>> {
    const given = input.object?.input ?? {};
    const repository = String(given.repository ?? '');
    const issue = Number(given.issue);
    if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !Number.isInteger(issue)) throw new Error('the object is not an issue of a repository');
    const workflow = await readWorkflow(github, repository);
    const settings = workflow?.agents[String(given.agent ?? '')];
    if (!workflow || !settings) throw new Error('the agent is not in the workflow of the repository');
    const token = await github.turnToken(repository, settings.permissions);
    const author = `playbook-${settings.opencodeAgent}`;
    const memory = config.memoryUrl && config.memoryKey ? JSON.stringify({ url: config.memoryUrl, apiKey: config.memoryKey }) : undefined;
    return {
        repository: { url: `https://github.com/${repository}.git`, ref: workflow.workBranch, tokenEnv: 'GITHUB_TOKEN', username: 'x-access-token' },
        env: {
            GITHUB_TOKEN: token,
            GITHUB_REPOSITORY: repository,
            PLAYBOOK_AGENT: settings.opencodeAgent,
            PLAYBOOK_ISSUE: String(issue),
            PLAYBOOK_BRANCH: workflow.workBranch,
            PLAYBOOK_TIMEOUT: String(RUN_MINUTES * 60),
            GIT_AUTHOR_NAME: author,
            GIT_AUTHOR_EMAIL: `${author}@users.noreply.github.com`,
            GIT_COMMITTER_NAME: author,
            GIT_COMMITTER_EMAIL: `${author}@users.noreply.github.com`,
            ...(memory ? { PLAYBOOK_MEMORY: memory } : {}),
        },
        secret: ['GITHUB_TOKEN', ...(memory ? ['PLAYBOOK_MEMORY'] : [])],
    };
}

// ── apply ──────────────────────────────────────────────────────────────────────────────────────────────

/**
 * After the run: the agent writes on GitHub itself (its command line), so `apply` only checks that the issue moved.
 * One that did not (the run failed, ran out of time, or ended leaving it where it was) gets what the dispatcher does:
 * a comment and another turn, past `failuresToBlock` in a row a person. The count is on the issue (its comments).
 */
export async function apply(input: { object?: { key?: string; input?: Partial<TurnInput> }; run?: { status?: string; error?: string; output?: any; until?: string; startedAt?: string } }, github: GitHubApi, config: GitHubIssuesConfig): Promise<Record<string, unknown>> {
    const given = input.object?.input ?? {};
    const repository = String(given.repository ?? '');
    const issue = Number(given.issue);
    const agent = String(given.agent ?? '');
    const rules = rulesOf(github, config);
    const workflow = await rules.workflowOf(repository, true);
    if (!workflow || !workflow.agents[agent]) return { moved: false, reason: 'no-workflow' };
    const base = `/repos/${repository}/issues/${issue}`;
    const now = await github.request<Issue>('GET', base);
    const moved = now.state !== 'open' || workOf(workflow, now.labels).needs !== agent;
    if (moved) return { moved: true };
    const comments: IssueComment[] = [];
    const last = Math.max(1, Math.ceil((typeof now.comments === 'number' ? now.comments : 0) / 100));
    for (const page of last > 1 ? [last - 1, last] : [last]) comments.push(...await github.request<IssueComment[]>('GET', `${base}/comments?per_page=100&page=${page}`).catch(() => [] as IssueComment[]));
    const run = input.run ?? {};
    // Runner #20: it left the issue, and the CI gate already sent it back to it (a CI faster than the end of the turn).
    if (leftInTurn(agent, comments, run.startedAt)) return { moved: true, back: true };
    // No model of the agent with credit (runner 2.11): no failure. It waits with its agent, back to the status it had.
    if (run.status === 'no-credit') return waitForCredit(github, repository, workflow, now, agent, comments, run.until);
    const count = failuresInRow(agent, comments);
    const ok = run.status === 'ok' || run.status === 'below-threshold';
    const code = ok ? 0 : run.error === 'run-timeout' ? 124 : 1;
    const reason = ok ? undefined : REASONS[run.error ?? ''] ?? `the run ended with ${run.error ?? run.status ?? 'an error'}`;
    const output = ok && run.output && typeof run.output.summary === 'string' ? run.output.summary : '';
    await rulesOf(github, config, count).failed(workflow, repository, issue, agent, code, output, reason);
    return { moved: false, failures: count + 1 };
}

/**
 * The models of the agent are out of credit: the issue stays with it, back to the status it received the work with, and
 * runs again by itself at the next event or reconciliation after `until`. Said once, not at every try (as the dispatcher).
 */
async function waitForCredit(github: GitHubApi, repository: string, workflow: Workflow, issue: Issue, agent: string, comments: IssueComment[], until?: string): Promise<Record<string, unknown>> {
    const marker = (body: string | null | undefined) => {
        try {
            return JSON.parse(/<!-- playbook (\{[^\n]*?\}) -->/.exec(body ?? '')?.[1] ?? 'null') as Record<string, unknown> | null;
        } catch {
            return null;
        }
    };
    const lastMove = comments.map((comment) => marker(comment.body)).filter((item) => item && item.event !== 'note' && item.event !== 'report').at(-1);
    if (lastMove?.event === 'interrupted' && lastMove.reason === 'credit' && lastMove.agent === agent) return { moved: false, waiting: 'credit', ...(until ? { until } : {}) };
    const base = `/repos/${repository}/issues/${issue.number}`;
    const { status } = workOf(workflow, issue.labels);
    const from = interruptedClaim(agent, comments)?.from;
    if (from && from !== status) {
        if (status) await github.request('DELETE', `${base}/labels/${encodeURIComponent(workflow.statusPrefix + status)}`).catch(() => undefined);
        await github.request('POST', `${base}/labels`, { labels: [workflow.statusPrefix + from] });
    }
    const name = workflow.agents[agent]?.name ?? agent;
    const after = until ? ` It runs again by itself after ${until.slice(0, 16).replace('T', ' ')} UTC, on the first account with credit.` : ' It runs again by itself once a provider of its models has credit.';
    await github.request('POST', `${base}/comments`, {
        body: `<!-- playbook ${JSON.stringify({ event: 'interrupted', agent, ...(from ? { status: from } : {}), reason: 'credit', ...(until ? { until } : {}) })} -->\nThe turn of **${name}** stopped: the providers of its models are out of credit for now. It waits with ${name}.${after}`,
    });
    return { moved: false, waiting: 'credit', ...(until ? { until } : {}) };
}

/** Why a run failed, as the dispatcher says it on the issue. */
const REASONS: Record<string, string> = {
    'run-timeout': 'it ran out of time',
    'prepare-failed': 'its container could not be prepared (the token or the workflow of the repository)',
    'clone-failed': 'the repository could not be cloned',
    'invalid-output': 'it did not end with its answer',
};

// ── the program ────────────────────────────────────────────────────────────────────────────────────────

export async function runHook(hook: string, input: any, config: GitHubIssuesConfig, github?: GitHubApi): Promise<Record<string, unknown>> {
    const configured = !!config.appId && !!config.privateKey;
    const api = github ?? (configured ? createGitHub({ appId: config.appId, privateKey: config.privateKey, ...(config.installationId ? { installationId: Number(config.installationId) } : {}) }) : undefined);
    if (hook === 'verify') return verify(input, config, api);
    if (!api) throw new Error('the GitHub connection of the tenant is not given');
    if (hook === 'select') return select(input, api, config);
    if (hook === 'prepare') return prepare(input, api, config);
    if (hook === 'apply') return apply(input, api, config);
    throw new Error(`unknown hook ${hook}`);
}
