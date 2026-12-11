import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { writeJson } from './accounts.ts';

// The tenants of the runner, its keys and its pairing codes, in one JSON file of its data (0600). Keys are kept
// as their hash only: a key is seen once, when it is made.
//   - platform key (`rk_platform_…`): whoever connected the runner (an app: a CMS, a studio): tenants and their keys.
//     A tenant is an organization (2.0): the apps of an organization share it, its accounts serve all of them.
//     A platform key of an app (`app`, e.g. `crm`) sees the tenants it made and those the admin granted it
//     (`platforms` of the tenant); asking for an organization another app made leaves a grant request the admin
//     answers in the console. Before 2.0: a key of a project (`project`) owned `<project>` and `<project>-…` (still
//     honoured, with its grants, until the tenants are migrated); a key with neither sees every tenant;
//   - project key (`rk_…`): one tenant, with its permissions (complete, chat, accounts…, act-as-user).
// A pairing code (8 characters, 15 minutes, used once) gives a platform key: the installer prints one.
// A pairing request is the same done from the platform (a device flow): it asks, the admin of the runner approves
// in the console (the code shown on both sides), and the platform, asking again with its secret, gets the key.

export const TENANT_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** A project: no hyphen, so `<project>-<tenant>` names one project only. */
export const PROJECT_ID = /^[a-z0-9]{1,32}$/;
/** Whether a tenant is of a project: `<project>` itself or `<project>-…`. */
export const inProject = (project: string, tenant: string) => tenant === project || tenant.startsWith(`${project}-`);
// 2.7: `packages:tenant` switches packages on for the tenant and configures its tools; `run` runs them.
export const PERMISSIONS = ['complete', 'chat', 'chat:tools', 'accounts', 'accounts:tenant', 'act-as-user', 'keys', 'modules', 'packages:tenant', 'run'] as const;
export type Permission = (typeof PERMISSIONS)[number];
export const PAIRING_TTL_MS = 15 * 60_000;
/** Wrong codes in a row after which pairing waits: a code of 8 characters is not guessed in these. */
export const PAIRING_MAX_FAILURES = 10;
const PAIRING_LOCK_MS = 15 * 60_000;
export const PAIR_REQUEST_TTL_MS = 10 * 60_000;
/** Requests waiting at once, and made in ten minutes: anyone may ask, so asking is bounded. */
export const PAIR_REQUEST_MAX_PENDING = 20;
export const PAIR_REQUEST_MAX_RECENT = 60;
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export type TenantRecord = {
    id: string;
    name: string;
    createdAt: string;
    /** 2.0: the platform keys that see the tenant: the one that made it and those the admin granted it. */
    platforms?: string[];
};
export type KeyRecord = {
    id: string;
    kind: 'platform' | 'project';
    tenant?: string;
    /** Platform keys (2.0): the app that connected with it; it sees the tenants it made or was granted. */
    app?: string;
    /** Platform keys before 2.0: the project whose tenants (`<project>`, `<project>-…`) it owns. */
    project?: string;
    name: string;
    hash: string;
    permissions: Permission[];
    createdAt: string;
    expiresAt: string | null;
};
/** A key as answers show it: never its hash. */
export type KeyView = Omit<KeyRecord, 'hash'>;
/** An app asked for an organization another made: the admin grants it, or not. */
export type GrantRequest = { id: string; tenant: string; key: string; keyName: string; app?: string; createdAt: string };
type State = { tenants: TenantRecord[]; keys: KeyRecord[]; pairing: Array<{ hash: string; expiresAt: string }>; grants: GrantRequest[] };

/** A pairing request as the admin sees it: never its secret. */
export type PairRequestView = { code: string; name: string; app?: string; project?: string; from?: string; createdAt: string; expiresAt: string };
type PairRequest = PairRequestView & { hash: string; status: 'pending' | 'approved' | 'denied' };
export type PairPoll = { status: 'pending' | 'denied' | 'expired' } | { status: 'approved'; key: string; record: KeyView };

