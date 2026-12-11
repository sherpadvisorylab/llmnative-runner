// The packages of the runner (2.7, runner #4, phase R1 of the runner by packages): what it can do, received from the
// apps that own it. The runner is born empty; an app registers its sub agents and tools here, one version each, and
// every tenant switches on those it wants. Agents and tools know nothing of an app's data: they get it in their input
// and give back an output the app applies.
//
//   DATA_DIR/packages/index.json                      kind, name, owner, version, digest of each package
//   DATA_DIR/packages/<agents|tools>/<owner>/<name>/  its files: agentico.json (the manifest) and the rest
//   DATA_DIR/tenants/<t>/packages.json                the packages active for the tenant (a copy of what Agentico keeps)
//   DATA_DIR/tenants/<t>/config/<owner>/<name>.json   the configuration of a tool for the tenant (0600)
//
// A package is replaced at once: written in a folder of the same volume, checked, then renamed over the old one. A run
// reads what it needs of its package when it starts, so a package replaced while it runs does not change it.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { writeJson } from './accounts.ts';
import { isObjectSchema, type Schema } from './schema.ts';
import { readTar, TarError, type TarFile } from './tar.ts';

export const PACKAGE_KINDS = ['agent', 'tool'] as const;
export type PackageKind = (typeof PACKAGE_KINDS)[number];
/** The name of a package, unique for its owner. */
export const PACKAGE_NAME = /^[a-z][a-z0-9_-]{0,62}$/;
/** The full name: `<owner>/<name>` (the owner is the app of the platform key that registered it). */
export const FULL_NAME = /^([a-z0-9][a-z0-9-]{0,62})\/([a-z][a-z0-9_-]{0,62})$/;
export const PACKAGE_MAX_BYTES = 20 * 1024 * 1024;
export const PACKAGE_MAX_UNPACKED = 100 * 1024 * 1024;
export const PACKAGE_MAX_FILES = 2000;
export const TOOL_RUNTIMES = ['node24', 'python3'] as const;
export type ToolRuntime = (typeof TOOL_RUNTIMES)[number];
export const MANIFEST = 'agentico.json';

export type ConfigField = { name: string; label?: string; secret: boolean; required: boolean };

export type ToolManifest = {
    kind: 'tool';
    name: string;
    version: string;
    description: string;
    runtime: ToolRuntime;
    command: string[];
    inputSchema: Schema;
    outputSchema: Schema;
    effect: 'read' | 'write';
    network: string[];
    config: ConfigField[];
    timeoutSeconds: number;
};

export type AgentCommand = { name: string; summary: string; instruction: string; inputSchema: Schema; outputSchema: Schema };

export type AgentManifest = {
    kind: 'agent';
    name: string;
    version: string;
    label: string;
    description: string;
    /** 2.8: `harness` works in a harness of the runner with its tools; `model` is one answer of the model. */
    execution: 'model' | 'harness';
    defaults: { provider?: string; model?: string; effort?: string; threshold?: number };
    commands: AgentCommand[];
    tools: string[];
};

export type Manifest = ToolManifest | AgentManifest;

export type PackageRecord = {
    kind: PackageKind;
    /** `<owner>/<name>`. */
    name: string;
    owner: string;
    version: string;
    digest: string;
    size: number;
    registeredAt: string;
};

/** As the index keeps it: the manifest checked and completed (defaults filled in), as runs read it. */
export type StoredPackage = PackageRecord & { manifest: Manifest };

export type PackageView = StoredPackage & { status: 'ready' | 'broken'; problem?: string };

export class PackageError extends Error {
    readonly status: number;
    readonly problems?: string[];

    constructor(message: string, status: number, problems?: string[]) {
        super(message);
        this.status = status;
        this.problems = problems;
    }
}

const SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const CONFIG_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const COMMAND_NAME = /^[a-z][a-z0-9_-]{0,62}$/;
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

const str = (value: unknown, min: number, max: number) => typeof value === 'string' && value.trim().length >= min && value.length <= max;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** The canonical digest of the files of a package: the same whatever archive carried them. */
export function digestOf(files: TarFile[]): string {
    const lines = files
        .map((file) => `${file.path}\0${createHash('sha256').update(file.data).digest('hex')}\n`)
        .sort();
    return `sha256:${createHash('sha256').update(lines.join('')).digest('hex')}`;
}

