// The settings of the runner, from the environment of its container. Everything else (tenants, keys, accounts)
// is data the runner keeps itself, under DATA_DIR.

export interface RunnerConfig {
    port: number;
    dataDir: string;
    /** The image of the harnesses: one container of it per chat and per answer. */
    agentImage: string;
    /** The release of the runner, baked in its image. */
    version: string;
    /** 2.5: the variable of the version in the .env of the install, which an update sets (an image FROM this one may name its own). */
    updateVariable: string;
    /**
     * 2.18 (#13): the image of a runner built FROM this one (RUNNER_IMAGE, RUNNER_IMAGE_VERSION), with its own releases:
     * what it says it is, and the version an update takes. None: the image of llmnative-runner.
     */
    image?: RunnerImage;
    /** Its public address (https://runner.example.com), for what it tells clients. */
    publicUrl?: string;
    /** Chats open at once per tenant, and on the whole runner. */
    maxChatsPerTenant: number;
    /** The modules of the image to load (RUNNER_MODULES: files or packages, modules.ts). */
    modules: string[];
    maxChats: number;
    /** Answers at once per tenant. */
    maxCompletionsPerTenant: number;
    /** Memory and cores of each container of a harness; none: no limit. */
    agentMemory?: string;
    agentCpus?: number;
    /** The Docker network the containers of the harnesses join (found at start when not given). */
    network?: string;
    /** Where the console is (the built web app); none: no console. */
    consoleDir?: string;
    /** 2.7: the images the tools of the packages run in, per runtime. */
    toolImages: { node24: string; python3: string };
    /** 2.7: tools running at once per tenant, and memory and cores of each container of a tool. */
    maxToolsPerTenant: number;
    toolMemory: string;
    toolCpus: number;
    /** 2.8: runs waiting in the queue of a tenant, at most; how long ended runs are kept; how long a work area unused. */
    maxQueuedPerTenant: number;
    runRetentionDays: number;
    workspaceTtlHours: number;
    /** 2.9: requests on the webhooks of the workflows of a tenant, per minute. */
    webhooksPerMinute: number;
    /**
     * 2.13: the agents "harness" of the runs at work at once on the machine, every tenant together (the workers of a
     * studio); the others wait in their queue. None: only the chats of each tenant limit them.
     */
    maxRuns?: number;
    /** Runner #25: the folder of the host for the backups of the services of the machine, and how many are kept per service. */
    backupDir: string;
    backupKeep: number;
    /** Runner #25: the image of the throwaway containers of the services (sh, tar, gzip, stat). */
    serviceImage: string;
}

export class ConfigError extends Error {}

type Vars = Record<string, string | undefined>;

const positive = (vars: Vars, name: string, fallback: number) => {
    const value = vars[name] === undefined || vars[name] === '' ? fallback : Number(vars[name]);
    if (!Number.isInteger(value) || value < 1) throw new ConfigError(`${name} must be a whole number of at least 1`);
    return value;
};

/** 2.18 (#13): the image of a runner built FROM llmnative-runner, as it declares it. */
export type RunnerImage = { repository: string; version: string };

const IMAGE_REPOSITORY = /^[a-z0-9]+([._-][a-z0-9]+)*(:[0-9]+)?(\/[a-z0-9]+([._-][a-z0-9]+)*)+$/;
const IMAGE_VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/** Both or none: a repository without its version (or the other way round) is not an image the runner can update. */
export function imageOf(env: Vars): { image?: RunnerImage } {
    const repository = (env.RUNNER_IMAGE ?? '').trim();
    const version = (env.RUNNER_IMAGE_VERSION ?? '').trim();
    return IMAGE_REPOSITORY.test(repository) && IMAGE_VERSION.test(version) ? { image: { repository, version } } : {};
}

/** Runner #25: BACKUP_DIR, an absolute folder of the host. */
function backupDirOf(given: string | undefined): string {
    const dir = (given || '/opt/llmnative-runner/backups').replace(/\/+$/, '');
    if (!/^\/[A-Za-z0-9._@+-]+(\/[A-Za-z0-9._@+-]+)*$/.test(dir) || dir.split('/').includes('..')) throw new ConfigError('BACKUP_DIR must be an absolute folder of the host');
    return dir;
}

export function readConfig(env: Vars = process.env): RunnerConfig {
    const version = env.RUNNER_VERSION || 'dev';
    return {
        port: positive(env, 'PORT', 8080),
        dataDir: (env.DATA_DIR || '/data').replace(/\/+$/, ''),
        updateVariable: /^[A-Z][A-Z0-9_]{0,63}$/.test(env.RUNNER_UPDATE_VARIABLE ?? '') ? env.RUNNER_UPDATE_VARIABLE! : 'RUNNER_VERSION',
        agentImage: env.AGENT_IMAGE || `ghcr.io/sherpadvisorylab/llmnative-runner-agent:${version === 'dev' ? 'latest' : version}`,
        version,
        ...imageOf(env),
        ...(env.PUBLIC_URL ? { publicUrl: env.PUBLIC_URL.replace(/\/+$/, '') } : {}),
        maxChatsPerTenant: positive(env, 'MAX_CHATS_PER_TENANT', 6),
        modules: (env.RUNNER_MODULES ?? '').split(/[\s,]+/).filter(Boolean),
        maxChats: positive(env, 'MAX_CHATS', 6),
        maxCompletionsPerTenant: positive(env, 'MAX_COMPLETIONS_PER_TENANT', 2),
        ...(env.AGENT_MEMORY ? { agentMemory: env.AGENT_MEMORY } : {}),
        ...(Number(env.AGENT_CPUS) > 0 ? { agentCpus: Number(env.AGENT_CPUS) } : {}),
        ...(env.AGENT_NETWORK ? { network: env.AGENT_NETWORK } : {}),
        ...(env.CONSOLE_DIR !== '' ? { consoleDir: env.CONSOLE_DIR || '/app/console' } : {}),
        toolImages: { node24: env.TOOL_IMAGE_NODE || 'node:24-slim', python3: env.TOOL_IMAGE_PYTHON || 'python:3.13-slim' },
        maxToolsPerTenant: positive(env, 'MAX_TOOLS_PER_TENANT', 2),
        toolMemory: env.TOOL_MEMORY || '512m',
        toolCpus: Number(env.TOOL_CPUS) > 0 ? Number(env.TOOL_CPUS) : 1,
        maxQueuedPerTenant: positive(env, 'MAX_QUEUED_PER_TENANT', 50),
        runRetentionDays: positive(env, 'RUN_RETENTION_DAYS', 30),
        workspaceTtlHours: positive(env, 'WORKSPACE_TTL_HOURS', 72),
        webhooksPerMinute: positive(env, 'WEBHOOKS_PER_MINUTE', 60),
        ...(env.MAX_RUNS ? { maxRuns: positive(env, 'MAX_RUNS', 1) } : {}),
        backupDir: backupDirOf(env.BACKUP_DIR),
        backupKeep: positive(env, 'BACKUP_KEEP', 5),
        serviceImage: env.SERVICE_IMAGE || env.TOOL_IMAGE_NODE || 'node:24-slim',
    };
}
