import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CHAT_ID, CHAT_WORK_DIR, ChatError, TOOL_CALL_TIMEOUT_MS, type ChatEvent, type ChatFile, type ChatHost, type ChatModel, type ChatPerson, type ChatQuestion, type ChatTool, type ServerChats } from './chats.ts';
import { contextOf, type LaunchContext } from './launch.ts';
import { PackageError } from './packages.ts';
import { type AgentChatTool, type AgentForChat, type PackageRunner, type RunModel, type RunScope } from './run.ts';
import { writeTar } from './tar.ts';
import { preparedOf } from './workflows.ts';

// Runner #22: the chats of an agent. A chat of the tenant (not of a person) with an agent "harness" of a package: its
// instruction, its skills and its tools, a repository cloned at its start, its work area and the conversation of its
// harness kept when it closes (idle, or by the client) and given back at the next message, its questions with choices
// as events, the files it wrote or changed readable at any time. The token of the clone is used for the clone only:
// no message after it has it. What is kept lives in tenants/<t>/agent-chats/<id>/ (0600), as long as its client says.

/** The home of the user of the harnesses (agent/Dockerfile): where their conversations are. */
const HARNESS_HOME = '/home/agent';
/** What is kept of an agent chat between its containers: its work area and the conversations of its harnesses. */
const AREAS: Array<[file: string, dir: string]> = [
    ['work.tar', CHAT_WORK_DIR],
    ['claude.tar', `${HARNESS_HOME}/.claude/projects`],
    ['opencode.tar', `${HARNESS_HOME}/.local/share/opencode`],
];
const KEEP_DAYS = 7;
const KEEP_DAYS_MAX = 30;
const DAY_MS = 86_400_000;
const AGENT_NAME = /^[a-z0-9][a-z0-9._-]{0,62}\/[a-z0-9][a-z0-9._-]{0,62}$/;
const QUESTIONS_MAX = 10;
const OPTIONS_MAX = 20;
/** The files of an agent chat as its client reads them: text only, at most this much each and all together. */
export const AGENT_FILE_MAX_BYTES = 1024 * 1024;
export const AGENT_FILES_MAX_BYTES = 5 * 1024 * 1024;
const FILES_SCRIPT_PATH = '/tmp/runner-files.mjs';
/** Runner #36: what is left of a call of a tool (TOOL_CALL_TIMEOUT_MS) for the tool itself, once approved, and its answer. */
const AFTER_APPROVAL_MS = 30_000;

/**
 * Runner #36: how long the approval of a call waits for a person: as long as its call may wait (TOOL_CALL_TIMEOUT_MS),
 * less the time of the tool and a margin, so that once approved it still runs and answers. A minute at least.
 */
export const approvalWaitMs = (tool: Pick<AgentChatTool, 'manifest'>) => Math.max(60_000, TOOL_CALL_TIMEOUT_MS - tool.manifest.timeoutSeconds * 1000 - AFTER_APPROVAL_MS);

/** The tool every agent chat has: questions with choices for the person, answered with the next message. */
export const QUESTION_TOOL: ChatTool = {
    name: 'question',
    description: 'Ask the person one or more questions with choices, when their answer decides how you go on. After calling it, end your message: their answers come with their next message.',
    inputSchema: {
        type: 'object',
        properties: {
            questions: {
                type: 'array', minItems: 1, maxItems: QUESTIONS_MAX,
                items: {
                    type: 'object',
                    properties: {
                        question: { type: 'string', description: 'The question, in full.' },
                        header: { type: 'string', description: 'A few words that name it.' },
                        options: {
                            type: 'array', maxItems: OPTIONS_MAX,
                            items: { type: 'object', properties: { label: { type: 'string' }, description: { type: 'string' } }, required: ['label'] },
                        },
                        multiple: { type: 'boolean', description: 'Whether more than one option may be chosen.' },
                    },
                    required: ['question'],
                },
            },
        },
        required: ['questions'],
    },
    endsTurn: true,
};

/** The instructions every agent chat gets after those of its agent. */
const AGENT_CHAT_RULES = (repository: boolean) => [
    repository
        ? `You work with a person in this chat, in the repository cloned in ${CHAT_WORK_DIR}, with your own commands and your tools.`
        : `You work with a person in this chat, in ${CHAT_WORK_DIR}, with your own commands and your tools.`,
    'When a choice of the person decides how you go on, ask with the tool "question" (one or more questions, with their options), then end your message: their answers come with their next message.',
    'The variables of your environment give you the access you need: never print them, write them in a file or send them anywhere but where they are meant for.',
    'Some of your tools change things outside and wait for the person to approve the call: when they do not approve it, do not call it again unless they ask.',
].join('\n');

