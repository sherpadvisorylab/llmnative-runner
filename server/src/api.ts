import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { USER_ID, isAccountProvider, type AccountProvider, type Scope } from './accounts.ts';
import { ChatError, chatFilesOf } from './chats.ts';
import { ServiceError } from './services.ts';
import { CompletionError, completionRequestOf, offerOf } from './completions.ts';
import { contextOf, systemOf } from './launch.ts';
import { isDefaultProvider, providerDefaultOf } from './defaults.ts';
import { isProject, projectChoicesOf, tenantDefaultModel } from './choices.ts';
import { LimitsError } from './limits.ts';
import { readMachine } from './machine.ts';
import { CLAUDE_CODE, accountKey, accountSecret, connectedAccounts } from './providers.ts';
import { LISTED_PROVIDERS, ProviderModelsError } from './providerModels.ts';
import { PERMISSIONS, PROJECT_ID, RegistryError, type KeyRecord, type Permission } from './registry.ts';
import { migrateTenants } from './migrate.ts';
import { sendWebResponse, toWebRequest } from './modules.ts';
import { PACKAGE_KINDS, PACKAGE_MAX_BYTES, PackageError, ownerFor, type ConfigField, type PackageKind, type PackageView } from './packages.ts';
import { isConnection } from './connections.ts';
import { PROJECT_LABEL } from './projects.ts';
import { runRequestOf, type RunScope } from './run.ts';
import { RunError, RunService, type RunEvent } from './runs.ts';
import { WEBHOOK_ID, WEBHOOK_MAX_BODY, WorkflowError } from './workflows.ts';
import type { Runtime } from './runtime.ts';

// The HTTP side of the runner: API v1 (JSON, `Authorization: Bearer <key>`) and the console.
//   GET  /health                                         public: alive, version, how busy (numbers only)
//   POST /v1/pair                                        a pairing code → a platform key
//   POST /v1/pair/requests                               a platform asks to connect: a secret, a code, the page to approve
//   POST /v1/pair/requests/poll                          the platform asks again with its secret: approved, a platform key
//   POST /v1/admin/pairing                               (admin token) a new pairing code
//   GET  /v1/admin/pairing/requests                      (admin token) the requests waiting
//   POST /v1/admin/pairing/requests/<code>/approve|deny  (admin token) the answer
//   PUT  /v1/admin/keys/<id>/project                     (admin token) the project of a platform key before 2.0 (null: every tenant)
//   GET  /v1/admin/grants, POST …/<id>/approve|deny      (admin token) apps asking for an organization another app made
//   PUT|DELETE /v1/admin/tenants/<id>/platforms/<key>    (admin token) a platform key sees a tenant, or no longer
//   POST /v1/admin/migrate-tenants                       (admin token) 2.0: `<app>-<org>` → `<org>` (`apply`, `map`)
//   GET  /v1/platform/status                             (platform) version, load, machine, tenants, update
//   GET|POST /v1/platform/update                         (platform) the last update; start one { version } (2.5)
//   GET|PUT /v1/platform/limits                          (platform) 2.14: maxRuns, agentMemory, agentCpus of the machine (null: the environment)
//   GET|POST /v1/platform/tenants, DELETE …/<id>         (platform) tenants
//   GET|POST /v1/platform/tenants/<id>/keys, DELETE …/<key>  (platform) project keys of a tenant
//   GET|DELETE /v1/platform/keys[/<id>]                  (platform) platform keys
//   GET  /v1/info                                        (any key) what the runner offers
//   /v1/accounts…                                        (tenant) accounts of the person, or of the tenant
//   GET  /v1/models                                      (tenant) what can run now for the person
//   GET  /v1/packages                                    (any key) 2.7: the packages of every app, with their manifest
//   PUT|DELETE /v1/packages/<agent|tool|workflow>/[<group>/]<name>  (platform of an app) register (a tar in gzip), replace, take
//                                                        the app off (#33: identity <group>/<name>; without a group <app>/<name>)
//   DELETE /v1/packages                                  (platform of an app) the app off every package (it disconnects)
//   PUT|DELETE /v1/tenant/packages/<kind>/<group>/<name> (platform of an app, tenant) #33: the copy of the tenant
//   GET|PUT /v1/tenant/packages                          (tenant, packages:tenant) the packages switched on for the tenant
//   GET|PUT /v1/tenant/packages/<tool|workflow>/<owner>/<name>/config  (tenant, packages:tenant) its configuration
//   GET  /v1/tenant/workflows[/<owner>/<name>]           (tenant, packages:tenant) 2.9: the workflows, their triggers
//   GET|PUT /v1/tenant/workflows/<owner>/<name>/schedules  (tenant, packages:tenant) 2.9: its times and their zone
//   GET|PUT /v1/tenant/workflows/<owner>/<name>/rules      (tenant, packages:tenant) 2.15: runMinutes, failuresToError, maxPerGroup
//   POST /v1/tenant/workflows/<o>/<n>/webhooks/<trigger>/rotate  (tenant, packages:tenant) 2.9: a new address
//   POST /v1/tenant/workflows/<o>/<n>/applies/<run>/approve|reject  (tenant, run) 2.9: an `apply` waiting for a person
//   GET|PUT /v1/tenant/connections/<github|memory|google>  (tenant, packages:tenant) #14: a connection of the tenant, names only
//   GET|PUT|DELETE /v1/tenant/projects/<project>         (tenant, packages:tenant) #36: the configuration of a project
//   GET /v1/tenant/follows, DELETE …/<id>                (tenant, packages:tenant) #39: the follow-ups of its tools, stop one
//   POST /v1/tenant/connections/github/webhook/rotate    (tenant, packages:tenant) #14: a new address for its GitHub App
//   GET|PUT /v1/platform/notify                          (platform of an app) 2.9: where it hears of the runs of its workflows
//   POST /v1/run                                         (tenant, run) runs a package switched on, synchronously; 2.8: with
//                                                        `?wait=<s>` or `?async=true` in the background → 202 { runId, status }
//   GET  /v1/runs, GET /v1/runs/<id>                     (tenant, run) 2.8: the runs of the tenant, one run
//   GET  /v1/runs/<id>/events                            (tenant, run) 2.8: its events (SSE), from `?after=<seq>`
//   POST /v1/runs/<id>/cancel|approve|reject             (tenant, run) 2.8: cancel it; the writes held for a person
//   DELETE /v1/sessions/<id>                             (tenant, run) 2.8: the work area of a session
//   POST /v1/complete                                    (tenant, complete) one answer
//   /v1/chats…                                           (tenant, chat) chats with a harness, NDJSON replies
//   GET  /v1/chats/<id>, POST /v1/chats/<id>/approvals/<call>  (tenant, run) #36: an agent chat, what waits for the
//                                                        person; a call of a tool approved or rejected
//   POST /v1/internal/<tenant>/chats/<id>/tool           (token of the chat) a call of a tool, from its container
//   GET  /console/…                                      the console (admin token)
//   ANY  /v1/modules/<name>/…                            a module of the image, for one tenant (modules.ts)
//   ANY  /hooks/<name>/…                                 a public route of a module (a webhook)
//   POST /hooks/wh_<id>                                  2.9: the webhook of a workflow of a tenant (202; `verify` checks it)
// The tenant of a project key is its own; a platform key (or the admin token) names one with `X-Runner-Tenant`.
// A tenant is an organization (2.0). A platform key of an app sees the tenants it made and those granted to it;
// asking to make one that is there, made by another app, answers 409 `needs-grant` and leaves a request for the admin.
// `X-Runner-App` and `X-Runner-Project` label a completion or a chat: they go to the log, they never choose accounts.
// Before 2.0 a platform key of a project saw, made and named only the tenants of its project (`<project>`, `<project>-…`):
// any other is answered as missing.
// The person: `X-Runner-User`, with the permission `act-as-user` for a project key. Errors: `{ error }` with
// 400 invalid, 401 bad token|expired, 403 forbidden, 404 not found, 409 no-provider|no-credit, 429 busy, 502, 504.

const MAX_BODY = 1024 * 1024;
const MAX_COMPLETION = 1024 * 1024;
/** A message of a chat with its files (15 MB at most, in base64). */
const MAX_CHAT_MESSAGE = 25 * 1024 * 1024;

type Caller = { kind: 'admin' } | { kind: 'platform'; key: KeyRecord } | { kind: 'project'; key: KeyRecord };

class HttpError extends Error {
    readonly status: number;
    readonly extra?: Record<string, unknown>;

