// The models a tenant chose for the agents of its projects (2.16, runner #11): for each project and each agent, the
// provider, model and effort its runs start with. Agentico keeps them (where a person sets them) and writes them here,
// so that a workflow resolves the model when a run starts, without the package carrying it. Beside them, the default
// of the tenant on the runner: the first provider of its defaults with a model, the last resort of a run.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJson } from './accounts.ts';
import { DEFAULT_EFFORTS, type TenantDefaults } from './defaults.ts';

export type ModelChoice = { provider: string; model: string; effort?: (typeof DEFAULT_EFFORTS)[number] };
/** For each project, for each agent, its choice. */
export type TenantChoices = Record<string, Record<string, ModelChoice>>;
/** What a workflow object says it is: the project and the agent whose choice its run takes. */
export type ChoiceKey = { project: string; agent: string };

const PROVIDER = /^[a-z][a-z0-9-]{0,39}$/;
const MODEL = /^[a-z0-9][a-z0-9.:/_-]{0,119}$/i;
/** A project: the name an app gives it (`owner/repository` too). */
const PROJECT = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const AGENT = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;
/** The most agents of a project. */
const AGENTS_MAX = 100;

export const isProject = (value: unknown): value is string => typeof value === 'string' && PROJECT.test(value);
export const isAgent = (value: unknown): value is string => typeof value === 'string' && AGENT.test(value);

/** A choice as a client gives it, checked: null when it is not one. */
export function modelChoiceOf(value: unknown): ModelChoice | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const given = value as Record<string, unknown>;
    if (typeof given.provider !== 'string' || !PROVIDER.test(given.provider)) return null;
    if (typeof given.model !== 'string' || !MODEL.test(given.model)) return null;
    const effort = given.effort;
    if (effort !== undefined && effort !== null && effort !== '' && !(DEFAULT_EFFORTS as readonly unknown[]).includes(effort)) return null;
    return { provider: given.provider, model: given.model, ...(effort ? { effort: effort as ModelChoice['effort'] } : {}) };
}

/** The choices of the agents of a project as a client gives them, checked: null when one is not. */
export function projectChoicesOf(value: unknown): Record<string, ModelChoice> | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length > AGENTS_MAX) return null;
    const out: Record<string, ModelChoice> = {};
    for (const [agent, given] of entries) {
        const choice = modelChoiceOf(given);
        if (!isAgent(agent) || !choice) return null;
        out[agent] = choice;
    }
    return out;
}

/** The default of a tenant on the runner: the first provider of its defaults with a model; null when none has one. */
export function tenantDefaultModel(defaults: TenantDefaults): ModelChoice | null {
    const found = Object.entries(defaults).find(([provider, value]) => PROVIDER.test(provider) && value?.model);
    if (!found) return null;
    return { provider: found[0], model: found[1].model!, ...(found[1].effort ? { effort: found[1].effort } : {}) };
}

/** The choices of the tenants, one file each, beside their defaults. */
export class ModelChoices {
    private readonly dataDir: string;

    constructor(dataDir: string) {
        this.dataDir = dataDir;
    }

    private file(tenant: string) {
        return join(this.dataDir, 'tenants', tenant, 'choices.json');
    }

    of(tenant: string): TenantChoices {
        try {
            const file = this.file(tenant);
            return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as TenantChoices : {};
        } catch {
            return {};
        }
    }

    /** The choice for an agent of a project; undefined when there is none. */
    find(tenant: string, key: ChoiceKey): ModelChoice | undefined {
        return this.of(tenant)[key.project]?.[key.agent];
    }

    /** Sets the choices of a project (they replace those it had; none takes the project away); the choices after it. */
    set(tenant: string, project: string, agents: Record<string, ModelChoice>): TenantChoices {
        const choices = { ...this.of(tenant) };
        if (Object.keys(agents).length) choices[project] = agents;
        else delete choices[project];
        mkdirSync(join(this.dataDir, 'tenants', tenant), { recursive: true });
        writeJson(this.file(tenant), choices);
        return choices;
    }
}