export class RegistryError extends Error {
    readonly status: number;

    constructor(message: string, status: number) {
        super(message);
        this.status = status;
    }
}

export const hashOf = (secret: string) => createHash('sha256').update(secret, 'utf8').digest('hex');
const token = (bytes = 24) => randomBytes(bytes).toString('base64url');
export const keyView = ({ hash: _hash, ...view }: KeyRecord): KeyView => view;

/** `ABCD-EFGH`, read aloud or typed without confusing 0/O or 1/I. */
export function newPairingCode(): string {
    const chars = Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]);
    return `${chars.slice(0, 4).join('')}-${chars.slice(4).join('')}`;
}
const normalCode = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, '');

export class Registry {
    private state: State;
    private readonly file: string;
    private readonly now: () => number;
    private failures = 0;
    private lockedUntil = 0;
    /** Pairing requests live in memory: a restart drops them, the platform asks again. */
    private requests: PairRequest[] = [];
    private recent: number[] = [];

    constructor(file: string, now = () => Date.now()) {
        this.file = file;
        this.now = now;
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        let saved: Partial<State> = {};
        try {
            if (existsSync(file)) saved = JSON.parse(readFileSync(file, 'utf8')) as Partial<State>;
        } catch {
            // A broken file: started empty, the old one overwritten at the first change.
        }
        this.state = { tenants: saved.tenants ?? [], keys: saved.keys ?? [], pairing: saved.pairing ?? [], grants: saved.grants ?? [] };
    }

    private save() {
        writeJson(this.file, this.state);
    }

    tenants(): TenantRecord[] {
        return [...this.state.tenants];
    }

    tenant(id: string): TenantRecord | undefined {
        return this.state.tenants.find((tenant) => tenant.id === id);
    }

    /** A new tenant; `platform`: the platform key that makes it, which sees it from then on. */
    createTenant(id: string, name?: string, platform?: string): TenantRecord {
        if (!TENANT_ID.test(id)) throw new RegistryError('invalid', 400);
        if (this.tenant(id)) throw new RegistryError('exists', 409);
        const tenant: TenantRecord = { id, name: (name ?? '').trim().slice(0, 100) || id, createdAt: new Date(this.now()).toISOString(), ...(platform ? { platforms: [platform] } : {}) };
        this.state.tenants.push(tenant);
        this.save();
        return tenant;
    }

    /** Takes a tenant off, with its keys. */
    removeTenant(id: string): boolean {
        const before = this.state.tenants.length;
        this.state.tenants = this.state.tenants.filter((tenant) => tenant.id !== id);
        if (this.state.tenants.length === before) return false;
        this.state.keys = this.state.keys.filter((key) => key.tenant !== id);
        this.state.grants = this.state.grants.filter((grant) => grant.tenant !== id);
        this.save();
        return true;
    }

    /** Whether a platform key sees a tenant (2.0): made by it or granted to it; before 2.0, by its project too. */
    sees(key: Pick<KeyRecord, 'id' | 'app' | 'project'>, tenant: string): boolean {
        const found = this.tenant(tenant);
        if (!found) return false;
        if (found.platforms?.includes(key.id)) return true;
        if (key.app) return false;
        return !key.project || inProject(key.project, tenant);
    }

    /** The admin lets a platform key see a tenant (or no longer, with `false`). */
    grant(tenant: string, key: string, allow = true): TenantRecord {
        const found = this.tenant(tenant);
        if (!found) throw new RegistryError('not found', 404);
        if (!this.state.keys.some((item) => item.id === key && item.kind === 'platform')) throw new RegistryError('not found', 404);
        const platforms = new Set(found.platforms ?? []);
        if (allow) platforms.add(key);
        else platforms.delete(key);
        found.platforms = [...platforms];
        if (!found.platforms.length) delete found.platforms;
        this.state.grants = this.state.grants.filter((grant) => !(grant.tenant === tenant && grant.key === key));
        this.save();
        return { ...found };
    }

