// Runner #36: the configuration of the projects of a tenant, pushed by its app: what the tools of a chat or a run of
// a project work with (its repository, its branches, its deploy…), so that they work without the app. Free JSON the
// runner passes to the tools that ask for it (RUNNER_PROJECT), but for `repository`, which it reads: the one
// repository a GitHub token of a tool of that project reaches. It names secrets, never their values.
//
//   DATA_DIR/tenants/<t>/config/projects/<project, base64url>.json   (0600)
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { writeJson } from './accounts.ts';
import { PackageError } from './packages.ts';

/** A project as an app names it (a site, a repository): the label of its chats and runs. */
export const PROJECT_LABEL = /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,127}$/;
/** A repository of GitHub, `owner/name`. */
export const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
export const PROJECT_CONFIG_MAX_BYTES = 64 * 1024;
/** The names of a field that would hold a secret: refused, at any depth. */
const SECRET_FIELD = /secret|token|password|private_?key|api_?key|credential/i;

export type ProjectConfig = { repository?: string } & Record<string, unknown>;

/** The fields of a configuration that would hold a secret, by their path. */
function secretFields(value: unknown, path = ''): string[] {
    if (Array.isArray(value)) return value.flatMap((item, index) => secretFields(item, `${path}/${index}`));
    if (!value || typeof value !== 'object') return [];
    return Object.entries(value as Record<string, unknown>).flatMap(([name, item]) => [
        ...(SECRET_FIELD.test(name) ? [`${path}/${name}`] : []),
        ...secretFields(item, `${path}/${name}`),
    ]);
}

export class TenantProjects {
    private readonly dataDir: string;

    constructor(dataDir: string) {
        this.dataDir = dataDir;
    }

    private file(tenant: string, project: string) {
        return join(this.dataDir, 'tenants', tenant, 'config', 'projects', `${Buffer.from(project, 'utf8').toString('base64url')}.json`);
    }

    /** Its configuration; undefined when the app gave none (or the name is not one of a project). */
    get(tenant: string, project: string): ProjectConfig | undefined {
        if (!PROJECT_LABEL.test(project)) return undefined;
        try {
            const file = this.file(tenant, project);
            return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as ProjectConfig : undefined;
        } catch {
            return undefined;
        }
    }

    /** Its configuration replaced by the one given, checked: an object, `repository` one of GitHub, no secret. */
    set(tenant: string, project: string, given: unknown): ProjectConfig {
        if (!PROJECT_LABEL.test(project)) throw new PackageError('invalid project', 400);
        if (!given || typeof given !== 'object' || Array.isArray(given)) throw new PackageError('invalid', 400);
        const config = given as ProjectConfig;
        const problems: string[] = [];
        if (config.repository !== undefined && (typeof config.repository !== 'string' || !REPOSITORY.test(config.repository))) problems.push('repository must be owner/name');
        const secrets = secretFields(config);
        if (secrets.length) problems.push(`no secrets in the configuration of a project: ${secrets.join(', ')}`);
        if (Buffer.byteLength(JSON.stringify(config), 'utf8') > PROJECT_CONFIG_MAX_BYTES) problems.push(`at most ${PROJECT_CONFIG_MAX_BYTES / 1024} KB`);
        if (problems.length) throw new PackageError('invalid', 400, problems);
        const file = this.file(tenant, project);
        mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
        writeJson(file, config);
        return config;
    }

    /** Takes it away; false when there was none. */
    remove(tenant: string, project: string): boolean {
        if (!PROJECT_LABEL.test(project)) return false;
        const file = this.file(tenant, project);
        if (!existsSync(file)) return false;
        rmSync(file, { force: true });
        return true;
    }
}