/** The manifest of a package, checked against its files: the manifest, or what is wrong with it. */
export function manifestOf(kind: PackageKind, name: string, files: TarFile[]): { manifest: Manifest } | { problems: string[] } {
    const problems: string[] = [];
    const file = files.find((item) => item.path === MANIFEST);
    if (!file) return { problems: [`${MANIFEST} is missing`] };
    let given: Record<string, unknown>;
    try {
        const parsed = JSON.parse(file.data.toString('utf8')) as unknown;
        if (!object(parsed)) return { problems: [`${MANIFEST} is not an object`] };
        given = parsed;
    } catch {
        return { problems: [`${MANIFEST} is not JSON`] };
    }
    if (given.kind === 'workflow') return { problems: ['workflow packages come with phase R3'] };
    if (given.kind !== kind) problems.push(`kind must be "${kind}"`);
    if (given.name !== name) problems.push(`name must be "${name}", as in the address`);
    if (typeof given.version !== 'string' || !SEMVER.test(given.version)) problems.push('version must be a version (1.2.3)');
    if (!str(given.description, 1, 1000)) problems.push('description is required (1000 characters at most)');
    const schema = (value: unknown, where: string) => {
        if (!isObjectSchema(value)) problems.push(`${where} must be a JSON Schema of an object`);
    };
    if (kind === 'tool') {
        if (!(TOOL_RUNTIMES as readonly unknown[]).includes(given.runtime)) problems.push(`runtime must be one of ${TOOL_RUNTIMES.join(', ')}`);
        if (!Array.isArray(given.command) || !given.command.length || given.command.length > 20 || !given.command.every((part) => str(part, 1, 500))) problems.push('command must be a list of 1 to 20 words');
        schema(given.inputSchema, 'inputSchema');
        schema(given.outputSchema, 'outputSchema');
        if (given.effect !== 'read' && given.effect !== 'write') problems.push('effect must be "read" or "write"');
        if (given.network !== undefined && (!Array.isArray(given.network) || given.network.length > 50 || !given.network.every((item) => str(item, 1, 253)))) problems.push('network must be a list of hosts');
        const config: ConfigField[] = [];
        if (given.config !== undefined) {
            if (!Array.isArray(given.config) || given.config.length > 30) problems.push('config must be a list of 30 fields at most');
            else for (const field of given.config) {
                if (!object(field) || typeof field.name !== 'string' || !CONFIG_NAME.test(field.name)) problems.push('a field of config needs a name (letters, digits, _)');
                else if (config.some((item) => item.name === field.name)) problems.push(`config has ${field.name} twice`);
                else config.push({ name: field.name, ...(str(field.label, 1, 120) ? { label: String(field.label) } : {}), secret: field.secret === true, required: field.required !== false });
            }
        }
        const timeout = given.timeoutSeconds ?? 60;
        if (!Number.isInteger(timeout) || (timeout as number) < 1 || (timeout as number) > 300) problems.push('timeoutSeconds must be from 1 to 300');
        if (problems.length) return { problems };
        return {
            manifest: {
                kind: 'tool', name, version: String(given.version), description: String(given.description),
                runtime: given.runtime as ToolRuntime, command: (given.command as string[]).map(String),
                inputSchema: given.inputSchema as Schema, outputSchema: given.outputSchema as Schema,
                effect: given.effect as 'read' | 'write', network: ((given.network as string[] | undefined) ?? []).map(String),
                config, timeoutSeconds: timeout as number,
            },
        };
    }
    if (!str(given.label, 1, 120)) problems.push('label is required (120 characters at most)');
    if (given.execution !== 'model' && given.execution !== 'harness') problems.push('execution must be "model" or "harness"');
    const defaults = given.defaults ?? {};
    if (!object(defaults)) problems.push('defaults must be an object');
    else {
        if (defaults.provider !== undefined && !str(defaults.provider, 1, 40)) problems.push('defaults.provider must be a provider');
        if (defaults.model !== undefined && !str(defaults.model, 1, 120)) problems.push('defaults.model must be a model');
        if (defaults.effort !== undefined && !EFFORTS.includes(String(defaults.effort))) problems.push(`defaults.effort must be one of ${EFFORTS.join(', ')}`);
        if (defaults.threshold !== undefined && (typeof defaults.threshold !== 'number' || defaults.threshold < 0 || defaults.threshold > 1)) problems.push('defaults.threshold must be from 0 to 1');
    }
    const commands: AgentCommand[] = [];
    if (!Array.isArray(given.commands) || !given.commands.length || given.commands.length > 20) problems.push('commands must be a list of 1 to 20 commands');
    else for (const [index, command] of given.commands.entries()) {
        const where = `commands/${index}`;
        if (!object(command)) {
            problems.push(`${where} must be an object`);
            continue;
        }
        if (typeof command.name !== 'string' || !COMMAND_NAME.test(command.name)) problems.push(`${where}.name must be a name (a-z, 0-9, _ -)`);
        else if (commands.some((item) => item.name === command.name)) problems.push(`${where}.name is there twice`);
        if (!str(command.summary, 1, 300)) problems.push(`${where}.summary is required`);
        if (typeof command.instruction !== 'string' || !files.some((item) => item.path === String(command.instruction).replace(/^\.\/+/, ''))) problems.push(`${where}.instruction must name a file of the package`);
        schema(command.inputSchema, `${where}.inputSchema`);
        schema(command.outputSchema, `${where}.outputSchema`);
        commands.push({ name: String(command.name), summary: String(command.summary), instruction: String(command.instruction).replace(/^\.\/+/, ''), inputSchema: command.inputSchema as Schema, outputSchema: command.outputSchema as Schema });
    }
    const tools = given.tools ?? [];
    if (!Array.isArray(tools) || !tools.every((tool) => typeof tool === 'string' && (PACKAGE_NAME.test(tool) || FULL_NAME.test(tool)))) problems.push('tools must be a list of names of tools');
    else if (tools.length && given.execution === 'model') problems.push('an agent "model" uses no tools: execution "harness" for an agent with tools');
    else if (tools.length > 20) problems.push('tools: 20 at most');
    if (problems.length) return { problems };
    const preset = defaults as Record<string, unknown>;
    return {
        manifest: {
            kind: 'agent', name, version: String(given.version), label: String(given.label), description: String(given.description), execution: given.execution as 'model' | 'harness',
            defaults: {
                ...(typeof preset.provider === 'string' ? { provider: preset.provider } : {}),
                ...(typeof preset.model === 'string' ? { model: preset.model } : {}),
                ...(typeof preset.effort === 'string' ? { effort: preset.effort } : {}),
                ...(typeof preset.threshold === 'number' ? { threshold: preset.threshold } : {}),
            },
            commands,
            tools: (tools as string[]).map(String),
        },
    };
}

