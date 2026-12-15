// The runs of the packages in the background (2.8, runner #5, phase R2). A run asked with `wait` or `async` is kept on the
// volume with its events (`tenants/<t>/runs/<runId>.json` and `.events.jsonl`): it waits in the queue of its tenant
// while there is no room, runs, and its outcome is read later — by its id, its events in a stream, or the list of the
// tenant. Writes of its tools wait for a person (`needs-approval`) and run on `approve`. A restart of the runner ends
// the runs it was doing as `interrupted`. The work area of a session (an agent "harness") is a tar on the volume.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { PackageError } from './packages.ts';
import type { HeldWrite, PackageRunner, PreparedContainer, PreparedRun, RunHooks, RunProgress, RunRequest, RunResult, RunScope } from './run.ts';

export type RunState = 'queued' | 'running' | RunResult['status'];

/** 2.9: where a run of a workflow comes from: the workflow, its trigger, the object it works on, its step. */
/** 2.17 (#12): `choice`, the project and the agent whose model choice the run takes, as its object named them. */
export type RunOrigin = { workflow: string; trigger: string; object?: string; step?: number; choice?: { project: string; agent: string } };

/** A run as `GET /v1/runs/<id>` gives it. */
export type RunRecord = {
    runId: string;
    tenant: string;
    /** Who asked it (the person, when the key acts for one). */
    user?: string;
    kind: RunRequest['kind'];
    name: string;
    command?: string;
    status: RunState;
    createdAt: string;
    startedAt?: string;
    endedAt?: string;
    /** The outcome, once there is one (as `POST /v1/run` gives it). */
    result?: RunResult;
    session?: string;
    /** 2.9: a run of a workflow. */
    origin?: RunOrigin;
    /** 2.9: when its status last changed (`since` reads it). */
    updatedAt?: string;
};

export type RunEvent = { seq: number; at: string } & (RunProgress | { type: 'status'; status: RunState; result?: RunResult });

/** What a run is asked with, besides its request. */
export type RunOptions = {
    /** Its writes wait for a person (so by default for a run in the background); 2.9: `writes` says it instead. */
    holdWrites?: boolean;
    /**
     * 2.9: `auto`, it does not stop for a person: the writes of its tools run at once and stay in the run, approved by
     * the runner; `hold`, they wait for a person (`needs-approval`), all or those of `holdTools`.
     */
    writes?: 'auto' | 'hold';
    holdTools?: string[];
    origin?: RunOrigin;
    /** A person follows it and approves each write as it comes. */
    interactive?: boolean;
    /** The work area kept between its runs (an agent "harness"). */
    session?: string;
    /** 2.10: its container prepared by its workflow (`prepare`): kept in memory only, never on the volume. */
    prepared?: PreparedContainer;
    /** 2.10: how long it may run (`rules.runMinutes`): then it is stopped and ends as an error `run-timeout`. */
    timeoutMs?: number;
};

export const SESSION_ID = /^[A-Za-z0-9_-]{1,80}$/;
const RUN_ID = /^run_[A-Za-z0-9_-]{6,40}$/;
const FINAL: ReadonlySet<RunState> = new Set(['ok', 'below-threshold', 'no-credit', 'error', 'cancelled']);
/** How long a run that cannot start (no room) waits before it is tried again. */
const RETRY_MS = 2000;
/** How long an interactive write waits for the person. */
const APPROVAL_WAIT_MS = 14 * 60_000;

export type RunsDeps = {
    dataDir: string;
    runner: PackageRunner;
    log: (line: string, details?: Record<string, unknown>) => void;
    maxQueuedPerTenant: number;
    retentionDays: number;
    workspaceTtlHours: number;
    now?: () => number;
};

type Live = {
    record: RunRecord;
    prepared: PreparedRun;
    scope: RunScope;
    options: RunOptions;
    cancelled: boolean;
    /** 2.10: it ran past its time. */
    expired?: boolean;
    timer?: ReturnType<typeof setTimeout>;
    /** The writes waiting for the person of an interactive run, by id. */
    approvals: Map<string, (decision: { approved: boolean; input?: Record<string, unknown>; reason?: string }) => void>;
};

