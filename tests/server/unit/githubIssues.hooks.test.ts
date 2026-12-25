// @vitest-environment node
import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { failuresInRow, leftInTurn } from '../../../server/src/types/githubIssues/answers.ts';
import type { GitHubApi, TokenPermissions } from '../../../server/src/types/githubIssues/github.ts';
import { GitHubError } from '../../../server/src/types/githubIssues/github.ts';
import { AGENT, CLAIM_MINUTES, RUN_MINUTES, apply, choiceOf, ofPackage, prepare, resumeStale, ruleOf, select, verify, type GitHubIssuesConfig } from '../../../server/src/types/githubIssues/hooks.ts';
import { CONTRACTS, contractOf, type Workflow } from '../../../server/src/types/githubIssues/workflow.ts';

// Runner #14: the hooks of the type `github-issues`, from the workflow package `playbook` of Playbook. They pick the
// issues as the dispatcher does, prepare the container of the agent with a token of its permissions, and after the run
// check that the issue moved (a comment and another turn, then a person, when it did not). Only the repositories of the
// workflow of the package, written for a contract the engine knows.

const WORKFLOW = {
    workflow: 'Delivery',
    workflowId: 'delivery',
    version: 3,
    workBranch: 'develop',
    needsPrefix: 'needs:',
    statusPrefix: 'status:',
    human: 'human',
    blocked: 'blocked',
    interrupted: 'interrupted',
    answered: { status: 'answered', finalRoutes: [] },
    agents: {
        architect: { name: 'Architect', opencodeAgent: 'architect', permissions: { metadata: 'read', issues: 'write', contents: 'read' } },
        developer: {
            name: 'Developer', opencodeAgent: 'developer', permissions: { metadata: 'read', issues: 'write', contents: 'write', pull_requests: 'write' }, opensPullRequests: true, effort: 'high',
            models: [
                { name: 'Opus', offers: [{ provider: 'claude-code', model: 'opus' }, { provider: 'anthropic', model: 'claude-opus-5-5' }] },
                { name: 'Kimi', offers: [{ provider: 'opencode-go', model: 'opencode-go/kimi-k3' }] },
            ],
        },
    },
};

const config: GitHubIssuesConfig = { appId: '1', privateKey: 'pem', webhookSecret: 'hook-secret', memoryUrl: 'https://memory.example.com', memoryKey: 'sm-key', workflowId: 'delivery' };

type FakeIssue = { number: number; state: string; labels: string[]; comments: Array<{ body: string; user: { login: string; type: string }; created_at: string }>; created_at: string };

/** The workflow with the CI gate on the hand-over from the developer to the reviewer (a repository may have no CI). */
const GATED = {
    ...WORKFLOW,
    agents: { ...WORKFLOW.agents, reviewer: { name: 'Reviewer', opencodeAgent: 'reviewer', permissions: { metadata: 'read', issues: 'write', contents: 'read' } } },
    ci: { needs: 'ci', failed: 'ci-failed', timeoutMinutes: 30, routes: { 'developer-developed-reviewer': { from: 'developer', to: 'reviewer', status: 'developed' } } },
};

/** Runner #42: the workflow with the rollout of its releases, failed ones to the architect (the tester of the release here). */
const ROLLOUT = {
    ...WORKFLOW,
    rollout: { branch: 'main', checks: ['App Hosting - Rollout', 'Deploy'], label: 'release', status: 'in-rollout', failed: { to: 'architect', status: 'rollout-failed' }, timeoutMinutes: 60 },
};