/** A package as a run takes it: its manifest and its files, read once when the run starts. */
export type PackageSnapshot = { record: StoredPackage; manifest: Manifest; files: TarFile[] };

const folderOf = (kind: PackageKind) => (kind === 'agent' ? 'agents' : 'tools');

function readFolder(root: string, base = ''): TarFile[] {
    const files: TarFile[] = [];
    for (const entry of readdirSync(join(root, base), { withFileTypes: true })) {
        const path = base ? `${base}/${entry.name}` : entry.name;
        if (entry.isDirectory()) files.push(...readFolder(root, path));
        else if (entry.isFile()) files.push({ path, data: readFileSync(join(root, path)) });
    }
    return files;
}

/** The packages of the runner, every owner. */
export class PackageStore {
    private readonly root: string;
    private readonly now: () => number;
    private records: StoredPackage[];

    constructor(dataDir: string, now: () => number = () => Date.now()) {
        this.root = join(dataDir, 'packages');
        this.now = now;
        mkdirSync(this.root, { recursive: true, mode: 0o700 });
        // What a stop in the middle of a registration left: never visible, thrown away.
        for (const leftover of ['.tmp', '.old']) rmSync(join(this.root, leftover), { recursive: true, force: true });
        try {
            const index = join(this.root, 'index.json');
            this.records = existsSync(index) ? (JSON.parse(readFileSync(index, 'utf8')) as { packages: StoredPackage[] }).packages ?? [] : [];
        } catch {
            this.records = [];
        }
    }