/**
 * Lists the files written or changed in the work area (git status against the clone; without a repository, every
 * file), text only, each up to AGENT_FILE_MAX_BYTES and all together up to AGENT_FILES_MAX_BYTES. Runs in the
 * container with Node; prints one JSON object.
 */
const FILES_SCRIPT = `import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
const root = ${JSON.stringify(CHAT_WORK_DIR)};
const each = ${AGENT_FILE_MAX_BYTES};
const all = ${AGENT_FILES_MAX_BYTES};
const found = [];
if (existsSync(join(root, '.git'))) {
    const out = execFileSync('git', ['-C', root, 'status', '--porcelain=v1', '-z', '--untracked-files=all'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    const parts = out.split('\\0');
    for (let index = 0; index < parts.length; index += 1) {
        const part = parts[index];
        if (!part) continue;
        const code = part.slice(0, 2);
        if (code[0] === 'R' || code[0] === 'C') index += 1;
        if (code.includes('D')) continue;
        found.push({ path: part.slice(3), status: code === '??' || code.includes('A') ? 'new' : 'modified' });
    }
} else if (existsSync(root)) {
    const walk = (dir, prefix) => {
        for (const name of readdirSync(dir)) {
            const path = prefix ? prefix + '/' + name : name;
            const full = join(dir, name);
            if (statSync(full).isDirectory()) walk(full, path);
            else found.push({ path, status: 'new' });
        }
    };
    walk(root, '');
}
const files = [];
let total = 0;
let cut = false;
for (const file of found.sort((a, b) => a.path.localeCompare(b.path))) {
    if (file.path.startsWith('.claude/') || file.path.endsWith('/')) continue;
    const full = join(root, file.path);
    let size;
    try { size = statSync(full).size; } catch { continue; }
    if (size > each) { cut = true; continue; }
    const data = readFileSync(full);
    if (data.includes(0)) continue;
    if (total + data.length > all) { cut = true; break; }
    total += data.length;
    files.push({ path: file.path, status: file.status, content: data.toString('utf8') });
}
process.stdout.write(JSON.stringify({ files, cut }));
`;

/** What is kept of an agent chat (meta.json): never a secret. */
type AgentChatRecord = {
    id: string;
    agent: string;
    command: string;
    label: { app?: string; project?: string };
    /** The model chosen for it by the tenant, by project and agent (2.16). */
    choice?: { project: string; agent: string };
    /** Runner #30: the context the app gave at its start, for its tools (never in the log). */
    context?: LaunchContext;
    repository?: { url: string; ref?: string };
    /** The variables of every message (not those of the clone only). */
    env: Record<string, string>;
    keepDays: number;
    createdAt: string;
    lastActive: string;
    messages: number;
    /** The questions of the agent waiting for their answers. */
    question?: { id: string; questions: ChatQuestion[] };
    /** Runner #36: the call of a tool waiting for a person to approve it (its input: never in the log). */
    approval?: { id: string; tool: string; input: Record<string, unknown>; at: string; until: string };
};

/** Runner #36: how a person decided a call waiting: approved (with its input changed, if given) or rejected. */
type Decision = { approved: boolean; by?: ChatPerson; reason?: string; input?: Record<string, unknown>; expired?: true };

/** What an app shows of an agent chat (`GET /v1/chats/<id>`): what waits for the person, never a secret. */
export type AgentChatView = {
    id: string; agent: string; label: { app?: string; project?: string }; createdAt: string; lastActive: string; messages: number;
    open: boolean; busy: boolean;
    question?: { id: string; questions: ChatQuestion[] };
    approval?: { id: string; tool: string; input: Record<string, unknown>; until: string };
};

export type AgentChatFile = { path: string; status: 'new' | 'modified'; content: string };
export type AgentChatFiles = { files: AgentChatFile[]; cut: boolean; at?: string; live: boolean };

