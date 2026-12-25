// Runner #42: the rollout of a release (docs/github-issues.md, `rollout`; Playbook §8.9). The merge of the release into the
// release branch is the deploy: the hosting rolls out its pushes and writes the outcome on the commit as check runs
// (Firebase App Hosting: `App Hosting - Rollout (<project>/<region>/<backend>)`; the deploy of the backend: `Deploy`).
// The release issue waits open in the status of the rollout, with a marker that names the commit of the merge. The
// check runs of that commit decide: all of those that count passed, the issue closes with no turn; one failed, or none
// came in time, the issue goes to the agent the workflow names (the tester of the release).

const MARKER = /<!-- playbook (\{[^\n]*?\}) -->/;

export type RolloutComment = { body?: string | null; created_at?: string };

/** The rollout an issue waits on: the commit of the merge and when it began. */
export type PendingRollout = { sha: string; at: number };

const markerOf = (body: string | null | undefined): Record<string, unknown> | null => {
    const data = MARKER.exec(body ?? '')?.[1];
    if (!data) return null;
    try {
        return JSON.parse(data) as Record<string, unknown>;
    } catch {
        return null;
    }
};

/** The last rollout marker of the issue when no outcome was written for it after; null otherwise. */
export function pendingRollout(comments: readonly RolloutComment[]): PendingRollout | null {
    for (let index = comments.length - 1; index >= 0; index -= 1) {
        const marker = markerOf(comments[index]!.body);
        if (!marker) continue;
        if (marker.event === 'rollout-result') return null;
        if (marker.event !== 'rollout' || typeof marker.sha !== 'string' || !/^[0-9a-f]{7,40}$/i.test(marker.sha)) continue;
        const at = typeof marker.at === 'string' ? Date.parse(marker.at) : NaN;
        return { sha: marker.sha, at: Number.isFinite(at) ? at : Date.parse(comments[index]!.created_at ?? '') || 0 };
    }
    return null;
}

/** Whether a check run counts: its name, or its name followed by what it rolls out in brackets. */
export function isRolloutCheck(name: string, checks: readonly string[]): boolean {
    return checks.some((check) => name === check || name.startsWith(`${check} (`));
}

/** A check run on a commit, as its API gives it. */
export type CheckRun = { id?: number; name: string; status?: string | null; conclusion?: string | null; html_url?: string | null; details_url?: string | null; output?: { title?: string | null; summary?: string | null } | null };

export type RolloutVerdict = 'wait' | 'passed' | 'failed' | 'timeout';

/** What passes: success, neutral, skipped. Anything else that ended is a failure. */
const PASSED = new Set(['success', 'neutral', 'skipped']);

/**
 * Where a rollout stands, from the check runs of its commit: one that counts ended badly (`failed`); every name that
 * counts has its check and all ended well (`passed`); else `wait`, until the time is up (`timeout`).
 */
export function rolloutVerdict(runs: readonly CheckRun[], checks: readonly string[], waitedMs: number, timeoutMinutes: number): RolloutVerdict {
    const counted = runs.filter((run) => isRolloutCheck(run.name, checks));
    if (counted.some((run) => run.status === 'completed' && !PASSED.has(String(run.conclusion)))) return 'failed';
    const every = checks.every((check) => counted.some((run) => isRolloutCheck(run.name, [check])));
    if (every && counted.every((run) => run.status === 'completed')) return 'passed';
    return waitedMs > timeoutMinutes * 60_000 ? 'timeout' : 'wait';
}

/** The check runs that failed, or those still missing or running at the timeout: their name, outcome, link and what they say. */
export function rolloutReport(runs: readonly CheckRun[], checks: readonly string[], verdict: 'failed' | 'timeout', timeoutMinutes: number): string {
    const counted = runs.filter((run) => isRolloutCheck(run.name, checks));
    if (verdict === 'failed') {
        return counted.filter((run) => run.status === 'completed' && !PASSED.has(String(run.conclusion))).map((run) => {
            const link = run.html_url ?? run.details_url;
            const said = [run.output?.title, run.output?.summary].filter((text): text is string => !!text?.trim()).join('\n\n').slice(0, 2000);
            return [`**${run.name}** · ${run.conclusion}${link ? ` · [details](${link})` : ''}`, ...(said ? ['', said] : [])].join('\n');
        }).join('\n\n');
    }
    const missing = checks.filter((check) => !counted.some((run) => isRolloutCheck(run.name, [check])));
    const running = counted.filter((run) => run.status !== 'completed').map((run) => run.name);
    return [
        `No outcome of the rollout in ${timeoutMinutes} minutes.`,
        ...(missing.length ? [`Never arrived: ${missing.map((name) => `\`${name}\``).join(', ')}.`] : []),
        ...(running.length ? [`Still running: ${running.map((name) => `\`${name}\``).join(', ')}.`] : []),
        'Check that the hosting rolls out this branch and writes its checks on GitHub.',
    ].join(' ');
}