export class RunError extends Error {
    readonly status: number;

    constructor(message: string, status: number) {
        super(message);
        this.status = status;
    }
}

export class RunService {
    private readonly deps: RunsDeps;
    private readonly now: () => number;
    /** The runs of this start of the runner, by id (queued, running, or waiting for a person). */
    private readonly live = new Map<string, Live>();
    private readonly queues = new Map<string, string[]>();
    private readonly listeners = new Map<string, Set<(event: RunEvent) => void>>();
    private readonly seqs = new Map<string, number>();
    private readonly waiters = new Map<string, Set<() => void>>();
    private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
    private readonly pumping = new Set<string>();
    /** 2.9: who is told when a run changes status (the workflows, for theirs). */
    private readonly watchers = new Set<(record: RunRecord) => void>();

    constructor(deps: RunsDeps) {
        this.deps = deps;
        this.now = deps.now ?? (() => Date.now());
        this.recover();
    }

    private dir(tenant: string) {
        return join(this.deps.dataDir, 'tenants', tenant, 'runs');
    }

    private file(tenant: string, runId: string, ext = 'json') {
        return join(this.dir(tenant), `${runId}.${ext}`);
    }

    private workspaceFile(tenant: string, session: string) {
        return join(this.deps.dataDir, 'tenants', tenant, 'workspaces', `${session}.tar`);
    }

    private save(record: RunRecord) {
        mkdirSync(this.dir(record.tenant), { recursive: true, mode: 0o700 });
        writeFileSync(this.file(record.tenant, record.runId), JSON.stringify(record), { mode: 0o600 });
    }

    private read(tenant: string, runId: string): RunRecord | undefined {
        if (!RUN_ID.test(runId)) return undefined;
        try {
            return JSON.parse(readFileSync(this.file(tenant, runId), 'utf8')) as RunRecord;
        } catch {
            return undefined;
        }
    }

    /** At start: the runs a runner before this one was doing ended as `interrupted` (their work is gone with it). */
    private recover() {
        const tenants = join(this.deps.dataDir, 'tenants');
        if (!existsSync(tenants)) return;
        for (const tenant of readdirSync(tenants)) {
            const dir = this.dir(tenant);
            if (!existsSync(dir)) continue;
            for (const name of readdirSync(dir).filter((item) => item.endsWith('.json'))) {
                const record = this.read(tenant, name.slice(0, -5));
                // Waiting for a person is no work under way: it stays, and its writes still run when approved.
                if (!record || FINAL.has(record.status) || record.status === 'needs-approval') continue;
                const result: RunResult = { ...(record.result ?? {}), runId: record.runId, status: 'error', error: 'interrupted' };
                this.save({ ...record, status: 'error', endedAt: new Date(this.now()).toISOString(), result });
                this.deps.log('run interrupted', { tenant, run: record.runId });
            }
        }
    }

    private emit(record: RunRecord, event: RunProgress | { type: 'status'; status: RunState; result?: RunResult }) {
        const seq = (this.seqs.get(record.runId) ?? this.lastSeq(record)) + 1;
        this.seqs.set(record.runId, seq);
        const full = { seq, at: new Date(this.now()).toISOString(), ...event } as RunEvent;
        mkdirSync(this.dir(record.tenant), { recursive: true, mode: 0o700 });
        appendFileSync(this.file(record.tenant, record.runId, 'events.jsonl'), `${JSON.stringify(full)}\n`, { mode: 0o600 });
        for (const listener of this.listeners.get(record.runId) ?? []) listener(full);
    }

    private lastSeq(record: RunRecord): number {
        return this.events(record.tenant, record.runId).at(-1)?.seq ?? 0;
    }