export type AgentChatDeps = {
    dataDir: string;
    runner: PackageRunner;
    /** The model the tenant chose for an agent of a project (2.16). */
    choice: (tenant: string, key: { project: string; agent: string }) => RunModel | undefined;
    log: (line: string, details?: Record<string, unknown>) => void;
    now?: () => number;
    /** Runner #36: how long an approval waits; by default approvalWaitMs (tests make it short). */
    approvalWaitMs?: number;
};

/** Runner #36: a person as the app gives them (`by`): an id and maybe a name; undefined when none, null when wrong. */
export function personOf(value: unknown): ChatPerson | undefined | null {
    if (value === undefined || value === null) return undefined;
    const given = value as { id?: unknown; name?: unknown };
    if (typeof value !== 'object' || Array.isArray(value) || typeof given.id !== 'string' || !given.id.trim() || given.id.length > 200) return null;
    if (given.name !== undefined && (typeof given.name !== 'string' || given.name.length > 200)) return null;
    return { id: given.id, ...(typeof given.name === 'string' && given.name.trim() ? { name: given.name } : {}) };
}

/**
 * Runner #30: what a tool of an agent chat gets in RUNNER_CONTEXT: the context the app gave at its start, then the chat
 * as the runner has it (its app and project, its id, its agent), which the app cannot change and the agent never gives.
 */
export function toolContextOf(record: Pick<AgentChatRecord, 'id' | 'agent' | 'label' | 'context'>): LaunchContext {
    return {
        ...(record.context ?? {}),
        ...(record.label.app ? { app: record.label.app } : {}),
        ...(record.label.project ? { project: record.label.project } : {}),
        chat: record.id,
        agent: record.agent,
    };
}

/** The questions of an agent as it gave them, checked; null when they are not questions. */
export function questionsOf(value: unknown): ChatQuestion[] | null {
    if (!Array.isArray(value) || !value.length || value.length > QUESTIONS_MAX) return null;
    const questions: ChatQuestion[] = [];
    for (const item of value as Array<Record<string, unknown>>) {
        if (typeof item?.question !== 'string' || !item.question.trim()) return null;
        const options = item.options === undefined ? undefined : Array.isArray(item.options) ? (item.options as Array<Record<string, unknown>>).slice(0, OPTIONS_MAX).flatMap((option) => (typeof option?.label === 'string' && option.label.trim()
            ? [{ label: option.label.slice(0, 200), ...(typeof option.description === 'string' ? { description: option.description.slice(0, 1000) } : {}) }]
            : [])) : null;
        if (options === null) return null;
        questions.push({
            question: item.question.slice(0, 1000),
            ...(typeof item.header === 'string' ? { header: item.header.slice(0, 100) } : {}),
            ...(options?.length ? { options } : {}),
            ...(item.multiple === true ? { multiple: true } : {}),
        });
    }
    return questions;
}

/** What the agent is told of the answers of the person: each question with what was chosen. */
export function answersText(questions: readonly ChatQuestion[], answers: readonly string[][]): string {
    return [
        'The person answered your questions:',
        ...questions.map((question, index) => `- ${question.question}: ${(answers[index] ?? []).filter(Boolean).join(', ') || '(no answer)'}`),
    ].join('\n');
}

/** The answers of a message for the questions waiting: a list of choices per question, or undefined. */
function answersOf(value: unknown, waiting: { id: string; questions: ChatQuestion[] }): string[][] | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const given = (value as Record<string, unknown>)[waiting.id];
    if (!Array.isArray(given)) return undefined;
    return waiting.questions.map((_question, index) => {
        const answer = given[index];
        return Array.isArray(answer) ? answer.filter((item): item is string => typeof item === 'string').map((item) => item.slice(0, 2000)) : typeof answer === 'string' ? [answer.slice(0, 2000)] : [];
    });
}

export class AgentChats {
    private readonly deps: AgentChatDeps;
    private readonly now: () => number;
    /** The agents of the chats open now, read when they opened. */
    private readonly agents = new Map<string, AgentForChat>();
    /** The chats closing for good: nothing kept of them. */
    private readonly forgetting = new Set<string>();
    /** Runner #36: the calls waiting for a person, by `<tenant>/<chat>/<call>`. */
    private readonly waiting = new Map<string, (decision: Decision) => void>();

    constructor(deps: AgentChatDeps) {
        this.deps = deps;
        this.now = deps.now ?? (() => Date.now());
    }

