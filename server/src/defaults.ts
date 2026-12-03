// The defaults of a tenant (2.4, runner #3, step 3): for each provider, the model and the effort a launch starts with
// when the client names none of its own. Kept by the runner, so that every app on the same organization reads the same;
// set by who administers the accounts of the tenant.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJson } from './accounts.ts';

export const DEFAULT_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ProviderDefault = { model?: string; effort?: (typeof DEFAULT_EFFORTS)[number] };
export type TenantDefaults = Record<string, ProviderDefault>;

const PROVIDER = /^[a-z][a-z0-9-]{0,31}$/;
const MODEL = /^[a-z0-9][a-z0-9.:/_-]{0,119}$/i;

/** A default as a client gives it, checked: null when it is not one, an empty one to take it away. */
export function providerDefaultOf(value: unknown): ProviderDefault | null {
    const given = (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as Record<string, unknown>;
    const model = typeof given.model === 'string' ? given.model.trim() : '';
    const effort = given.effort;
    if (model && !MODEL.test(model)) return null;
    if (effort !== undefined && effort !== null && effort !== '' && !(DEFAULT_EFFORTS as readonly unknown[]).includes(effort)) return null;
    return { ...(model ? { model } : {}), ...(effort ? { effort: effort as ProviderDefault['effort'] } : {}) };
}

export const isDefaultProvider = (provider: string) => PROVIDER.test(provider);

/** The defaults of the tenants, one file each, beside its accounts. */
export class DefaultsRegistry {
    private readonly dataDir: string;

    constructor(dataDir: string) {
        this.dataDir = dataDir;
    }

    private file(tenant: string) {
        return join(this.dataDir, 'tenants', tenant, 'defaults.json');
    }

    of(tenant: string): TenantDefaults {
        try {
            const file = this.file(tenant);
            return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as TenantDefaults : {};
        } catch {
            return {};
        }
    }

    /** Sets (or, empty, takes away) the default of a provider; the defaults after it. */
    set(tenant: string, provider: string, value: ProviderDefault): TenantDefaults {
        const defaults = { ...this.of(tenant) };
        if (value.model || value.effort) defaults[provider] = value;
        else delete defaults[provider];
        mkdirSync(join(this.dataDir, 'tenants', tenant), { recursive: true });
        writeJson(this.file(tenant), defaults);
        return defaults;
    }
}