    private dir(kind: PackageKind, fullName: string) {
        const [owner, name] = fullName.split('/');
        return join(this.root, folderOf(kind), owner, name);
    }

    private save() {
        writeJson(join(this.root, 'index.json'), { packages: this.records });
    }

    record(kind: PackageKind, fullName: string): StoredPackage | undefined {
        return this.records.find((item) => item.kind === kind && item.name === fullName);
    }

    /** Registers or replaces a package of `owner`: created, replaced, or the same as before (nothing written). */
    register(owner: string, kind: PackageKind, name: string, archive: Buffer, declared?: string): { result: 'created' | 'replaced' | 'unchanged'; record: StoredPackage } {
        if (!PACKAGE_NAME.test(name)) throw new PackageError('invalid name', 400);
        const fullName = `${owner}/${name}`;
        if (!FULL_NAME.test(fullName)) throw new PackageError('invalid owner', 400);
        if (archive.length > PACKAGE_MAX_BYTES) throw new PackageError('too large', 413);
        let files: TarFile[];
        try {
            files = readTar(gunzipSync(archive, { maxOutputLength: PACKAGE_MAX_UNPACKED }), PACKAGE_MAX_FILES);
        } catch (error) {
            if (error instanceof TarError) throw new PackageError('invalid archive', 422, [error.message]);
            throw new PackageError('invalid archive', 422, ['not a tar in gzip, or larger than 100 MB unpacked']);
        }
        const digest = digestOf(files);
        if (declared && declared.replace(/^sha256:/, '') !== digest.replace(/^sha256:/, '')) throw new PackageError('digest mismatch', 422, [`the digest of the files is ${digest}`]);
        const checked = manifestOf(kind, name, files);
        if ('problems' in checked) throw new PackageError('invalid manifest', 422, checked.problems);
        const existing = this.record(kind, fullName);
        if (existing && existing.digest === digest) return { result: 'unchanged', record: existing };
        // Written aside, then put in place with one rename: a half package is never seen.
        const temporary = join(this.root, '.tmp', randomBytes(8).toString('hex'));
        for (const file of files) {
            const target = join(temporary, ...file.path.split('/'));
            mkdirSync(dirname(target), { recursive: true });
            writeFileSync(target, file.data);
        }
        const target = this.dir(kind, fullName);
        mkdirSync(dirname(target), { recursive: true });
        if (existsSync(target)) {
            const old = join(this.root, '.old', randomBytes(8).toString('hex'));
            mkdirSync(dirname(old), { recursive: true });
            renameSync(target, old);
            renameSync(temporary, target);
            rmSync(old, { recursive: true, force: true });
        } else renameSync(temporary, target);
        const record: StoredPackage = {
            kind, name: fullName, owner, version: checked.manifest.version, digest,
            size: files.reduce((sum, file) => sum + file.data.length, 0), registeredAt: new Date(this.now()).toISOString(),
            manifest: checked.manifest,
        };
        this.records = [...this.records.filter((item) => item !== existing), record];
        this.save();
        return { result: existing ? 'replaced' : 'created', record };
    }

    /** Takes a package of `owner` away; false when there is none. */
    remove(owner: string, kind: PackageKind, name: string): boolean {
        const fullName = `${owner}/${name}`;
        const existing = this.record(kind, fullName);
        if (!existing) return false;
        rmSync(this.dir(kind, fullName), { recursive: true, force: true });
        this.records = this.records.filter((item) => item !== existing);
        this.save();
        return true;
    }

    /** Takes every package of `owner` away (an app that disconnects the runner); the ones removed. */
    removeAll(owner: string): StoredPackage[] {
        const removed = this.records.filter((item) => item.owner === owner);
        for (const record of removed) rmSync(this.dir(record.kind, record.name), { recursive: true, force: true });
        this.records = this.records.filter((item) => item.owner !== owner);
        if (removed.length) this.save();
        return removed;
    }

    /** The tool an agent names: `<name>` of its own owner, or `<owner>/<name>`. */
    static toolName(agentOwner: string, tool: string): string {
        return tool.includes('/') ? tool : `${agentOwner}/${tool}`;
    }