    private dir(tenant: string, id: string) {
        return join(this.deps.dataDir, 'tenants', tenant, 'agent-chats', id);
    }

    private read(tenant: string, id: string): AgentChatRecord | undefined {
        if (!CHAT_ID.test(id)) return undefined;
        try {
            return JSON.parse(readFileSync(join(this.dir(tenant, id), 'meta.json'), 'utf8')) as AgentChatRecord;
        } catch {
            return undefined;
        }
    }

    private write(tenant: string, record: AgentChatRecord) {
        const dir = this.dir(tenant, record.id);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(join(dir, 'meta.json'), JSON.stringify(record, null, 2), { mode: 0o600 });
    }

    /** Whether a chat of the tenant is an agent chat (open, or kept). */
    has(tenant: string, id: string): boolean {
        return !!this.read(tenant, id);
    }

    /**
     * An agent chat of the tenant: its agent checked, its container started, the repository cloned (the token for that
     * only), the skills of its agent in place. The same id again: the one there, opened when it was closed.
     */
    async start(scope: RunScope, body: Record<string, unknown>): Promise<{ id: string; resumed?: true }> {
        const id = String(body.id ?? '');
        if (!CHAT_ID.test(id)) throw new ChatError('invalid', 400);
        const kept = this.read(scope.tenant, id);
        if (kept) {
            if (body.agent !== undefined && body.agent !== kept.agent) throw new ChatError('exists', 409);
            if (!scope.chats?.has(id, undefined)) await this.open(scope, kept);
            return { id, resumed: true };
        }
        if (typeof body.agent !== 'string' || !AGENT_NAME.test(body.agent)) throw new ChatError('invalid', 400);
        if (body.command !== undefined && typeof body.command !== 'string') throw new ChatError('invalid', 400);
        const agent = this.deps.runner.agentForChat(scope, body.agent, body.command as string | undefined);
        const prepared = preparedOf({
            ...(body.repository !== undefined ? { repository: body.repository } : {}),
            ...(body.env !== undefined ? { env: body.env } : {}),
            ...(body.secret !== undefined ? { secret: body.secret } : {}),
        });
        if (!prepared) throw new ChatError('invalid', 400);
        const keepDays = body.keepDays === undefined ? KEEP_DAYS : Number(body.keepDays);
        if (!Number.isInteger(keepDays) || keepDays < 1 || keepDays > KEEP_DAYS_MAX) throw new ChatError('invalid', 400);
        const choice = body.choice as { project?: unknown; agent?: unknown } | undefined;
        if (choice !== undefined && (typeof choice?.project !== 'string' || typeof choice.agent !== 'string' || !choice.project || !choice.agent)) throw new ChatError('invalid', 400);
        const context = contextOf(body.context);
        if (context === null) throw new ChatError('invalid', 400);
        // The token of the clone is for the clone only, whether its client marked it secret or not.
        const secret = new Set([...prepared.secret, ...(prepared.repository?.tokenEnv ? [prepared.repository.tokenEnv] : [])]);
        const at = new Date(this.now()).toISOString();
        const record: AgentChatRecord = {
            id, agent: agent.name, command: agent.command, label: scope.who.label ?? {},
            ...(choice ? { choice: { project: String(choice.project).slice(0, 200), agent: String(choice.agent).slice(0, 200) } } : {}),
            ...(context && Object.keys(context).length ? { context } : {}),
            ...(prepared.repository ? { repository: { url: prepared.repository.url, ...(prepared.repository.ref ? { ref: prepared.repository.ref } : {}) } } : {}),
            env: Object.fromEntries(Object.entries(prepared.env).filter(([name]) => !secret.has(name))),
            keepDays, createdAt: at, lastActive: at, messages: 0,
        };
        await this.open(scope, record, agent, {
            ...(prepared.repository ? { repository: prepared.repository } : {}),
            cloneEnv: Object.fromEntries(Object.entries(prepared.env).filter(([name]) => secret.has(name))),
        });
        this.write(scope.tenant, record);
        this.deps.log('agent chat started', { tenant: scope.tenant, chat: id, agent: agent.name, ...record.label, ...(record.repository ? { repository: true } : {}) });
        return { id };
    }