function fakeGitHub(options: { paused?: boolean; priority?: string; openPulls?: number[]; ci?: boolean; dirty?: boolean; workflow?: object | null; settling?: number; ciPending?: boolean; checkRuns?: object[] } = {}) {
    /** Runner #18: GitHub still working out whether the pull requests merge, for this many asks. */
    let settling = options.settling ?? 0;
    const asked = { pulls: 0 };
    const issues = new Map<number, FakeIssue>();
    const tokens: Array<{ repository: string; permissions: TokenPermissions }> = [];
    const checked: string[] = [];
    const file = (text: string) => ({ content: Buffer.from(text).toString('base64') });
    const bot = (body: string, at = '2026-12-12T08:00:00Z') => ({ body, user: { login: 'acme-playbook[bot]', type: 'Bot' }, created_at: at });
    const add = (number: number, labels: string[], comments: FakeIssue['comments'] = []) =>
        issues.set(number, { number, state: 'open', labels, comments, created_at: new Date(2026, 9, number).toISOString() });
    const dispatch = options.workflow === undefined ? (options.ci ? GATED : WORKFLOW) : options.workflow;
    const github: GitHubApi = {
        async request<T>(method: string, path: string, body?: unknown): Promise<T> {
            let match: RegExpExecArray | null;
            if (method === 'GET' && path === '/repos/acme/app') return { default_branch: 'develop' } as T;
            if (path.startsWith('/repos/acme/app/contents/.playbook/dispatch.json')) {
                if (dispatch === null) throw new GitHubError('Not Found', 404);
                return file(JSON.stringify(dispatch)) as T;
            }
            if (path.startsWith('/repos/acme/app/contents/.playbook/state.yaml')) return file(`paused: ${!!options.paused}\n${options.priority ? `priority: ${options.priority}\n` : ''}`) as T;
            if (path.startsWith('/repos/acme/app/pulls?')) return (options.openPulls ?? []).map((issue) => ({ number: 100 + issue, head: { ref: `playbook/issue-${issue}` }, base: { ref: 'develop' } })) as T;
            if ((match = /^\/repos\/acme\/app\/pulls\/(\d+)$/.exec(path))) return (asked.pulls += 1, settling-- > 0 ? { mergeable: null } : options.dirty ? { mergeable: false, mergeable_state: 'dirty' } : { mergeable: true, mergeable_state: 'clean' }) as T;
            if (path.startsWith('/installation/repositories')) return { repositories: [{ full_name: 'acme/app' }] } as T;
            if (method === 'GET' && path.startsWith('/repos/acme/app/issues?')) {
                const label = /labels=([^&]+)/.exec(path);
                if (label) return [...issues.values()].filter((issue) => issue.state === 'open' && issue.labels.includes(decodeURIComponent(label[1]!))).map((issue) => ({ ...issue, comments: issue.comments.length, labels: issue.labels.map((name) => ({ name })) })) as T;
                return [...issues.values()].filter((issue) => issue.state === 'open').map((issue) => ({ ...issue, comments: issue.comments.length, labels: issue.labels.map((name) => ({ name })) })) as T;
            }
            if (/\/dependencies\/blocked_by$/.test(path)) return [] as T;
            // Runner #20: a CI still running on the commit of the leave.
            if (path.startsWith('/repos/acme/app/actions/runs?')) return { workflow_runs: options.ciPending ? [{ id: 1, name: 'CI', status: 'in_progress', conclusion: null }] : [] } as T;
            if (path.startsWith('/repos/acme/app/actions/workflows')) return { total_count: options.ciPending ? 1 : 0 } as T;
            if ((match = /^\/repos\/acme\/app\/commits\/([0-9a-f]+)\/check-runs\?/.exec(path))) return (checked.push(match[1]!), { total_count: (options.checkRuns ?? []).length, check_runs: options.checkRuns ?? [] }) as T;
            if ((match = /^\/repos\/acme\/app\/issues\/(\d+)$/.exec(path)) && method === 'PATCH') {
                issues.get(Number(match[1]))!.state = (body as { state: string }).state;
                return {} as T;
            }
            if ((match = /^\/repos\/acme\/app\/issues\/(\d+)\/comments\?/.exec(path)) && method === 'GET') return issues.get(Number(match[1]))!.comments as T;
            if ((match = /^\/repos\/acme\/app\/issues\/(\d+)\/comments$/.exec(path)) && method === 'POST') {
                issues.get(Number(match[1]))!.comments.push(bot((body as { body: string }).body, '2026-12-12T09:00:00Z'));
                return {} as T;
            }
            if ((match = /^\/repos\/acme\/app\/issues\/(\d+)\/labels\/(.+)$/.exec(path)) && method === 'DELETE') {
                const issue = issues.get(Number(match[1]))!;
                issue.labels = issue.labels.filter((name) => name !== decodeURIComponent(match![2]!));
                return {} as T;
            }
            if ((match = /^\/repos\/acme\/app\/issues\/(\d+)\/labels$/.exec(path)) && method === 'POST') {
                issues.get(Number(match[1]))!.labels.push(...(body as { labels: string[] }).labels);
                return {} as T;
            }
            if ((match = /^\/repos\/acme\/app\/issues\/(\d+)$/.exec(path)) && method === 'GET') {
                const issue = issues.get(Number(match[1]));
                if (!issue) throw new GitHubError('Not Found', 404);
                return { ...issue, node_id: `I_${issue.number}`, comments: issue.comments.length, labels: issue.labels.map((name) => ({ name })) } as T;
            }
            throw new Error(`unexpected ${method} ${path}`);
        },
        async graphql<T>(): Promise<T> {
            return { node: { projectItems: { nodes: [] } } } as T;
        },
        async turnToken(repository: string, permissions: TokenPermissions) {
            tokens.push({ repository, permissions });
            return 'ghs_turn_token';
        },
    };
    return { github, issues, tokens, add, bot, asked, checked };
}

