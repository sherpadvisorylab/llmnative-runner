// A runner on Coolify (2.6, runner #3, step 5): the resource is a Coolify "service" from install/coolify.yaml, whose
// images follow the variable RUNNER_VERSION. Coolify recreates the containers itself and regenerates their
// environment from its panel, so a runner there is not updated from inside (2.5): the variable is set through the API
// of Coolify and the resource deployed again — what a person does in its panel. The token is the backend's only.

export type CoolifyLink = { url: string; token: string; serviceUuid: string };
export type CoolifyErrorCode = 'unreachable' | 'rejected' | 'not-found' | 'failed';

export class CoolifyError extends Error {
    readonly code: CoolifyErrorCode;

    constructor(code: CoolifyErrorCode, message?: string) {
        super(message ?? code);
        this.code = code;
    }
}

/** The variable of the version in install/coolify.yaml. */
export const COOLIFY_VERSION_VARIABLE = 'RUNNER_VERSION';

/** install/coolify.yaml at a version: what a person pastes in Coolify (a "Docker Compose" resource). */
export function coolifyCompose(version: string): string {
    return [
        '# The LLMNative Runner on Coolify: give the service `runner` its domain in Coolify (port 8080); Coolify does TLS.',
        '# Then, in the terminal of the service: node src/cli.ts pair',
        '# RUNNER_VERSION (2.6): the version of both images; Agentico sets it through the API of Coolify to update the runner.',
        'services:',
        '  runner:',
        `    image: ghcr.io/sherpadvisorylab/llmnative-runner:\${RUNNER_VERSION:-${version}}`,
        '    restart: unless-stopped',
        '    environment:',
        `      AGENT_IMAGE: ghcr.io/sherpadvisorylab/llmnative-runner-agent:\${RUNNER_VERSION:-${version}}`,
        '      PUBLIC_URL: ${SERVICE_FQDN_RUNNER_8080}',
        '      MAX_CHATS: ${MAX_CHATS:-6}',
        '      MAX_RUNS: ${MAX_RUNS:-}',
        '    volumes:',
        '      - /var/run/docker.sock:/var/run/docker.sock',
        '      - runner-data:/data',
        '',
        'volumes:',
        '  runner-data:',
        '',
    ].join('\n');
}

const baseOf = (url: string) => url.trim().replace(/\/+$/, '').replace(/\/api\/v1$/, '');

/** The few calls of the API of Coolify a runner needs. */
export function coolifyClient(link: Pick<CoolifyLink, 'url' | 'token'>, fetchImpl: typeof fetch = fetch) {
    const base = baseOf(link.url);
    const call = async (path: string, init: RequestInit = {}) => {
        let response: Response;
        try {
            response = await fetchImpl(`${base}/api/v1${path}`, {
                ...init,
                headers: { authorization: `Bearer ${link.token}`, accept: 'application/json', ...(init.body ? { 'content-type': 'application/json' } : {}) },
            });
        } catch {
            throw new CoolifyError('unreachable');
        }
        if (response.status === 401 || response.status === 403) throw new CoolifyError('rejected');
        if (response.status === 404) throw new CoolifyError('not-found');
        if (!response.ok) throw new CoolifyError('failed', `COOLIFY_${response.status}`);
        return response;
    };
    return {
        /** The version of Coolify: the address and the token work. */
        async version(): Promise<string> {
            return (await (await call('/version')).text()).trim().replace(/^"|"$/g, '');
        },
        /** The name of a resource: it exists, and the token reaches it. */
        async service(uuid: string): Promise<{ uuid: string; name?: string }> {
            const read = await (await call(`/services/${encodeURIComponent(uuid)}`)).json().catch(() => ({})) as { uuid?: string; name?: string };
            return { uuid: read.uuid ?? uuid, ...(read.name ? { name: read.name } : {}) };
        },
        /** Sets a variable of a resource (made when missing). */
        async setVariable(uuid: string, key: string, value: string): Promise<void> {
            const path = `/services/${encodeURIComponent(uuid)}/envs`;
            const listed = await (await call(path)).json().catch(() => []) as Array<{ key?: string }>;
            const exists = Array.isArray(listed) && listed.some((item) => item.key === key);
            await call(path, { method: exists ? 'PATCH' : 'POST', body: JSON.stringify({ key, value }) });
        },
        /** Deploys a resource again, from its compose and variables (the "Redeploy" of the panel). */
        async deploy(uuid: string): Promise<string | undefined> {
            const read = await (await call(`/deploy?uuid=${encodeURIComponent(uuid)}`, { method: 'POST' })).json().catch(() => ({})) as { deployments?: Array<{ deployment_uuid?: string }> };
            return read.deployments?.find((item) => item.deployment_uuid)?.deployment_uuid;
        },
    };
}

/** Checks a link to Coolify: the version of Coolify and the name of the resource of the runner. */
export async function checkCoolify(link: CoolifyLink, fetchImpl?: typeof fetch): Promise<{ coolify: string; service: { uuid: string; name?: string } }> {
    const client = coolifyClient(link, fetchImpl);
    return { coolify: await client.version(), service: await client.service(link.serviceUuid) };
}

/** Moves a runner on Coolify to `version`: the variable set, the resource deployed again. */
export async function updateOnCoolify(link: CoolifyLink, version: string, fetchImpl?: typeof fetch): Promise<{ deployment?: string }> {
    if (!/^\d+\.\d+\.\d+$/.test(version)) throw new CoolifyError('failed', 'INVALID_VERSION');
    const client = coolifyClient(link, fetchImpl);
    await client.setVariable(link.serviceUuid, COOLIFY_VERSION_VARIABLE, version);
    const deployment = await client.deploy(link.serviceUuid);
    return deployment ? { deployment } : {};
}