    /** Its container started: the first time with the clone, after with what was kept of it. */
    private async open(scope: RunScope, record: AgentChatRecord, given?: AgentForChat, first?: { repository?: NonNullable<ReturnType<typeof preparedOf>>['repository']; cloneEnv: Record<string, string> }): Promise<AgentForChat> {
        const chats = scope.chats;
        if (!chats) throw new ChatError('no-harness', 409);
        const agent = given ?? this.deps.runner.agentForChat(scope, record.agent, record.command);
        const key = `${scope.tenant}/${record.id}`;
        const tools: ChatTool[] = [...agent.tools].map(([name, tool]) => ({ name, description: tool.manifest.description, inputSchema: tool.manifest.inputSchema }));
        let container = '';
        await chats.start(record.id, undefined, [...tools, QUESTION_TOOL], record.label, {
            files: true,
            prepared: { env: record.env, secret: [] },
            continued: record.messages > 0,
            beforeClose: () => this.keep(scope.tenant, record.id, chats.host, container),
        });
        container = chats.containerOf(record.id) ?? '';
        const host = chats.host;
        if (first) {
            if (first.repository && !(await chats.clone(record.id, first.repository, first.cloneEnv))) {
                this.forgetting.add(key);
                await chats.close(record.id);
                throw new ChatError('clone-failed', 502);
            }
        } else if (host.copyIn) {
            // Its folders made by the user of the harness first: those copied in are made by root.
            await host.exec(container, `mkdir -p ${AREAS.map(([, dir]) => dir).join(' ')}`, {}, () => undefined).catch(() => 1);
            for (const [file, dir] of AREAS) {
                const path = join(this.dir(scope.tenant, record.id), file);
                if (existsSync(path)) await host.copyIn(container, dir, readFileSync(path)).catch(() => undefined);
            }
        }
        // The skills of the agent where Claude Code (and opencode, which reads them there too) looks for them; again at
        // each opening, so an agent updated meanwhile has its skills of now.
        if (agent.skills.length && host.copyIn) await host.copyIn(container, `${CHAT_WORK_DIR}/.claude`, writeTar(agent.skills)).catch(() => undefined);
        this.agents.set(key, agent);
        if (!first) this.deps.log('agent chat opened again', { tenant: scope.tenant, chat: record.id, agent: record.agent });
        return agent;
    }

    /** What is kept of a chat before its container goes: its files read, its work area, the conversations of its harness. */
    private async keep(tenant: string, id: string, host: ChatHost, container: string): Promise<void> {
        const key = `${tenant}/${id}`;
        this.agents.delete(key);
        if (this.forgetting.delete(key) || !container || !this.read(tenant, id)) return;
        await this.readFiles(tenant, id, host, container).catch(() => undefined);
        if (!host.copyOut) return;
        const dir = this.dir(tenant, id);
        for (const [file, area] of AREAS) {
            const tar = await host.copyOut(container, area);
            if (tar) writeFileSync(join(dir, file), tar, { mode: 0o600 });
        }
        this.deps.log('agent chat kept', { tenant, chat: id });
    }

    /**
     * A message to an agent chat, opened again when it was closed. `answers` answers the questions waiting (by the id of
     * their event); without, they are dropped and the agent told. Its files as those of any chat (CHAT_FILES_DIR).
     */
    async send(scope: RunScope, id: string, body: Record<string, unknown>, files: ChatFile[], emit: (event: ChatEvent) => void): Promise<void> {
        const record = this.read(scope.tenant, id);
        const chats = scope.chats;
        if (!record || !chats) throw new ChatError('no-chat', 404);
        if (chats.isBusy(id)) throw new ChatError('busy', 409);
        const key = `${scope.tenant}/${id}`;
        const agent = chats.has(id, undefined) ? this.agents.get(key) ?? await this.reopen(scope, record) : await this.open(scope, record);
        const model = modelOf(body.model) ?? this.modelFor(scope, record, agent);
        // Runner #36: who wrote this message, as the app says: its tools get it (RUNNER_CONTEXT.user).
        const by = personOf(body.by);
        if (by === null) throw new ChatError('invalid', 400);
        let text = String(body.text ?? '');
        if (record.question) {
            const answers = answersOf(body.answers, record.question);
            text = answers
                ? `${answersText(record.question.questions, answers)}${text.trim() ? `\n\n${text}` : ''}`
                : `The person did not answer your questions: they are dropped. Their message:\n\n${text}`;
            delete record.question;
        }
        if (!text.trim()) throw new ChatError('invalid', 400);
        // Runner #36: a call kept as waiting by a runner that stopped meanwhile: nobody waits for it any more.
        delete record.approval;
        const system = [agent.instruction.trim(), AGENT_CHAT_RULES(!!record.repository)].filter(Boolean).join('\n\n');
        const calls: Array<Promise<void>> = [];
        const wrapped = (event: ChatEvent) => {
            if (event.type === 'tool-call') calls.push(this.call(scope, record, agent, chats, event, emit, by));
            else emit(event);
        };
        try {
            await chats.send(id, text, model, wrapped, files, undefined, { system });
            // Its harness has a conversation now: the next opening continues it.
            record.messages += 1;
        } finally {
            await Promise.allSettled(calls);
            record.lastActive = new Date(this.now()).toISOString();
            this.write(scope.tenant, record);
        }
    }

