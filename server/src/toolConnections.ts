// Runner #36: what a tool gets of its tenant besides its configuration, when its manifest asks for it:
//   - RUNNER_TOOL_CONNECTIONS: `github` a token of the installation of the GitHub App of the tenant, asked of GitHub for
//     this call, limited to the repository of the project and the permissions of the tool (never the private key of
//     the App); `memory` the address and key of the memory of the tenant, as the hooks get them; #39: `google` the JSON
//     key of the service account the tenant gave (read only, as its app says);
//   - RUNNER_PROJECT: the configuration of the project of its chat or run, as its app pushed it (projects.ts).
// A tool without the project or the connection it needs is refused (`needs-config`). Nothing of it goes in a log.
import type { TenantConnections } from './connections.ts';
import type { LaunchContext } from './launch.ts';
import { PackageError, type ToolManifest } from './packages.ts';
import type { TenantProjects } from './projects.ts';
import { appJwt } from './types/githubIssues/github.ts';

const API = 'https://api.github.com';

export type ToolConnectionsDeps = {
    connections: TenantConnections;
    projects: TenantProjects;
    fetch?: typeof fetch;
    now?: () => number;
};

/** The variables of a tool for its tenant and the project of its context: none when its manifest asks for nothing. */
export type ToolEnv = (tenant: string, manifest: ToolManifest, context?: LaunchContext) => Promise<Record<string, string>>;

export function toolConnections(deps: ToolConnectionsDeps): ToolEnv {
    const fetchGitHub = deps.fetch ?? globalThis.fetch;
    const now = deps.now ?? (() => Date.now());

    /** A token of the installation for one repository and the permissions given; valid an hour, never kept. */
    async function githubToken(tenant: string, repository: string, permissions: Record<string, 'read' | 'write'>): Promise<string> {
        const app = deps.connections.values(tenant, 'github');
        if (!app.appId || !app.privateKey) throw new PackageError('needs-config', 409, ['the connection github of the tenant']);
        const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
            const response = await fetchGitHub(`${API}${path}`, {
                method,
                headers: {
                    accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'llmnative-runner',
                    authorization: `Bearer ${appJwt({ appId: app.appId!, privateKey: app.privateKey! }, now())}`,
                    ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
                },
                ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
            });
            if (!response.ok) throw new PackageError('github', 502, [`GitHub answered ${response.status}`]);
            return await response.json() as T;
        };
        let installation = app.installationId;
        if (!installation) {
            const installations = await call<Array<{ id: number }>>('GET', '/app/installations');
            if (installations.length !== 1) throw new PackageError('needs-config', 409, ['the installation of the GitHub App (installationId)']);
            installation = String(installations[0]!.id);
        }
        const minted = await call<{ token?: string }>('POST', `/app/installations/${installation}/access_tokens`, { repositories: [repository.split('/')[1]], permissions });
        if (!minted.token) throw new PackageError('github', 502, ['GitHub gave no token']);
        return minted.token;
    }

    return async (tenant, manifest, context) => {
        const wantsGitHub = !!manifest.connections?.includes('github');
        if (!manifest.connections?.length && !manifest.project) return {};
        const project = typeof context?.project === 'string' ? context.project : undefined;
        const config = project ? deps.projects.get(tenant, project) : undefined;
        if ((wantsGitHub || manifest.project) && !config) throw new PackageError('needs-config', 409, [project ? `the configuration of the project ${project}` : 'a project']);
        const env: Record<string, string> = {};
        const connections: Record<string, Record<string, string>> = {};
        if (wantsGitHub) {
            if (!config?.repository) throw new PackageError('needs-config', 409, [`the repository of the project ${project}`]);
            connections.github = { token: await githubToken(tenant, config.repository, manifest.github ?? {}), repository: config.repository };
        }
        if (manifest.connections?.includes('memory')) {
            const memory = deps.connections.values(tenant, 'memory');
            if (!memory.url || !memory.key) throw new PackageError('needs-config', 409, ['the connection memory of the tenant']);
            connections.memory = { url: memory.url, key: memory.key };
        }
        if (manifest.connections?.includes('google')) {
            const google = deps.connections.values(tenant, 'google');
            if (!google.serviceAccount) throw new PackageError('needs-config', 409, ['the connection google of the tenant']);
            connections.google = { serviceAccount: google.serviceAccount };
        }
        if (Object.keys(connections).length) env.RUNNER_TOOL_CONNECTIONS = JSON.stringify(connections);
        if (manifest.project && config) env.RUNNER_PROJECT = JSON.stringify({ name: project, ...config });
        return env;
    };
}
