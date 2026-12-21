import { spawn } from 'node:child_process';

// Runner #25: the services of the machine. Containers of the same installation on the Docker of the runner (a memory
// next to it), declared by their labels: their data saved in a .tgz on the host before an update, and a secret file
// they made for themselves read for the apps (the API key of a memory). Generic: nothing of one service in particular.
// Everything through Docker: the data and the backups by a throwaway container, the runner mounts none of them.

/** The label that makes a container a service of the machine, its name its value. */
export const SERVICE_LABEL = 'llmnative.service';
const DATA_LABEL = `${SERVICE_LABEL}.data`;
const SECRET_LABEL = `${SERVICE_LABEL}.secret`;
const APPS_LABEL = `${SERVICE_LABEL}.apps`;
export const SERVICE_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const PATH = /^\/[A-Za-z0-9._@+-]+(\/[A-Za-z0-9._@+-]+)*$/;
/** A secret as a file holds it: one line, printable, long enough to be one. */
const SECRET = /^[\x21-\x7e]{16,4096}$/;
const APP = /^[a-z0-9]{1,32}$/;
/** Where the throwaway container sees the data of a service, and the backups. */
const DATA_MOUNT = '/service-data';
const BACKUP_MOUNT = '/backup';

/** A command of Docker: its exit code, its standard output, and what it said on its errors (a pull, a failure). */
export type DockerRun = (args: string[]) => Promise<{ code: number; output: string; error?: string }>;

/** Docker through its CLI: stdout apart from stderr (the progress of a pull is no output). */
export function dockerRun(command = 'docker'): DockerRun {
    return (args) => new Promise((resolve) => {
        const child = spawn(command, args, { env: { PATH: process.env.PATH, DOCKER_HOST: process.env.DOCKER_HOST }, stdio: ['ignore', 'pipe', 'pipe'] });
        let output = '';
        let error = '';
        child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
        child.stderr.on('data', (chunk: Buffer) => { error = (error + chunk.toString('utf8')).slice(-4000); });
        child.on('error', () => resolve({ code: 127, output, error }));
        child.on('close', (code) => resolve({ code: code ?? 1, output, error }));
    });
}

export class ServiceError extends Error {
    readonly status: number;

    constructor(message: string, status: number) {
        super(message);
        this.status = status;
    }
}

export type ServiceBackup = { file: string; bytes: number; at: string };
export type ServiceView = {
    name: string;
    image: string;
    state: string;
    startedAt?: string;
    data: boolean;
    secret: boolean;
    problems?: string[];
    backups: ServiceBackup[];
};

/** A service as its container declares it. */
type Found = {
    name: string;
    container: string;
    image: string;
    state: string;
    startedAt?: string;
    /** The volume (or folder of the host) of its data, for `docker run -v`. */
    source?: string;
    /** Its secret, relative to the mount of its data. */
    secret?: string;
    apps?: string[];
    problems: string[];
};

export type ServicesDeps = {
    docker: DockerRun;
    /** The folder of the host for the backups (BACKUP_DIR). */
    backupDir: string;
    /** Backups kept per service (BACKUP_KEEP). */
    keep: number;
    /** The image of the throwaway container: one with sh, tar, gzip and stat. */
    image: string;
    log: (line: string, details?: Record<string, unknown>) => void;
    now?: () => number;
};

const lastLine = (output: string) => output.trim().split('\n').pop()?.slice(0, 300) ?? '';
/** What a failed command said, for the log of the runner. */
const said = (ran: { output: string; error?: string }) => lastLine(ran.error || ran.output);

/** `memory-2026-12-21-1405.tgz`: the service, the date and time of its backup (UTC). */
export const backupName = (name: string, at: Date) => `${name}-${at.toISOString().slice(0, 16).replace('T', '-').replace(':', '')}.tgz`;

/** The services of the machine. */
export class MachineServices {
    private readonly deps: ServicesDeps;
    private readonly now: () => number;
    /** The services being saved now: one backup at a time each. */
    private readonly saving = new Set<string>();

    constructor(deps: ServicesDeps) {
        this.deps = deps;
        this.now = deps.now ?? (() => Date.now());
    }

