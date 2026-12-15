// 2.5 (runner #3, step 4): the runner updates itself through a helper container.
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { UPDATE_HELPER_IMAGE, Updater, selfInstall, updateScript, type Run } from '../../../server/src/update.ts';

const inspected = [
    JSON.stringify({ 'com.docker.compose.project.working_dir': '/opt/llmnative-runner', 'com.docker.compose.service': 'runner' }),
    JSON.stringify([{ Type: 'bind', Destination: '/var/run/docker.sock' }, { Type: 'volume', Name: 'llmnative-runner_runner-data', Destination: '/data' }]),
    JSON.stringify({ 'llmnative-runner_default': {} }),
].join('|');

function fakeDocker(inspectOutput = inspected) {
    const calls: string[][] = [];
    const run: Run = async (_command, args) => {
        calls.push(args);
        if (args[0] === 'inspect') return { code: inspectOutput ? 0 : 1, output: inspectOutput };
        return { code: 0, output: 'abc123\n' };
    };
    return { run, calls };
}

const updater = (run: Run, dataDir = mkdtempSync(join(tmpdir(), 'update-'))) => new Updater({
    dataDir, version: '2.4.0', container: 'runner-1', variable: 'RUNNER_VERSION', port: 8080, run, log: () => {},
    agentRepository: 'ghcr.io/sherpadvisorylab/llmnative-runner-agent', now: () => Date.UTC(2026, 11, 3, 12),
});

describe('the install of this runner', () => {
    it('a compose service: its folder, its service, its network and the volume of its data', async () => {
        expect(await selfInstall(fakeDocker().run, 'runner-1')).toEqual({ workingDir: '/opt/llmnative-runner', service: 'runner', network: 'llmnative-runner_default', dataVolume: 'llmnative-runner_runner-data' });
    });

    it('a resource of Coolify (2.6): none, Coolify updates it', async () => {
        const coolify = [JSON.stringify({ 'coolify.managed': 'true', 'com.docker.compose.project.working_dir': '/data/coolify/services/abc', 'com.docker.compose.service': 'runner' }), JSON.stringify([{ Type: 'volume', Name: 'abc_runner-data', Destination: '/data' }]), JSON.stringify({ abc: {} })].join('|');
        expect(await selfInstall(fakeDocker(coolify).run, 'runner-1')).toBeUndefined();
    });

    it('not a compose service (a Coolify resource, a container run by hand): none', async () => {
        const plain = [JSON.stringify({}), JSON.stringify([]), JSON.stringify({ bridge: {} })].join('|');
        expect(await selfInstall(fakeDocker(plain).run, 'runner-1')).toBeUndefined();
    });
});

describe('an update', () => {
    it('starts the helper with the socket, the folder of the install and the data, and says it is running', async () => {
        const docker = fakeDocker();
        const dataDir = mkdtempSync(join(tmpdir(), 'update-'));
        const started = await updater(docker.run, dataDir).start('2.5.0', false);
        expect(started).toMatchObject({ ok: true, outcome: { status: 'running', from: '2.4.0', to: '2.5.0' } });
        const args = docker.calls.find((call) => call[0] === 'run')!;
        expect(args).toEqual(expect.arrayContaining(['--network', 'llmnative-runner_default', '-v', '/var/run/docker.sock:/var/run/docker.sock', '-v', '/opt/llmnative-runner:/opt/llmnative-runner', '-v', 'llmnative-runner_runner-data:/data', '-w', '/opt/llmnative-runner', '-e', 'TO=2.5.0', '-e', 'VAR=RUNNER_VERSION', '-e', 'SERVICE=runner', UPDATE_HELPER_IMAGE]));
        expect(JSON.parse(readFileSync(join(dataDir, 'update.json'), 'utf8'))).toMatchObject({ status: 'running', to: '2.5.0' });
        // Another one while it runs: refused.
        expect(await updater(docker.run, dataDir).start('2.5.1', false)).toEqual({ ok: false, error: 'running' });
    });

    it('2.18 (#13): a runner built FROM this one: the version of its image, in its variable, no agent image pulled', async () => {
        const docker = fakeDocker();
        const derived = new Updater({
            dataDir: mkdtempSync(join(tmpdir(), 'update-')), version: '0.74.0', container: 'runner-1', variable: 'APP_RUNNER_VERSION', port: 8080, run: docker.run, log: () => {},
            now: () => Date.UTC(2026, 11, 3, 12),
        });
        expect(await derived.start('0.74.0', false)).toEqual({ ok: false, error: 'same' });
        expect(await derived.start('0.75.0', false)).toMatchObject({ ok: true, outcome: { from: '0.74.0', to: '0.75.0' } });
        const args = docker.calls.find((call) => call[0] === 'run')!;
        expect(args).toEqual(expect.arrayContaining(['-e', 'FROM=0.74.0', '-e', 'TO=0.75.0', '-e', 'VAR=APP_RUNNER_VERSION', '-e', 'AGENT=']));
    });

    it('refused: not a version, the one running, work in progress, an install it cannot update', async () => {
        expect(await updater(fakeDocker().run).start('latest', false)).toEqual({ ok: false, error: 'invalid' });
        expect(await updater(fakeDocker().run).start('2.4.0', false)).toEqual({ ok: false, error: 'same' });
        expect(await updater(fakeDocker().run).start('2.5.0', true)).toEqual({ ok: false, error: 'busy' });
        expect(await updater(fakeDocker('').run).start('2.5.0', false)).toEqual({ ok: false, error: 'not-compose' });
    });
});

