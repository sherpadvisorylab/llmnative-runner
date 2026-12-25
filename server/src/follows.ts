// Runner #39: the follow-ups (seguiti). A tool whose work does not end with its call (a release it started, a rollout
// after a merge) answers `follow: { tool, input, everySeconds, forMinutes }`: the runner calls that tool of the same
// group again, every `everySeconds`, with the connections and the project of the call it comes from, until it answers
// `settled: true`, or its time is over (one last call with `followExpired`), or it failed 5 times in a row. A restart
// goes on with them. The app sees them (`GET /v1/tenant/follows`) and hears when one closes (its notify address).
//
//   DATA_DIR/tenants/<t>/follows/<id>.json   one follow-up (0600): its tool, input, project, who asked, its calls
//
// Never its input or output in a log: the tool, the project, the calls and the outcome's status only.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { writeJson } from './accounts.ts';
import type { LaunchContext } from './launch.ts';
import { groupOf } from './packages.ts';

export const FOLLOW_MIN_SECONDS = 30;
export const FOLLOW_MAX_MINUTES = 1440;
export const FOLLOWS_PER_TENANT = 20;
export const FOLLOW_FAILURES = 5;
/** How long a closed one is still listed. */
export const FOLLOW_KEEP_MS = 7 * 86_400_000;
const FOLLOW_INPUT_MAX_BYTES = 64 * 1024;
const TOOL_NAME = /^[a-z0-9][a-z0-9-]*\/[a-z][a-z0-9_-]*$/;
const ID = /^fl_[A-Za-z0-9_-]{12}$/;

export type FollowStatus = 'open' | 'settled' | 'expired' | 'failed' | 'stopped';

export type FollowRecord = {
    id: string;
    tenant: string;
    tool: string;
    input: Record<string, unknown>;
    everySeconds: number;
    /** When it was asked, and when its time is over (ms). */
    since: number;
    until: number;
    /** When it is called next (ms). */
    next: number;
    calls: number;
    /** Failed calls in a row. */
    errors: number;
    status: FollowStatus;
    /** Who it comes from: the app, the project, the person who asked and who approved (from the context of the call). */
    app?: string;
    project?: string;
    user?: string;
    approvedBy?: string;
    /** The last call was the one after its time. */
    expiredCalled?: boolean;
    closedAt?: number;
    /** What the tool said when it settled it. */
    outcome?: unknown;
    /** The code of the last error of a call (exit, timeout, invalid-output, needs-config…), never what it printed. */
    error?: string;
};

/** What the app reads of one: everything but its input. */
export type FollowView = Omit<FollowRecord, 'input' | 'next' | 'expiredCalled' | 'since' | 'until' | 'closedAt'> & { since: string; until: string; next?: string; closedAt?: string };

/** One call of the tool of a follow-up: as a run of the tenant, with the context said. */
export type FollowCall = (record: FollowRecord, context: LaunchContext) => Promise<{ status: string; output?: unknown; error?: string }>;

export type FollowsDeps = {
    dataDir: string;
    call: FollowCall;
    /** Whether the tenant may call this tool now (a package switched on); the reason when not. */
    check: (tenant: string, tool: string) => string | undefined;
    /** Told when one closes (settled, expired, failed, stopped). */
    closed?: (record: FollowRecord) => void;
    log: (msg: string, details?: Record<string, unknown>) => void;
    now?: () => number;
    tickMs?: number;
};

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);

export class Follows {
    private readonly deps: FollowsDeps;
    private readonly now: () => number;
    /** The follow-ups with a call under way: never two calls at once. */
    private readonly calling = new Set<string>();
    private timer: ReturnType<typeof setInterval> | undefined;

    constructor(deps: FollowsDeps) {
        this.deps = deps;
        this.now = deps.now ?? (() => Date.now());
    }

    private dir(tenant: string) {
        return join(this.deps.dataDir, 'tenants', tenant, 'follows');
    }

    private file(tenant: string, id: string) {
        return join(this.dir(tenant), `${id}.json`);
    }

    private read(tenant: string, id: string): FollowRecord | undefined {
        if (!ID.test(id)) return undefined;
        try {
            const file = this.file(tenant, id);
            return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as FollowRecord : undefined;
        } catch {
            return undefined;
        }
    }

    private write(record: FollowRecord) {
        mkdirSync(this.dir(record.tenant), { recursive: true, mode: 0o700 });
        writeJson(this.file(record.tenant, record.id), record);
    }

