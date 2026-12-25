// @vitest-environment node
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { digestOf, manifestOf, PackageError, PackageStore, TenantPackages } from '../../../server/src/packages.ts';
import { jsonOf } from '../../../server/src/run.ts';
import { validate } from '../../../server/src/schema.ts';
import { readTar, writeTar } from '../../../server/src/tar.ts';
import { agentFiles, archiveOf, file, toolFiles } from '../packagesFixtures.ts';

// The packages of 2.7 (runner #4): their archives, manifests, digests, and how they are kept on the volume.

describe('tar', () => {
    it('reads what it writes, folders and long paths included', () => {
        const long = `${'a'.repeat(80)}/${'b'.repeat(80)}.txt`;
        const files = [file('agentico.json', '{}'), file('bin/x.mjs', 'x'), file(long, 'long')];
        expect(readTar(writeTar(files), 10).map((item) => [item.path, item.data.toString()])).toEqual([['agentico.json', '{}'], ['bin/x.mjs', 'x'], [long, 'long']]);
        expect(readTar(writeTar(files, 'pkg'), 10).map((item) => item.path)).toEqual(['pkg/agentico.json', 'pkg/bin/x.mjs', `pkg/${long}`]);
    });

    it('refuses a path that leaves the package, and too many files', () => {
        expect(() => readTar(writeTar([file('../evil', 'x')]), 10)).toThrow(/not allowed/);
        expect(() => readTar(writeTar([file('a', '1'), file('b', '2')]), 1)).toThrow(/too many/);
    });
});

describe('manifests', () => {
    it('a tool and an agent "model"', () => {
        expect(manifestOf('tool', 'read_sitemap', toolFiles())).toMatchObject({ manifest: { kind: 'tool', timeoutSeconds: 60, network: [], config: [] } });
        expect(manifestOf('agent', 'classifier', agentFiles())).toMatchObject({ manifest: { kind: 'agent', execution: 'model', tools: [] } });
    });

    it('2.12: an agent of a workflow only says chat: false; anything else is not a boolean (#9)', () => {
        expect(manifestOf('agent', 'classifier', agentFiles('classifier', { chat: false }))).toMatchObject({ manifest: { kind: 'agent', chat: false } });
        const offered = manifestOf('agent', 'classifier', agentFiles('classifier', { chat: true }));
        expect('manifest' in offered && 'chat' in offered.manifest).toBe(false);
        const plain = manifestOf('agent', 'classifier', agentFiles());
        expect('manifest' in plain && 'chat' in plain.manifest).toBe(false);
        const wrong = manifestOf('agent', 'classifier', agentFiles('classifier', { chat: 'no' }));
        expect('problems' in wrong && wrong.problems).toEqual(['chat must be true or false']);
    });

    it('says what is wrong', () => {
        const wrong = manifestOf('tool', 'other', toolFiles('read_sitemap', 'one', { runtime: 'ruby', timeoutSeconds: 900 }));
        expect('problems' in wrong && wrong.problems).toEqual(expect.arrayContaining([
            'name must be "other", as in the address', 'version must be a version (1.2.3)', 'runtime must be one of node24, python3', 'timeoutSeconds must be from 1 to 300',
        ]));
        expect(manifestOf('agent', 'classifier', agentFiles('classifier', { execution: 'harness', tools: ['read_sitemap'] }))).toMatchObject({ manifest: { execution: 'harness', tools: ['read_sitemap'] } });
        const model = manifestOf('agent', 'classifier', agentFiles('classifier', { tools: ['read_sitemap'] }));
        expect('problems' in model && model.problems).toEqual(['an agent "model" uses no tools: execution "harness" for an agent with tools']);
        const many = manifestOf('agent', 'classifier', agentFiles('classifier', { execution: 'harness', tools: Array.from({ length: 21 }, (_, i) => 't' + i) }));
        expect('problems' in many).toBe(true);
        const instruction = manifestOf('agent', 'classifier', agentFiles().slice(0, 1));
        expect('problems' in instruction && instruction.problems).toEqual(['commands/0.instruction must name a file of the package']);
        expect(manifestOf('tool', 'x', [file('agentico.json', { kind: 'workflow' })])).toMatchObject({ problems: expect.arrayContaining(['kind must be "tool"']) });
    });

    it('#36: a tool says its approval, its connections with the permissions of its token, its project and its card', () => {
        const full = { effect: 'write', approval: 'person', connections: ['github', 'memory'], github: { issues: 'write', contents: 'read' }, network: ['api.github.com'], project: true, display: 'card' };
        expect(manifestOf('tool', 'open_cr', toolFiles('open_cr', '1.0.0', full))).toMatchObject({ manifest: full });
        const plain = manifestOf('tool', 'read_sitemap', toolFiles());
        expect('manifest' in plain && ['approval', 'connections', 'github', 'project', 'display'].some((key) => key in plain.manifest)).toBe(false);
        const problems = (extra: Record<string, unknown>) => {
            const read = manifestOf('tool', 'open_cr', toolFiles('open_cr', '1.0.0', extra));
            return 'problems' in read ? read.problems : [];
        };
        expect(problems({ approval: 'person' })).toEqual(['approval is for a tool that writes (effect "write")']);
        expect(problems({ effect: 'write', approval: 'always' })).toEqual(['approval must be "person"']);
        expect(problems({ connections: ['github'], github: { issues: 'write' } })).toEqual(['a tool with connections needs network (the hosts it reaches)']);
        expect(problems({ connections: ['github'], network: ['api.github.com'] })).toEqual(['a tool with the connection github needs github (the permissions of its token)']);
        expect(problems({ connections: ['slack'], network: ['x'] })).toEqual(['connections must be a list of github, memory, google']);
        expect(problems({ connections: ['memory', 'memory'], network: ['x'] })).toEqual(['connections must be a list of github, memory, google']);
        expect(problems({ github: { issues: 'write' } })).toEqual(['github is for a tool with the connection github']);
        expect(problems({ connections: ['github'], network: ['x'], github: { issues: 'admin' } })).toEqual(['github must name its permissions, each "read" or "write"']);
        expect(problems({ project: 'yes', display: 'page' })).toEqual(['project must be true', 'display must be "card"']);
    });

    it('the digest is of the files, whatever their order', () => {
        const files = toolFiles();
        expect(digestOf([...files].reverse())).toBe(digestOf(files));
        expect(digestOf(toolFiles('read_sitemap', '1.0.1'))).not.toBe(digestOf(files));
    });
});