export const signed = (body: string, event: string, secret = 'hook-secret') => ({
    request: {
        method: 'POST',
        query: {},
        body,
        headers: { 'X-GitHub-Event': event, 'X-GitHub-Delivery': 'd-1', 'X-Hub-Signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}` },
    },
});
const issueEvent = (number: number) => ({ type: 'github', name: 'issues', payload: { action: 'labeled', issue: { number }, repository: { full_name: 'acme/app', default_branch: 'develop' } } });

describe('verify', () => {
    it('accepts what GitHub signed with the secret of the tenant, only the events the workflow listens to, trimmed', async () => {
        const body = JSON.stringify({ action: 'labeled', issue: { number: 7, title: 'big', body: 'x'.repeat(1000) }, repository: { full_name: 'acme/app', default_branch: 'develop' }, sender: { login: 'someone' } });
        const verified = await verify(signed(body, 'issues'), config) as { accept: boolean; event: { name: string; payload: Record<string, unknown> } };
        expect(verified.accept).toBe(true);
        expect(verified.event.name).toBe('issues');
        expect(verified.event.payload).toEqual({ action: 'labeled', issue: { number: 7 }, repository: { full_name: 'acme/app', default_branch: 'develop' } });
        expect(await verify(signed(body, 'issues', 'another-secret'), config)).toEqual({ accept: false });
        expect(await verify(signed(body, 'star'), config)).toEqual({ accept: false });
        expect(await verify(signed(body, 'issues'), { ...config, webhookSecret: '' })).toEqual({ accept: false });
    });

    it('says where the event goes: the workflow and the contract of the repository, none without a workflow', async () => {
        const body = JSON.stringify({ action: 'labeled', issue: { number: 7 }, repository: { full_name: 'acme/app' } });
        expect(await verify(signed(body, 'issues'), config, fakeGitHub().github)).toMatchObject({ accept: true, route: { repository: 'acme/app', workflowId: 'delivery', contract: 1 } });
        expect(await verify(signed(body, 'issues'), config, fakeGitHub({ workflow: { ...WORKFLOW, workflowId: undefined, contract: 2 } }).github)).toMatchObject({ route: { repository: 'acme/app', contract: 2 } });
        expect(await verify(signed(body, 'issues'), config, fakeGitHub({ workflow: null }).github)).toMatchObject({ route: { repository: 'acme/app', none: true } });
    });
});

describe('select', () => {
    it('gives an issue on an agent its turn: the built-in agent, the agent of the repository in its input, its priority', async () => {
        const fake = fakeGitHub({ priority: 'high' });
        fake.add(7, ['needs:architect', 'status:ready']);
        const { objects } = await select({ event: issueEvent(7) }, fake.github, config);
        expect(objects).toEqual([{
            key: 'acme/app#7',
            state: 'architect',
            input: { repository: 'acme/app', issue: 7, agent: 'architect', agentFile: 'architect', name: 'Architect', workBranch: 'develop', opensPullRequests: false },
            route: { agent: AGENT, command: 'turn' },
            // A repository of high priority, an issue of normal priority.
            priority: 7,
        }]);
        expect(AGENT).toBe('runner/github-issues-agent');
    });

    it('an issue left at the CI gate in a repository without CI goes on to its next agent at the event, not at the reconciliation', async () => {
        const fake = fakeGitHub({ ci: true });
        const leave = '<!-- playbook {"event":"leave","agent":"developer","route":"developer-developed-reviewer","to":"reviewer","status":"developed","gate":"ci","sha":"abc1234def"} -->\n**Developer** → **Reviewer**';
        fake.add(7, ['needs:ci', 'status:developed'], [fake.bot(leave)]);
        const { objects } = await select({ event: issueEvent(7) }, fake.github, config);
        expect(fake.issues.get(7)!.labels).toEqual(expect.arrayContaining(['needs:reviewer', 'status:developed']));
        expect(objects).toMatchObject([{ key: 'acme/app#7', state: 'reviewer', input: { agent: 'reviewer' } }]);
    });

    it('runner #20: an issue still at the CI gate: its repository said, for the runner to look again; none once it moved', async () => {
        const fake = fakeGitHub({ ci: true, ciPending: true });
        const leave = '<!-- playbook {"event":"leave","agent":"developer","route":"developer-developed-reviewer","to":"reviewer","status":"developed","gate":"ci","sha":"abc1234def"} -->\n**Developer** → **Reviewer**';
        fake.add(7, ['needs:ci', 'status:developed'], [fake.bot(leave, new Date().toISOString())]);
        const waiting = await select({ event: issueEvent(7) }, fake.github, config);
        expect(waiting.objects).toEqual([]);
        expect(waiting.repositories.again).toEqual(['acme/app']);
        const done = fakeGitHub({ ci: true });
        done.add(7, ['needs:ci', 'status:developed'], [done.bot(leave, new Date().toISOString())]);
        expect((await select({ event: issueEvent(7) }, done.github, config)).repositories.again).toBeUndefined();
    });

    it('nothing for an issue with a person, nor in a paused repository', async () => {
        const fake = fakeGitHub();
        fake.add(7, ['needs:human', 'status:blocked']);
        expect((await select({ event: issueEvent(7) }, fake.github, config)).objects).toEqual([]);
        const paused = fakeGitHub({ paused: true });
        paused.add(8, ['needs:architect']);
        expect((await select({ event: issueEvent(8) }, paused.github, config)).objects).toEqual([]);
    });

    it('only the repositories of the workflow of the package, at any start; one of another contract said, never worked', async () => {
        const starts = [{ event: issueEvent(8) }, { event: { type: 'chain', object: 'acme/app#8' } }, { event: { type: 'run', repository: 'acme/app' } }, { event: { type: 'schedule' } }];
        for (const start of starts) {
            const ours = fakeGitHub();
            ours.add(8, ['needs:architect']);
            expect(await select(start, ours.github, config)).toMatchObject({ objects: [{ key: 'acme/app#8' }], repositories: { contract: [] } });
            // Another workflow, or a package of before without the id: not this package's.
            for (const workflow of [{ ...WORKFLOW, workflowId: 'content' }, { ...WORKFLOW, workflowId: undefined }]) {
                const other = fakeGitHub({ workflow });
                other.add(8, ['needs:architect']);
                expect(await select(start, other.github, config)).toEqual({ objects: [], repositories: { contract: [] } });
            }
            const newer = fakeGitHub({ workflow: { ...WORKFLOW, contract: 2 } });
            newer.add(8, ['needs:architect']);
            expect(await select(start, newer.github, config)).toEqual({ objects: [], repositories: { contract: ['acme/app'] } });
        }
        expect(ofPackage({}, { workflowId: 'content' })).toBe(true);
        expect(CONTRACTS).toEqual([1]);
        expect(contractOf({})).toBe(1);
    });

    it('the rules of the process as the runner gives them (the package, else the tenant of before), else the defaults', () => {
        expect(ruleOf({ ...config, maxChanges: '3' }, 'maxChanges', 1)).toBe(3);
        expect(ruleOf(config, 'maxChanges', 1)).toBe(1);
        expect(ruleOf({ ...config, failuresToBlock: 'x' }, 'failuresToBlock', 2)).toBe(2);
        expect({ RUN_MINUTES, CLAIM_MINUTES }).toEqual({ RUN_MINUTES: 60, CLAIM_MINUTES: 90 });
    });

    it('a CR that would open a new pull request starts in the group of its repository; one in flight goes on; past maxChanges it waits', async () => {
        const fake = fakeGitHub();
        fake.add(7, ['needs:developer']);
        const [starter] = (await select({ event: issueEvent(7) }, fake.github, config)).objects;
        // Its models in order, each on each provider that serves it: the runner takes the first connected with credit.
        expect(starter).toMatchObject({
            group: 'acme/app:changes',
            options: {
                effort: 'high',
                models: [
                    { provider: 'claude-code', model: 'opus', effort: 'high' },
                    { provider: 'anthropic', model: 'claude-opus-5-5', effort: 'high' },
                    { provider: 'opencode-go', model: 'opencode-go/kimi-k3', effort: 'high' },
                ],
            },
        });

        const flying = fakeGitHub({ openPulls: [7] });
        flying.add(7, ['needs:developer']);
        flying.add(8, ['needs:developer']);
        const keys = (await select({ event: { type: 'schedule' } }, flying.github, config)).objects;
        // #7 has its pull request open: it goes on, without a group; #8 waits for it.
        expect(keys.map((item) => [item.key, item.group])).toEqual([['acme/app#7', undefined]]);
        // Two at once when the package says so.
        const two = (await select({ event: { type: 'schedule' } }, flying.github, { ...config, maxChanges: '2' })).objects;
        expect(two.map((item) => item.key)).toEqual(['acme/app#7', 'acme/app#8']);
    });

    it('a pull request in conflict hands its CR over, but not while the runner has a turn on it', async () => {
        const workflow = { ...WORKFLOW, conflicts: { status: 'conflicts', to: 'developer' } };
        const busy = fakeGitHub({ workflow, openPulls: [7], dirty: true });
        busy.add(7, ['needs:architect', 'status:in-architect']);
        await select({ event: { type: 'schedule' }, claimed: ['acme/app#7'] }, busy.github, config);
        expect(busy.issues.get(7)!.labels).toEqual(['needs:architect', 'status:in-architect']);
        const free = fakeGitHub({ workflow, openPulls: [7], dirty: true });
        free.add(7, ['needs:architect', 'status:ready']);
        await select({ event: { type: 'schedule' } }, free.github, config);
        expect(free.issues.get(7)!.labels).toEqual(['needs:developer', 'status:conflicts']);
    });

    it('runner #18: a pull request GitHub is still working out is asked again in the same look, a few seconds apart', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout'] });
        try {
            const workflow = { ...WORKFLOW, conflicts: { status: 'conflicts', to: 'developer' } };
            const settling = fakeGitHub({ workflow, openPulls: [7], dirty: true, settling: 2 });
            settling.add(7, ['needs:reviewer', 'status:developed']);
            const push = { type: 'github', name: 'push', payload: { ref: 'refs/heads/develop', repository: { full_name: 'acme/app', default_branch: 'develop' }, commits: [] } };
            const looked = select({ event: push }, settling.github, config);
            await vi.advanceTimersByTimeAsync(10_000);
            await looked;
            expect(settling.asked.pulls).toBe(3);
            expect(settling.issues.get(7)!.labels).toEqual(['needs:developer', 'status:conflicts']);
            expect(settling.issues.get(7)!.comments.at(-1)!.body).toContain('"event":"conflict"');
            // Still not worked out after the tries: nothing moved, the next look decides.
            const unknown = fakeGitHub({ workflow, openPulls: [7], dirty: true, settling: 10 });
            unknown.add(7, ['needs:reviewer', 'status:developed']);
            const again = select({ event: push }, unknown.github, config);
            await vi.advanceTimersByTimeAsync(10_000);
            await again;
            expect(unknown.issues.get(7)!.labels).toEqual(['needs:reviewer', 'status:developed']);
        } finally {
            vi.useRealTimers();
        }
    });

    it('the schedule looks at every repository, the oldest first among equals; a chain looks at its issue only', async () => {
        const fake = fakeGitHub();
        fake.add(9, ['needs:architect']);
        fake.add(3, ['needs:architect']);
        expect((await select({ event: { type: 'schedule' } }, fake.github, config)).objects.map((item) => item.key)).toEqual(['acme/app#3', 'acme/app#9']);
        expect((await select({ event: { type: 'chain', object: 'acme/app#9', agent: AGENT } }, fake.github, config)).objects.map((item) => item.key)).toEqual(['acme/app#9']);
        expect((await select({ event: { type: 'credit', object: 'acme/app#3', agent: AGENT } }, fake.github, config)).objects.map((item) => item.key)).toEqual(['acme/app#3']);
        expect((await select({ event: { repository: 'acme/app', issue: 3 } }, fake.github, config)).objects.map((item) => item.key)).toEqual(['acme/app#3']);
    });

    it("a person's answer hands the issue back to the agent that asked, and gives it its turn", async () => {
        const fake = fakeGitHub();
        const leave = `<!-- playbook ${JSON.stringify({ event: 'leave', agent: 'architect', to: 'human', route: 'architect-question', status: 'question' })} -->\nA question.`;
        fake.add(7, ['needs:human', 'status:question'], [fake.bot(leave)]);
        const answer = { body: 'Use the second option.', user: { login: 'ale', type: 'User' }, created_at: '2026-12-12T08:30:00Z' };
        fake.issues.get(7)!.comments.push(answer);
        const event = { type: 'github', name: 'issue_comment', payload: { action: 'created', issue: { number: 7 }, comment: { body: answer.body, user: answer.user }, repository: { full_name: 'acme/app' } } };
        const { objects } = await select({ event }, fake.github, config);
        expect(fake.issues.get(7)!.labels).toEqual(['needs:architect', 'status:answered']);
        expect(objects.map((item) => item.key)).toEqual(['acme/app#7']);
    });
});