    /** A platform key asks for a tenant it does not see: one request per tenant and key, until answered. */
    requestGrant(tenant: string, key: KeyRecord): GrantRequest {
        const waiting = this.state.grants.find((grant) => grant.tenant === tenant && grant.key === key.id);
        if (waiting) return { ...waiting };
        const grant: GrantRequest = { id: token(6), tenant, key: key.id, keyName: key.name, ...(key.app ?? key.project ? { app: key.app ?? key.project } : {}), createdAt: new Date(this.now()).toISOString() };
        this.state.grants.push(grant);
        this.save();
        return { ...grant };
    }

    grantRequests(): GrantRequest[] {
        return this.state.grants.map((grant) => ({ ...grant }));
    }

    /** The admin answers a grant request. */
    answerGrant(id: string, approve: boolean): GrantRequest {
        const found = this.state.grants.find((grant) => grant.id === id);
        if (!found) throw new RegistryError('not found', 404);
        if (approve) this.grant(found.tenant, found.key, true);
        else {
            this.state.grants = this.state.grants.filter((grant) => grant !== found);
            this.save();
        }
        return { ...found };
    }

    /**
     * A tenant takes a new id (2.0 migration, `<app>-<org>` → `<org>`): its keys and grants follow it. Into an
     * existing tenant: merged (its keys and platforms joined), the old one gone.
     */
    renameTenant(from: string, to: string, platforms: string[] = []): TenantRecord {
        const source = this.tenant(from);
        if (!source) throw new RegistryError('not found', 404);
        if (!TENANT_ID.test(to)) throw new RegistryError('invalid', 400);
        const target = this.tenant(to);
        const joined = [...new Set([...(target?.platforms ?? []), ...(source.platforms ?? []), ...platforms])];
        if (target) {
            this.state.tenants = this.state.tenants.filter((tenant) => tenant !== source);
            target.platforms = joined;
            if (!joined.length) delete target.platforms;
        } else {
            source.id = to;
            if (source.name === from) source.name = to;
            source.platforms = joined;
            if (!joined.length) delete source.platforms;
        }
        for (const key of this.state.keys) if (key.tenant === from) key.tenant = to;
        this.state.grants = this.state.grants.filter((grant) => grant.tenant !== from);
        this.save();
        return { ...(target ?? source) };
    }

    /** A platform key of a project before 2.0 becomes a key of that app (2.0 migration). */
    keyToApp(id: string): KeyView {
        const found = this.state.keys.find((key) => key.id === id && key.kind === 'platform');
        if (!found) throw new RegistryError('not found', 404);
        if (found.project) {
            found.app = found.project;
            delete found.project;
            this.save();
        }
        return keyView(found);
    }

    /** A new key: its record, and the key itself, shown this once. */
    createKey(input: { kind: 'platform' | 'project'; tenant?: string; app?: string; project?: string; name?: string; permissions?: Permission[]; expiresAt?: string | null }): { key: string; record: KeyView } {
        if (input.kind === 'project' && (!input.tenant || !this.tenant(input.tenant))) throw new RegistryError('no-tenant', 404);
        if (input.project !== undefined && (input.kind !== 'platform' || !PROJECT_ID.test(input.project))) throw new RegistryError('invalid project', 400);
        if (input.app !== undefined && (input.kind !== 'platform' || !PROJECT_ID.test(input.app))) throw new RegistryError('invalid app', 400);
        const permissions: Permission[] = input.kind === 'platform' ? [] : [...new Set<Permission>(input.permissions ?? ['complete', 'chat'])];
        if (!permissions.every((permission) => (PERMISSIONS as readonly string[]).includes(permission))) throw new RegistryError('invalid', 400);
        if (input.expiresAt && Number.isNaN(Date.parse(input.expiresAt))) throw new RegistryError('invalid', 400);
        const key = `${input.kind === 'platform' ? 'rk_platform_' : 'rk_'}${token()}`;
        const record: KeyRecord = {
            id: token(6),
            kind: input.kind,
            ...(input.kind === 'project' ? { tenant: input.tenant } : {}),
            ...(input.app ? { app: input.app } : input.project ? { project: input.project } : {}),
            name: (input.name ?? '').trim().slice(0, 100) || (input.kind === 'platform' ? 'platform' : 'project'),
            hash: hashOf(key),
            permissions,
            createdAt: new Date(this.now()).toISOString(),
            expiresAt: input.expiresAt ?? null,
        };
        this.state.keys.push(record);
        this.save();
        return { key, record: keyView(record) };
    }