    private async reopen(scope: RunScope, record: AgentChatRecord): Promise<AgentForChat> {
        const agent = this.deps.runner.agentForChat(scope, record.agent, record.command);
        this.agents.set(`${scope.tenant}/${record.id}`, agent);
        return agent;
    }

    /** The model of a message without one: the choice of the tenant for its project and agent, else as a run. */
    private modelFor(scope: RunScope, record: AgentChatRecord, agent: AgentForChat): ChatModel {
        try {
            const choice = record.choice ? this.deps.choice(scope.tenant, record.choice) : undefined;
            return this.deps.runner.chatModel(agent, scope, choice);
        } catch (error) {
            if (error instanceof PackageError) throw new ChatError(error.message, error.status);
            throw error;
        }
    }

    /**
     * A call of its harness: a question for the person, or a tool of its agent. Runner #36: one that writes runs too;
     * with `approval: "person"` it waits first for a person to approve it (an event, the call kept in the record).
     */
    private async call(scope: RunScope, record: AgentChatRecord, agent: AgentForChat, chats: ServerChats, event: Extract<ChatEvent, { type: 'tool-call' }>, emit: (event: ChatEvent) => void, by?: ChatPerson): Promise<void> {
        const answer = (result: { result?: unknown; isError?: boolean }) => { chats.answerTool(record.id, undefined, event.id, result); };
        if (event.name === QUESTION_TOOL.name) {
            const questions = questionsOf(event.input.questions);
            if (!questions) return answer({ result: 'These are not questions: give `questions`, each with its `question` and its `options` (each with a `label`).', isError: true });
            record.question = { id: event.id, questions };
            this.write(scope.tenant, record);
            emit({ type: 'question', id: event.id, questions });
            return answer({ result: 'Asked. End your message now: the answers of the person come with their next message.' });
        }
        const tool = agent.tools.get(event.name);
        if (!tool) return answer({ result: `No tool ${event.name}.`, isError: true });
        let input = event.input;
        let approvedBy: ChatPerson | undefined;
        if (tool.manifest.effect === 'write' && tool.manifest.approval === 'person') {
            const decided = await this.approval(scope, record, tool, event.id, input, emit);
            if (!decided.approved) {
                const why = decided.expired ? 'nobody answered in time' : decided.reason;
                return answer({ result: `The person did not approve it${why ? `: ${why}` : ''}. Do not call it again unless they ask.`, isError: true });
            }
            if (decided.input) input = decided.input;
            approvedBy = decided.by;
        }
        emit({ type: 'step', id: event.id, label: tool.fullName, status: 'running' });
        const context = {
            ...toolContextOf(record),
            ...(by ? { user: by.id, ...(by.name ? { userName: by.name } : {}) } : {}),
            ...(approvedBy ? { approvedBy: approvedBy.id, ...(approvedBy.name ? { approvedByName: approvedBy.name } : {}) } : {}),
        };
        const ran = await this.deps.runner.chatTool(tool, input, scope, context);
        emit({ type: 'step', id: event.id, label: '', status: 'done' });
        if (tool.manifest.effect === 'write') this.deps.log('agent chat tool wrote', { tenant: scope.tenant, chat: record.id, tool: tool.fullName, status: ran.status, ...(approvedBy ? { approved: true } : {}) });
        if (ran.status === 'ok' && tool.manifest.display === 'card') emit({ type: 'tool-result', id: event.id, tool: tool.fullName, output: ran.output });
        answer(ran.status === 'ok' ? { result: ran.output } : { result: `The tool failed: ${ran.error}${ran.problems?.length ? ` (${ran.problems.join('; ')})` : ''}`, isError: true });
    }