    private setStatus(live: Live, status: RunState, result?: RunResult) {
        const at = new Date(this.now()).toISOString();
        live.record = {
            ...live.record, status,
            ...(status === 'running' && !live.record.startedAt ? { startedAt: at } : {}),
            ...(FINAL.has(status) ? { endedAt: at } : {}),
            ...(result ? { result } : {}),
            updatedAt: at,
        };
        this.save(live.record);
        this.emit(live.record, { type: 'status', status, ...(result ? { result } : {}) });
        // 2.10: its time counts while it runs; waiting for a person, or over, it stops counting.
        if (status === 'running' && live.options.timeoutMs && !live.timer) {
            live.timer = setTimeout(() => {
                live.expired = true;
                this.deps.log('run past its time', { tenant: live.record.tenant, run: live.record.runId });
            }, live.options.timeoutMs);
            live.timer.unref?.();
        } else if (status !== 'running' && status !== 'queued' && live.timer) {
            clearTimeout(live.timer);
            live.timer = undefined;
        }
        for (const watcher of this.watchers) {
            try {
                watcher(live.record);
            } catch (error) {
                this.deps.log('run watcher failed', { run: live.record.runId, error: (error as Error).message });
            }
        }
        if (FINAL.has(status) || status === 'needs-approval') {
            for (const wake of this.waiters.get(live.record.runId) ?? []) wake();
            this.waiters.delete(live.record.runId);
        }
        if (FINAL.has(status)) {
            this.live.delete(live.record.runId);
            setImmediate(() => this.wake());
        }
    }

    /**
     * A run in the queue of its tenant: checked at once (what `POST /v1/run` would refuse is refused here too), kept on
     * the volume, started when there is room.
     */
    submit(request: RunRequest, scope: RunScope, options: RunOptions = {}): RunRecord {
        if (options.session !== undefined && !SESSION_ID.test(options.session)) throw new RunError('invalid-session', 400);
        const queue = this.queues.get(scope.tenant) ?? [];
        if (queue.length >= this.deps.maxQueuedPerTenant) throw new RunError('queue-full', 429);
        const prepared = this.deps.runner.prepare(request, scope);
        const record: RunRecord = {
            runId: prepared.runId, tenant: scope.tenant, ...(scope.who.user ? { user: scope.who.user } : {}),
            kind: request.kind, name: request.name, ...(request.command ? { command: request.command } : {}),
            status: 'queued', createdAt: new Date(this.now()).toISOString(), ...(options.session ? { session: options.session } : {}),
            ...(options.origin ? { origin: options.origin } : {}),
        };
        record.updatedAt = record.createdAt;
        const live: Live = { record, prepared, scope, options, cancelled: false, approvals: new Map() };
        this.live.set(record.runId, live);
        this.save(record);
        this.emit(record, { type: 'status', status: 'queued' });
        queue.push(record.runId);
        this.queues.set(scope.tenant, queue);
        this.deps.log('run queued', { tenant: scope.tenant, run: record.runId, kind: request.kind, package: request.name, ...(scope.who.user ? { user: scope.who.user } : {}) });
        void this.pump(scope.tenant);
        return record;
    }

    /**
     * Starts the runs of a tenant one after the other, in their order, while they find room. A run without room says so
     * before it waits for anything (`busy`): it goes back at the head of the queue, and the queue is tried again soon.
     */
    private async pump(tenant: string): Promise<void> {
        if (this.pumping.has(tenant) || this.timers.has(tenant)) return;
        this.pumping.add(tenant);
        try {
            const queue = this.queues.get(tenant) ?? [];
            while (queue.length) {
                const runId = queue.shift()!;
                const live = this.live.get(runId);
                if (!live || live.cancelled) continue;
                this.setStatus(live, 'running');
                const started = await this.start(live);
                if (started) continue;
                live.record = { ...live.record, status: 'queued' };
                this.save(live.record);
                this.emit(live.record, { type: 'status', status: 'queued' });
                queue.unshift(runId);
                this.timers.set(tenant, setTimeout(() => {
                    this.timers.delete(tenant);
                    void this.pump(tenant);
                }, RETRY_MS));
                return;
            }
        } finally {
            this.pumping.delete(tenant);
        }
    }