describe('runner #42: the rollout of a release', () => {
    const SHA = 'abc1234def5678abc1234def5678abc1234def56';
    const rolloutMarker = (at = new Date().toISOString()) => `<!-- playbook {"event":"rollout","agent":"release","sha":"${SHA}","at":"${at}"} -->\n**Release** · in rollout`;
    const checkEvent = (conclusion: string, branch = 'main', sha = SHA) => ({ type: 'github', name: 'check_run', payload: { action: 'completed', repository: { full_name: 'acme/app', default_branch: 'develop' }, check_run: { name: 'App Hosting - Rollout (app-prod/europe-west4/app)', status: 'completed', conclusion, head_sha: sha, check_suite: { head_branch: branch } } } });
    const hosting = (conclusion: string | null, status = 'completed') => ({ name: 'App Hosting - Rollout (app-prod/europe-west4/app)', status, conclusion, html_url: 'https://github.com/acme/app/runs/1', output: { title: conclusion === 'failure' ? 'Build failed' : 'Rolled out', summary: conclusion === 'failure' ? 'npm run build exited with 1' : '' } });
    const deploy = { name: 'Deploy', status: 'completed', conclusion: 'success', html_url: 'https://github.com/acme/app/runs/2' };

    it('verify keeps of a check run only what finds its rollout', async () => {
        const body = JSON.stringify({ action: 'completed', check_run: { id: 1, name: 'Deploy', status: 'completed', conclusion: 'failure', head_sha: SHA, output: { text: 'x'.repeat(1000) }, check_suite: { head_branch: 'main', pull_requests: [] }, app: { slug: 'github-actions' } }, repository: { full_name: 'acme/app', default_branch: 'develop' } });
        const verified = await verify(signed(body, 'check_run'), config) as { accept: boolean; event: { payload: Record<string, unknown> } };
        expect(verified.accept).toBe(true);
        expect(verified.event.payload).toEqual({ action: 'completed', repository: { full_name: 'acme/app', default_branch: 'develop' }, check_run: { name: 'Deploy', status: 'completed', conclusion: 'failure', head_sha: SHA, check_suite: { head_branch: 'main' } } });
    });

    it('a check that counts failed on the commit of the merge: the release goes to the tester, with what it says, and its turn starts', async () => {
        const fake = fakeGitHub({ workflow: ROLLOUT, checkRuns: [hosting('failure'), deploy] });
        fake.add(9, ['release', 'needs:none', 'status:in-rollout'], [fake.bot(rolloutMarker())]);
        const { objects } = await select({ event: checkEvent('failure') }, fake.github, config);
        const issue = fake.issues.get(9)!;
        expect(issue.labels).toEqual(['release', 'needs:architect', 'status:rollout-failed']);
        expect(issue.state).toBe('open');
        const said = issue.comments.at(-1)!.body;
        expect(said).toContain('"event":"rollout-result"');
        expect(said).toContain('**Rollout** → **Architect** · status:rollout-failed · failed on abc1234');
        expect(said).toContain('npm run build exited with 1');
        expect(objects).toMatchObject([{ key: 'acme/app#9', state: 'architect' }]);
        // Once: the same event again finds the outcome written.
        await select({ event: checkEvent('failure') }, fake.github, config);
        expect(issue.comments.filter((comment) => comment.body.includes('rollout-result'))).toHaveLength(1);
    });

    it('every check that counts passed: the release closes, with no turn; one still running: it waits', async () => {
        const running = fakeGitHub({ workflow: ROLLOUT, checkRuns: [hosting('success'), { ...deploy, status: 'in_progress', conclusion: null }] });
        running.add(9, ['release', 'needs:none', 'status:in-rollout'], [running.bot(rolloutMarker())]);
        expect((await select({ event: checkEvent('success') }, running.github, config)).objects).toEqual([]);
        expect(running.issues.get(9)!.state).toBe('open');

        const fake = fakeGitHub({ workflow: ROLLOUT, checkRuns: [hosting('success'), deploy, { name: 'CI', status: 'completed', conclusion: 'failure' }] });
        fake.add(9, ['release', 'needs:none', 'status:in-rollout'], [fake.bot(rolloutMarker())]);
        const { objects } = await select({ event: checkEvent('success') }, fake.github, config);
        expect(objects).toEqual([]);
        expect(fake.issues.get(9)!.state).toBe('closed');
        expect(fake.issues.get(9)!.comments.at(-1)!.body).toContain('**Rollout** → **Closed** · online:');
    });

    it('nothing for a check of another branch or commit, an issue without its marker, or a repository without rollout', async () => {
        const fake = fakeGitHub({ workflow: ROLLOUT, checkRuns: [hosting('failure')] });
        fake.add(9, ['release', 'needs:none', 'status:in-rollout'], [fake.bot(rolloutMarker())]);
        fake.add(10, ['release', 'needs:none', 'status:in-rollout']);
        await select({ event: checkEvent('failure', 'playbook/issue-4') }, fake.github, config);
        await select({ event: checkEvent('failure', 'main', 'ffffffffffffffffffffffffffffffffffffffff') }, fake.github, config);
        expect(fake.checked).toEqual([]);
        expect(fake.issues.get(9)!.labels).toContain('status:in-rollout');
        await select({ event: checkEvent('failure') }, fake.github, config);
        expect(fake.issues.get(10)!.labels).toContain('status:in-rollout');

        const none = fakeGitHub({ checkRuns: [hosting('failure')] });
        none.add(9, ['release', 'needs:none', 'status:in-rollout'], [none.bot(rolloutMarker())]);
        await select({ event: checkEvent('failure') }, none.github, config);
        expect(none.issues.get(9)!.labels).toContain('status:in-rollout');
        expect(none.checked).toEqual([]);
    });

    it('no outcome in time: the reconciliation gives it to the tester, saying which check never came', async () => {
        const fake = fakeGitHub({ workflow: ROLLOUT, checkRuns: [hosting('success')] });
        fake.add(9, ['release', 'needs:none', 'status:in-rollout'], [fake.bot(rolloutMarker(new Date(Date.now() - 61 * 60_000).toISOString()))]);
        const { objects } = await select({}, fake.github, config);
        expect(fake.issues.get(9)!.labels).toEqual(['release', 'needs:architect', 'status:rollout-failed']);
        expect(fake.issues.get(9)!.comments.at(-1)!.body).toContain('Never arrived: `Deploy`.');
        expect(objects).toMatchObject([{ key: 'acme/app#9', state: 'architect' }]);
    });
});