    /** The containers labelled as services, read from Docker. */
    private async found(): Promise<Found[]> {
        const listed = await this.deps.docker(['ps', '-aq', '--filter', `label=${SERVICE_LABEL}`]);
        if (listed.code !== 0) throw new ServiceError('docker', 502);
        const ids = listed.output.split('\n').map((line) => line.trim()).filter((line) => /^[0-9a-f]{12,64}$/.test(line));
        if (!ids.length) return [];
        const inspected = await this.deps.docker(['inspect', ...ids]);
        if (inspected.code !== 0) throw new ServiceError('docker', 502);
        let containers: Array<Record<string, any>>;
        try {
            containers = JSON.parse(inspected.output);
        } catch {
            throw new ServiceError('docker', 502);
        }
        const all: Found[] = [];
        for (const container of Array.isArray(containers) ? containers : []) {
            const labels: Record<string, string> = container?.Config?.Labels ?? {};
            const name = labels[SERVICE_LABEL] ?? '';
            if (!SERVICE_NAME.test(name)) continue;
            const problems: string[] = [];
            const found: Found = {
                name, container: String(container.Id ?? ''), image: String(container.Config?.Image ?? ''),
                state: String(container.State?.Status ?? 'unknown'),
                ...(container.State?.Running && container.State?.StartedAt ? { startedAt: String(container.State.StartedAt) } : {}),
                problems,
            };
            const data = labels[DATA_LABEL];
            if (data !== undefined) {
                const mount = (container.Mounts as Array<Record<string, string>> | undefined)?.find((item) => item.Destination === data);
                const source = mount?.Type === 'volume' ? mount.Name : mount?.Type === 'bind' ? mount.Source : undefined;
                if (!PATH.test(data) || data.split('/').includes('..')) problems.push(`${DATA_LABEL}: not a path`);
                else if (!source || !/^[A-Za-z0-9/][A-Za-z0-9_./-]*$/.test(source)) problems.push(`${DATA_LABEL}: no volume mounted at ${data}`);
                else found.source = source;
            }
            const secret = labels[SECRET_LABEL];
            if (secret !== undefined) {
                const inside = data !== undefined && secret.startsWith(`${data}/`) ? secret.slice(data.length) : undefined;
                if (!PATH.test(secret) || secret.split('/').some((part) => part === '..' || part === '.') || !inside) problems.push(`${SECRET_LABEL}: not a file in ${DATA_LABEL}`);
                else if (found.source) found.secret = inside.slice(1);
            }
            const apps = labels[APPS_LABEL];
            if (apps !== undefined) found.apps = apps.split(',').map((app) => app.trim()).filter((app) => APP.test(app));
            all.push(found);
        }
        // Two containers with the same name: the service is neither, never one at random.
        const counts = new Map<string, number>();
        for (const item of all) counts.set(item.name, (counts.get(item.name) ?? 0) + 1);
        for (const item of all) if (counts.get(item.name)! > 1) item.problems.push('ambiguous');
        return all;
    }

    /** Whether a key (of an app, or none) may see a service. */
    private static visible(found: Found, app: string | undefined, admin: boolean): boolean {
        return admin || !found.apps || (!!app && found.apps.includes(app));
    }

    private async one(name: string, app: string | undefined, admin: boolean): Promise<Found> {
        if (!SERVICE_NAME.test(name)) throw new ServiceError('no-service', 404);
        const matches = (await this.found()).filter((item) => item.name === name && MachineServices.visible(item, app, admin));
        if (!matches.length) throw new ServiceError('no-service', 404);
        if (matches.length > 1) throw new ServiceError('ambiguous', 409);
        return matches[0]!;
    }

    /** The backups of a service in BACKUP_DIR, newest first. */
    private async backups(name: string): Promise<ServiceBackup[]> {
        const listed = await this.deps.docker([
            'run', '--rm', '--entrypoint', 'sh', '-v', `${this.deps.backupDir}:${BACKUP_MOUNT}:ro`, this.deps.image,
            '-c', `cd ${BACKUP_MOUNT} && for f in "$1"-*.tgz; do [ -f "$f" ] && stat -c '%n %s %Y' "$f"; done; true`, 'sh', name,
        ]);
        if (listed.code !== 0) return [];
        return listed.output.split('\n').flatMap((line) => {
            const found = line.trim().match(/^(\S+\.tgz) (\d+) (\d+)$/);
            return found && found[1]!.startsWith(`${name}-`) ? [{ file: `${this.deps.backupDir}/${found[1]}`, bytes: Number(found[2]), at: new Date(Number(found[3]) * 1000).toISOString() }] : [];
        }).sort((a, b) => b.file.localeCompare(a.file));
    }

    /** The services a key sees, with their backups. */
    async list(app: string | undefined, admin = false): Promise<ServiceView[]> {
        const visible = (await this.found()).filter((item) => MachineServices.visible(item, app, admin));
        return Promise.all(visible.map(async (item) => ({
            name: item.name, image: item.image, state: item.state, ...(item.startedAt ? { startedAt: item.startedAt } : {}),
            data: !!item.source, secret: !!item.secret, ...(item.problems.length ? { problems: item.problems } : {}),
            backups: item.source ? await this.backups(item.name) : [],
        })));
    }