    /** Runner #36: a call waiting for a person: its event, the record keeping it, until it is decided, expires or the chat closes. */
    private async approval(scope: RunScope, record: AgentChatRecord, tool: AgentChatTool, callId: string, input: Record<string, unknown>, emit: (event: ChatEvent) => void): Promise<Decision> {
        const key = `${scope.tenant}/${record.id}/${callId}`;
        const wait = this.deps.approvalWaitMs ?? approvalWaitMs(tool);
        const until = new Date(this.now() + wait).toISOString();
        record.approval = { id: callId, tool: tool.fullName, input, at: new Date(this.now()).toISOString(), until };
        this.write(scope.tenant, record);
        this.deps.log('agent chat approval asked', { tenant: scope.tenant, chat: record.id, tool: tool.fullName });
        emit({ type: 'approval', id: callId, tool: tool.fullName, input, until });
        const decided = await new Promise<Decision>((resolve) => {
            const timer = setTimeout(() => resolve({ approved: false, expired: true }), wait);
            this.waiting.set(key, (decision) => {
                clearTimeout(timer);
                resolve(decision);
            });
        });
        this.waiting.delete(key);
        delete record.approval;
        this.write(scope.tenant, record);
        this.deps.log('agent chat approval decided', { tenant: scope.tenant, chat: record.id, tool: tool.fullName, approved: decided.approved, ...(decided.expired ? { expired: true } : {}), ...(decided.by ? { by: decided.by.id } : {}) });
        emit({ type: 'approval-decided', id: callId, approved: decided.approved, ...(decided.by ? { by: decided.by } : {}), ...(decided.reason ? { reason: decided.reason } : {}), ...(decided.expired ? { expired: true as const } : {}) });
        return decided;
    }

    /**
     * Runner #36: a person decides a call waiting (`POST /v1/chats/<id>/approvals/<call>`): `approved`, `by` (who, as the
     * app says), `reason` when rejected, `input` to run it with another input. False when no call waits with that id.
     */
    approve(scope: RunScope, id: string, callId: string, body: Record<string, unknown>): boolean {
        if (typeof body.approved !== 'boolean') throw new ChatError('invalid', 400);
        const by = personOf(body.by);
        if (by === null || (body.reason !== undefined && typeof body.reason !== 'string')) throw new ChatError('invalid', 400);
        const input = body.input;
        if (input !== undefined && (!input || typeof input !== 'object' || Array.isArray(input))) throw new ChatError('invalid', 400);
        const resolve = this.waiting.get(`${scope.tenant}/${id}/${callId}`);
        if (!resolve) return false;
        resolve({
            approved: body.approved, ...(by ? { by } : {}),
            ...(typeof body.reason === 'string' && body.reason.trim() ? { reason: body.reason.slice(0, 1000) } : {}),
            ...(body.approved && input ? { input: input as Record<string, unknown> } : {}),
        });
        return true;
    }

    /** Runner #36: the calls of a chat waiting for a person, rejected: nobody can approve them once it stops or closes. */
    private drop(key: string, reason: string) {
        for (const [waiting, resolve] of [...this.waiting]) if (waiting.startsWith(`${key}/`)) resolve({ approved: false, reason });
    }

    /** Stops the reply of an agent chat: a call waiting for a person is rejected first, so that the reply ends now. */
    async stop(scope: RunScope, id: string): Promise<boolean> {
        this.drop(`${scope.tenant}/${id}`, 'the person stopped the reply');
        return scope.chats ? scope.chats.stop(id) : false;
    }

    /** Runner #36: an agent chat as its app shows it: what waits for the person (its questions, a call to approve). */
    view(scope: RunScope, id: string): AgentChatView | undefined {
        const record = this.read(scope.tenant, id);
        if (!record) return undefined;
        const open = !!scope.chats?.has(id, undefined);
        // A call kept in the record waits only while someone waits for it (the runner restarted: it is gone).
        const waits = record.approval && this.waiting.has(`${scope.tenant}/${id}/${record.approval.id}`);
        return {
            id: record.id, agent: record.agent, label: record.label, createdAt: record.createdAt, lastActive: record.lastActive, messages: record.messages,
            open, busy: open && !!scope.chats?.isBusy(id),
            ...(record.question ? { question: record.question } : {}),
            ...(waits ? { approval: { id: record.approval!.id, tool: record.approval!.tool, input: record.approval!.input, until: record.approval!.until } } : {}),
        };
    }