    /** A run started: true once it found room (it goes on by itself), false when it found none (`busy`). */
    private start(live: Live): Promise<boolean> {
        let started = false;
        const running = this.deps.runner.execute(live.prepared, live.scope, this.hooks(live));
        const outcome = running.then(
            (result) => { this.finished(live, result); return true; },
            (error: unknown) => {
                if (error instanceof PackageError && error.status === 429) {
                    // No room found later than at once: back in the queue all the same.
                    if (started) this.requeue(live);
                    return false;
                }
                this.finished(live, { runId: live.record.runId, status: 'error', error: error instanceof PackageError ? error.message : 'failed', ...(error instanceof PackageError && error.problems ? { problems: error.problems } : {}) });
                return true;
            },
        );
        // No room is said before the run waits for anything: once the next turn of the loop comes, it has room.
        return Promise.race([outcome, new Promise<boolean>((resolve) => setImmediate(() => { started = true; resolve(true); }))]);
    }

    private requeue(live: Live) {
        const { tenant, runId } = live.record;
        live.record = { ...live.record, status: 'queued' };
        this.save(live.record);
        this.emit(live.record, { type: 'status', status: 'queued' });
        const queue = this.queues.get(tenant) ?? [];
        queue.unshift(runId);
        this.queues.set(tenant, queue);
        if (!this.timers.has(tenant)) this.timers.set(tenant, setTimeout(() => {
            this.timers.delete(tenant);
            void this.pump(tenant);
        }, RETRY_MS));
    }

    /** Tries the queue of every tenant again (a run ended: room for the next). */
    private wake() {
        for (const tenant of this.queues.keys()) {
            const timer = this.timers.get(tenant);
            if (timer) {
                clearTimeout(timer);
                this.timers.delete(tenant);
            }
            void this.pump(tenant);
        }
    }

    private hooks(live: Live): RunHooks {
        const { tenant } = live.record;
        const session = live.options.session;
        // 2.9: `writes` first; without it, `holdWrites: false` is `auto` and a run in the background holds by default.
        const mode = live.options.writes ?? (live.options.holdWrites === false ? 'auto' : 'hold');
        return {
            progress: (event) => this.emit(live.record, event),
            holdWrites: mode === 'hold',
            ...(mode === 'hold' && live.options.holdTools ? { holdTools: live.options.holdTools } : {}),
            recordWrites: true,
            ...(live.options.interactive ? {
                approve: (write: HeldWrite) => new Promise((resolve) => {
                    const timer = setTimeout(() => {
                        live.approvals.delete(write.id);
                        resolve({ approved: false, reason: 'no answer in time' });
                    }, APPROVAL_WAIT_MS);
                    live.approvals.set(write.id, (decision) => {
                        clearTimeout(timer);
                        live.approvals.delete(write.id);
                        resolve(decision);
                    });
                }),
            } : {}),
            ...(session ? {
                workspace: {
                    load: () => {
                        try {
                            return readFileSync(this.workspaceFile(tenant, session));
                        } catch {
                            return null;
                        }
                    },
                    save: (tar: Buffer) => {
                        mkdirSync(join(this.deps.dataDir, 'tenants', tenant, 'workspaces'), { recursive: true, mode: 0o700 });
                        writeFileSync(this.workspaceFile(tenant, session), tar, { mode: 0o600 });
                    },
                },
            } : {}),
            cancelled: () => live.cancelled || !!live.expired,
            ...(live.options.prepared ? { prepared: live.options.prepared } : {}),
        };
    }

    private finished(live: Live, result: RunResult) {
        if (live.expired && !live.cancelled) {
            const { output: _output, ...rest } = result;
            this.setStatus(live, 'error', { ...rest, status: 'error', error: 'run-timeout' });
            return;
        }
        const status = live.cancelled ? 'cancelled' : result.status;
        this.setStatus(live, status, { ...result, status });
    }

