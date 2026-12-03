// The runner updates itself (2.5, runner #3, step 4), on the request of a platform key (an admin of an app, D3):
// a short-lived helper container (docker:cli, which has compose) gets the Docker socket, the folder of the install and
// the data of the runner, and does what an admin does by hand: the .env kept, the new version set, the images pulled,
// the service recreated; then it waits for the new version to answer on the network of the runner, and puts the
// previous one back when it does not. The outcome is written in the data of the runner, which says it once it runs.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The helper: the official image of the Docker command line, with compose. */
export const UPDATE_HELPER_IMAGE = 'docker:27-cli';
const VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
/** A run still "running" after this is taken as lost (the helper died): a new one may start. */
const STALE_MS = 15 * 60_000;

export type UpdateError = 'pull' | 'unhealthy' | 'start';
export type UpdateOutcome = { status: 'running' | 'done' | 'failed'; from: string; to: string; at: string; error?: UpdateError };

/** Where and how this runner was installed, as Docker labels say it: a compose service, its folder, its network. */
export type SelfInstall = { workingDir: string; service: string; network: string; dataVolume: string };

export type Run = (command: string, args: string[]) => Promise<{ code: number; output: string }>;

export const runCommand: Run = (command, args) => new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
    child.on('error', () => resolve({ code: 127, output }));
    child.on('close', (code) => resolve({ code: code ?? 1, output }));
});

/** The install of this container (its name: the hostname), or undefined when it is not a compose service. */
export async function selfInstall(run: Run, container: string): Promise<SelfInstall | undefined> {
    const format = '{{json .Config.Labels}}|{{json .Mounts}}|{{json .NetworkSettings.Networks}}';
    const { code, output } = await run('docker', ['inspect', '--format', format, container]);
    if (code !== 0) return undefined;
    try {
        const [labels, mounts, networks] = output.trim().split('|').map((part) => JSON.parse(part)) as [Record<string, string>, Array<{ Type?: string; Name?: string; Destination?: string }>, Record<string, unknown>];
        // A Coolify resource (2.6): Coolify makes its compose and its environment again at each deploy, so it is
        // updated through Coolify (setup/coolify.ts), never from inside.
        if (labels['coolify.managed'] === 'true') return undefined;
        const workingDir = labels['com.docker.compose.project.working_dir'];
        const service = labels['com.docker.compose.service'];
        const dataVolume = mounts.find((mount) => mount.Destination === '/data' && mount.Type === 'volume')?.Name;
        const network = Object.keys(networks ?? {})[0];
        return workingDir && service && dataVolume && network ? { workingDir, service, network, dataVolume } : undefined;
    } catch {
        return undefined;
    }
}

/**
 * What the helper runs, from its variables: FROM, TO, VAR (the variable of the version in .env), SERVICE, AGENT (the
 * repository of the agent image), PORT. Every exit writes the outcome in /data/update.json.
 */
export function updateScript(): string {
    return [
        'set -u',
        'report() { printf \'{"status":"%s","from":"%s","to":"%s","at":"%s"%s}\' "$1" "$FROM" "$TO" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$2" > "${DATA:-/data}/update.json"; }',
        'cp .env ".env.bak-$FROM"',
        'if grep -q "^$VAR=" .env; then sed -i "s/^$VAR=.*/$VAR=$TO/" .env; else echo "$VAR=$TO" >> .env; fi',
        // The agent image of the new version first (its chats would otherwise pull it on their first message).
        '[ -n "$AGENT" ] && docker pull -q "$AGENT:$TO" >/dev/null 2>&1',
        'if ! docker compose pull -q "$SERVICE"; then cp ".env.bak-$FROM" .env; report failed \',"error":"pull"\'; exit 1; fi',
        'if ! docker compose up -d "$SERVICE"; then cp ".env.bak-$FROM" .env; docker compose up -d "$SERVICE"; report failed \',"error":"start"\'; exit 1; fi',
        // The new version answers on the network of the runner, by its service name.
        'i=0; while [ $i -lt 40 ]; do sleep 3; i=$((i+1)); if wget -qO- "http://$SERVICE:$PORT/health" 2>/dev/null | grep -q "\\"version\\":\\"$TO\\""; then report done ""; exit 0; fi; done',
        'cp ".env.bak-$FROM" .env; docker compose up -d "$SERVICE"; report failed \',"error":"unhealthy"\'; exit 1',
    ].join('\n');
}

