import { gzipSync } from 'node:zlib';
import { writeTar, type TarFile } from '../../server/src/tar.ts';

// Packages for the tests of 2.7 (runner #4): a tool and an agent "model", and their archive.

export const file = (path: string, data: unknown): TarFile => ({ path, data: Buffer.from(typeof data === 'string' ? data : JSON.stringify(data)) });

const object = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required });

export const toolFiles = (name = 'read_sitemap', version = '1.0.0', extra: Record<string, unknown> = {}): TarFile[] => [
    file('agentico.json', {
        kind: 'tool', name, version, description: 'Reads a sitemap.', runtime: 'node24', command: ['node', 'bin/tool.mjs'],
        inputSchema: object({ url: { type: 'string' } }, ['url']), outputSchema: object({ paths: { type: 'array', items: { type: 'string' } } }, ['paths']),
        effect: 'read', ...extra,
    }),
    file('bin/tool.mjs', 'process.stdout.write(JSON.stringify({ paths: [] }))'),
];

export const agentFiles = (name = 'classifier', extra: Record<string, unknown> = {}): TarFile[] => [
    file('agentico.json', {
        kind: 'agent', name, version: '0.1.0', label: 'Classifier', description: 'Says what an email is.', execution: 'model',
        defaults: { threshold: 0.8, model: 'sonnet' },
        commands: [{ name: 'classify', summary: 'Classifies', instruction: 'prompts/classify.md', inputSchema: object({ subject: { type: 'string' } }, ['subject']), outputSchema: object({ kind: { enum: ['lead', 'spam'] }, confidence: { type: 'number' } }, ['kind']) }],
        ...extra,
    }),
    file('prompts/classify.md', 'Say whether the email is a lead or spam.'),
];

export const archiveOf = (files: TarFile[]) => gzipSync(writeTar(files));
