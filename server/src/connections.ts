// Runner #14: the connections of a tenant, what every workflow of a type of the runner uses: its GitHub App (and the
// secret of its webhook) and its memory; #39: a service account of Google, read only, for the tools that declare it. One for the tenant, not one for each package: the workflows `github-issues` of
// a tenant share the App and its one address of webhook (workflows.ts).
//
//   DATA_DIR/tenants/<t>/connections/<name>.json   its values (0600): for the hooks only, never in an answer or a log
//
// The first time, the values the tenant gave the package `playbook` of before (its GitHub App, its memory) become its
// connections: the runner has them already, so nobody writes a secret again.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { writeJson } from './accounts.ts';
import { PackageError, type ConfigField } from './packages.ts';

export const CONNECTIONS = {
    github: [
        { name: 'appId', label: 'App ID', secret: false, required: true },
        { name: 'privateKey', label: 'Private key (PEM)', secret: true, required: true },
        { name: 'installationId', label: 'Installation ID', secret: false, required: false },
        { name: 'webhookSecret', label: 'Webhook secret', secret: true, required: true },
    ],
    memory: [
        { name: 'url', label: 'Address', secret: false, required: true },
        { name: 'key', label: 'API key', secret: true, required: true },
    ],
    // Runner #39: a service account of Google the app gives read only (the rollout of a release): for the tools that
    // declare it, never in an answer or a log. The runner neither uses it nor checks what it may do.
    google: [
        { name: 'serviceAccount', label: 'Service account (JSON key, read only)', secret: true, required: true },
    ],
} as const satisfies Record<string, readonly ConfigField[]>;

export type ConnectionName = keyof typeof CONNECTIONS;
export const CONNECTION_NAMES = Object.keys(CONNECTIONS) as ConnectionName[];
export const isConnection = (name: unknown): name is ConnectionName => typeof name === 'string' && (CONNECTION_NAMES as string[]).includes(name);

export type ConnectionView = { name: ConnectionName; fields: Array<ConfigField & { given: boolean }>; missing: string[]; complete: boolean };

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

export class TenantConnections {
    private readonly dataDir: string;

    constructor(dataDir: string) {
        this.dataDir = dataDir;
    }

    private file(tenant: string, name: ConnectionName) {
        return join(this.dataDir, 'tenants', tenant, 'connections', `${name}.json`);
    }

    /** Its values, for the hooks only. */
    values(tenant: string, name: ConnectionName): Record<string, string> {
        try {
            const file = this.file(tenant, name);
            return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as Record<string, string> : {};
        } catch {
            return {};
        }
    }

    has(tenant: string, name: ConnectionName): boolean {
        return existsSync(this.file(tenant, name));
    }

    /** Sets the values given (a string), takes away those given as null; the others stay. */
    set(tenant: string, name: ConnectionName, given: unknown): ConnectionView {
        if (!object(given)) throw new PackageError('invalid', 400);
        const fields: readonly ConfigField[] = CONNECTIONS[name];
        const values = { ...this.values(tenant, name) };
        for (const [field, value] of Object.entries(given)) {
            if (!fields.some((item) => item.name === field)) throw new PackageError(`unknown field: ${field}`, 400);
            if (value === null) delete values[field];
            else if (typeof value === 'string' && value.length > 0 && value.length <= 10_000) values[field] = value;
            else throw new PackageError('invalid', 400);
        }
        this.write(tenant, name, values);
        return this.view(tenant, name);
    }

    private write(tenant: string, name: ConnectionName, values: Record<string, string>) {
        const file = this.file(tenant, name);
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        writeJson(file, values);
    }

    /** What is given and what is missing: names only, never a value. */
    view(tenant: string, name: ConnectionName): ConnectionView {
        const values = this.values(tenant, name);
        const fields: readonly ConfigField[] = CONNECTIONS[name];
        const missing = fields.filter((field) => field.required && !(field.name in values)).map((field) => field.name);
        return { name, fields: fields.map((field) => ({ ...field, given: field.name in values })), missing, complete: missing.length === 0 };
    }

    /**
     * The first time: the GitHub App and the memory a tenant gave the package `playbook` (`before`) become its
     * connections, where it has none. Copied inside the runner; the tenants it did it for, never a value.
     */
    fromPackageOfBefore(tenants: string[], before: (tenant: string) => Record<string, string> | undefined): Array<{ tenant: string; connections: ConnectionName[] }> {
        const done: Array<{ tenant: string; connections: ConnectionName[] }> = [];
        for (const tenant of tenants) {
            const given = before(tenant);
            if (!given) continue;
            const made: ConnectionName[] = [];
            if (!this.has(tenant, 'github') && given.appId && given.privateKey && given.webhookSecret) {
                this.write(tenant, 'github', {
                    appId: given.appId, privateKey: given.privateKey, webhookSecret: given.webhookSecret,
                    ...(given.installationId ? { installationId: given.installationId } : {}),
                });
                made.push('github');
            }
            if (!this.has(tenant, 'memory') && given.memoryUrl && given.memoryKey) {
                this.write(tenant, 'memory', { url: given.memoryUrl, key: given.memoryKey });
                made.push('memory');
            }
            if (made.length) done.push({ tenant, connections: made });
        }
        return done;
    }
}