// The script itself, run by a real shell with a fake docker and wget: the .env, the outcome, the way back.
describe.skipIf(process.platform === 'win32' && !process.env.SHELL)('the script of the helper', () => {
    // `image`: the new version answers as a runner built FROM this one, its version in `image` (2.18, #13).
    const scenario = (healthy: boolean, image = false) => {
        const dir = mkdtempSync(join(tmpdir(), 'helper-'));
        const bin = join(dir, 'bin');
        execFileSync('mkdir', ['-p', bin]);
        writeFileSync(join(dir, '.env'), 'RUNNER_DOMAIN=r.example\nRUNNER_VERSION=2.4.0\n');
        writeFileSync(join(bin, 'docker'), '#!/bin/sh\necho "$@" >> "$LOG"\nexit 0\n');
        const answer = image ? 'echo \'{"ok":true,"version":"2.18.0","image":{"repository":"ghcr.io/x/app-runner","version":"\'"$TO"\'"}}\'' : 'echo \'{"ok":true,"version":"\'"$TO"\'"}\'';
        writeFileSync(join(bin, 'wget'), `#!/bin/sh\n${healthy ? answer : 'echo \'{"ok":true,"version":"2.4.0"}\''}\n`);
        writeFileSync(join(bin, 'sleep'), '#!/bin/sh\nexit 0\n');
        for (const name of ['docker', 'wget', 'sleep']) chmodSync(join(bin, name), 0o755);
        // A failed update exits with 1: what matters is what it left.
        try { execFileSync('sh', ['-c', updateScript()], {
            cwd: dir,
            env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, LOG: join(dir, 'docker.log'), DATA: dir, FROM: '2.4.0', TO: '2.5.0', VAR: 'RUNNER_VERSION', SERVICE: 'runner', AGENT: 'ghcr.io/x/agent', PORT: '8080' },
            stdio: 'ignore',
        }); } catch { /* exit 1 */ }
        return { env: readFileSync(join(dir, '.env'), 'utf8'), backup: readFileSync(join(dir, '.env.bak-2.4.0'), 'utf8'), outcome: JSON.parse(readFileSync(join(dir, 'update.json'), 'utf8')), docker: readFileSync(join(dir, 'docker.log'), 'utf8') };
    };

    it('the new version answers: the .env keeps it, the outcome is done', () => {
        const run = scenario(true);
        expect(run.env).toContain('RUNNER_VERSION=2.5.0');
        expect(run.backup).toContain('RUNNER_VERSION=2.4.0');
        expect(run.outcome).toMatchObject({ status: 'done', from: '2.4.0', to: '2.5.0' });
        expect(run.docker).toContain('pull -q ghcr.io/x/agent:2.5.0');
        expect(run.docker).toContain('compose up -d runner');
    }, 60_000);

    it('2.18 (#13): a runner built FROM this one answers with the new version of its image: done', () => {
        const run = scenario(true, true);
        expect(run.env).toContain('RUNNER_VERSION=2.5.0');
        expect(run.outcome).toMatchObject({ status: 'done', to: '2.5.0' });
    }, 60_000);

    it('it does not answer: the previous version back, the outcome failed', () => {
        const run = scenario(false);
        expect(run.env).toContain('RUNNER_VERSION=2.4.0');
        expect(run.outcome).toMatchObject({ status: 'failed', error: 'unhealthy' });
    }, 60_000);
});
