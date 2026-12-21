// @vitest-environment node
import { mkdtempSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRunnerServer } from '../../../server/src/api.ts';
import type { ChatHost } from '../../../server/src/chats.ts';
import { ClaudeAccounts } from '../../../server/src/claudeAccounts.ts';
import { readConfig } from '../../../server/src/config.ts';
import { Runtime } from '../../../server/src/runtime.ts';
import type { DockerRun } from '../../../server/src/services.ts';

// Runner #25 over HTTP: the services of the machine. Docker is faked: its containers with their labels and mounts, the
// volumes with their files, the folder of the backups; the throwaway containers do what their script says.

const SECRET = `sm_${'k'.repeat(40)}`;
const servers: Array<{ close: () => void }> = [];
afterEach(() => { for (const server of servers.splice(0)) server.close(); });

type Container = { id: string; image: string; labels: Record<string, string>; mounts: Array<{ Type: string; Name?: string; Source?: string; Destination: string }>; running: boolean };

function fakeDocker(containers: Container[], volumes: Record<string, Record<string, string>>) {
    const backups = new Map<string, number>();
    const calls: string[][] = [];
    let failTar = false;
    const docker: DockerRun = async (args) => {
        calls.push(args);
        const [command] = args;
        if (command === 'ps') return { code: 0, output: containers.filter((item) => item.labels['llmnative.service'] !== undefined).map((item) => item.id).join('\n') };
        if (command === 'inspect') {
            return { code: 0, output: JSON.stringify(args.slice(1).map((id) => containers.find((item) => item.id === id)!).map((item) => ({
                Id: item.id, Config: { Image: item.image, Labels: item.labels }, State: { Status: item.running ? 'running' : 'exited', Running: item.running, StartedAt: '2026-12-20T10:00:00Z' }, Mounts: item.mounts,
            }))) };
        }
        if (command === 'stop' || command === 'start') {
            const container = containers.find((item) => item.id === args[1]);
            if (!container) return { code: 1, output: '', error: 'No such container' };
            container.running = command === 'start';
            return { code: 0, output: args[1]! };
        }
        if (command === 'run') {
            const script = args[args.indexOf('-c') + 1]!;
            const params = args.slice(args.indexOf('-c') + 3);
            const volume = args.find((arg) => arg.endsWith(':/service-data:ro'))?.split(':')[0];
            if (script.startsWith('cat')) {
                const value = volume ? volumes[volume]?.[params[0]!] : undefined;
                return value === undefined ? { code: 1, output: '', error: `cat: no such file ${SECRET}` } : { code: 0, output: `${value}\n`, error: 'Unable to find image locally, pulling' };
            }
            if (script.startsWith('tar')) {
                if (failTar) return { code: 1, output: '', error: 'tar: write error' };
                // A volume takes a while: two backups asked at once overlap.
                await new Promise((resolve) => setTimeout(resolve, 100));
                backups.set(params[0]!, 1234);
                return { code: 0, output: '1234\n' };
            }
            if (script.includes('stat -c')) {
                return { code: 0, output: [...backups].filter(([file]) => file.startsWith(`${params[0]}-`)).map(([file, bytes]) => `${file} ${bytes} 1766311200`).join('\n') };
            }
            if (script.includes('ls -1')) {
                const mine = [...backups.keys()].filter((file) => file.startsWith(`${params[0]}-`)).sort().reverse();
                for (const file of mine.slice(Number(params[1]))) backups.delete(file);
                return { code: 0, output: '' };
            }
        }
        return { code: 1, output: '', error: 'unknown command' };
    };
    return { docker, backups, calls, failTar: (fail: boolean) => { failTar = fail; } };
}

const memory = (extra: Record<string, string> = {}): Container => ({
    id: 'a'.repeat(64), image: 'supermemory/supermemory:0.0.9', running: true,
    labels: { 'llmnative.service': 'memory', 'llmnative.service.data': '/data', 'llmnative.service.secret': '/data/api-key', ...extra },
    mounts: [{ Type: 'volume', Name: 'runner_supermemory-data', Destination: '/data' }],
});