    /** The files written or changed in its work area: from its container when it is open and quiet, else as last read. */
    async files(scope: RunScope, id: string): Promise<AgentChatFiles> {
        if (!this.read(scope.tenant, id)) throw new ChatError('no-chat', 404);
        const chats = scope.chats;
        const container = chats?.has(id, undefined) && !chats.isBusy(id) ? chats.containerOf(id) : undefined;
        if (chats && container) {
            const live = await this.readFiles(scope.tenant, id, chats.host, container).catch(() => undefined);
            if (live) return { ...live, live: true };
        }
        try {
            const kept = JSON.parse(readFileSync(join(this.dir(scope.tenant, id), 'files.json'), 'utf8')) as Omit<AgentChatFiles, 'live'>;
            return { ...kept, live: false };
        } catch {
            return { files: [], cut: false, live: false };
        }
    }

    /** Reads its files in its container and keeps them, for when it is closed. */
    private async readFiles(tenant: string, id: string, host: ChatHost, container: string): Promise<Omit<AgentChatFiles, 'live'> | undefined> {
        if (!host.write) return undefined;
        await host.write(container, FILES_SCRIPT_PATH, Buffer.from(FILES_SCRIPT, 'utf8'));
        let out = '';
        const code = await host.exec(container, `node ${FILES_SCRIPT_PATH}`, {}, (chunk) => { out += chunk; });
        if (code !== 0) return undefined;
        const read = JSON.parse(out.slice(out.indexOf('{'))) as { files?: AgentChatFile[]; cut?: boolean };
        const files = { files: Array.isArray(read.files) ? read.files : [], cut: !!read.cut, at: new Date(this.now()).toISOString() };
        mkdirSync(this.dir(tenant, id), { recursive: true, mode: 0o700 });
        writeFileSync(join(this.dir(tenant, id), 'files.json'), JSON.stringify(files), { mode: 0o600 });
        return files;
    }

    /** Closes an agent chat: what it did kept for its next message, or (`forget`) taken away with it. */
    async close(scope: RunScope, id: string, forget = false): Promise<boolean> {
        if (!this.read(scope.tenant, id)) return false;
        const key = `${scope.tenant}/${id}`;
        this.drop(key, 'the chat was closed');
        if (forget) this.forgetting.add(key);
        if (scope.chats?.has(id, undefined)) await scope.chats.close(id);
        this.forgetting.delete(key);
        if (forget) {
            rmSync(this.dir(scope.tenant, id), { recursive: true, force: true });
            this.deps.log('agent chat forgotten', { tenant: scope.tenant, chat: id });
        }
        return true;
    }

    /** Takes away the agent chats kept past their days (one open is left). */
    sweep(isOpen: (tenant: string, id: string) => boolean) {
        const tenants = join(this.deps.dataDir, 'tenants');
        if (!existsSync(tenants)) return;
        for (const tenant of readdirSync(tenants)) {
            const dir = join(tenants, tenant, 'agent-chats');
            if (!existsSync(dir)) continue;
            for (const id of readdirSync(dir)) {
                const record = this.read(tenant, id);
                if (isOpen(tenant, id)) continue;
                if (!record || Date.parse(record.lastActive) + record.keepDays * DAY_MS < this.now()) {
                    rmSync(join(dir, id), { recursive: true, force: true });
                    this.deps.log('agent chat expired', { tenant, chat: id });
                }
            }
        }
    }
}

/** The model of a message as its client gave it; undefined when it gave none. */
function modelOf(value: unknown): ChatModel | undefined {
    const model = value as { provider?: unknown; model?: unknown; variant?: unknown; name?: unknown; effort?: unknown } | undefined;
    if (model === undefined || model === null) return undefined;
    if (typeof model.provider !== 'string' || typeof model.model !== 'string') throw new ChatError('invalid', 400);
    return {
        provider: model.provider, model: model.model,
        ...(typeof model.variant === 'string' ? { variant: model.variant } : {}),
        ...(typeof model.name === 'string' ? { name: model.name } : {}),
        ...(typeof model.effort === 'string' ? { effort: model.effort } : {}),
    };
}