describe('the store', () => {
    const store = () => {
        const dataDir = mkdtempSync(join(tmpdir(), 'packages-'));
        return { dataDir, store: new PackageStore(dataDir, () => Date.parse('2026-12-11T10:00:00Z')) };
    };

    it('registers, says unchanged for the same files, replaces at once', () => {
        const { dataDir, store: packages } = store();
        expect(packages.register('cms', 'tool', 'read_sitemap', archiveOf(toolFiles())).result).toBe('created');
        expect(packages.register('cms', 'tool', 'read_sitemap', archiveOf([...toolFiles()].reverse())).result).toBe('unchanged');
        const replaced = packages.register('cms', 'tool', 'read_sitemap', archiveOf(toolFiles('read_sitemap', '1.1.0')), digestOf(toolFiles('read_sitemap', '1.1.0')));
        expect(replaced).toMatchObject({ result: 'replaced', previous: '1.0.0', record: { name: 'cms/read_sitemap', version: '1.1.0', installedBy: [{ app: 'cms', version: '1.1.0' }] } });
        expect(JSON.parse(readFileSync(join(dataDir, 'packages', 'tools', 'cms', 'read_sitemap', 'agentico.json'), 'utf8')).version).toBe('1.1.0');
        // Nothing left aside.
        expect(readdirSync(join(dataDir, 'packages')).sort()).toEqual(['.old', '.tmp', 'index.json', 'tools']);
        expect(readdirSync(join(dataDir, 'packages', '.tmp'))).toEqual([]);
        expect(readdirSync(join(dataDir, 'packages', '.old'))).toEqual([]);
        // Read again from the volume.
        expect(new PackageStore(dataDir).list()).toMatchObject([{ name: 'cms/read_sitemap', version: '1.1.0', status: 'ready' }]);
    });

    it('refuses a wrong digest or a bad archive and keeps the installed package', () => {
        const { store: packages } = store();
        packages.register('cms', 'tool', 'read_sitemap', archiveOf(toolFiles()));
        const refused = (call: () => unknown) => {
            try {
                call();
            } catch (error) {
                return error as PackageError;
            }
            throw new Error('not refused');
        };
        expect(refused(() => packages.register('cms', 'tool', 'read_sitemap', archiveOf(toolFiles('read_sitemap', '2.0.0')), 'sha256:00'))).toMatchObject({ status: 422, message: 'digest mismatch' });
        expect(refused(() => packages.register('cms', 'tool', 'read_sitemap', archiveOf([...toolFiles(), file('../x', 'x')])))).toMatchObject({ status: 422, message: 'invalid archive' });
        expect(refused(() => packages.register('cms', 'tool', 'read_sitemap', Buffer.from('not gzip')))).toMatchObject({ status: 422 });
        expect(packages.list()).toMatchObject([{ version: '1.0.0', status: 'ready' }]);
    });

    it('takes an app off one package or every package it uses', () => {
        const { dataDir, store: packages } = store();
        packages.register('cms', 'tool', 'read_sitemap', archiveOf(toolFiles()));
        packages.register('cms', 'agent', 'classifier', archiveOf(agentFiles()));
        packages.register('crm', 'agent', 'classifier', archiveOf(agentFiles()));
        expect(packages.remove('crm', 'tool', 'read_sitemap')).toBe('none');
        expect(packages.remove('crm', 'tool', 'cms/read_sitemap')).toBe('not-installed');
        expect(packages.removeAll('cms').map((item) => [item.name, item.deleted])).toEqual([['cms/read_sitemap', true], ['cms/classifier', true]]);
        expect(existsSync(join(dataDir, 'packages', 'tools', 'cms', 'read_sitemap'))).toBe(false);
        expect(packages.list().map((item) => item.name)).toEqual(['crm/classifier']);
    });

    // Runner #33: a package has an identity of its own, not the app's.
    describe('by identity', () => {
        const identity = 'software-delivery/classifier';

        it('is one package for two apps, and goes with the last of them', () => {
            const { dataDir, store: packages } = store();
            expect(packages.register('playbook', 'agent', identity, archiveOf(agentFiles())).result).toBe('created');
            expect(packages.register('cms', 'agent', identity, archiveOf(agentFiles())).result).toBe('unchanged');
            expect(packages.list()).toMatchObject([{ name: identity, installedBy: [{ app: 'playbook', version: '0.1.0' }, { app: 'cms', version: '0.1.0' }] }]);
            expect(existsSync(join(dataDir, 'packages', 'agents', 'software-delivery', 'classifier', 'agentico.json'))).toBe(true);
            expect(packages.removeAll('playbook')).toEqual([{ kind: 'agent', name: identity, deleted: false }]);
            expect(packages.list()).toMatchObject([{ name: identity, installedBy: [{ app: 'cms' }] }]);
            expect(packages.remove('cms', 'agent', identity)).toEqual({ kind: 'agent', name: identity, deleted: true });
            expect(existsSync(join(dataDir, 'packages', 'agents', 'software-delivery', 'classifier'))).toBe(false);
            expect(packages.list()).toEqual([]);
        });

        it('takes a newer version from any app, never an older one than another app installed', () => {
            const { store: packages } = store();
            const tool = 'software-delivery/read_sitemap';
            packages.register('playbook', 'tool', tool, archiveOf(toolFiles('read_sitemap', '1.2.0')));
            expect(packages.register('cms', 'tool', tool, archiveOf(toolFiles('read_sitemap', '1.3.0')))).toMatchObject({ result: 'replaced', previous: '1.2.0' });
            expect(() => packages.register('playbook', 'tool', tool, archiveOf(toolFiles('read_sitemap', '1.2.0')))).toThrow(expect.objectContaining({ status: 409, message: 'newer-installed' }));
            expect(packages.record('tool', tool)).toMatchObject({ version: '1.3.0' });
            // An app alone on a package may go back.
            packages.remove('playbook', 'tool', tool);
            expect(packages.register('cms', 'tool', tool, archiveOf(toolFiles('read_sitemap', '1.0.0'))).result).toBe('replaced');
        });

        it('reads an index of before: the owner is the one app that installed a package', () => {
            const { dataDir, store: packages } = store();
            packages.register('cms', 'tool', 'read_sitemap', archiveOf(toolFiles()));
            const index = join(dataDir, 'packages', 'index.json');
            const before = JSON.parse(readFileSync(index, 'utf8')) as { packages: Array<Record<string, unknown>> };
            writeFileSync(index, JSON.stringify({ packages: before.packages.map(({ installedBy: _gone, ...record }) => ({ ...record, owner: 'cms' })) }));
            const again = new PackageStore(dataDir);
            expect(again.list()).toMatchObject([{ name: 'cms/read_sitemap', installedBy: [{ app: 'cms', version: '1.0.0' }], status: 'ready' }]);
            expect(again.removeAll('cms')).toMatchObject([{ name: 'cms/read_sitemap', deleted: true }]);
        });

        it('has the copy of a tenant in its place, for that tenant only', () => {
            const { dataDir, store: packages } = store();
            packages.register('playbook', 'agent', identity, archiveOf(agentFiles()));
            const mine = archiveOf(agentFiles('classifier', { label: 'Classifier of acme' }));
            expect(packages.register('playbook', 'agent', identity, mine, undefined, 'acme')).toMatchObject({ result: 'created', record: { tenant: 'acme', manifest: { tenant: 'acme' } } });
            expect(existsSync(join(dataDir, 'tenants', 'acme', 'packages', 'agents', 'software-delivery', 'classifier', 'agentico.json'))).toBe(true);
            expect(packages.view('agent', identity, 'acme')).toMatchObject({ tenant: 'acme', manifest: { label: 'Classifier of acme' } });
            expect(packages.snapshot('agent', identity, 'acme')?.record.tenant).toBe('acme');
            expect(packages.view('agent', identity, 'other')?.tenant).toBeUndefined();
            expect(packages.view('agent', identity)?.tenant).toBeUndefined();
            expect(packages.list('acme').map((item) => [item.name, item.tenant])).toEqual([[identity, 'acme']]);
            expect(packages.list().map((item) => [item.name, item.tenant])).toEqual([[identity, undefined]]);
            expect(packages.listAll().map((item) => item.tenant)).toEqual([undefined, 'acme']);
            // Read again from the volume; the app off: both go, the common and the copy.
            expect(new PackageStore(dataDir).view('agent', identity, 'acme')?.tenant).toBe('acme');
            expect(packages.removeAll('playbook').map((item) => [item.tenant, item.deleted])).toEqual([[undefined, true], ['acme', true]]);
            expect(packages.listAll()).toEqual([]);
        });

        it('finds the tools of an agent in its group, the copy of the tenant first', () => {
            const { store: packages } = store();
            packages.register('playbook', 'agent', identity, archiveOf(agentFiles('classifier', { execution: 'harness', tools: ['read_sitemap'] })));
            expect(packages.view('agent', identity)).toMatchObject({ status: 'broken', problem: 'tools missing: software-delivery/read_sitemap' });
            packages.register('playbook', 'tool', 'software-delivery/read_sitemap', archiveOf(toolFiles()), undefined, 'acme');
            expect(packages.view('agent', identity, 'acme')?.status).toBe('ready');
            expect(packages.view('agent', identity)?.status).toBe('broken');
        });
    });

    it('a tenant switches packages on and configures a tool; secrets are not in the view', () => {
        const { dataDir } = store();
        const tenants = new TenantPackages(dataDir);
        expect(tenants.setActive('acme', { agents: ['cms/classifier'], tools: ['cms/read_sitemap', 'cms/read_sitemap'] })).toEqual({ agents: ['cms/classifier'], tools: ['cms/read_sitemap'], workflows: [] });
        expect(tenants.isActive('acme', 'tool', 'cms/read_sitemap')).toBe(true);
        expect(tenants.isActive('other', 'tool', 'cms/read_sitemap')).toBe(false);
        expect(() => tenants.setActive('acme', { tools: ['nope'] })).toThrow();
        const fields = [{ name: 'mailbox', secret: false, required: true }, { name: 'password', secret: true, required: true }];
        tenants.setConfig('acme', 'cms/mail', fields, { password: 'hunter2' });
        expect(tenants.configView('acme', 'cms/mail', fields)).toEqual({ fields: [{ ...fields[0], given: false }, { ...fields[1], given: true }], missing: ['mailbox'] });
        expect(JSON.stringify(tenants.configView('acme', 'cms/mail', fields))).not.toContain('hunter2');
        expect(() => tenants.setConfig('acme', 'cms/mail', fields, { other: 'x' })).toThrow(/unknown field/);
    });
});