    /** Every follow-up of a tenant; those closed for longer than they are kept go. */
    private all(tenant: string): FollowRecord[] {
        const dir = this.dir(tenant);
        if (!existsSync(dir)) return [];
        const records: FollowRecord[] = [];
        for (const name of readdirSync(dir).filter((item) => item.endsWith('.json'))) {
            const record = this.read(tenant, name.slice(0, -5));
            if (!record) continue;
            if (record.status !== 'open' && record.closedAt !== undefined && this.now() - record.closedAt > FOLLOW_KEEP_MS) {
                rmSync(this.file(tenant, record.id), { force: true });
                continue;
            }
            records.push(record);
        }
        return records.sort((a, b) => a.since - b.since);
    }

    private tenants(): string[] {
        const dir = join(this.deps.dataDir, 'tenants');
        return existsSync(dir) ? readdirSync(dir).filter((name) => existsSync(this.dir(name))) : [];
    }

    /**
     * A tool of `tool` asked to be followed (`follow` of its output), in the context of its call: registered, or the
     * reason it is not (said to the agent as `followRefused`).
     */
    request(tenant: string, tool: string, context: LaunchContext | undefined, given: unknown): string | undefined {
        if (!object(given)) return 'follow must be an object { tool, input, everySeconds, forMinutes }';
        const target = given.tool;
        if (typeof target !== 'string' || !TOOL_NAME.test(target)) return 'follow.tool must be <group>/<name>';
        if (groupOf(target) !== groupOf(tool)) return `follow.tool must be of the group ${groupOf(tool)}`;
        const input = given.input ?? {};
        if (!object(input)) return 'follow.input must be an object';
        if (Buffer.byteLength(JSON.stringify(input), 'utf8') > FOLLOW_INPUT_MAX_BYTES) return 'follow.input: at most 64 KB';
        const every = given.everySeconds;
        if (typeof every !== 'number' || !Number.isInteger(every) || every < FOLLOW_MIN_SECONDS || every > 86_400) return `follow.everySeconds: a whole number from ${FOLLOW_MIN_SECONDS} to 86400`;
        const minutes = given.forMinutes;
        if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 1 || minutes > FOLLOW_MAX_MINUTES) return `follow.forMinutes: a whole number from 1 to ${FOLLOW_MAX_MINUTES}`;
        const off = this.deps.check(tenant, target);
        if (off) return `follow.tool ${target}: ${off}`;
        if (this.all(tenant).filter((record) => record.status === 'open').length >= FOLLOWS_PER_TENANT) return `at most ${FOLLOWS_PER_TENANT} follow-ups open for a tenant`;
        const now = this.now();
        const record: FollowRecord = {
            id: `fl_${randomBytes(9).toString('base64url')}`,
            tenant, tool: target, input, everySeconds: every,
            since: now, until: now + minutes * 60_000, next: now + every * 1000,
            calls: 0, errors: 0, status: 'open',
            ...(text(context?.app) ? { app: text(context?.app) } : {}),
            ...(text(context?.project) ? { project: text(context?.project) } : {}),
            ...(text(context?.user) ? { user: text(context?.user) } : {}),
            ...(text(context?.approvedBy) ? { approvedBy: text(context?.approvedBy) } : {}),
        };
        this.write(record);
        this.deps.log('follow asked', { tenant, tool: target, follow: record.id, from: tool, ...(record.project ? { project: record.project } : {}), everySeconds: every, forMinutes: minutes });
        return undefined;
    }

    /** What the app reads of one. */
    view(record: FollowRecord): FollowView {
        const { input: _input, next, expiredCalled: _expired, since, until, closedAt, ...rest } = record;
        return {
            ...rest,
            since: new Date(since).toISOString(),
            until: new Date(until).toISOString(),
            ...(record.status === 'open' ? { next: new Date(next).toISOString() } : {}),
            ...(closedAt !== undefined ? { closedAt: new Date(closedAt).toISOString() } : {}),
        };
    }

    /** The follow-ups of a tenant: the open ones and those closed in the last days, oldest first. */
    list(tenant: string): FollowView[] {
        return this.all(tenant).map((record) => this.view(record));
    }

    private close(record: FollowRecord, status: Exclude<FollowStatus, 'open'>, extra: Partial<FollowRecord> = {}) {
        const closed: FollowRecord = { ...record, ...extra, status, closedAt: this.now() };
        this.write(closed);
        this.deps.log('follow closed', { tenant: record.tenant, tool: record.tool, follow: record.id, status, calls: closed.calls, ...(closed.error ? { error: closed.error } : {}) });
        this.deps.closed?.(closed);
        return closed;
    }

    /** Stops one (by the app): false when it is not open (or not of the tenant). */
    end(tenant: string, id: string): boolean {
        const record = this.read(tenant, id);
        if (!record || record.status !== 'open') return false;
        this.close(record, 'stopped');
        return true;
    }

    /** A project taken away: its follow-ups stop. */
    closeProject(tenant: string, project: string): number {
        const open = this.all(tenant).filter((record) => record.status === 'open' && record.project === project);
        for (const record of open) this.close(record, 'stopped', { error: 'no-project' });
        return open.length;
    }

    /** A tenant taken away: its follow-ups go. */
    forgetTenant(tenant: string) {
        rmSync(this.dir(tenant), { recursive: true, force: true });
    }

    /** One call of a follow-up, and what it says of it. */
    private async callOne(record: FollowRecord): Promise<void> {
        const expired = this.now() >= record.until;
        const context: LaunchContext = {
            ...(record.app ? { app: record.app } : {}),
            ...(record.project ? { project: record.project } : {}),
            ...(record.user ? { user: record.user } : {}),
            ...(record.approvedBy ? { approvedBy: record.approvedBy } : {}),
            follow: record.id,
            followSince: new Date(record.since).toISOString(),
            followCalls: record.calls + 1,
            ...(expired ? { followExpired: true } : {}),
        };
        let ran: { status: string; output?: unknown; error?: string };
        try {
            ran = await this.deps.call(record, context);
        } catch (error) {
            ran = { status: 'error', error: error instanceof Error ? error.message.slice(0, 80) : 'failed' };
        }
        // Stopped meanwhile (by the app, a project taken away): what it answered changes nothing.
        const current = this.read(record.tenant, record.id);
        if (!current || current.status !== 'open') return;
        // No room for a tool of the tenant now: tried again soon, not a failure.
        if (ran.status === 'error' && ran.error === 'busy') {
            this.write({ ...current, next: this.now() + 5000 });
            return;
        }
        const called: FollowRecord = { ...current, calls: current.calls + 1, ...(expired ? { expiredCalled: true } : {}) };
        if (ran.status === 'ok' && object(ran.output)) {
            const output = ran.output;
            if (output.settled === true) {
                this.close(called, 'settled', { errors: 0, ...(output.outcome !== undefined ? { outcome: output.outcome } : {}) });
                return;
            }
            if (expired) {
                this.close(called, 'expired', { errors: 0 });
                return;
            }
            // Moved: another input, another pace, within its time.
            const moved = object(output.follow) ? output.follow : undefined;
            const input = moved && object(moved.input) ? moved.input : called.input;
            const every = moved && typeof moved.everySeconds === 'number' && Number.isInteger(moved.everySeconds) && moved.everySeconds >= FOLLOW_MIN_SECONDS && moved.everySeconds <= 86_400 ? moved.everySeconds : called.everySeconds;
            const { error: _error, ...rest } = called;
            this.write({ ...rest, input, everySeconds: every, errors: 0, next: Math.min(this.now() + every * 1000, called.until) });
            return;
        }
        const errors = called.errors + 1;
        const error = ran.error ?? 'failed';
        if (errors >= FOLLOW_FAILURES) {
            this.close(called, 'failed', { errors, error });
            return;
        }
        if (expired) {
            this.close(called, 'expired', { errors, error });
            return;
        }
        this.write({ ...called, errors, error, next: Math.min(this.now() + called.everySeconds * 1000, called.until) });
    }

    /**
     * Calls the follow-ups whose time came, each at most once at a time (a long call does not hold the others back);
     * returns when the calls started now end.
     */
    tick(): Promise<void> {
        const now = this.now();
        const due: FollowRecord[] = [];
        for (const tenant of this.tenants()) {
            for (const record of this.all(tenant)) {
                if (record.status !== 'open' || this.calling.has(record.id)) continue;
                // Its time over with the last call made: closed (a restart between the call and its answer).
                if (record.expiredCalled) {
                    this.close(record, 'expired');
                    continue;
                }
                if (record.next <= now || now >= record.until) due.push(record);
            }
        }
        for (const record of due) this.calling.add(record.id);
        return Promise.all(due.map(async (record) => {
            try {
                await this.callOne(record);
            } finally {
                this.calling.delete(record.id);
            }
        })).then(() => undefined);
    }

    /** Looks every few seconds; at once too, so a restart goes on with those open. */
    start() {
        if (this.timer) return;
        const tickMs = this.deps.tickMs ?? 5000;
        this.timer = setInterval(() => { void this.tick(); }, tickMs);
        this.timer.unref?.();
        void this.tick();
    }

    stop() {
        if (this.timer) clearInterval(this.timer);
        this.timer = undefined;
    }
}