async function start(containers: Container[], options: { keep?: string; now?: () => number } = {}) {
    const dataDir = mkdtempSync(join(tmpdir(), 'runner-services-'));
    const lines: Array<Record<string, unknown>> = [];
    const fake = fakeDocker(containers, { 'runner_supermemory-data': { 'api-key': SECRET } });
    const host: ChatHost = { async start() {}, async exec() { return 0; }, async remove() {} };
    const runtime = new Runtime({
        config: readConfig({ DATA_DIR: dataDir, RUNNER_VERSION: '2.21.0', CONSOLE_DIR: '', BACKUP_DIR: '/opt/llmnative-runner/backups', ...(options.keep ? { BACKUP_KEEP: options.keep } : {}) }),
        host, docker: fake.docker,
        log: (msg, details) => lines.push({ msg, ...details }),
        claude: (path) => new ClaudeAccounts(path, () => { throw new Error('no CLI'); }),
        ...(options.now ? { now: options.now } : {}),
    });
    const server = createRunnerServer(runtime);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const call = async (method: string, path: string, given: { key?: string; body?: unknown } = {}) => {
        const response = await fetch(`${base}${path}`, {
            method,
            headers: { ...(given.key ? { authorization: `Bearer ${given.key}` } : {}), ...(given.body !== undefined ? { 'content-type': 'application/json' } : {}) },
            ...(given.body !== undefined ? { body: JSON.stringify(given.body) } : {}),
        });
        const text = await response.text();
        let json: any = text;
        try { json = JSON.parse(text); } catch { /* text */ }
        return { status: response.status, json, text, headers: response.headers };
    };
    const admin = (runtime as any).adminToken as string;
    const pair = async (app: string) => {
        const { json: code } = await call('POST', '/v1/admin/pairing', { key: admin });
        return (await call('POST', '/v1/pair', { body: { code: code.code, name: app, app } })).json.key as string;
    };
    return { runtime, call, pair, admin, lines, ...fake };
}