export type UpdaterDeps = {
        dataDir: string;
        /** The version running now. */
        version: string;
        /** The name of this container (its hostname). */
        container: string;
        /** The variable of the version in the .env of the install (`RUNNER_VERSION`; an image built FROM this one may differ). */
        variable: string;
        /** The repository of the agent image (`ghcr.io/…/llmnative-runner-agent`), pulled at the new version. */
        agentRepository?: string;
        port: number;
        run?: Run;
        now?: () => number;
        log: (line: string, details?: Record<string, unknown>) => void;
};

export class Updater {
    private readonly file: string;
    private readonly deps: UpdaterDeps;

    constructor(deps: UpdaterDeps) {
        this.deps = deps;
        this.file = join(deps.dataDir, 'update.json');
    }

    /** The last update asked, as the helper left it. */
    last(): UpdateOutcome | undefined {
        try {
            return existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) as UpdateOutcome : undefined;
        } catch {
            return undefined;
        }
    }

    /**
     * Starts the update to `to`. Refused: a version that is not one (`invalid`), the one running (`same`), work in
     * progress (`busy`: an answer or a chat answering), another update running (`running`), an install the runner
     * cannot update by itself (`not-compose`: e.g. a Coolify resource, updated by Coolify).
     */
    async start(to: string, busy: boolean): Promise<{ ok: true; outcome: UpdateOutcome } | { ok: false; error: 'invalid' | 'same' | 'busy' | 'running' | 'not-compose' | 'helper' }> {
        if (!VERSION.test(to)) return { ok: false, error: 'invalid' };
        if (to === this.deps.version) return { ok: false, error: 'same' };
        if (busy) return { ok: false, error: 'busy' };
        const now = (this.deps.now ?? Date.now)();
        const last = this.last();
        if (last?.status === 'running' && now - Date.parse(last.at) < STALE_MS) return { ok: false, error: 'running' };
        const run = this.deps.run ?? runCommand;
        const install = await selfInstall(run, this.deps.container);
        if (!install) return { ok: false, error: 'not-compose' };
        const outcome: UpdateOutcome = { status: 'running', from: this.deps.version, to, at: new Date(now).toISOString() };
        writeFileSync(this.file, JSON.stringify(outcome), { mode: 0o600 });
        const variables = { FROM: this.deps.version, TO: to, VAR: this.deps.variable, SERVICE: install.service, AGENT: this.deps.agentRepository ?? '', PORT: String(this.deps.port) };
        const started = await run('docker', [
            'run', '-d', '--rm', '--name', `runner-update-${now}`,
            '--network', install.network,
            '-v', '/var/run/docker.sock:/var/run/docker.sock',
            '-v', `${install.workingDir}:${install.workingDir}`,
            '-v', `${install.dataVolume}:/data`,
            '-w', install.workingDir,
            ...Object.entries(variables).flatMap(([name, value]) => ['-e', `${name}=${value}`]),
            UPDATE_HELPER_IMAGE, 'sh', '-c', updateScript(),
        ]);
        if (started.code !== 0) {
            const failed: UpdateOutcome = { ...outcome, status: 'failed', error: 'start' };
            writeFileSync(this.file, JSON.stringify(failed), { mode: 0o600 });
            this.deps.log('update not started', { to, code: started.code });
            return { ok: false, error: 'helper' };
        }
        this.deps.log('update started', { from: this.deps.version, to, service: install.service });
        return { ok: true, outcome };
    }
}