    /** A run of the tenant (and of the person, when the key acts for one). */
    get(tenant: string, runId: string, user?: string): RunRecord | undefined {
        const record = this.live.get(runId)?.record ?? this.read(tenant, runId);
        if (!record || record.tenant !== tenant || (user !== undefined && record.user !== user)) return undefined;
        return record;
    }

    /** The runs of a tenant, the latest first. */
    list(tenant: string, filter: { user?: string; status?: string; since?: string; limit?: number; origin?: string } = {}): RunRecord[] {
        const dir = this.dir(tenant);
        if (!existsSync(dir)) return [];
        const since = filter.since ? Date.parse(filter.since) : NaN;
        return readdirSync(dir)
            .filter((name) => name.endsWith('.json'))
            .map((name) => this.live.get(name.slice(0, -5))?.record ?? this.read(tenant, name.slice(0, -5)))
            .filter((record): record is RunRecord => !!record
                && (filter.user === undefined || record.user === filter.user)
                && (!filter.status || record.status === filter.status)
                && (Number.isNaN(since) || Date.parse(record.updatedAt ?? record.createdAt) >= since)
                // 2.9: `workflow`, the runs of every workflow; `<owner>/<name>`, those of one.
                && (!filter.origin || (filter.origin === 'workflow' ? !!record.origin : record.origin?.workflow === filter.origin)))
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
            .slice(0, Math.min(Math.max(filter.limit ?? 100, 1), 500));
    }

