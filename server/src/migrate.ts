import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { writeJson } from './accounts.ts';
import { CLAUDE_CODE } from './providers.ts';
import { TENANT_ID } from './registry.ts';
import type { Runtime } from './runtime.ts';

// 2.0: a tenant is an organization, no longer `<app>-<org>`. The migration renames the tenants of the apps before
// 2.0 (the projects of their platform keys) to the organization: `crm-acme` → `acme`. Its accounts, keys and the data
// of the modules follow it; when the organization is there already (another app made it), the two are merged: the
// accounts joined in the order of the organization, then those of the app not there yet. The platform keys of
// the apps become keys of the app and keep seeing what they saw. A dry run (the default) only says what it would do.

export type TenantMove = { from: string; to: string; merge: boolean; platforms: string[] };
export type MigrationPlan = {
    applied: boolean;
    moves: TenantMove[];
    /** Tenants it leaves as they are, and why: `needs-name` (the app itself, e.g. `crm`: give it one in `map`), `invalid`. */
    skipped: Array<{ tenant: string; reason: 'needs-name' | 'invalid' | 'same' }>;
    /** Platform keys of a project that become keys of the app. */
    keys: string[];
};

type KeyFile = { keys: Record<string, Array<{ id: string; label?: string; key: string; at: string }>>; order: Record<string, string[]> };
type ClaudeFile = Record<string, { token: string; at: string; label?: string }>;

const readJson = <T>(file: string, fallback: T): T => {
    try {
        return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as T : fallback;
    } catch {
        return fallback;
    }
};

/** Joins the accounts of one scope folder into another: the target's first, then the source's not there yet. */
export function mergeScope(source: string, target: string) {
    mkdirSync(target, { recursive: true, mode: 0o700 });
    const sourceKeys = readJson<KeyFile>(join(source, 'keys.json'), { keys: {}, order: {} });
    const targetKeys = readJson<KeyFile>(join(target, 'keys.json'), { keys: {}, order: {} });
    const keys: KeyFile = { keys: { ...(targetKeys.keys ?? {}) }, order: { ...(targetKeys.order ?? {}) } };
    const added: Record<string, string[]> = {};
    for (const [provider, list] of Object.entries(sourceKeys.keys ?? {})) {
        const there = keys.keys[provider] ?? [];
        const ids = new Set(there.map((item) => item.id));
        for (const item of list) {
            if (there.some((other) => other.key === item.key)) continue;
            const id = ids.has(item.id) ? `${item.id.slice(0, 6)}m${there.length}` : item.id;
            ids.add(id);
            there.push({ ...item, id });
            (added[provider] ??= []).push(id);
        }
        keys.keys[provider] = there;
    }
    const sourceClaude = readJson<ClaudeFile>(join(source, 'claude.json'), {});
    const claude = readJson<ClaudeFile>(join(target, 'claude.json'), {});
    for (const [id, item] of Object.entries(sourceClaude)) {
        if (Object.values(claude).some((other) => other.token === item.token)) continue;
        const free = claude[id] ? `${id.slice(0, 6)}m${Object.keys(claude).length}` : id;
        claude[free] = item;
        (added[CLAUDE_CODE] ??= []).push(free);
    }
    // The order: the target's as it was, then the accounts of the source in their order.
    for (const [provider, ids] of Object.entries(added)) {
        const before = keys.order[provider];
        if (before?.length) keys.order[provider] = [...before, ...ids];
    }
    writeJson(join(target, 'keys.json'), keys);
    if (Object.keys(claude).length) writeJson(join(target, 'claude.json'), claude);
}

/** Moves the folder of a tenant to its new id, or merges it into the one there. */
function moveFolder(dataDir: string, from: string, to: string) {
    const source = join(dataDir, 'tenants', from);
    const target = join(dataDir, 'tenants', to);
    if (!existsSync(source)) return;
    if (!existsSync(target)) {
        mkdirSync(join(dataDir, 'tenants'), { recursive: true, mode: 0o700 });
        renameSync(source, target);
        return;
    }
    const accounts = join(source, 'accounts');
    if (existsSync(join(accounts, 'tenant'))) mergeScope(join(accounts, 'tenant'), join(target, 'accounts', 'tenant'));
    const users = join(accounts, 'users');
    if (existsSync(users)) for (const user of readdirSync(users)) mergeScope(join(users, user), join(target, 'accounts', 'users', user));
    // Anything else of the source (not the credit, which is by account): kept where the target has nothing.
    for (const entry of readdirSync(source)) {
        if (entry === 'accounts' || entry === 'credit.json') continue;
        const there = join(target, entry);
        if (!existsSync(there)) cpSync(join(source, entry), there, { recursive: true });
    }
    rmSync(source, { recursive: true, force: true });
}

export async function migrateTenants(runtime: Runtime, options: { apply?: boolean; map?: Record<string, string> } = {}): Promise<MigrationPlan> {
    const { registry } = runtime;
    const map = options.map ?? {};
    const legacy = registry.keys({ kind: 'platform' }).filter((key) => key.project && !key.app);
    const apps = [...new Set(legacy.map((key) => key.project!))];
    const tenants = registry.tenants();
    const ids = new Set(tenants.map((tenant) => tenant.id));
    const moves: TenantMove[] = [];
    const skipped: MigrationPlan['skipped'] = [];
    for (const tenant of tenants) {
        const app = apps.find((name) => tenant.id === name || tenant.id.startsWith(`${name}-`));
        const to = map[tenant.id] ?? (app && tenant.id !== app ? tenant.id.slice(app.length + 1) : undefined);
        if (to === undefined) {
            if (app) skipped.push({ tenant: tenant.id, reason: 'needs-name' });
            continue;
        }
        if (to === tenant.id) {
            skipped.push({ tenant: tenant.id, reason: 'same' });
            continue;
        }
        if (!TENANT_ID.test(to)) {
            skipped.push({ tenant: tenant.id, reason: 'invalid' });
            continue;
        }
        const merge = ids.has(to) || moves.some((move) => move.to === to);
        const platforms = legacy.filter((key) => registry.sees(key, tenant.id)).map((key) => key.id);
        moves.push({ from: tenant.id, to, merge, platforms });
    }
    const plan: MigrationPlan = { applied: false, moves, skipped, keys: legacy.map((key) => key.id) };
    if (!options.apply) return plan;

    // What each key of a project saw, by the ids after the moves: it keeps seeing it as a key of its app.
    const seen = new Map(legacy.map((key) => [key.id, tenants.filter((tenant) => registry.sees(key, tenant.id)).map((tenant) => moves.find((move) => move.from === tenant.id)?.to ?? tenant.id)]));
    for (const move of moves) {
        await runtime.release(move.from);
        await runtime.release(move.to);
        moveFolder(runtime.config.dataDir, move.from, move.to);
        registry.renameTenant(move.from, move.to, move.platforms);
        for (const module of runtime.modules) await Promise.resolve(module.renameTenant?.(move.from, move.to, move.merge)).catch((error: Error) => runtime.deps.log('module renameTenant failed', { module: module.name, error: error.message }));
    }
    for (const key of legacy) {
        for (const tenant of new Set(seen.get(key.id) ?? [])) if (registry.tenant(tenant)) registry.grant(tenant, key.id, true);
        registry.keyToApp(key.id);
    }
    return { ...plan, applied: true };
}