describe('schemas and answers', () => {
    it('checks the keywords of the manifests', () => {
        const schema = { type: 'object', required: ['kind'], additionalProperties: false, properties: { kind: { enum: ['lead', 'spam'] }, score: { type: 'number', minimum: 0, maximum: 1 }, tags: { type: 'array', items: { type: 'string' }, maxItems: 2 } } };
        expect(validate(schema, { kind: 'lead', score: 0.5, tags: ['a'] })).toEqual([]);
        expect(validate(schema, { kind: 'other', score: 2, tags: ['a', 1, 'c'], more: true })).toEqual([
            '/kind: is not one of the allowed values', '/score: more than 1', '/tags: more than 2 items', '/tags/1: must be string', '/more: is not allowed',
        ]);
        expect(validate(schema, {})).toEqual(['/kind: is required']);
        expect(validate(schema, [])).toEqual(['/: must be object']);
    });

    it('finds the JSON in the answer of a model', () => {
        expect(jsonOf('{"a":1}')).toEqual({ a: 1 });
        expect(jsonOf('```json\n{"a":1}\n```')).toEqual({ a: 1 });
        expect(jsonOf('Here it is: {"a":1} done')).toEqual({ a: 1 });
        expect(jsonOf('no json')).toBeUndefined();
    });
});