    constructor(status: number, message: string, extra?: Record<string, unknown>) {
        super(message);
        this.status = status;
        this.extra = extra;
    }
}

function readBody(request: IncomingMessage, max = MAX_BODY): Promise<string> {
    return readBytes(request, max).then((bytes) => bytes.toString('utf8'));
}

function readBytes(request: IncomingMessage, max: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > max) {
                reject(new HttpError(413, 'too large'));
                request.destroy();
            } else chunks.push(chunk);
        });
        request.on('end', () => resolve(Buffer.concat(chunks)));
        request.on('error', reject);
    });
}

async function json(request: IncomingMessage, max = MAX_BODY): Promise<Record<string, unknown>> {
    const text = await readBody(request, max);
    if (!text.trim()) return {};
    try {
        const value = JSON.parse(text) as unknown;
        if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch {
        // Said below.
    }
    throw new HttpError(400, 'invalid');
}

const send = (response: ServerResponse, status: number, body: unknown) => {
    if (response.headersSent) return;
    response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    response.end(JSON.stringify(body));
};

const bearerOf = (request: IncomingMessage) => String(request.headers.authorization ?? '').replace(/^Bearer\s+/i, '').trim();
const header = (request: IncomingMessage, name: string) => {
    const value = request.headers[name];
    return (Array.isArray(value) ? value[0] : value)?.trim() || undefined;
};

const CONTENT_TYPES: Record<string, string> = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
    '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};

export type ServerOptions = {
    /** Origins allowed to call the API from a browser (a personal app with a key of its own); none by default. */
    corsOrigins?: string[];
};

export function createRunnerServer(runtime: Runtime, options: ServerOptions = {}) {
    const { log } = runtime.deps;

    function callerOf(request: IncomingMessage): Caller {
        const bearer = bearerOf(request);
        if (!bearer) throw new HttpError(401, 'bad token');
        if (runtime.isAdmin(bearer)) return { kind: 'admin' };
        const key = runtime.registry.authenticate(bearer);
        if (key === 'expired') throw new HttpError(401, 'expired');
        if (!key) throw new HttpError(401, 'bad token');
        return key.kind === 'platform' ? { kind: 'platform', key } : { kind: 'project', key };
    }

    const platformOnly = (caller: Caller) => {
        if (caller.kind === 'project') throw new HttpError(403, 'forbidden');
    };

    /** Whether the caller may see a tenant: the admin every one, a project key its own, a platform key those it sees. */
    const owns = (caller: Caller, tenant: string) => {
        if (caller.kind === 'admin') return true;
        if (caller.kind === 'project') return caller.key.tenant === tenant;
        return runtime.registry.sees(caller.key, tenant);
    };

    /** The app and project a completion or a chat is for: a label of the log. */
    const labelOf = (request: IncomingMessage): { app?: string; project?: string } => {
        const app = header(request, 'x-runner-app');
        const project = header(request, 'x-runner-project');
        if (app !== undefined && !PROJECT_ID.test(app)) throw new HttpError(400, 'invalid app');
        if (project !== undefined && !PROJECT_LABEL.test(project)) throw new HttpError(400, 'invalid project');
        return { ...(app ? { app } : {}), ...(project ? { project } : {}) };
    };
    const tenantsOf = (caller: Caller) => runtime.registry.tenants().filter((tenant) => owns(caller, tenant.id));

    const can = (caller: Caller, permission: Permission) => caller.kind !== 'project' || caller.key.permissions.includes(permission);
    const need = (caller: Caller, permission: Permission) => {
        if (!can(caller, permission)) throw new HttpError(403, 'forbidden');
    };

    /** The tenant and person a request is for. */
    function scopeOf(request: IncomingMessage, caller: Caller): Scope {
        const tenant = caller.kind === 'project' ? caller.key.tenant! : header(request, 'x-runner-tenant');
        if (!tenant || !runtime.registry.tenant(tenant) || !owns(caller, tenant)) throw new HttpError(404, 'no-tenant');
        const user = header(request, 'x-runner-user');
        if (user !== undefined) {
            if (!USER_ID.test(user)) throw new HttpError(400, 'invalid user');
            need(caller, 'act-as-user');
        }
        return { tenant, ...(user ? { user } : {}) };
    }

    const keyName = (caller: Caller) => (caller.kind === 'admin' ? 'admin' : caller.key.id);
    /** Runner #25: the app of a platform key (the services it may see); none for the admin and keys without one. */
    const appOf = (caller: Caller) => (caller.kind === 'platform' ? caller.key.app : undefined);

    async function platform(request: IncomingMessage, response: ServerResponse, caller: Caller, parts: string[]) {
        platformOnly(caller);
        const [what, id, sub, subId] = parts;
        if (what === 'status' && !id && request.method === 'GET') {
            return send(response, 200, {
                version: runtime.config.version,
                // 2.18 (#13): a runner built FROM this one: its image and the version its updates take.
                ...(runtime.config.image ? { image: runtime.config.image } : {}),
                agentImage: runtime.config.agentImage,
                ...(runtime.config.publicUrl ? { url: runtime.config.publicUrl } : {}),
                load: runtime.load(),
                machine: await readMachine(),
                // Runner #25: the services of the machine the key sees, by name and state.
                ...(runtime.services ? { services: await runtime.services.summary(appOf(caller), caller.kind === 'admin') } : {}),
                // 2.14: the limits in force and where each comes from.
                limits: runtime.limits.view(),
                ...(caller.kind === 'platform' && caller.key.app ? { app: caller.key.app } : {}),
                ...(caller.kind === 'platform' && caller.key.project ? { project: caller.key.project } : {}),
                tenants: tenantsOf(caller).map((tenant) => ({ ...tenant, usersWithAccounts: runtime.usersWithAccounts(tenant.id) })),
                // 2.5: whether it can update itself, and how its last update went.
                updatable: !!runtime.deps.updater,
                ...(runtime.deps.updater?.last() ? { update: runtime.deps.updater.last() } : {}),
            });
        }
        // 2.14: the limits of the machine, for the next agents: no restart.
        if (what === 'limits' && !id) {
            if (request.method === 'GET') return send(response, 200, runtime.limits.view());
            if (request.method === 'PUT') {
                const body = await json(request);
                try {
                    const view = runtime.limits.set(body);
                    runtime.deps.log('limits set', { by: keyName(caller), maxRuns: view.maxRuns, agentMemory: view.agentMemory, agentCpus: view.agentCpus });
                    return send(response, 200, view);
                } catch (error) {
                    if (error instanceof LimitsError) throw new HttpError(400, 'invalid', { problems: error.problems });
                    throw error;
                }
            }
        }
        // Runner #25: the services of the machine: their list, the backup of their data, their secret.
        if (what === 'services') {
            const services = runtime.services;
            if (!services) throw new HttpError(409, 'no-docker');
            const app = appOf(caller);
            const admin = caller.kind === 'admin';
            if (!id && request.method === 'GET') return send(response, 200, { services: await services.list(app, admin) });
            if (id && sub === 'backup' && !subId && request.method === 'POST') {
                const body = await json(request);
                return send(response, 200, await services.backup(id, app, keyName(caller), body.restart === true, admin));
            }
            if (id && sub === 'secret' && subId === 'reveal' && request.method === 'POST') {
                return send(response, 200, { value: await services.secret(id, app, keyName(caller), admin) });
            }
        }
        // 2.5: the update of the runner by itself, asked by a platform key (an admin of an app).
        if (what === 'update' && !id) {
            const updater = runtime.deps.updater;
            if (request.method === 'GET') return send(response, 200, { update: updater?.last() ?? null });
            if (request.method === 'POST') {
                if (!updater) throw new HttpError(409, 'not-compose');
                const body = await json(request);
                const load = runtime.load();
                const started = await updater.start(String(body.version ?? ''), load.answering > 0 || load.completions > 0);
                if (!started.ok) throw new HttpError(started.error === 'invalid' ? 400 : started.error === 'helper' ? 502 : 409, started.error);
                return send(response, 202, { update: started.outcome });
            }
        }
        if (what === 'tenants') {
            if (!id && request.method === 'GET') return send(response, 200, { tenants: tenantsOf(caller) });
            if (id && !owns(caller, id)) throw new HttpError(404, sub === 'keys' ? 'no-tenant' : 'not found');
            if (!id && request.method === 'POST') {
                const body = await json(request);
                const wanted = String(body.id ?? '');
                const existing = runtime.registry.tenant(wanted);
                if (existing && caller.kind === 'platform' && !owns(caller, wanted)) {
                    // An organization another app made: the admin of the runner grants it, or not.
                    const grant = runtime.registry.requestGrant(wanted, caller.key);
                    log('grant requested', { tenant: wanted, key: caller.key.id });
                    return send(response, 409, { error: 'needs-grant', grant: grant.id });
                }
                // A platform key of a project before 2.0 makes only tenants of its project, as it did.
                if (caller.kind === 'platform' && !caller.key.app && caller.key.project && !existing && !(wanted === caller.key.project || wanted.startsWith(`${caller.key.project}-`))) throw new HttpError(403, 'outside project');
                const tenant = runtime.registry.createTenant(wanted, typeof body.name === 'string' ? body.name : undefined, caller.kind === 'platform' && (caller.key.app || caller.key.project) ? caller.key.id : undefined);
                // Its first key, when asked: what a platform gives the backend of that tenant.
                const permissions = Array.isArray(body.keyPermissions) ? body.keyPermissions.map(String) as Permission[] : undefined;
                const made = body.key === false ? undefined : runtime.registry.createKey({ kind: 'project', tenant: tenant.id, name: 'default', permissions: permissions ?? ['complete', 'chat', 'chat:tools', 'accounts', 'act-as-user'] });
                log('tenant created', { tenant: tenant.id, by: keyName(caller) });
                return send(response, 201, { tenant, ...(made ? { key: made.key, keyRecord: made.record } : {}) });
            }
            if (id && !sub && request.method === 'DELETE') {
                const removed = await runtime.removeTenant(id);
                if (removed) log('tenant removed', { tenant: id, by: keyName(caller) });
                return send(response, removed ? 200 : 404, removed ? { removed } : { error: 'not found' });
            }
            if (id && sub === 'keys') {
                if (!runtime.registry.tenant(id)) throw new HttpError(404, 'no-tenant');
                if (!subId && request.method === 'GET') return send(response, 200, { keys: runtime.registry.keys({ kind: 'project', tenant: id }) });
                if (!subId && request.method === 'POST') {
                    const body = await json(request);
                    const made = runtime.registry.createKey({
                        kind: 'project',
                        tenant: id,
                        name: typeof body.name === 'string' ? body.name : undefined,
                        permissions: Array.isArray(body.permissions) ? body.permissions.map(String) as Permission[] : undefined,
                        expiresAt: typeof body.expiresAt === 'string' ? body.expiresAt : null,
                    });
                    log('key created', { tenant: id, key: made.record.id, by: keyName(caller) });
                    return send(response, 201, { key: made.key, record: made.record });
                }
                if (subId && request.method === 'DELETE') {
                    const removed = runtime.registry.revokeKey(subId, id);
                    return send(response, removed ? 200 : 404, removed ? { removed } : { error: 'not found' });
                }
            }
        }
        // 2.9: where the app hears of the runs of its workflows (a POST signed with HMAC).
        if (what === 'notify' && !id) {
            const app = caller.kind === 'platform' ? caller.key.app : undefined;
            if (!app) throw new HttpError(403, 'no-app');
            if (request.method === 'GET') return send(response, 200, runtime.workflows.notifyOf(app));
            if (request.method === 'PUT') {
                const set = runtime.workflows.setNotify(app, await json(request));
                log('notify set', { app, on: set.url !== null, by: keyName(caller) });
                return send(response, 200, set);
            }
        }
        if (what === 'keys') {
            // A platform key of an app (or of a project, before 2.0) sees only the platform keys of it; one without, all of them.
            const app = caller.kind === 'platform' ? caller.key.app : undefined;
            const project = caller.kind === 'platform' ? caller.key.project : undefined;
            const visible = runtime.registry.keys({ kind: 'platform', ...(app ? { app } : project ? { project } : {}) });
            if (!id && request.method === 'GET') return send(response, 200, { keys: visible });
            if (id && request.method === 'DELETE') {
                const removed = visible.some((key) => key.id === id) && runtime.registry.revokeKey(id);
                return send(response, removed ? 200 : 404, removed ? { removed } : { error: 'not found' });
            }
        }
        throw new HttpError(404, 'not found');
    }

    async function accounts(request: IncomingMessage, response: ServerResponse, caller: Caller, parts: string[]) {
        const scope = scopeOf(request, caller);
        need(caller, scope.user ? 'accounts' : 'accounts:tenant');
        const mine = runtime.accounts.of(scope);
        const tenantRuntime = runtime.tenant(scope.tenant)!;
        const view = () => mine.list().map((account) => {
            const reset = tenantRuntime.credit.resetOf(accountKey(account.provider, { id: `${scope.user ? 'u' : 't'}:${account.id}` }));
            return { ...account, ...(reset ? { noCreditUntil: new Date(reset).toISOString() } : {}) };
        });
        const [provider, id, more] = parts;
        if (!provider && request.method === 'GET') return send(response, 200, { scope: scope.user ? 'user' : 'tenant', accounts: view() });
        if (provider === 'order' && !id && request.method === 'PUT') {
            const body = await json(request);
            const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
            if (typeof body.provider !== 'string' || !isAccountProvider(body.provider) || !mine.setOrder(body.provider, ids)) throw new HttpError(400, 'invalid');
            return send(response, 200, { accounts: view() });
        }
        if (!provider || !isAccountProvider(provider)) throw new HttpError(404, 'not found');
        const who = { tenant: scope.tenant, ...(scope.user ? { user: scope.user } : {}) };
        if (provider === CLAUDE_CODE && id === 'login') {
            // The sign-in of a Claude subscription: the page of Anthropic, then the code the person got there.
            if (!more && request.method === 'POST') {
                const started = await mine.claude.start();
                log('claude sign-in started', { ...who, ok: 'url' in started });
                return send(response, 'url' in started ? 200 : 409, 'url' in started ? started : { error: started.error });
            }
            if (more === 'code' && request.method === 'POST') {
                const body = await json(request);
                const accountId = mine.newClaudeId();
                const done = await mine.claude.code(accountId, String(body.code ?? '').slice(0, 500), typeof body.label === 'string' ? body.label : undefined);
                log('claude sign-in ended', { ...who, connected: 'connected' in done, ...('error' in done ? { error: done.error } : {}) });
                if (!('connected' in done)) return send(response, 409, { error: done.error, ...(done.detail ? { detail: done.detail } : {}) });
                return send(response, 200, { connected: true, account: view().find((account) => account.provider === CLAUDE_CODE && account.id === accountId) });
            }
            throw new HttpError(404, 'not found');
        }
        if (!id && request.method === 'POST') {
            const body = await json(request);
            if (provider === CLAUDE_CODE) {
                // A token made elsewhere with `claude setup-token`.
                const accountId = mine.newClaudeId();
                if (!mine.claude.set(accountId, String(body.token ?? ''), typeof body.label === 'string' ? body.label : undefined)) throw new HttpError(400, 'invalid');
                log('account added', { ...who, provider });
                return send(response, 201, { account: view().find((account) => account.provider === CLAUDE_CODE && account.id === accountId) });
            }
            const added = mine.addKey(provider as AccountProvider, String(body.key ?? ''), typeof body.label === 'string' ? body.label : undefined);
            if (!added) throw new HttpError(400, 'invalid');
            log('account added', { ...who, provider });
            return send(response, 201, { account: added });
        }
        if (id && !more && request.method === 'PATCH') {
            const body = await json(request);
            if (typeof body.label !== 'string') throw new HttpError(400, 'invalid');
            const renamed = mine.rename(provider as AccountProvider, id, body.label);
            if (renamed) log('account renamed', { ...who, provider });
            return send(response, renamed ? 200 : 404, renamed ? { accounts: view() } : { error: 'not found' });
        }
        if (id && !more && request.method === 'DELETE') {
            const removed = mine.remove(provider as AccountProvider, id);
            if (removed) log('account removed', { ...who, provider });
            return send(response, removed ? 200 : 404, removed ? { removed } : { error: 'not found' });
        }
        throw new HttpError(404, 'not found');
    }

    /** Runner #22: a stream of events of a message (NDJSON), a ping every 15 s; the client gone: the message stopped. */
    async function streamMessage(response: ServerResponse, stop: () => void, run: (emit: (event: unknown) => void) => Promise<void>) {
        response.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' });
        const alive = setInterval(() => response.write(`${JSON.stringify({ type: 'ping' })}\n`), 15_000);
        let finished = false;
        response.on('close', () => {
            if (!finished) stop();
        });
        await run((event) => response.write(`${JSON.stringify(event)}\n`)).catch((error: Error) => {
            response.write(`${JSON.stringify({ type: 'error', message: error.message })}\n`);
        });
        finished = true;
        clearInterval(alive);
        response.end();
    }

    /**
     * Runner #22: the chats of an agent of the tenant: an agent of a package, a repository cloned, its work area kept
     * between its containers, its questions as events, its files readable. A key of the tenant, never one of a person.
     */
    async function agentChats(request: IncomingMessage, response: ServerResponse, caller: Caller, scope: Scope, parts: string[], url: URL, given?: Record<string, unknown>) {
        need(caller, 'run');
        if (scope.user) throw new HttpError(403, 'tenant-only');
        const chats = runtime.agentChats;
        const tenant = runtime.tenant(scope.tenant)!;
        const runScope = runScopeOf(scope, caller, request);
        const [id, action, ...rest] = parts;
        if (!id && request.method === 'POST') {
            const body = given ?? await json(request);
            const load = runtime.load();
            if (load.chats >= load.maxChats && !tenant.chats.has(String(body.id ?? ''), undefined) && !(await tenant.chats.closeIdle(undefined))) throw new HttpError(429, 'busy');
            const started = await chats.start(runScope, body);
            return send(response, started.resumed ? 200 : 201, started);
        }
        if (!id || !chats.has(scope.tenant, id)) throw new HttpError(404, 'no-chat');
        // Runner #36: what waits for the person (its questions, a call to approve), for a page that opens again.
        if (!action && request.method === 'GET') return send(response, 200, chats.view(runScope, id));
        if (action === 'approvals' && rest.length === 1 && request.method === 'POST') {
            return send(response, 200, { answered: chats.approve(runScope, id, rest[0]!, await json(request)) });
        }
        if (!action && request.method === 'DELETE') {
            const forget = url.searchParams.get('forget') === 'true';
            return send(response, 200, { closed: await chats.close(runScope, id, forget), ...(forget ? { forgotten: true } : {}) });
        }
        if (action === 'stop' && request.method === 'POST') return send(response, 200, { stopped: await chats.stop(runScope, id) });
        if (action === 'files' && request.method === 'GET') {
            const files = await chats.files(runScope, id);
            if (!rest.length) return send(response, 200, { ...files, files: files.files.map(({ path, status, content }) => ({ path, status, bytes: Buffer.byteLength(content, 'utf8') })) });
            const path = rest.join('/');
            const file = files.files.find((item) => item.path === path);
            if (!file) throw new HttpError(404, 'no-file');
            return send(response, 200, file);
        }
        if (action === 'messages' && request.method === 'POST') {
            const body = await json(request, MAX_CHAT_MESSAGE);
            const files = chatFilesOf(body.attachments);
            if (!files) throw new HttpError(400, 'invalid-files');
            return streamMessage(response, () => void chats.stop(runScope, id), (emit) => chats.send(runScope, id, body, files, emit));
        }
        throw new HttpError(404, 'not found');
    }

    async function chats(request: IncomingMessage, response: ServerResponse, caller: Caller, parts: string[], url: URL) {
        const scope = scopeOf(request, caller);
        need(caller, 'chat');
        const tenant = runtime.tenant(scope.tenant)!;
        const [id, action, callId] = parts;
        // Runner #22: a chat of an agent (POST with `agent`, or the id of one).
        if (!id && request.method === 'POST') {
            const body = await json(request);
            if (body.agent !== undefined) return agentChats(request, response, caller, scope, parts, url, body);
            if (body.tools !== undefined) need(caller, 'chat:tools');
            const load = runtime.load();
            // The runner full: a new chat of a person takes the place of their idle chat used least lately, if any.
            if (load.chats >= load.maxChats && !tenant.chats.has(String(body.id ?? ''), scope.user) && !(await tenant.chats.closeIdle(scope.user))) throw new HttpError(429, 'busy');
            return send(response, 201, await tenant.chats.start(String(body.id ?? ''), scope.user, body.tools, labelOf(request)));
        }
        if (id && !scope.user && runtime.agentChats.has(scope.tenant, id)) return agentChats(request, response, caller, scope, parts, url);
        if (!id || !tenant.chats.has(id, scope.user)) throw new HttpError(404, 'no-chat');
        if (!action && request.method === 'DELETE') return send(response, 200, { closed: await tenant.chats.close(id) });
        if (action === 'stop' && request.method === 'POST') return send(response, 200, { stopped: await tenant.chats.stop(id) });
        if (action === 'calls' && callId && request.method === 'POST') {
            const body = await json(request);
            return send(response, 200, { answered: tenant.chats.answerTool(id, scope.user, callId, { result: body.result, ...(body.isError ? { isError: true } : {}) }) });
        }
        if (action === 'messages' && request.method === 'POST') {
            const body = await json(request, MAX_CHAT_MESSAGE);
            const model = body.model as { provider?: unknown; model?: unknown; variant?: unknown; name?: unknown; effort?: unknown } | undefined;
            if (typeof model?.provider !== 'string' || typeof model.model !== 'string') throw new HttpError(400, 'invalid');
            const files = chatFilesOf(body.attachments);
            if (!files) throw new HttpError(400, 'invalid-files');
            // 2.3: the context of the launch and its system prompt.
            const context = contextOf(body.context);
            const system = systemOf(body.system);
            if (context === null || system === null) throw new HttpError(400, 'invalid');
            response.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' });
            // A line every 15 s while the harness thinks or waits for a tool: a reply silent for minutes would be cut
            // by what is in between.
            const alive = setInterval(() => response.write(`${JSON.stringify({ type: 'ping' })}\n`), 15_000);
            // The person stopped the reply (or the client went away): its harness stopped too, the chat free again.
            let finished = false;
            response.on('close', () => {
                if (!finished) void tenant.chats.stop(id);
            });
            await tenant.chats.send(id, String(body.text ?? ''), {
                provider: model.provider,
                model: model.model,
                ...(typeof model.variant === 'string' ? { variant: model.variant } : {}),
                ...(typeof model.name === 'string' ? { name: model.name } : {}),
                ...(typeof model.effort === 'string' ? { effort: model.effort } : {}),
            }, (event) => response.write(`${JSON.stringify(event)}\n`), files, body.tools, { ...(context ? { context } : {}), ...(system ? { system } : {}) }).catch((error: Error) => {
                response.write(`${JSON.stringify({ type: 'error', message: error.message })}\n`);
            });
            finished = true;
            clearInterval(alive);
            response.end();
            return;
        }
        throw new HttpError(404, 'not found');
    }

    /** 2.8: what a run of a package works with: the answers, chats, keys, defaults and credit of its tenant, and who asked. */
    function runScopeOf(scope: Scope, caller: Caller, request: IncomingMessage): RunScope {
        const tenant = runtime.tenant(scope.tenant)!;
        return {
            tenant: scope.tenant, completions: tenant.completions, chats: tenant.chats, keys: runtime.accounts.keysFor(scope), exhausted: tenant.credit.exhausted, resetOf: tenant.credit.resetOf, defaults: runtime.defaults.of(scope.tenant),
            who: { key: keyName(caller), ...(scope.user ? { user: scope.user } : {}), label: labelOf(request) },
        };
    }

    // 2.8: the runs in the background of the tenant (of the person, when the key acts for one).
    async function backgroundRuns(request: IncomingMessage, response: ServerResponse, caller: Caller, parts: string[], url: URL) {
        const scope = scopeOf(request, caller);
        need(caller, 'run');
        const runs = runtime.background;
        const [id, action] = parts;
        if (!id && request.method === 'GET') {
            const limit = Number(url.searchParams.get('limit') ?? '');
            return send(response, 200, { runs: runs.list(scope.tenant, {
                ...(scope.user ? { user: scope.user } : {}),
                ...(url.searchParams.get('status') ? { status: url.searchParams.get('status')! } : {}),
                ...(url.searchParams.get('since') ? { since: url.searchParams.get('since')! } : {}),
                ...(url.searchParams.get('origin') ? { origin: url.searchParams.get('origin')! } : {}),
                ...(limit > 0 ? { limit } : {}),
            }) });
        }
        const record = id ? runs.get(scope.tenant, id, scope.user) : undefined;
        if (!id || !record) throw new HttpError(404, 'no-run');
        if (!action && request.method === 'GET') return send(response, 200, record);
        if (action === 'events' && request.method === 'GET') {
            response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' });
            const write = (event: RunEvent) => response.write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
            const ends = (event: RunEvent) => event.type === 'status' && (RunService.isFinal(event.status) || event.status === 'needs-approval');
            const after = Number(url.searchParams.get('after') ?? request.headers['last-event-id'] ?? 0) || 0;
            let last = after;
            const past = runs.events(scope.tenant, id, after);
            for (const event of past) { write(event); last = event.seq; }
            const current = runs.get(scope.tenant, id, scope.user);
            if (!current || RunService.isFinal(current.status) || current.status === 'needs-approval' || past.some(ends)) return response.end();
            await new Promise<void>((resolve) => {
                const alive = setInterval(() => response.write(': ping\n\n'), 15_000);
                const stop = runs.listen(id, (event) => {
                    if (event.seq <= last) return;
                    last = event.seq;
                    write(event);
                    if (ends(event)) finish();
                });
                function finish() {
                    clearInterval(alive);
                    stop();
                    resolve();
                }
                response.on('close', finish);
            });
            return response.end();
        }
        if (action === 'cancel' && request.method === 'POST') return send(response, 200, await runs.cancel(scope.tenant, id, scope.user));
        if ((action === 'approve' || action === 'reject') && request.method === 'POST') {
            const body = await json(request, MAX_COMPLETION);
            const ids = Array.isArray(body.ids) ? body.ids.map(String) : undefined;
            const inputs = body.inputs && typeof body.inputs === 'object' && !Array.isArray(body.inputs) ? body.inputs as Record<string, unknown> : {};
            const reason = typeof body.reason === 'string' ? body.reason.slice(0, 500) : undefined;
            const approved = action === 'approve';
            const decisions = (ids ?? [undefined]).map((writeId) => {
                const input = writeId !== undefined ? inputs[writeId] : undefined;
                return {
                    ...(writeId !== undefined ? { id: writeId } : {}), approved,
                    ...(approved && input && typeof input === 'object' && !Array.isArray(input) ? { input: input as Record<string, unknown> } : {}),
                    ...(!approved && reason ? { reason } : {}),
                };
            });
            return send(response, 200, await runs.decide(scope.tenant, id, decisions, runScopeOf(scope, caller, request), scope.user));
        }
        throw new HttpError(404, 'not found');
    }

    // 2.7: the packages. Runner #33: a package has an identity of its own (`<group>/<name>`) and any app may register or
    // replace it; the apps that use it are kept with it (`installedBy`), and its files go when the last one takes it off.
    // `/v1/packages/<kind>/<name>` of before is `<app>/<name>`. Every key reads the catalog; `owner`, kept for the apps of
    // before, is the asking app when it uses the package.
    const shown = (item: PackageView, app?: string) => ({ ...item, owner: ownerFor(item, app) });
    async function packages(request: IncomingMessage, response: ServerResponse, caller: Caller, parts: string[]) {
        const app = caller.kind === 'platform' ? caller.key.app : undefined;
        if (!parts.length && request.method === 'GET') {
            // Runner #14: a key of a project does not see the packages of another tenant; runner #33: it sees its copies.
            const tenant = caller.kind === 'project' ? caller.key.tenant : undefined;
            const items = tenant ? runtime.packages.list(tenant).filter((item) => !(item.manifest as { tenant?: string }).tenant || (item.manifest as { tenant?: string }).tenant === tenant) : runtime.packages.listAll();
            return send(response, 200, { packages: items.map((item) => shown(item, app)) });
        }
        if (caller.kind !== 'platform') throw new HttpError(403, 'forbidden');
        if (!app) throw new HttpError(403, 'no-app');
        if (!parts.length && request.method === 'DELETE') {
            const removed = runtime.packages.removeAll(app);
            const which = (deleted: boolean) => removed.filter((item) => item.deleted === deleted).map(({ kind, name, tenant }) => ({ kind, name, ...(tenant ? { tenant } : {}) }));
            log('packages removed', { app, deleted: which(true).length, kept: which(false).length, by: keyName(caller) });
            return send(response, 200, { removed: which(true), kept: which(false) });
        }
        return registration(request, response, caller, app, parts);
    }

    /** Runner #33: registers or takes off a package for `app`, common or the copy of `tenant`. */
    async function registration(request: IncomingMessage, response: ServerResponse, caller: Caller, app: string, parts: string[], tenant?: string) {
        const [kind, first, second, more] = parts;
        if (!kind || !first || more !== undefined || !(PACKAGE_KINDS as readonly string[]).includes(kind)) throw new HttpError(404, 'not found');
        const fullName = second ? `${first}/${second}` : `${app}/${first}`;
        const where = tenant ? { tenant } : {};
        if (request.method === 'PUT') {
            const archive = await readBytes(request, PACKAGE_MAX_BYTES);
            const done = runtime.packages.register(app, kind as PackageKind, fullName, archive, header(request, 'x-package-digest'), tenant);
            if (done.result !== 'unchanged') log('package registered', { app, kind, package: fullName, ...where, version: done.record.version, ...(done.previous ? { previous: done.previous } : {}), result: done.result, by: keyName(caller) });
            return send(response, done.result === 'created' ? 201 : 200, { result: done.result, package: shown(runtime.packages.view(kind as PackageKind, fullName, tenant)!, app) });
        }
        if (request.method === 'DELETE') {
            const removed = runtime.packages.remove(app, kind as PackageKind, fullName, tenant);
            if (removed === 'none') return send(response, 404, { error: 'not found' });
            if (removed === 'not-installed') throw new HttpError(403, 'not-installed');
            log('package removed', { app, kind, package: fullName, ...where, deleted: removed.deleted, by: keyName(caller) });
            return send(response, 200, { removed: true, deleted: removed.deleted });
        }
        throw new HttpError(404, 'not found');
    }

    // 2.7: what a tenant switched on (a copy of what Agentico keeps per organization), and the configuration of its tools.
    async function tenantPackages(request: IncomingMessage, response: ServerResponse, caller: Caller, parts: string[]) {
        const scope = scopeOf(request, caller);
        need(caller, 'packages:tenant');
        if (!parts.length) {
            if (request.method === 'GET') return send(response, 200, runtime.tenantPackages.active(scope.tenant));
            if (request.method === 'PUT') {
                const body = await json(request);
                const previous = runtime.tenantPackages.active(scope.tenant);
                const active = runtime.tenantPackages.setActive(scope.tenant, body);
                // 2.9: a workflow switches on only with its agents, tools and configuration.
                const problems = runtime.workflows.problems(scope.tenant, active);
                if (problems.length) {
                    runtime.tenantPackages.setActive(scope.tenant, previous);
                    throw new HttpError(409, 'workflow-incomplete', { problems });
                }
                runtime.workflows.activated(scope.tenant);
                log('packages switched on', { tenant: scope.tenant, agents: active.agents.length, tools: active.tools.length, workflows: active.workflows.length, by: keyName(caller) });
                return send(response, 200, active);
            }
        }
        // Runner #33: the copy of the tenant of a package, registered by an app.
        if (parts.length === 3 && (request.method === 'PUT' || request.method === 'DELETE')) {
            if (caller.kind !== 'platform' || !caller.key.app) throw new HttpError(403, 'no-app');
            return registration(request, response, caller, caller.key.app, parts, scope.tenant);
        }
        const [kind, group, name, what] = parts;
        if ((kind === 'tool' || kind === 'workflow') && group && name && what === 'config' && parts.length === 4) {
            const fullName = `${group}/${name}`;
            const view = runtime.packages.view(kind, fullName, scope.tenant);
            if (!view) throw new HttpError(404, 'no-package');
            const fields = ((view.manifest as { config?: ConfigField[] }).config) ?? [];
            if (request.method === 'PUT') {
                runtime.tenantPackages.setConfig(scope.tenant, fullName, fields, await json(request));
                log(kind === 'tool' ? 'tool configured' : 'workflow configured', { tenant: scope.tenant, package: fullName, by: keyName(caller) });
            } else if (request.method !== 'GET') throw new HttpError(404, 'not found');
            return send(response, 200, runtime.tenantPackages.configView(scope.tenant, fullName, fields));
        }
        throw new HttpError(404, 'not found');
    }

    // 2.9: the workflows of a tenant: their triggers (the address of a webhook, the times), an `apply` waiting.
    async function tenantWorkflows(request: IncomingMessage, response: ServerResponse, caller: Caller, parts: string[]) {
        const scope = scopeOf(request, caller);
        const [owner, name, what, id, action] = parts;
        if (!owner && request.method === 'GET') {
            need(caller, 'packages:tenant');
            return send(response, 200, { workflows: runtime.workflows.list(scope.tenant) });
        }
        if (!owner || !name) throw new HttpError(404, 'not found');
        const workflow = `${owner}/${name}`;
        if (!what && request.method === 'GET') {
            need(caller, 'packages:tenant');
            return send(response, 200, runtime.workflows.view(scope.tenant, workflow));
        }
        if (what === 'schedules' && !id) {
            need(caller, 'packages:tenant');
            if (request.method === 'GET') return send(response, 200, { schedules: runtime.workflows.schedules(scope.tenant, workflow) });
            if (request.method === 'PUT') return send(response, 200, { schedules: runtime.workflows.setSchedules(scope.tenant, workflow, await json(request)) });
        }
        // 2.15: the rules the tenant may change (instead of the manifest's).
        if (what === 'rules' && !id) {
            need(caller, 'packages:tenant');
            if (request.method === 'GET') return send(response, 200, { rules: runtime.workflows.rules(scope.tenant, workflow) });
            if (request.method === 'PUT') return send(response, 200, { rules: runtime.workflows.setRules(scope.tenant, workflow, await json(request)) });
        }
        if (what === 'webhooks' && id && action === 'rotate' && parts.length === 5 && request.method === 'POST') {
            need(caller, 'packages:tenant');
            return send(response, 200, runtime.workflows.rotate(scope.tenant, workflow, id));
        }
        if (what === 'applies' && id && (action === 'approve' || action === 'reject') && parts.length === 5 && request.method === 'POST') {
            need(caller, 'run');
            const body = await json(request);
            return send(response, 200, await runtime.workflows.decideApply(scope.tenant, workflow, id, action === 'approve', typeof body.reason === 'string' ? body.reason : undefined));
        }
        throw new HttpError(404, 'not found');
    }

    // Runner #36: the configuration of the projects of a tenant, pushed by its app for the tools of its chats and runs.
    async function tenantProjects(request: IncomingMessage, response: ServerResponse, caller: Caller, parts: string[]) {
        const scope = scopeOf(request, caller);
        need(caller, 'packages:tenant');
        const project = parts.map((part) => decodeURIComponent(part)).join('/');
        if (!PROJECT_LABEL.test(project)) throw new HttpError(404, 'not found');
        if (request.method === 'GET') {
            const config = runtime.projects.get(scope.tenant, project);
            if (!config) throw new HttpError(404, 'no-project');
            return send(response, 200, config);
        }
        if (request.method === 'PUT') {
            const config = runtime.projects.set(scope.tenant, project, await json(request));
            log('project set', { tenant: scope.tenant, project, by: keyName(caller) });
            return send(response, 200, config);
        }
        if (request.method === 'DELETE') {
            const removed = runtime.projects.remove(scope.tenant, project);
            // Runner #39: its follow-ups stop with it.
            const stopped = runtime.follows.closeProject(scope.tenant, project);
            if (removed) log('project removed', { tenant: scope.tenant, project, by: keyName(caller), ...(stopped ? { follows: stopped } : {}) });
            return send(response, 200, { removed, ...(stopped ? { followsStopped: stopped } : {}) });
        }
        throw new HttpError(404, 'not found');
    }

    // Runner #39: the follow-ups of the tools of a tenant (open, and closed in the last days, never their input); one stopped.
    async function tenantFollows(request: IncomingMessage, response: ServerResponse, caller: Caller, parts: string[]) {
        const scope = scopeOf(request, caller);
        need(caller, 'packages:tenant');
        if (!parts.length && request.method === 'GET') return send(response, 200, { follows: runtime.follows.list(scope.tenant) });
        if (parts.length === 1 && request.method === 'DELETE') {
            const stopped = runtime.follows.end(scope.tenant, parts[0]!);
            if (!stopped) throw new HttpError(404, 'no-follow');
            log('follow stopped', { tenant: scope.tenant, follow: parts[0], by: keyName(caller) });
            return send(response, 200, { stopped });
        }
        throw new HttpError(404, 'not found');
    }

    // Runner #14: the connections of a tenant (its GitHub App, its memory): set by its app, never read back.
    async function tenantConnections(request: IncomingMessage, response: ServerResponse, caller: Caller, parts: string[]) {
        const scope = scopeOf(request, caller);
        need(caller, 'packages:tenant');
        const [name, what, action] = parts;
        if (!isConnection(name)) throw new HttpError(404, 'not found');
        if (parts.length === 1 && request.method === 'GET') return send(response, 200, runtime.workflows.connection(scope.tenant, name));
        if (parts.length === 1 && request.method === 'PUT') {
            runtime.connections.set(scope.tenant, name, await json(request));
            log('connection set', { tenant: scope.tenant, connection: name, by: keyName(caller) });
            return send(response, 200, runtime.workflows.connection(scope.tenant, name));
        }
        if (name === 'github' && what === 'webhook' && action === 'rotate' && parts.length === 3 && request.method === 'POST') {
            return send(response, 200, runtime.workflows.rotateConnection(scope.tenant));
        }
        throw new HttpError(404, 'not found');
    }

    function consoleFile(response: ServerResponse, path: string) {
        const root = runtime.config.consoleDir;
        if (!root || !existsSync(root)) return send(response, 404, { error: 'not found' });
        const relative = normalize(decodeURIComponent(path.replace(/^\/console\/?/, ''))).replace(/^([/\\])+/, '');
        let file = join(root, relative);
        if (!file.startsWith(normalize(root + sep)) && file !== normalize(root)) return send(response, 404, { error: 'not found' });
        // The console is one page: what is not a file is its index.
        if (!existsSync(file) || statSync(file).isDirectory()) file = join(root, 'index.html');
        if (!existsSync(file)) return send(response, 404, { error: 'not found' });
        response.writeHead(200, {
            'content-type': CONTENT_TYPES[extname(file)] ?? 'application/octet-stream',
            'cache-control': file.endsWith('index.html') ? 'no-store' : 'public, max-age=31536000, immutable',
            'x-frame-options': 'DENY',
            'referrer-policy': 'no-referrer',
            'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
        });
        createReadStream(file).pipe(response);
    }

    return createServer(async (request, response) => {
        try {
            const url = new URL(request.url ?? '/', 'http://runner');
            const origin = header(request, 'origin');
            if (origin && options.corsOrigins?.includes(origin)) {
                response.setHeader('access-control-allow-origin', origin);
                response.setHeader('vary', 'origin');
                response.setHeader('access-control-allow-headers', 'authorization, content-type, x-runner-tenant, x-runner-user, x-runner-app, x-runner-project');
                response.setHeader('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE');
                if (request.method === 'OPTIONS') {
                    response.writeHead(204);
                    return response.end();
                }
            }
            const path = url.pathname;
            if (request.method === 'GET' && path === '/health') {
                // Public and numbers only: a guide in a browser checks it from another origin.
                response.setHeader('access-control-allow-origin', '*');
                // 2.18 (#13): the image of a runner built FROM this one, and its version (what an update checks).
                return send(response, 200, { ok: true, version: runtime.config.version, ...(runtime.config.image ? { image: runtime.config.image } : {}), ...runtime.load() });
            }
            if (request.method === 'GET' && (path === '/' || path === '/console')) {
                response.writeHead(302, { location: '/console/' });
                return response.end();
            }
            if (request.method === 'GET' && path.startsWith('/console/')) return consoleFile(response, path);
            // 2.9: the webhook of a workflow: an address nobody guesses, then `verify` checks the signature.
            if (path.startsWith('/hooks/wh_')) {
                const id = path.slice('/hooks/'.length);
                if (!WEBHOOK_ID.test(id) || request.method !== 'POST') throw new HttpError(404, 'not found');
                if (Number(request.headers['content-length'] ?? 0) > WEBHOOK_MAX_BODY) {
                    // Said before reading it: what was sent is let go.
                    response.writeHead(413, { 'content-type': 'application/json', connection: 'close' });
                    response.end(JSON.stringify({ error: 'too large' }));
                    request.resume();
                    return;
                }
                const body = await readBytes(request, WEBHOOK_MAX_BODY);
                const headers = Object.fromEntries(Object.entries(request.headers).filter(([key]) => key !== 'authorization' && key !== 'cookie').map(([key, value]) => [key, Array.isArray(value) ? value.join(', ') : String(value ?? '')]));
                const status = runtime.workflows.webhook(id, { method: request.method, headers, query: Object.fromEntries(url.searchParams), body: body.toString('utf8') });
                return send(response, status, status === 202 ? { accepted: true } : { error: status === 429 ? 'busy' : 'not found' });
            }
            // A public route of a module (a webhook of GitHub): the module checks its own signature.
            if (path.startsWith('/hooks/')) {
                const [, , name, ...tail] = path.split('/');
                const module = runtime.modules.find((item) => item.name === name && item.hook);
                if (!module) throw new HttpError(404, 'not found');
                const answer = await module.hook!(await toWebRequest(request, url), `/${tail.join('/')}`);
                if (!answer) throw new HttpError(404, 'not found');
                return await sendWebResponse(response, answer);
            }
            if (!path.startsWith('/v1/')) throw new HttpError(404, 'not found');
            const parts = path.slice('/v1/'.length).split('/').filter(Boolean).map(decodeURIComponent);
            const [area, ...rest] = parts;

            if (area === 'pair' && !rest.length && request.method === 'POST') {
                const body = await json(request);
                const made = runtime.registry.pair(String(body.code ?? ''), typeof body.name === 'string' ? body.name : undefined, typeof body.project === 'string' ? body.project : undefined, typeof body.app === 'string' ? body.app : undefined);
                log('paired', { key: made.record.id, name: made.record.name, ...(made.record.app ? { app: made.record.app } : {}), ...(made.record.project ? { project: made.record.project } : {}) });
                return send(response, 200, { key: made.key, record: made.record, version: runtime.config.version });
            }
            if (area === 'pair' && rest[0] === 'requests' && rest.length === 1 && request.method === 'POST') {
                const body = await json(request);
                const forwarded = header(request, 'x-forwarded-for')?.split(',')[0]?.trim();
                const made = runtime.registry.requestPairing(typeof body.name === 'string' ? body.name : '', forwarded || request.socket.remoteAddress || undefined, typeof body.project === 'string' ? body.project : undefined, typeof body.app === 'string' ? body.app : undefined);
                const base = runtime.config.publicUrl ?? `https://${header(request, 'host') ?? 'localhost'}`;
                log('pairing requested', { from: forwarded || request.socket.remoteAddress });
                return send(response, 201, { ...made, approveUrl: `${base}/console/?approve=${encodeURIComponent(made.code)}`, interval: 2 });
            }
            if (area === 'pair' && rest[0] === 'requests' && rest[1] === 'poll' && rest.length === 2 && request.method === 'POST') {
                const body = await json(request);
                const polled = runtime.registry.pollPairing(String(body.request ?? ''));
                if (polled.status === 'approved') {
                    log('paired', { key: polled.record.id, name: polled.record.name });
                    return send(response, 200, { ...polled, version: runtime.config.version });
                }
                return send(response, 200, polled);
            }
            // A call of a tool by the harness of a chat, from its container: the token of the chat, not a key.
            if (area === 'internal' && rest.length === 4 && rest[1] === 'chats' && rest[3] === 'tool' && request.method === 'POST') {
                const tenant = runtime.tenant(rest[0]);
                if (!tenant) throw new HttpError(404, 'not found');
                const body = await json(request);
                const input = body.input && typeof body.input === 'object' ? body.input as Record<string, unknown> : {};
                return send(response, 200, await tenant.chats.callTool(rest[2], String(request.headers['x-chat-token'] ?? ''), String(body.name ?? ''), input));
            }

            const caller = callerOf(request);
            if (area === 'admin') {
                if (caller.kind !== 'admin') throw new HttpError(403, 'forbidden');
                if (rest[0] === 'pairing' && rest.length === 1 && request.method === 'POST') {
                    const code = runtime.registry.createPairing();
                    log('pairing code made');
                    return send(response, 201, code);
                }
                if (rest[0] === 'pairing' && rest[1] === 'requests' && rest.length === 2 && request.method === 'GET') {
                    return send(response, 200, { requests: runtime.registry.pairingRequests() });
                }
                if (rest[0] === 'pairing' && rest[1] === 'requests' && rest.length === 4 && (rest[3] === 'approve' || rest[3] === 'deny') && request.method === 'POST') {
                    const answered = runtime.registry.answerPairing(rest[2], rest[3] === 'approve');
                    log(rest[3] === 'approve' ? 'pairing approved' : 'pairing denied', { name: answered.name, ...(answered.project ? { project: answered.project } : {}) });
                    return send(response, 200, { request: answered });
                }
                if (rest[0] === 'grants' && rest.length === 1 && request.method === 'GET') return send(response, 200, { grants: runtime.registry.grantRequests() });
                if (rest[0] === 'grants' && rest.length === 3 && (rest[2] === 'approve' || rest[2] === 'deny') && request.method === 'POST') {
                    const answered = runtime.registry.answerGrant(rest[1], rest[2] === 'approve');
                    log(rest[2] === 'approve' ? 'grant approved' : 'grant denied', { tenant: answered.tenant, key: answered.key });
                    return send(response, 200, { grant: answered });
                }
                if (rest[0] === 'tenants' && rest.length === 4 && rest[2] === 'platforms' && (request.method === 'PUT' || request.method === 'DELETE')) {
                    const tenant = runtime.registry.grant(rest[1], rest[3], request.method === 'PUT');
                    log(request.method === 'PUT' ? 'tenant granted' : 'tenant ungranted', { tenant: tenant.id, key: rest[3] });
                    return send(response, 200, { tenant });
                }
                if (rest[0] === 'migrate-tenants' && rest.length === 1 && request.method === 'POST') {
                    const body = await json(request);
                    const map = body.map && typeof body.map === 'object' ? Object.fromEntries(Object.entries(body.map as Record<string, unknown>).map(([from, to]) => [from, String(to)])) : {};
                    const plan = await migrateTenants(runtime, { apply: body.apply === true, map });
                    log(body.apply === true ? 'tenants migrated' : 'tenants migration planned', { moves: plan.moves.length, skipped: plan.skipped.length });
                    return send(response, 200, plan);
                }
                if (rest[0] === 'keys' && rest.length === 3 && rest[2] === 'project' && request.method === 'PUT') {
                    const body = await json(request);
                    const record = runtime.registry.setKeyProject(rest[1], body.project === null ? null : String(body.project ?? ''));
                    log('key project set', { key: record.id, project: record.project ?? null });
                    return send(response, 200, { record });
                }
                throw new HttpError(404, 'not found');
            }
            if (area === 'platform') return await platform(request, response, caller, rest);
            // A module of the image, always for one tenant: the one of a project key (with `modules`), or the one a
            // platform key of its project names.
            if (area === 'modules') {
                const module = runtime.modules.find((item) => item.name === rest[0] && item.handle);
                if (!module) throw new HttpError(404, 'not found');
                need(caller, 'modules');
                const scope = scopeOf(request, caller);
                const answer = await module.handle!(await toWebRequest(request, url), { ...scope, caller: caller.kind }, `/${rest.slice(1).map(encodeURIComponent).join('/')}`);
                if (!answer) throw new HttpError(404, 'not found');
                return await sendWebResponse(response, answer);
            }
            if (area === 'info' && !rest.length && request.method === 'GET') {
                return send(response, 200, {
                    version: runtime.config.version,
                    harnesses: ['claude-code', 'opencode'],
                    capabilities: { complete: true, chats: true, tools: !!runtime.deps.toolsBase, files: true, packages: true, runs: true, harnessAgents: !!runtime.deps.toolsBase, workflows: true },
                    modules: runtime.modules.map((module) => module.name),
                    permissions: caller.kind === 'project' ? caller.key.permissions : [...PERMISSIONS],
                    ...(caller.kind === 'project' ? { tenant: caller.key.tenant } : {}),
                });
            }
            if (area === 'accounts') return await accounts(request, response, caller, rest);
            // 2.4: the defaults of the tenant (model and effort of each provider), the same for every app of it:
            // read by whoever uses the tenant, set by whoever administers its accounts.
            if (area === 'defaults') {
                const scope = scopeOf(request, caller);
                const [provider, more] = rest;
                if (!provider && request.method === 'GET') {
                    need(caller, scope.user ? 'accounts' : 'accounts:tenant');
                    return send(response, 200, { defaults: runtime.defaults.of(scope.tenant) });
                }
                if (provider && !more && request.method === 'PUT') {
                    need(caller, 'accounts:tenant');
                    if (scope.user || !isDefaultProvider(provider)) throw new HttpError(400, 'invalid');
                    const value = providerDefaultOf(await json(request));
                    if (!value) throw new HttpError(400, 'invalid');
                    const defaults = runtime.defaults.set(scope.tenant, provider, value);
                    runtime.deps.log('defaults set', { tenant: scope.tenant, provider, ...(value.model ? { model: value.model } : {}), ...(value.effort ? { effort: value.effort } : {}) });
                    return send(response, 200, { defaults });
                }
                throw new HttpError(404, 'not found');
            }
            // 2.16 (#11): the models the tenant chose for the agents of its projects (Agentico writes them), and its
            // default on the runner: read by whoever uses the tenant, set by whoever administers its accounts.
            if (area === 'choices' && !rest.length) {
                const scope = scopeOf(request, caller);
                if (request.method === 'GET') {
                    need(caller, scope.user ? 'accounts' : 'accounts:tenant');
                    return send(response, 200, { projects: runtime.choices.of(scope.tenant), default: tenantDefaultModel(runtime.defaults.of(scope.tenant)) });
                }
                if (request.method === 'PUT') {
                    need(caller, 'accounts:tenant');
                    if (scope.user) throw new HttpError(400, 'invalid');
                    const given = await json(request) as Record<string, unknown>;
                    const agents = projectChoicesOf(given?.agents ?? {});
                    if (!isProject(given?.project) || !agents) throw new HttpError(400, 'invalid');
                    const projects = runtime.choices.set(scope.tenant, given.project, agents);
                    runtime.deps.log('choices set', { tenant: scope.tenant, project: given.project, agents: Object.keys(agents).length });
                    return send(response, 200, { projects, default: tenantDefaultModel(runtime.defaults.of(scope.tenant)) });
                }
                throw new HttpError(404, 'not found');
            }
            if (area === 'models' && !rest.length && request.method === 'GET') {
                const scope = scopeOf(request, caller);
                const tenant = runtime.tenant(scope.tenant)!;
                const keys = runtime.accounts.keysFor(scope);
                const connected = connectedAccounts(keys.env, keys.accounts);
                // 2.30 (#55): `fresh=1` (a menu opened to pick a model) reads the providers again; else the copy.
                const fresh = url.searchParams.get('fresh') === '1' || url.searchParams.get('fresh') === 'true';
                const providers = await Promise.all(offerOf(keys, tenant.credit.exhausted).map(async (offer) => {
                    const listed = keys.accounts[offer.id] ?? [];
                    const counts = { yours: listed.filter((account) => account.id.startsWith('u:')).length, tenant: listed.filter((account) => account.id.startsWith('t:')).length };
                    // 2.29 (#53): the models of a subscription read from its provider with its first account: Claude Code its
                    // families (`opus`) and the latest id of each, OpenCode Go its ids. Not read: an error, never a list.
                    const first = connected[offer.id]?.[0];
                    if (!first || !(LISTED_PROVIDERS as readonly string[]).includes(offer.id)) return { ...offer, ...counts };
                    const secret = accountSecret(offer.id, first, keys.env);
                    try {
                        if (!secret) throw new ProviderModelsError(offer.id, 'no-secret');
                        if (offer.id === CLAUDE_CODE) {
                            const resolved = await runtime.providerModels.claudeLatest(secret, { fresh });
                            return { ...offer, models: Object.keys(resolved), resolved, ...counts };
                        }
                        return { ...offer, models: (await runtime.providerModels.list(offer.id, secret, { fresh })).map((model) => model.id), ...counts };
                    } catch (error) {
                        if (!(error instanceof ProviderModelsError)) throw error;
                        runtime.deps.log('models unavailable', { tenant: scope.tenant, provider: error.provider, detail: error.detail });
                        return { ...offer, models: [], error: 'models-unavailable', ...counts };
                    }
                }));
                return send(response, 200, { providers });
            }
            if (area === 'complete' && !rest.length && request.method === 'POST') {
                const scope = scopeOf(request, caller);
                need(caller, 'complete');
                const completion = completionRequestOf(await json(request, MAX_COMPLETION));
                if (!completion) throw new HttpError(400, 'invalid');
                return send(response, 200, await runtime.tenant(scope.tenant)!.completions.complete(completion, { key: keyName(caller), ...(scope.user ? { user: scope.user } : {}), label: labelOf(request) }));
            }
            if (area === 'chats') return await chats(request, response, caller, rest, url);
            if (area === 'packages') return await packages(request, response, caller, rest);
            if (area === 'tenant' && rest[0] === 'packages') return await tenantPackages(request, response, caller, rest.slice(1));
            if (area === 'tenant' && rest[0] === 'workflows') return await tenantWorkflows(request, response, caller, rest.slice(1));
            if (area === 'tenant' && rest[0] === 'connections') return await tenantConnections(request, response, caller, rest.slice(1));
            if (area === 'tenant' && rest[0] === 'projects' && rest.length > 1) return await tenantProjects(request, response, caller, rest.slice(1));
            if (area === 'tenant' && rest[0] === 'follows') return await tenantFollows(request, response, caller, rest.slice(1));
            if (area === 'run' && !rest.length && request.method === 'POST') {
                const scope = scopeOf(request, caller);
                need(caller, 'run');
                const body = await json(request, MAX_COMPLETION);
                const asked = runRequestOf(body);
                const context = contextOf(body.context);
                if (!asked || context === null) throw new HttpError(400, 'invalid');
                // 2.9: a workflow started by hand: its input is the event, its command the trigger `run`.
                if (asked.kind === 'workflow') return send(response, 202, await runtime.workflows.run(scope.tenant, asked.name, asked.command, asked.input));
                // Runner #14: the agent built in the runner works only in the container its workflow prepares.
                if (runtime.packages.isBuiltIn(asked.kind, asked.name)) throw new HttpError(403, 'built-in');
                const given = (body.options && typeof body.options === 'object' ? body.options : {}) as Record<string, unknown>;
                const writes = given.writes === 'auto' || given.writes === 'hold' ? given.writes : undefined;
                if (given.writes !== undefined && !writes) throw new HttpError(400, 'invalid');
                const session = given.session === undefined ? undefined : String(given.session);
                const run = { ...asked, ...(context ? { context } : {}) };
                const runScope = runScopeOf(scope, caller, request);
                const wait = url.searchParams.get('wait');
                // R1: the run from start to end in this request, its writes run as they come. Writes held for a person
                // need a run kept by the runner, to be approved later: `wait` or `async`.
                if (wait === null && url.searchParams.get('async') !== 'true') {
                    if (given.interactive === true) throw new HttpError(400, 'interactive-needs-wait');
                    if (given.holdWrites === true || writes === 'hold') throw new HttpError(400, 'hold-needs-wait');
                    return send(response, 200, await runtime.runs.run(run, runScope, writes === 'auto' ? { recordWrites: true } : {}));
                }
                // 2.8: in the background, waited for at most `wait` seconds.
                const seconds = Math.min(Math.max(Number(wait ?? 0) || 0, 0), 600);
                const record = runtime.background.submit(run, runScope, {
                    ...(given.holdWrites === false ? { holdWrites: false } : {}),
                    ...(writes ? { writes } : {}),
                    ...(given.interactive === true ? { interactive: true } : {}),
                    ...(session !== undefined ? { session } : {}),
                });
                const now = await runtime.background.wait(scope.tenant, record.runId, seconds * 1000) ?? record;
                if (now.result && (RunService.isFinal(now.status) || now.status === 'needs-approval')) return send(response, 200, now.result);
                return send(response, 202, { runId: now.runId, status: now.status });
            }
            if (area === 'runs') return await backgroundRuns(request, response, caller, rest, url);
            if (area === 'sessions' && rest.length === 1 && request.method === 'DELETE') {
                const scope = scopeOf(request, caller);
                need(caller, 'run');
                return send(response, 200, { deleted: runtime.background.deleteSession(scope.tenant, rest[0]!) });
            }
            throw new HttpError(404, 'not found');
        } catch (error) {
            if (error instanceof HttpError) return send(response, error.status, { error: error.message, ...error.extra });
            if (error instanceof PackageError) return send(response, error.status, { error: error.message, ...(error.problems ? { problems: error.problems } : {}) });
            if (error instanceof RunError) return send(response, error.status, { error: error.message });
            if (error instanceof WorkflowError) return send(response, error.status, { error: error.message, ...(error.problems ? { problems: error.problems } : {}) });
            if (error instanceof RegistryError || error instanceof ChatError || error instanceof ServiceError) return send(response, error.status, { error: error.message });
            if (error instanceof CompletionError) return send(response, error.status, { error: error.message, ...(error.until ? { until: error.until } : {}) });
            log('request failed', { error: (error as Error).message });
            send(response, 500, { error: 'failed' });
        }
    });
}