    /** Their names and states only, for the status of the platform; nothing when Docker does not answer. */
    async summary(app: string | undefined, admin = false): Promise<Array<{ name: string; state: string }>> {
        try {
            return (await this.found()).filter((item) => MachineServices.visible(item, app, admin)).map((item) => ({ name: item.name, state: item.state }));
        } catch {
            return [];
        }
    }

    /**
     * Saves the data of a service: stopped (its data still and whole), its volume put in a .tgz in BACKUP_DIR by a
     * throwaway container, the oldest past BACKUP_KEEP taken away. `restart`: started again after, even when it failed.
     */
    async backup(name: string, app: string | undefined, by: string, restart = false, admin = false): Promise<ServiceBackup & { restarted: boolean }> {
        if (!SERVICE_NAME.test(name)) throw new ServiceError('no-service', 404);
        // Taken before it is looked up: two asked at once never both stop it.
        if (this.saving.has(name)) throw new ServiceError('backup-running', 409);
        this.saving.add(name);
        let stopped = false;
        let found: Found | undefined;
        try {
            found = await this.one(name, app, admin);
            if (!found.source) throw new ServiceError('no-data', 409);
            const stop = await this.deps.docker(['stop', found.container]);
            if (stop.code !== 0) {
                this.deps.log('service not saved', { service: name, step: 'stop', error: said(stop) });
                throw new ServiceError('backup-failed', 502);
            }
            stopped = true;
            const at = new Date(this.now());
            const file = backupName(name, at);
            const saved = await this.deps.docker([
                'run', '--rm', '--entrypoint', 'sh', '-v', `${found.source}:${DATA_MOUNT}:ro`, '-v', `${this.deps.backupDir}:${BACKUP_MOUNT}`, this.deps.image,
                '-c', `tar czf "${BACKUP_MOUNT}/$1" -C ${DATA_MOUNT} . && stat -c %s "${BACKUP_MOUNT}/$1"`, 'sh', file,
            ]);
            const bytes = Number(lastLine(saved.output));
            if (saved.code !== 0 || !Number.isInteger(bytes)) {
                this.deps.log('service not saved', { service: name, step: 'tar', error: said(saved) });
                throw new ServiceError('backup-failed', 502);
            }
            await this.prune(name);
            const restarted = restart ? await this.start(found.container, name) : false;
            stopped = false;
            this.deps.log('service saved', { service: name, file: `${this.deps.backupDir}/${file}`, bytes, by, restarted });
            return { file: `${this.deps.backupDir}/${file}`, bytes, at: at.toISOString(), restarted };
        } finally {
            if (stopped && restart && found) await this.start(found.container, name);
            this.saving.delete(name);
        }
    }

    private async start(container: string, name: string): Promise<boolean> {
        const started = await this.deps.docker(['start', container]);
        if (started.code !== 0) this.deps.log('service not started again', { service: name, error: said(started) });
        return started.code === 0;
    }

    /** The backups of a service past BACKUP_KEEP, the oldest, taken away (their names sort by date). */
    private async prune(name: string) {
        const pruned = await this.deps.docker([
            'run', '--rm', '--entrypoint', 'sh', '-v', `${this.deps.backupDir}:${BACKUP_MOUNT}`, this.deps.image,
            '-c', `cd ${BACKUP_MOUNT} && ls -1 -- "$1"-*.tgz 2>/dev/null | sort -r | tail -n +$(($2 + 1)) | while read -r f; do rm -f -- "$f"; done; true`, 'sh', name, String(this.deps.keep),
        ]);
        if (pruned.code !== 0) this.deps.log('service backups not pruned', { service: name, error: said(pruned) });
    }

    /**
     * The secret a service declares, read by a throwaway container with its data read-only (the service keeps running).
     * Its value never in a log nor in an error: what Docker said on a failure is not it, only its absence is told.
     */
    async secret(name: string, app: string | undefined, by: string, admin = false): Promise<string> {
        const found = await this.one(name, app, admin);
        if (!found.secret || !found.source) throw new ServiceError('no-secret', 404);
        const read = await this.deps.docker([
            'run', '--rm', '--entrypoint', 'sh', '-v', `${found.source}:${DATA_MOUNT}:ro`, this.deps.image,
            '-c', `cat "${DATA_MOUNT}/$1"`, 'sh', found.secret,
        ]);
        const value = read.output.trim();
        if (read.code !== 0 || !SECRET.test(value)) {
            this.deps.log('service secret not read', { service: name, by });
            throw new ServiceError('no-secret', 404);
        }
        this.deps.log('service secret read', { service: name, by });
        return value;
    }
}