describe('the services of the machine', () => {
    it('lists the containers labelled as services, with what they declare; the status says them', async () => {
        const plain: Container = { id: 'b'.repeat(64), image: 'caddy:2.8.4', running: true, labels: {}, mounts: [] };
        const given = await start([memory(), plain]);
        const key = await given.pair('playbook');
        const listed = await given.call('GET', '/v1/platform/services', { key });
        expect(listed.json).toEqual({ services: [{ name: 'memory', image: 'supermemory/supermemory:0.0.9', state: 'running', startedAt: '2026-12-20T10:00:00Z', data: true, secret: true, backups: [] }] });
        expect((await given.call('GET', '/v1/platform/status', { key })).json.services).toEqual([{ name: 'memory', state: 'running' }]);
    });

    it('labels it cannot use are said: a secret outside the data, a data path not mounted, two with one name', async () => {
        const outside = { ...memory({ 'llmnative.service': 'outside', 'llmnative.service.secret': '/etc/passwd' }), id: 'c'.repeat(64) };
        const climbing = { ...memory({ 'llmnative.service': 'climbing', 'llmnative.service.secret': '/data/../etc/shadow' }), id: 'd'.repeat(64) };
        const unmounted = { ...memory({ 'llmnative.service': 'unmounted', 'llmnative.service.data': '/var/lib/data' }), id: 'e'.repeat(64) };
        const twin = { ...memory(), id: 'f'.repeat(64) };
        const given = await start([memory(), twin, outside, climbing, unmounted]);
        const key = await given.pair('playbook');
        const services = (await given.call('GET', '/v1/platform/services', { key })).json.services as Array<Record<string, any>>;
        const of = (name: string) => services.filter((item) => item.name === name);
        expect(of('outside')[0]).toMatchObject({ data: true, secret: false, problems: ['llmnative.service.secret: not a file in llmnative.service.data'] });
        expect(of('climbing')[0]).toMatchObject({ secret: false, problems: ['llmnative.service.secret: not a file in llmnative.service.data'] });
        expect(of('unmounted')[0]).toMatchObject({ data: false, secret: false });
        expect(of('unmounted')[0]!.problems[0]).toBe('llmnative.service.data: no volume mounted at /var/lib/data');
        expect(of('memory').map((item) => item.problems)).toEqual([['ambiguous'], ['ambiguous']]);
        expect((await given.call('POST', '/v1/platform/services/memory/backup', { key, body: {} })).json).toEqual({ error: 'ambiguous' });
        expect((await given.call('POST', '/v1/platform/services/outside/secret/reveal', { key })).json).toEqual({ error: 'no-secret' });
    });

    it('saves its data: stopped, its volume in BACKUP_DIR, started again on request; one at a time; past BACKUP_KEEP the oldest go', async () => {
        let now = Date.parse('2026-12-21T14:05:00Z');
        const container = memory();
        const given = await start([container], { keep: '2', now: () => now });
        const key = await given.pair('playbook');
        const saved = await given.call('POST', '/v1/platform/services/memory/backup', { key, body: {} });
        expect(saved.json).toEqual({ file: '/opt/llmnative-runner/backups/memory-2026-12-21-1405.tgz', bytes: 1234, at: '2026-12-21T14:05:00.000Z', restarted: false });
        // Stopped, its data read-only in the throwaway container, the backups in their folder.
        expect(container.running).toBe(false);
        const tar = given.calls.find((args) => args[0] === 'run' && args.some((arg) => arg.startsWith('tar')))!;
        expect(tar).toEqual(expect.arrayContaining(['runner_supermemory-data:/service-data:ro', '/opt/llmnative-runner/backups:/backup', 'node:24-slim']));

        now += 3_600_000;
        expect((await given.call('POST', '/v1/platform/services/memory/backup', { key, body: { restart: true } })).json).toMatchObject({ file: '/opt/llmnative-runner/backups/memory-2026-12-21-1505.tgz', restarted: true });
        expect(container.running).toBe(true);
        now += 3_600_000;
        await given.call('POST', '/v1/platform/services/memory/backup', { key, body: {} });
        expect([...given.backups.keys()].sort()).toEqual(['memory-2026-12-21-1505.tgz', 'memory-2026-12-21-1605.tgz']);
        expect((await given.call('GET', '/v1/platform/services', { key })).json.services[0].backups.map((item: { file: string }) => item.file)).toEqual([
            '/opt/llmnative-runner/backups/memory-2026-12-21-1605.tgz', '/opt/llmnative-runner/backups/memory-2026-12-21-1505.tgz',
        ]);

        // Two at once: the second refused.
        const [first, second] = await Promise.all([
            given.call('POST', '/v1/platform/services/memory/backup', { key, body: {} }),
            given.call('POST', '/v1/platform/services/memory/backup', { key, body: {} }),
        ]);
        expect([first.status, second.status].sort()).toEqual([200, 409]);
        expect([first.json, second.json]).toContainEqual({ error: 'backup-running' });
    });

    it('a failed backup is said without what Docker said, and the service started again when asked', async () => {
        const container = memory();
        const given = await start([container]);
        const key = await given.pair('playbook');
        given.failTar(true);
        expect((await given.call('POST', '/v1/platform/services/memory/backup', { key, body: { restart: true } }))).toMatchObject({ status: 502, json: { error: 'backup-failed' } });
        expect(container.running).toBe(true);
        expect(given.lines).toContainEqual(expect.objectContaining({ msg: 'service not saved', service: 'memory', step: 'tar', error: 'tar: write error' }));
        expect((await given.call('POST', '/v1/platform/services/nothing/backup', { key, body: {} })).json).toEqual({ error: 'no-service' });
    });

    it('reveals its secret with no-store, never in the log, even when it cannot be read', async () => {
        const given = await start([memory(), { ...memory({ 'llmnative.service': 'empty', 'llmnative.service.secret': '/data/missing' }), id: 'c'.repeat(64) }]);
        const key = await given.pair('playbook');
        const revealed = await given.call('POST', '/v1/platform/services/memory/secret/reveal', { key });
        expect(revealed.json).toEqual({ value: SECRET });
        expect(revealed.headers.get('cache-control')).toBe('no-store');
        expect((await given.call('GET', '/v1/platform/services/memory/secret/reveal', { key })).status).toBe(404);
        expect((await given.call('POST', '/v1/platform/services/empty/secret/reveal', { key })).json).toEqual({ error: 'no-secret' });
        expect(given.lines).toContainEqual(expect.objectContaining({ msg: 'service secret read', service: 'memory' }));
        expect(JSON.stringify(given.lines)).not.toContain(SECRET);
    });

    it('llmnative.service.apps: only the keys of those apps see it; the admin sees it; a project key never', async () => {
        const given = await start([memory({ 'llmnative.service.apps': 'playbook' })]);
        const playbook = await given.pair('playbook');
        const agentico = await given.pair('agentico');
        expect((await given.call('GET', '/v1/platform/services', { key: agentico })).json).toEqual({ services: [] });
        expect((await given.call('POST', '/v1/platform/services/memory/secret/reveal', { key: agentico })).json).toEqual({ error: 'no-service' });
        expect((await given.call('GET', '/v1/platform/status', { key: agentico })).json.services).toEqual([]);
        expect((await given.call('POST', '/v1/platform/services/memory/secret/reveal', { key: playbook })).json).toEqual({ value: SECRET });
        expect((await given.call('GET', '/v1/platform/services', { key: given.admin })).json.services).toHaveLength(1);
        await given.call('POST', '/v1/platform/tenants', { key: playbook, body: { id: 'acme', name: 'acme', key: false } });
        const project = (await given.call('POST', '/v1/platform/tenants/acme/keys', { key: playbook, body: { name: 'app', permissions: ['run'] } })).json.key as string;
        expect((await given.call('GET', '/v1/platform/services', { key: project })).status).toBe(403);
    });
});