    keys(filter: { kind?: 'platform' | 'project'; tenant?: string; app?: string; project?: string } = {}): KeyView[] {
        return this.state.keys
            .filter((key) => (!filter.kind || key.kind === filter.kind) && (!filter.tenant || key.tenant === filter.tenant) && (!filter.app || key.app === filter.app) && (!filter.project || key.project === filter.project))
            .map(keyView);
    }

    /** The admin gives a platform key its project (or takes it, with null): from then on it owns only those tenants. */
    setKeyProject(id: string, project: string | null): KeyView {
        const found = this.state.keys.find((key) => key.id === id && key.kind === 'platform');
        if (!found) throw new RegistryError('not found', 404);
        if (project !== null && !PROJECT_ID.test(project)) throw new RegistryError('invalid project', 400);
        if (project === null) delete found.project;
        else found.project = project;
        this.save();
        return keyView(found);
    }

    revokeKey(id: string, tenant?: string): boolean {
        const before = this.state.keys.length;
        this.state.keys = this.state.keys.filter((key) => !(key.id === id && (!tenant || key.tenant === tenant)));
        if (this.state.keys.length === before) return false;
        if (!tenant) {
            // A platform key gone: no tenant keeps it among those that see it, no request of it waits.
            for (const item of this.state.tenants) {
                if (!item.platforms?.includes(id)) continue;
                item.platforms = item.platforms.filter((platform) => platform !== id);
                if (!item.platforms.length) delete item.platforms;
            }
            this.state.grants = this.state.grants.filter((grant) => grant.key !== id);
        }
        this.save();
        return true;
    }

    /** The key of a request, by its bearer: its record, `expired`, or nothing (unknown and none look the same). */
    authenticate(bearer: string): KeyRecord | 'expired' | undefined {
        if (!/^rk_[A-Za-z0-9_-]{20,80}$/.test(bearer)) return undefined;
        const given = Buffer.from(hashOf(bearer), 'hex');
        const found = this.state.keys.find((key) => {
            const expected = Buffer.from(key.hash, 'hex');
            return expected.length === given.length && timingSafeEqual(expected, given);
        });
        if (!found) return undefined;
        if (found.expiresAt && Date.parse(found.expiresAt) <= this.now()) return 'expired';
        return found;
    }

    /** A pairing code, valid for 15 minutes and once. */
    createPairing(): { code: string; expiresAt: string } {
        const code = newPairingCode();
        const expiresAt = new Date(this.now() + PAIRING_TTL_MS).toISOString();
        this.state.pairing = [...this.state.pairing.filter((entry) => Date.parse(entry.expiresAt) > this.now()), { hash: hashOf(normalCode(code)), expiresAt }];
        this.save();
        return { code, expiresAt };
    }