    /** The events of a run so far, after `after`. */
    events(tenant: string, runId: string, after = 0): RunEvent[] {
        if (!RUN_ID.test(runId)) return [];
        try {
            return readFileSync(this.file(tenant, runId, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as RunEvent).filter((event) => event.seq > after);
        } catch {
            return [];
        }
    }

    /** Its events as they come; the function that stops listening. */
    listen(runId: string, listener: (event: RunEvent) => void): () => void {
        const set = this.listeners.get(runId) ?? new Set();
        set.add(listener);
        this.listeners.set(runId, set);
        return () => {
            set.delete(listener);
            if (!set.size) this.listeners.delete(runId);
        };
    }

    /** Waits at most `ms` for a run to end (or to wait for a person); the run as it is then. */
    async wait(tenant: string, runId: string, ms: number): Promise<RunRecord | undefined> {
        const now = this.get(tenant, runId);
        if (!now || FINAL.has(now.status) || now.status === 'needs-approval' || ms <= 0) return now;
        await new Promise<void>((resolve) => {
            const timer = setTimeout(done, ms);
            const set = this.waiters.get(runId) ?? new Set();
            function done() {
                clearTimeout(timer);
                set.delete(done);
                resolve();
            }
            set.add(done);
            this.waiters.set(runId, set);
        });
        return this.get(tenant, runId);
    }

    /** Cancels a run queued, running or waiting for a person. */
    async cancel(tenant: string, runId: string, user?: string): Promise<RunRecord> {
        const record = this.get(tenant, runId, user);
        if (!record) throw new RunError('no-run', 404);
        if (FINAL.has(record.status)) throw new RunError('finished', 409);
        const live = this.live.get(runId);
        if (!live) throw new RunError('finished', 409);
        live.cancelled = true;
        for (const decide of live.approvals.values()) decide({ approved: false, reason: 'cancelled' });
        if (record.status === 'queued' || record.status === 'needs-approval') {
            if (record.status === 'needs-approval') await this.deps.runner.abandon(runId);
            this.setStatus(live, 'cancelled', { ...(record.result ?? {}), runId, status: 'cancelled' });
        }
        this.deps.log('run cancelled', { tenant, run: runId });
        return this.get(tenant, runId)!;
    }

    /**
     * The decision of a person on the writes of a run: while it runs (interactive), each as it comes; once it waits
     * (`needs-approval`), all together — those not named stay waiting.
     */
    async decide(tenant: string, runId: string, decisions: Array<{ id?: string; approved: boolean; input?: Record<string, unknown>; reason?: string }>, scope: RunScope, user?: string): Promise<RunRecord> {
        const record = this.get(tenant, runId, user);
        if (!record) throw new RunError('no-run', 404);
        const live = this.live.get(runId);
        if (record.status === 'running' && live?.approvals.size) {
            for (const decision of decisions) {
                const ids = decision.id ? [decision.id] : [...live.approvals.keys()];
                for (const id of ids) live.approvals.get(id)?.({ approved: decision.approved, ...(decision.input ? { input: decision.input } : {}), ...(decision.reason ? { reason: decision.reason } : {}) });
            }
            return this.get(tenant, runId)!;
        }
        if (record.status !== 'needs-approval' || !record.result) throw new RunError('nothing-to-approve', 409);
        const pending = (record.result.writes ?? []).filter((write) => write.status === 'pending').map((write) => write.id);
        const all = decisions.flatMap((decision) => (decision.id ? [{ ...decision, id: decision.id }] : pending.map((id) => ({ ...decision, id }))));
        // After a restart the run is no longer live: its writes still run (with the scope of who decides), its agent is not told.
        const holder: Live = live ?? { record, prepared: undefined as unknown as PreparedRun, scope, options: { ...(record.session ? { session: record.session } : {}) }, cancelled: false, approvals: new Map() };
        if (!live) this.live.set(runId, holder);
        this.setStatus(holder, 'running');
        this.deps.log('run decided', { tenant, run: runId, approved: all.filter((item) => item.approved).length, rejected: all.filter((item) => !item.approved).length });
        void this.deps.runner.decide(runId, record.result, all, holder.scope, this.hooks(holder)).then(
            (result) => this.finished(holder, result),
            () => this.finished(holder, { runId, status: 'error', error: 'failed', ...(record.result?.writes ? { writes: record.result.writes } : {}) }),
        );
        return this.get(tenant, runId)!;
    }

    /** 2.9: tells `watcher` each time a run changes status; the function that stops it. */
    watch(watcher: (record: RunRecord) => void): () => void {
        this.watchers.add(watcher);
        return () => this.watchers.delete(watcher);
    }

    /** Takes away the work area of a session. */
    deleteSession(tenant: string, session: string): boolean {
        if (!SESSION_ID.test(session)) throw new RunError('invalid-session', 400);
        const file = this.workspaceFile(tenant, session);
        if (!existsSync(file)) return false;
        rmSync(file, { force: true });
        return true;
    }

    /** Takes away the runs ended long ago and the work areas not used for long. */
    sweep() {
        const tenants = join(this.deps.dataDir, 'tenants');
        if (!existsSync(tenants)) return;
        const oldRun = this.now() - this.deps.retentionDays * 86_400_000;
        const oldArea = this.now() - this.deps.workspaceTtlHours * 3_600_000;
        for (const tenant of readdirSync(tenants)) {
            const dir = this.dir(tenant);
            if (existsSync(dir)) {
                for (const name of readdirSync(dir).filter((item) => item.endsWith('.json'))) {
                    const record = this.read(tenant, name.slice(0, -5));
                    if (!record || !FINAL.has(record.status) || Date.parse(record.endedAt ?? record.createdAt) > oldRun) continue;
                    rmSync(this.file(tenant, record.runId), { force: true });
                    rmSync(this.file(tenant, record.runId, 'events.jsonl'), { force: true });
                }
            }
            const areas = join(tenants, tenant, 'workspaces');
            if (existsSync(areas)) {
                for (const name of readdirSync(areas)) {
                    const file = join(areas, name);
                    if (statSync(file).mtimeMs < oldArea) rmSync(file, { force: true });
                }
            }
        }
    }

    /** Whether a run is final. */
    static isFinal(status: RunState): boolean {
        return FINAL.has(status);
    }

    /** An id for a run made elsewhere (tests). */
    static newId(): string {
        return `run_${randomBytes(9).toString('base64url')}`;
    }
}