    /** The catalog: every package of every owner, with its manifest and whether it can run. */
    list(): PackageView[] {
        return this.records.map((record) => {
            const { manifest } = record;
            if (!existsSync(join(this.dir(record.kind, record.name), MANIFEST))) return { ...record, status: 'broken' as const, problem: 'files missing' };
            const missing = manifest.kind === 'agent' ? manifest.tools.map((tool) => PackageStore.toolName(record.owner, tool)).filter((tool) => !this.record('tool', tool)) : [];
            return { ...record, ...(missing.length ? { status: 'broken' as const, problem: `tools missing: ${missing.join(', ')}` } : { status: 'ready' as const }) };
        });
    }

    view(kind: PackageKind, fullName: string): PackageView | undefined {
        return this.list().find((item) => item.kind === kind && item.name === fullName);
    }

    /** A package as a run takes it, read now: replacing it later does not change this run. */
    snapshot(kind: PackageKind, fullName: string): PackageSnapshot | undefined {
        const record = this.record(kind, fullName);
        if (!record) return undefined;
        try {
            return { record, manifest: record.manifest, files: readFolder(this.dir(kind, fullName)) };
        } catch {
            return undefined;
        }
    }
}

export type ActivePackages = { agents: string[]; tools: string[] };

/** What a tenant has switched on, and the configuration of its tools. */
export class TenantPackages {
    private readonly dataDir: string;

    constructor(dataDir: string) {
        this.dataDir = dataDir;
    }

    private file(tenant: string) {
        return join(this.dataDir, 'tenants', tenant, 'packages.json');
    }

    private configFile(tenant: string, fullName: string) {
        const [owner, name] = fullName.split('/');
        return join(this.dataDir, 'tenants', tenant, 'config', owner, `${name}.json`);
    }

    active(tenant: string): ActivePackages {
        try {
            const file = this.file(tenant);
            const read = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as Partial<ActivePackages> : {};
            return { agents: read.agents ?? [], tools: read.tools ?? [] };
        } catch {
            return { agents: [], tools: [] };
        }
    }

    /** Replaces the list (Agentico keeps the true one, per organization); names only checked by their form. */
    setActive(tenant: string, given: unknown): ActivePackages {
        const value = object(given) ? given : {};
        const list = (items: unknown) => {
            if (items === undefined) return [];
            if (!Array.isArray(items) || items.length > 2000 || !items.every((item) => typeof item === 'string' && FULL_NAME.test(item))) throw new PackageError('invalid', 400);
            return [...new Set(items as string[])].sort();
        };
        const active = { agents: list(value.agents), tools: list(value.tools) };
        mkdirSync(dirname(this.file(tenant)), { recursive: true });
        writeJson(this.file(tenant), active);
        return active;
    }

    isActive(tenant: string, kind: PackageKind, fullName: string): boolean {
        const active = this.active(tenant);
        return (kind === 'agent' ? active.agents : active.tools).includes(fullName);
    }

    /** The values of a tool for the tenant: for its run only, never in an answer. */
    config(tenant: string, fullName: string): Record<string, string> {
        try {
            const file = this.configFile(tenant, fullName);
            return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as Record<string, string> : {};
        } catch {
            return {};
        }
    }

    /** Sets the values given (a string), takes away those given as null; the others stay. */
    setConfig(tenant: string, fullName: string, fields: ConfigField[], given: unknown): Record<string, string> {
        if (!object(given)) throw new PackageError('invalid', 400);
        const values = { ...this.config(tenant, fullName) };
        for (const [name, value] of Object.entries(given)) {
            if (!fields.some((field) => field.name === name)) throw new PackageError(`unknown field: ${name}`, 400);
            if (value === null) delete values[name];
            else if (typeof value === 'string' && value.length <= 10_000) values[name] = value;
            else throw new PackageError('invalid', 400);
        }
        const file = this.configFile(tenant, fullName);
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        writeJson(file, values);
        return values;
    }

    /** What is given and what is still missing of the configuration of a tool: names only. */
    configView(tenant: string, fullName: string, fields: ConfigField[]) {
        const values = this.config(tenant, fullName);
        return {
            fields: fields.map((field) => ({ ...field, given: field.name in values })),
            missing: fields.filter((field) => field.required && !(field.name in values)).map((field) => field.name),
        };
    }
}