    /** A pairing code given back: a new platform key, or why not. */
    pair(code: string, name?: string, project?: string, app?: string): { key: string; record: KeyView } {
        if (project !== undefined && !PROJECT_ID.test(project)) throw new RegistryError('invalid project', 400);
        if (app !== undefined && !PROJECT_ID.test(app)) throw new RegistryError('invalid app', 400);
        if (this.now() < this.lockedUntil) throw new RegistryError('locked', 429);
        const hash = hashOf(normalCode(code));
        const entry = this.state.pairing.find((item) => item.hash === hash && Date.parse(item.expiresAt) > this.now());
        if (!entry) {
            this.failures += 1;
            if (this.failures >= PAIRING_MAX_FAILURES) {
                this.lockedUntil = this.now() + PAIRING_LOCK_MS;
                this.failures = 0;
            }
            throw new RegistryError('bad code', 401);
        }
        this.failures = 0;
        this.state.pairing = this.state.pairing.filter((item) => item !== entry);
        return this.createKey({ kind: 'platform', name: name || 'paired', ...(app ? { app } : project ? { project } : {}) });
    }

    private liveRequests(): PairRequest[] {
        this.requests = this.requests.filter((item) => Date.parse(item.expiresAt) > this.now());
        return this.requests;
    }

    /** A platform asks to connect: a secret for it (to ask again), a code to show on both sides. */
    requestPairing(name: string, from?: string, project?: string, app?: string): { request: string; code: string; expiresAt: string } {
        if (project !== undefined && !PROJECT_ID.test(project)) throw new RegistryError('invalid project', 400);
        if (app !== undefined && !PROJECT_ID.test(app)) throw new RegistryError('invalid app', 400);
        const at = this.now();
        this.recent = this.recent.filter((time) => time > at - PAIR_REQUEST_TTL_MS);
        if (this.liveRequests().filter((item) => item.status === 'pending').length >= PAIR_REQUEST_MAX_PENDING || this.recent.length >= PAIR_REQUEST_MAX_RECENT) throw new RegistryError('busy', 429);
        this.recent.push(at);
        const request = `pr_${token(32)}`;
        const code = newPairingCode();
        const expiresAt = new Date(at + PAIR_REQUEST_TTL_MS).toISOString();
        this.requests.push({
            hash: hashOf(request),
            code,
            name: name.trim().slice(0, 80) || 'platform',
            ...(app ? { app } : project ? { project } : {}),
            ...(from ? { from: from.slice(0, 64) } : {}),
            createdAt: new Date(at).toISOString(),
            expiresAt,
            status: 'pending',
        });
        return { request, code, expiresAt };
    }

    /** The requests waiting for the admin. */
    pairingRequests(): PairRequestView[] {
        return this.liveRequests().filter((item) => item.status === 'pending').map(({ code, name, app, project, from, createdAt, expiresAt }) => ({ code, name, ...(app ? { app } : {}), ...(project ? { project } : {}), ...(from ? { from } : {}), createdAt, expiresAt }));
    }

    /** The admin answers a request, found by its code. */
    answerPairing(code: string, approve: boolean): PairRequestView {
        const wanted = normalCode(code);
        const found = this.liveRequests().find((item) => item.status === 'pending' && normalCode(item.code) === wanted);
        if (!found) throw new RegistryError('not found', 404);
        found.status = approve ? 'approved' : 'denied';
        return { code: found.code, name: found.name, ...(found.app ? { app: found.app } : {}), ...(found.project ? { project: found.project } : {}), ...(found.from ? { from: found.from } : {}), createdAt: found.createdAt, expiresAt: found.expiresAt };
    }

    /** The platform asks again with its secret: approved, the key, once. */
    pollPairing(request: string): PairPoll {
        const hash = hashOf(request);
        const found = this.liveRequests().find((item) => timingSafeEqual(Buffer.from(item.hash), Buffer.from(hash)));
        if (!found) return { status: 'expired' };
        if (found.status === 'pending') return { status: 'pending' };
        this.requests = this.requests.filter((item) => item !== found);
        if (found.status === 'denied') return { status: 'denied' };
        return { status: 'approved', ...this.createKey({ kind: 'platform', name: found.name, ...(found.app ? { app: found.app } : found.project ? { project: found.project } : {}) }) };
    }
}