describe('a turn that stopped without ending', () => {
    const claim = `<!-- playbook ${JSON.stringify({ event: 'claim', agent: 'architect', from: 'ready' })} -->\nclaimed`;
    const workflow = { ...WORKFLOW, paused: false, priority: 'normal' } as unknown as Workflow;

    it('goes back to the status before its claim once the claim is older than a claim of the runner', async () => {
        const fake = fakeGitHub();
        fake.add(7, ['needs:architect', 'status:in-architect'], [fake.bot(claim, '2026-12-12T08:00:00Z')]);
        const issue = { number: 7, state: 'open', comments: 1, labels: ['needs:architect', 'status:in-architect'] };
        // Younger than a claim: maybe a run still at work.
        expect(await resumeStale(fake.github, 'acme/app', workflow, issue, Date.parse('2026-12-12T08:00:00Z') + (CLAIM_MINUTES - 1) * 60_000)).toBe(false);
        expect(await resumeStale(fake.github, 'acme/app', workflow, issue, Date.parse('2026-12-12T08:00:00Z') + (CLAIM_MINUTES + 1) * 60_000)).toBe(true);
        expect(fake.issues.get(7)!.labels).toEqual(['needs:architect', 'status:ready']);
        expect(fake.issues.get(7)!.comments.at(-1)!.body).toContain('"event":"interrupted"');
    });
});

describe('prepare', () => {
    it('the repository at the working branch, a token with the permissions of the agent, its secrets named', async () => {
        const fake = fakeGitHub();
        const prepared = await prepare({ object: { key: 'acme/app#7', input: { repository: 'acme/app', issue: 7, agent: 'developer' } } }, fake.github, config);
        expect(fake.tokens).toEqual([{ repository: 'acme/app', permissions: WORKFLOW.agents.developer.permissions }]);
        expect(prepared.repository).toEqual({ url: 'https://github.com/acme/app.git', ref: 'develop', tokenEnv: 'GITHUB_TOKEN', username: 'x-access-token' });
        expect(prepared.env).toMatchObject({
            GITHUB_TOKEN: 'ghs_turn_token', GITHUB_REPOSITORY: 'acme/app', PLAYBOOK_AGENT: 'developer', PLAYBOOK_ISSUE: '7', PLAYBOOK_BRANCH: 'develop',
            PLAYBOOK_TIMEOUT: String(RUN_MINUTES * 60), GIT_AUTHOR_NAME: 'playbook-developer', PLAYBOOK_MEMORY: JSON.stringify({ url: 'https://memory.example.com', apiKey: 'sm-key' }),
        });
        expect(prepared.secret).toEqual(['GITHUB_TOKEN', 'PLAYBOOK_MEMORY']);
        // Every name the runner takes.
        for (const name of Object.keys(prepared.env as object)) expect(name).toMatch(/^[A-Z_][A-Z0-9_]{0,63}$/);
    });

    it('fails for an agent not in the workflow of the repository', async () => {
        await expect(prepare({ object: { input: { repository: 'acme/app', issue: 7, agent: 'ghost' } } }, fakeGitHub().github, config)).rejects.toThrow(/not in the workflow/);
    });
});

describe('apply', () => {
    const object = { key: 'acme/app#7', input: { repository: 'acme/app', issue: 7, agent: 'developer' } };

    it('nothing to write when the agent moved the issue, whatever its run said', async () => {
        const fake = fakeGitHub();
        fake.add(7, ['needs:tester']);
        expect(await apply({ object, run: { status: 'ok', output: { next: 'tester' } } }, fake.github, config)).toEqual({ moved: true });
        expect(await apply({ object, run: { status: 'error', error: 'exit' } }, fake.github, config)).toEqual({ moved: true });
        expect(fake.issues.get(7)!.comments).toEqual([]);
    });

    it('an issue left where it was: another turn, then a person after failuresToBlock in a row; out of time, a person at once', async () => {
        const fake = fakeGitHub();
        fake.add(7, ['needs:developer', 'status:in-developer']);
        expect(await apply({ object, run: { status: 'ok', output: { summary: 'stopped early' } } }, fake.github, config)).toEqual({ moved: false, failures: 1 });
        expect(fake.issues.get(7)!.comments.at(-1)!.body).toMatch(/"event":"turn-failed".*\n.*ended without leaving the issue. It runs again \(1\/2\)\.\n\n```\nstopped early\n```$/);
        expect(fake.issues.get(7)!.labels).toEqual(['needs:developer', 'status:in-developer']);

        expect(await apply({ object, run: { status: 'error', error: 'clone-failed' } }, fake.github, config)).toEqual({ moved: false, failures: 2 });
        expect(fake.issues.get(7)!.labels).toEqual(['needs:human', 'status:interrupted']);
        // Runner #16: a run that printed nothing (the clone failed) gets no empty block.
        const handed = fake.issues.get(7)!.comments.at(-1)!.body;
        expect(handed).toContain('the repository could not be cloned');
        expect(handed).not.toContain('```');

        const empty = fakeGitHub();
        empty.add(9, ['needs:developer']);
        await apply({ object: { ...object, key: 'acme/app#9', input: { ...object.input, issue: 9 } }, run: { status: 'error', error: 'clone-failed' } }, empty.github, config);
        expect(empty.issues.get(9)!.comments.at(-1)!.body).toMatch(/It runs again \(1\/2\)\.$/);

        const late = fakeGitHub();
        late.add(8, ['needs:developer']);
        await apply({ object: { ...object, key: 'acme/app#8', input: { ...object.input, issue: 8 } }, run: { status: 'error', error: 'run-timeout' } }, late.github, config);
        expect(late.issues.get(8)!.labels).toEqual(['needs:human', 'status:interrupted']);
        expect(late.issues.get(8)!.comments.at(-1)!.body).toContain('"reason":"timeout"');
    });

    it('runner #20: a turn that left the issue is no failure, even when the CI gate already sent it back to its agent', async () => {
        const marker = (data: object) => `<!-- playbook ${JSON.stringify(data)} -->\n…`;
        const fake = fakeGitHub();
        fake.add(7, ['needs:developer', 'status:ci-failed'], [
            fake.bot(marker({ event: 'claim', agent: 'developer' }), '2026-12-12T08:00:00Z'),
            fake.bot(marker({ event: 'leave', agent: 'developer', to: 'ci' }), '2026-12-12T08:05:00Z'),
            fake.bot(marker({ event: 'gate', agent: 'dispatcher', result: 'failed', to: 'developer' }), '2026-12-12T08:05:10Z'),
        ]);
        expect(await apply({ object, run: { status: 'ok', startedAt: '2026-12-12T07:59:00Z' } }, fake.github, config)).toEqual({ moved: true, back: true });
        expect(fake.issues.get(7)!.comments).toHaveLength(3);
        // The leave of a turn before this run (this one did not even claim): a failure, as before.
        expect(await apply({ object, run: { status: 'error', error: 'clone-failed', startedAt: '2026-12-12T08:10:00Z' } }, fake.github, config)).toEqual({ moved: false, failures: 1 });
    });

    it('runner #20: left in the turn: a move of its own that leaves the issue after its last claim', () => {
        const marker = (data: object, at?: string) => ({ body: `<!-- playbook ${JSON.stringify(data)} -->\n…`, ...(at ? { created_at: at } : {}) });
        expect(leftInTurn('developer', [marker({ event: 'claim', agent: 'developer' }), marker({ event: 'leave', agent: 'developer' }), marker({ event: 'gate', agent: 'dispatcher' })])).toBe(true);
        expect(leftInTurn('developer', [marker({ event: 'leave', agent: 'developer' }), marker({ event: 'claim', agent: 'developer' })])).toBe(false);
        expect(leftInTurn('developer', [marker({ event: 'claim', agent: 'developer' }), marker({ event: 'limit', agent: 'developer' })])).toBe(true);
        expect(leftInTurn('developer', [marker({ event: 'claim', agent: 'developer' }), marker({ event: 'leave', agent: 'architect' })])).toBe(false);
        expect(leftInTurn('developer', [marker({ event: 'claim', agent: 'developer' }), marker({ event: 'leave', agent: 'developer' }, '2026-12-12T08:00:00Z')], '2026-12-12T09:00:00Z')).toBe(false);
        expect(leftInTurn('developer', [])).toBe(false);
    });

    it('failuresToBlock of the package: a person after the first failure when it says 1', async () => {
        const fake = fakeGitHub();
        fake.add(7, ['needs:developer', 'status:in-developer']);
        await apply({ object, run: { status: 'error', error: 'exit' } }, fake.github, { ...config, failuresToBlock: '1' });
        expect(fake.issues.get(7)!.labels).toEqual(['needs:human', 'status:interrupted']);
    });

    it('out of credit is no failure: the issue waits with its agent, back to the status before its claim, said once', async () => {
        const fake = fakeGitHub();
        const claim = `<!-- playbook ${JSON.stringify({ event: 'claim', agent: 'developer', from: 'ready' })} -->\nclaimed`;
        fake.add(7, ['needs:developer', 'status:in-developer'], [fake.bot(claim)]);
        const until = '2026-12-12T15:00:00.000Z';
        expect(await apply({ object, run: { status: 'no-credit', until } }, fake.github, config)).toEqual({ moved: false, waiting: 'credit', until });
        expect(fake.issues.get(7)!.labels).toEqual(['needs:developer', 'status:ready']);
        const said = fake.issues.get(7)!.comments.at(-1)!.body;
        expect(said).toContain('"reason":"credit"');
        expect(said).toContain('after 2026-12-12 15:00 UTC');
        expect(said).not.toContain('turn-failed');
        await apply({ object, run: { status: 'no-credit', until } }, fake.github, config);
        expect(fake.issues.get(7)!.comments).toHaveLength(2);
    });

    it('counts the failures in a row of the agent from the comments of the issue, across its claims', () => {
        const marker = (data: object) => ({ body: `<!-- playbook ${JSON.stringify(data)} -->\n…` });
        const comments = [
            marker({ event: 'turn-failed', agent: 'developer' }),
            marker({ event: 'leave', agent: 'architect', to: 'developer' }),
            marker({ event: 'claim', agent: 'developer' }),
            marker({ event: 'turn-failed', agent: 'developer' }),
            { body: 'a note of a person' },
            marker({ event: 'claim', agent: 'developer' }),
            marker({ event: 'turn-failed', agent: 'developer' }),
        ];
        expect(failuresInRow('developer', comments)).toBe(2);
        expect(failuresInRow('architect', comments)).toBe(0);
    });
});

describe('the model of a run chosen in Agentico', () => {
    it('the object of select says whose model its run takes, when the package names the project', () => {
        const agent = { name: 'Fra', opencodeAgent: 'fra', permissions: {}, choice: 'playbook__delivery__developer' };
        expect(choiceOf({ project: 'acme/crm' }, agent)).toEqual({ project: 'acme/crm', agent: 'playbook__delivery__developer' });
        expect(choiceOf({}, agent)).toBeUndefined();
        expect(choiceOf({ project: 'acme/crm' }, { ...agent, choice: undefined })).toBeUndefined();
    });
});
