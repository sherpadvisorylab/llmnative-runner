import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { CLAUDE_CODE, accountKey, accountSecret, candidateEnv, connectedAccounts, opencodeModel, type Candidate } from './providers.ts';
import { CLAUDE_FAMILY, ProviderModelsError, type ProviderModels } from './providerModels.ts';
import { creditOf, paidByOf, readClaudeEvent, readOpencodeEvent, type HarnessSignals, type RunOutcome } from './outcome.ts';
import { SYSTEM_FILE, contextLabel, opencodeConfigWith, type LaunchContext } from './launch.ts';

// The chats of a client with a harness on the runner: Claude Code or opencode, with the accounts of the person (or
// of the tenant). One container per chat; each message runs the harness in it, continuing the conversation of the
// one before, and its reply goes to the client as it comes: text, reasoning, the tools it uses, its end. The tools
// of the client reach the harness as an MCP server in the container (agent/tools-mcp.mjs): each call comes here
// with the token of the chat, goes to the client as an event of the reply (the person approves what needs it, the
// client runs it) and its answer goes back. The harness itself changes nothing: no tool that writes or runs.

export const CHAT_LABEL = 'llmnative.runner.chat';
/** A chat no one wrote to for this long is closed (its container removed). */
export const CHAT_IDLE_MS = 30 * 60_000;
export const CHAT_ID = /^[a-f0-9]{8}$/;
/** The longest message: the brief of an agent carries what it collected (a page, a sitemap, a CSV). */
const MESSAGE_MAX = 1_000_000;
/** Above this a message never goes in a variable of the environment (Linux takes ~128 KB per variable). */
const MESSAGE_IN_ENV_MAX = 100_000;
/** Where a message is written in the container of the chat, read by the harness from there. */
export const CHAT_MESSAGE_FILE = '/tmp/runner-message.txt';

/** What a chat says to the client as it answers, one JSON line each. */
export type ChatEvent =
    | { type: 'text'; text: string }
    /** The reasoning of the model as it is written. */
    | { type: 'reasoning'; text: string }
    | { type: 'step'; id: string; label: string; status: 'running' | 'done' }
    /** `outcome` (3.0): how the message ended, its tokens, the account that paid, the model. */
    | { type: 'done'; outcome?: RunOutcome }
    /** `after` (2.13.1): for a harness stopped as silent, what it was doing last. */
    | { type: 'error'; message: string; outcome?: RunOutcome; after?: string }
    | { type: 'tool-call'; id: string; name: string; input: Record<string, unknown> }
    /** Runner #22: questions with choices of the agent of a chat; the answers come with the next message. */
    | { type: 'question'; id: string; questions: ChatQuestion[] }
    /** Runner #36: a tool of the agent that writes waits for a person to approve it (`POST …/approvals/<id>`). */
    | { type: 'approval'; id: string; tool: string; input: Record<string, unknown>; until: string }
    /** Runner #36: how it was decided: approved (by whom), rejected, or nobody answered in time (`expired`). */
    | { type: 'approval-decided'; id: string; approved: boolean; by?: ChatPerson; reason?: string; expired?: true }
    /** Runner #36: the output of a tool shown as a card (`display: "card"`). */
    | { type: 'tool-result'; id: string; tool: string; output: unknown };

/** Runner #36: a person as the app names them, for a message or a decision: its id and its name. */
export type ChatPerson = { id: string; name?: string };

/** Runner #22: a question of an agent to the person, with its choices. */
export type ChatQuestion = { question: string; header?: string; options?: Array<{ label: string; description?: string }>; multiple?: boolean };

/**
 * A tool of the client the harness may call (the MCP Tool format). `endsTurn`: once the client answered it, the
 * message ends (what the tool gave says it all, e.g. a draft shown as a card).
 */
export type ChatTool = { name: string; description: string; inputSchema: Record<string, unknown>; endsTurn?: boolean };

/** How long a harness may go on after a tool that ends its message, before the message is ended for it. */
export const ENDS_TURN_GRACE_MS = 15_000;
/** How long a call of a tool waits for the client (the approval of the person included). */
export const TOOL_CALL_TIMEOUT_MS = 14 * 60_000;
/**
 * How long a harness may say nothing while it answers, no call of the client waiting: then it is stuck and
 * stopped (Claude Code writes as it reasons and as each tool ends; a call waits for the person on its own).
 */
export const CHAT_SILENCE_MS = 10 * 60_000;
const MCP_SCRIPT = '/usr/local/lib/runner/tools-mcp.mjs';
/** Where the harness of a chat works: an empty folder of its container. */
export const CHAT_WORK_DIR = '/work/chat';

/**
 * The files the person sends with a message (a screenshot, a PDF, a log): at most CHAT_FILES_MAX, each up to
 * CHAT_FILE_MAX_BYTES and all together up to CHAT_FILES_MAX_BYTES, images, PDF, JSON and text only. Written in the
 * container, gone with it.
 */
export const CHAT_FILES_MAX = 5;
export const CHAT_FILE_MAX_BYTES = 5 * 1024 * 1024;
export const CHAT_FILES_MAX_BYTES = 15 * 1024 * 1024;
const CHAT_FILE_TYPES = /^(image\/(png|jpeg|gif|webp)|application\/(pdf|json)|text\/[a-z0-9.+-]{1,40})$/;
export const CHAT_FILES_DIR = '/work/attachments';
export type ChatFile = { name: string; mimeType: string; data: Buffer };

/** The files of a message as the client sends them (name, mimeType, base64): none, the list, or null when one is not allowed. */
export function chatFilesOf(value: unknown): ChatFile[] | null {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value) || value.length > CHAT_FILES_MAX) return null;
    let total = 0;
    const names = new Set<string>();
    const files: ChatFile[] = [];
    for (const item of value as Array<Record<string, unknown>>) {
        const mimeType = String(item?.mimeType ?? '').toLowerCase();
        const base64 = String(item?.base64 ?? '');
        if (!CHAT_FILE_TYPES.test(mimeType) || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) return null;
        const data = Buffer.from(base64, 'base64');
        total += data.length;
        if (!data.length || data.length > CHAT_FILE_MAX_BYTES || total > CHAT_FILES_MAX_BYTES) return null;
        // Its own name, made safe for a path; twice the same: numbered.
        const base = (String(item?.name ?? '').split(/[\\/]/).pop() ?? '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '').slice(0, 100) || 'file';
        let name = base;
        for (let index = 2; names.has(name); index += 1) name = `${index}-${base}`;
        names.add(name);
        files.push({ name, mimeType, data });
    }
    return files;
}

/** What the harness is told of the files of a message: where they are, to read them with its tools. */
export function chatFilesNote(paths: Array<{ path: string; mimeType: string; bytes: number }>): string {
    if (!paths.length) return '';
    const size = (bytes: number) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);
    return [
        '',
        '---',
        'Files the person attached to this message: read each one with your tools before answering (images and PDF too).',
        ...paths.map((file) => `- ${file.path} (${file.mimeType}, ${size(file.bytes)})`),
    ].join('\n');
}

/** Where a chat runs: the provider and the model its harness is given. */
export type ChatModel = { provider: string; model: string; variant?: string; name?: string; effort?: string };

export interface ChatHost {
    /** Starts a container, idle until a message; on the network of the runner, when it has one. */
    start(name: string, image: string, owner: string): Promise<void>;
    /** Runs a command in it with these variables; its output as it comes. */
    exec(name: string, command: string, env: Record<string, string>, onOutput: (chunk: string) => void): Promise<number>;
    /** Stops the harness answering in it (a message stopped by the person, or stuck): its exec then ends. */
    interrupt?(name: string): Promise<void>;
    /** Writes a file in it (the files of a message, a long prompt); its folder made first. */
    write?(name: string, path: string, data: Buffer): Promise<void>;
    /** 2.8: unpacks a tar in a folder of it (the work area of a session, the skills of a package). */
    copyIn?(name: string, dir: string, tar: Buffer): Promise<void>;
    /** 2.8: a folder of it as a tar (the work area of a session, kept for its next run); null when it cannot. */
    copyOut?(name: string, dir: string): Promise<Buffer | null>;
    remove(name: string): Promise<void>;
}

export type AgentLimits = { memory?: string; cpus?: number };

/** The `docker run` of the container of a chat: its network, its limits, nothing else of the runner. */
export function chatContainerArgs(name: string, image: string, owner: string, network: string | undefined, limits: AgentLimits): string[] {
    return [
        'run', '-d', '--name', name, '--label', `${CHAT_LABEL}=${owner}`,
        ...(network ? ['--network', network] : []),
        ...(limits.memory ? ['--memory', limits.memory] : []),
        ...(limits.cpus ? ['--cpus', String(limits.cpus)] : []),
        '--entrypoint', 'sleep', image, 'infinity',
    ];
}

/**
 * The containers of the chats, through the Docker socket; the values of the variables never on a command line.
 * 2.14: the limits may be a function, read at each container started (those of the platform, `limits.ts`).
 */
export function dockerChatHost(command = 'docker', network?: string, limits: AgentLimits | (() => AgentLimits) = {}): ChatHost {
    const run = (args: string[], env: Record<string, string> = {}, onOutput?: (chunk: string) => void) => new Promise<number>((resolve) => {
        const child = spawn(command, args, { env: { PATH: process.env.PATH, DOCKER_HOST: process.env.DOCKER_HOST, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
        child.stdout.on('data', (chunk: Buffer) => onOutput?.(chunk.toString('utf8')));
        child.stderr.on('data', (chunk: Buffer) => onOutput?.(chunk.toString('utf8')));
        child.on('error', () => resolve(127));
        child.on('close', (code) => resolve(code ?? 1));
    });
    return {
        async start(name, image, owner) {
            const code = await run(chatContainerArgs(name, image, owner, network, typeof limits === 'function' ? limits() : limits));
            if (code !== 0) throw new Error('the container did not start');
        },
        exec: (name, script, env, onOutput) => run(['exec', ...Object.keys(env).flatMap((key) => ['-e', key]), name, 'bash', '-lc', script], env, onOutput),
        // The harness and what it started (the MCP server of the tools); the container stays for the next message.
        async interrupt(name) {
            // Every process of the container but its first (sleep infinity). No pkill nor ps in the image: kill -1 is in every shell.
            await run(['exec', name, 'sh', '-c', 'kill -TERM -1 2>/dev/null; sleep 2; kill -KILL -1 2>/dev/null; true']);
        },
        async remove(name) {
            await run(['rm', '-f', name]);
        },
        // 2.8: a tar through `docker cp`, in and out; the folder made first, owned by the user of the harness.
        copyIn: (name, dir, tar) => new Promise<void>((resolve, reject) => {
            void run(['exec', '-u', '0', name, 'sh', '-c', 'mkdir -p "$1" && chmod 777 "$1"', 'sh', dir]).then(() => {
                const child = spawn(command, ['cp', '-', `${name}:${dir}`], { env: { PATH: process.env.PATH, DOCKER_HOST: process.env.DOCKER_HOST }, stdio: ['pipe', 'ignore', 'ignore'] });
                child.on('error', reject);
                // Runner #22: `docker cp` makes them root's; given back to the user of the harness, who works on them.
                child.on('close', (code) => (code === 0
                    ? void run(['exec', '-u', '0', name, 'sh', '-c', 'chown -R "$(stat -c %u:%g /work 2>/dev/null || echo 10001:10001)" "$1" 2>/dev/null; true', 'sh', dir]).then(() => resolve())
                    : reject(new Error('the files could not be copied'))));
                child.stdin.end(tar);
            });
        }),
        copyOut: (name, dir) => new Promise<Buffer | null>((resolve) => {
            const child = spawn(command, ['cp', `${name}:${dir}/.`, '-'], { env: { PATH: process.env.PATH, DOCKER_HOST: process.env.DOCKER_HOST }, stdio: ['ignore', 'pipe', 'ignore'] });
            const chunks: Buffer[] = [];
            child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
            child.on('error', () => resolve(null));
            child.on('close', (code) => resolve(code === 0 ? Buffer.concat(chunks) : null));
        }),
        // Through the standard input of the exec: a file of some MB fits no variable; the path an argument, never code.
        write: (name, path, data) => new Promise<void>((resolve, reject) => {
            const child = spawn(command, ['exec', '-i', name, 'sh', '-c', 'mkdir -p "$(dirname "$1")" && cat > "$1"', 'sh', path], { env: { PATH: process.env.PATH, DOCKER_HOST: process.env.DOCKER_HOST }, stdio: ['pipe', 'ignore', 'ignore'] });
            child.on('error', reject);
            child.on('close', (code) => (code === 0 ? resolve() : reject(new Error('the file could not be written'))));
            child.stdin.end(data);
        }),
    };
}

/**
 * The harness, on the message in RUNNER_PROMPT or, `input: 'file'`, in CHAT_MESSAGE_FILE (a long one: the brief of an
 * agent); no tool that writes or runs commands. With the tools of the client, its MCP server: for Claude Code a file
 * written from RUNNER_MCP (the token of the chat never on a command line), for opencode its configuration in
 * OPENCODE_CONFIG_CONTENT. opencode takes a message too long for an argument as an attached file.
 */
export function chatScript(engine: 'claude-code' | 'opencode', continued: boolean, tools = false, input: 'env' | 'file' | 'attach' = 'env', system = false, files = false, prepared = false): string {
    if (engine === 'claude-code') {
        // The subscription, never an API key; the prompt from stdin (the list of tools would take it).
        const mcp = tools ? `umask 077 && printf '%s' "$RUNNER_MCP" > /tmp/tools-mcp.json && ` : '';
        // 2.10: a container prepared by a workflow: the agent works with its own commands (Bash) and edits its files.
        const allowed = [...(tools ? ['mcp__tools'] : []), ...(prepared ? ['Bash', 'Edit', 'Write', 'NotebookEdit'] : [])];
        const allow = `${tools ? ' --mcp-config /tmp/tools-mcp.json' : ''}${allowed.length ? ` --allowedTools ${allowed.join(' ')}` : ''}`;
        const disallowed = prepared ? '' : ` --disallowedTools ${files ? 'Bash' : 'Edit Write NotebookEdit Bash'}`;
        const message = input === 'env' ? `printf '%s' "$RUNNER_PROMPT"` : `cat ${CHAT_MESSAGE_FILE}`;
        // The files of the messages are outside the folder of the chat: Claude Code reads only where it is let (--add-dir).
        // The system prompt of the message (2.3) from its file, apart from the message.
        const instructions = system ? ` --append-system-prompt-file ${SYSTEM_FILE}` : '';
        return `mkdir -p ${CHAT_FILES_DIR} ${CHAT_WORK_DIR} && cd ${CHAT_WORK_DIR} && ${mcp}${message} | env -u ANTHROPIC_API_KEY -u RUNNER_MCP DISABLE_AUTOUPDATER=1 claude -p --output-format stream-json --verbose --include-partial-messages --model "$RUNNER_MODEL"\${RUNNER_EFFORT:+ --effort "$RUNNER_EFFORT"}${continued ? ' --continue' : ''}${instructions}${allow} --add-dir ${CHAT_FILES_DIR}${disallowed}`;
    }
    const message = input === 'env' ? '"$RUNNER_PROMPT"' : input === 'attach' ? `-f ${CHAT_MESSAGE_FILE} "Answer the message in the attached file."` : `"$(cat ${CHAT_MESSAGE_FILE})"`;
    // Its JSON events (3.0): the text part by part, the tokens of each step, an error said as one.
    return `mkdir -p ${CHAT_WORK_DIR} && cd ${CHAT_WORK_DIR} && opencode run --format json${system ? ' --agent runner' : ''} --model "$RUNNER_MODEL"\${RUNNER_VARIANT:+ --variant "$RUNNER_VARIANT"}${continued ? ' --continue' : ''} ${message}`;
}

/** The variables of a message that give the harness its permissions and, with tools, the MCP server of the client. */
export function chatConfig(engine: 'claude-code' | 'opencode', tools: { list: ChatTool[]; url: string; token: string } | undefined, system = false, files = false, prepared = false): Record<string, string> {
    // The harness sees the tools as MCP has them; what the runner keeps of them (endsTurn) stays here.
    const environment = tools ? { RUNNER_TOOLS: JSON.stringify(tools.list.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))), RUNNER_TOOLS_URL: tools.url, RUNNER_TOOLS_TOKEN: tools.token } : undefined;
    if (engine === 'claude-code') {
        return environment ? { RUNNER_MCP: JSON.stringify({ mcpServers: { tools: { command: 'node', args: [MCP_SCRIPT], env: environment } } }) } : {};
    }
    return {
        OPENCODE_CONFIG_CONTENT: JSON.stringify(opencodeConfigWith({
            permission: { edit: files || prepared ? 'allow' : 'deny', bash: prepared ? 'allow' : 'deny' },
            ...(environment ? { mcp: { tools: { type: 'local', command: ['node', MCP_SCRIPT], environment } } } : {}),
        }, system)),
    };
}

/** The colours and moves of a terminal, out of a text. */
const ESCAPES = /\u001b\][^\u0007]*\u0007|\u001b\[[0-?]*[ -/]*[@-~]|\u001b[()][0-9A-Za-z]|\u001b[@-_]|\r/g;

/** What a tool did, in a few words: its name and what it was given. */
const toolLabel = (name: string, input: Record<string, unknown> | undefined) => {
    // 2.13.1: a command by its first line, anything like a token masked.
    const command = typeof input?.command === 'string' ? input.command.split('\n')[0]!.replace(/sk-ant\S*|[A-Za-z0-9_\-]{32,}/g, '***') : '';
    const detail = input?.file_path ?? input?.path ?? input?.pattern ?? input?.url ?? input?.query ?? command;
    return `${name}${detail ? ` ${String(detail)}` : ''}`.slice(0, 200);
};

/** 2.13.1: what a harness stopped as silent was doing last, for its error and the log. */
export function silentAfter(last: HarnessSignals['last']): string {
    if (!last) return 'before it said anything';
    if (last.what === 'model') return 'waiting for the model (a step started, nothing came back)';
    if (last.what === 'running') return `running ${last.label}`;
    if (last.what === 'ran') return `after ${last.label} ended (then nothing: the model, or a command that says nothing until it ends)`;
    return 'after the end of a step';
}

/**
 * Reads the output of a harness as events for the client: the stream-json of Claude Code (its text as it is
 * written, its tools, its end), or the text of opencode as it comes.
 */
export function chatReader(engine: 'claude-code' | 'opencode', emit: (event: ChatEvent) => void) {
    let buffer = '';
    let ended = false;
    let wrote = false;
    /** What the harness said in a structured way: the tokens, a limit that refused the message, its error (3.0). */
    const signals: HarnessSignals = {};
    /** The tools said as steps: their end is said too. */
    const shown = new Set<string>();
    /** The end of the text of Claude Code said so far: where a new block of it starts. */
    let said = '';
    const emitText = (text: string) => {
        if (!text) return;
        emit({ type: 'text', text });
        said = (said + text).slice(-2);
        wrote = true;
    };
    const line = (raw: string) => {
        if (engine !== 'claude-code') {
            // Its JSON events; a line that is not one (an older opencode) is its text.
            let event: Record<string, any> | undefined;
            if (raw.trim().startsWith('{')) {
                try {
                    event = JSON.parse(raw);
                } catch {
                    event = undefined;
                }
            }
            if (event && typeof event.type === 'string') {
                const before = signals.text?.length ?? 0;
                readOpencodeEvent(event, signals);
                if (event.type === 'step_start') signals.last = { what: 'model' };
                else if (event.type === 'step_finish') signals.last = { what: 'step-end' };
                if (event.type === 'tool_use' && event.part?.type === 'tool') {
                    // 2.13.1: a command of opencode, said once it ended (it says nothing while it runs): a step, as Claude Code's.
                    const id = String(event.part.callID ?? event.part.id ?? `tool-${shown.size}`);
                    const label = toolLabel(String(event.part.tool ?? 'tool'), event.part.state?.input);
                    shown.add(id);
                    emit({ type: 'step', id, label, status: 'running' });
                    emit({ type: 'step', id, label: '', status: 'done' });
                    signals.last = { what: 'ran', label };
                } else if (event.type === 'text' && signals.text && signals.text.length > before) {
                    emit({ type: 'text', text: signals.text.slice(before) });
                    wrote = true;
                } else if (event.type === 'reasoning' && typeof event.part?.text === 'string') {
                    emit({ type: 'reasoning', text: event.part.text });
                } else if (event.type === 'error') {
                    ended = true;
                    emit({ type: 'error', message: String(signals.errorMessage ?? 'error').slice(0, 500) });
                }
                return;
            }
            const text = raw.replace(ESCAPES, '');
            if (text.trim() && !/^\s*>\s*(build|plan)\b/.test(text)) {
                emit({ type: 'text', text: `${text}\n` });
                wrote = true;
            }
            return;
        }
        let event: Record<string, any>;
        try {
            event = JSON.parse(raw);
        } catch {
            return;
        }
        readClaudeEvent(event, signals);
        if (event.type === 'stream_event' && event.event?.type === 'content_block_start' && event.event.content_block?.type === 'text') {
            // A new block of text after one already written (the text before a tool, then the one after it): a new
            // paragraph, not glued to the end of the other.
            if (wrote && !said.endsWith('\n\n')) emitText(said.endsWith('\n') ? '\n' : '\n\n');
        } else if (event.type === 'stream_event' && event.event?.type === 'content_block_delta' && event.event.delta?.type === 'text_delta') {
            emitText(String(event.event.delta.text ?? ''));
        } else if (event.type === 'stream_event' && event.event?.type === 'content_block_delta' && event.event.delta?.type === 'thinking_delta') {
            emit({ type: 'reasoning', text: String(event.event.delta.thinking ?? '') });
        } else if (event.type === 'assistant') {
            for (const block of event.message?.content ?? []) {
                // The tools of the client are said by the client as it runs them; looking them up is no step.
                const name = String(block.name ?? '');
                if (block.type !== 'tool_use' || name.startsWith('mcp__tools__') || name === 'ToolSearch') continue;
                shown.add(String(block.id));
                const label = toolLabel(name, block.input);
                emit({ type: 'step', id: String(block.id), label, status: 'running' });
                signals.last = { what: 'running', label };
            }
        } else if (event.type === 'user') {
            for (const block of event.message?.content ?? []) {
                if (block.type === 'tool_result' && shown.has(String(block.tool_use_id))) {
                    emit({ type: 'step', id: String(block.tool_use_id), label: '', status: 'done' });
                    signals.last = { what: 'model' };
                }
            }
        } else if (event.type === 'result') {
            ended = true;
            // A reply that is an error (a limit of the subscription, a refused model): said as one.
            if (event.is_error) emit({ type: 'error', message: String(event.result ?? event.subtype ?? 'error').slice(0, 500) });
            else {
                if (!wrote && typeof event.result === 'string') emit({ type: 'text', text: event.result });
                emit({ type: 'done' });
            }
        }
    };
    return {
        /** What the harness said in a structured way, so far. */
        signals,
        push(chunk: string) {
            buffer += chunk;
            const lines = buffer.split('\n');
            buffer = lines.pop() ?? '';
            for (const raw of lines) line(raw);
        },
        /** The end of the output: what is left read, and an end said if the harness did not say one. */
        end(code: number, tail: string) {
            if (buffer) line(buffer);
            buffer = '';
            if (ended) return;
            if (code === 0) emit({ type: 'done' });
            else emit({ type: 'error', message: (tail.replace(ESCAPES, '').trim().split('\n').slice(-3).join(' ') || `exit ${code}`).replace(/sk-ant\S*|[A-Za-z0-9_\-]{32,}/g, '***').slice(0, 500) });
        },
    };
}

type Chat = {
    /** The app and project the chat is for, as the client labelled it: for the log only. */
    label: { app?: string; project?: string };
    id: string;
    /** The person it belongs to (none: the tenant). */
    user?: string;
    container: string;
    messages: number;
    busy: boolean;
    lastActive: number;
    /** The tools of the client for it, and the token its MCP server calls back with. */
    tools: ChatTool[];
    token: string;
    /** Where the events of the message being answered go; none between messages. */
    emit?: (event: ChatEvent) => void;
    /** The calls of tools waiting for the client. */
    calls: Map<string, (answer: { result?: unknown; isError?: boolean }) => void>;
    /** Why the message being answered was stopped: by the person (or its stream went away), silent too long, or ended after a tool that ends it. */
    stopped?: 'silent' | 'stopped' | 'ended';
    /** 2.8: the harness may write files in its folder (an agent of a package working in its area). */
    files?: boolean;
    /** 2.10: its container prepared by a workflow: these variables in its environment, these values never said. */
    prepared?: { env: Record<string, string>; secret: string[] };
    /** Runner #22: what is kept of it before its container goes (the work area of an agent chat). */
    beforeClose?: () => Promise<void>;
};

/** 2.10: the repository a workflow gives the container of its agent (`prepare`): `tokenEnv` and `username` checked by their form. */
export type ChatRepository = { url: string; ref?: string; tokenEnv?: string; username?: string };

/**
 * 2.10: clones a repository in the work area of a chat. The token is read by a credential helper from the variable that
 * holds it (the helper names the variable, never the value): not in the URL, not in `.git/config`, not in a log. The
 * address and the branch come in variables, never in the code of the script.
 */
export function cloneScript(repository: ChatRepository): string {
    const helper = repository.tokenEnv
        ? `git config --global credential.helper '!f() { test "$1" = get || exit 0; echo "username=${repository.username ?? 'x-access-token'}"; echo "password=$${repository.tokenEnv}"; }; f' && `
        : '';
    return [
        `set -e; mkdir -p ${CHAT_WORK_DIR} && cd ${CHAT_WORK_DIR}`,
        `${helper}git clone -q ${repository.ref ? '--branch "$RUNNER_REPO_REF" ' : ''}-- "$RUNNER_REPO_URL" .`,
        // The skills of the package (.claude/skills) are not part of the repository.
        `printf '%s\\n' .claude/skills/ >> .git/info/exclude`,
    ].join('\n');
}

export type Keys = { env: Record<string, string>; accounts: Record<string, Array<{ id: string; label?: string }>> };

export type ChatDeps = {
    tenant: string;
    /** 2.29 (#53): the models of the provider, read from it: a family of Claude runs as its latest id. */
    models?: Pick<ProviderModels, 'resolveClaude'>;
    image: string;
    host: ChatHost;
    /** The keys a chat of this person runs with (theirs first, then the tenant's), and the accounts of each provider. */
    keys: (user?: string) => Keys;
    log: (line: string, details?: Record<string, unknown>) => void;
    /** The accounts out of credit (`provider#account`), shared with the answers: skipped, and those found out told. */
    credit?: { exhausted: (key: string) => boolean; spent: (key: string, until: number) => void };
    now?: () => number;
    /** Where the MCP server of a chat calls the runner back, from the container; none: no tools. */
    toolsUrl?: (chatId: string) => string;
    /** Chats open at once for this tenant; past them a new one is refused (busy). */
    maxChats?: number;
};

/** The tools of the client as it gives them: a few, named plainly, small. */
const toolsOf = (value: unknown): ChatTool[] => {
    if (!Array.isArray(value) || value.length > 40 || JSON.stringify(value).length > 100_000) return [];
    return value.flatMap((tool) => {
        const entry = tool as Partial<ChatTool>;
        return typeof entry?.name === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(entry.name) && typeof entry.description === 'string' && entry.inputSchema && typeof entry.inputSchema === 'object'
            ? [{ name: entry.name, description: entry.description.slice(0, 2000), inputSchema: entry.inputSchema, ...(entry.endsTurn === true ? { endsTurn: true } : {}) }]
            : [];
    });
};

export class ChatError extends Error {
    readonly status: number;

    constructor(message: string, status: number) {
        super(message);
        this.status = status;
    }
}

/** The chats of one tenant. */
export class ServerChats {
    private readonly chats = new Map<string, Chat>();
    private readonly deps: ChatDeps;
    private readonly now: () => number;

    constructor(deps: ChatDeps) {
        this.deps = deps;
        this.now = deps.now ?? (() => Date.now());
    }

    /** A chat of a person (or of the tenant): its container started, idle until a message. */
    async start(id: string, user: string | undefined, tools?: unknown, label: { app?: string; project?: string } = {}, options: { files?: boolean; prepared?: { env: Record<string, string>; secret: string[] }; continued?: boolean; beforeClose?: () => Promise<void> } = {}): Promise<{ id: string }> {
        if (!CHAT_ID.test(id)) throw new ChatError('invalid', 400);
        const existing = this.chats.get(id);
        if (existing) {
            if (existing.user !== user) throw new ChatError('no-chat', 404);
            return { id };
        }
        // Full: the person's idle chat used least lately makes room (their conversation is not lost: the client sends
        // it again from its start); the chats of others, and one answering, never.
        if (this.chats.size >= (this.deps.maxChats ?? 6) && !(await this.closeIdle(user))) throw new ChatError('busy', 429);
        const container = `runner-chat-${this.deps.tenant}-${id}`;
        // One left by a runner before this one (an update, a restart) under the same name: gone first, or Docker
        // refuses the new one. Its conversation is not lost: the client sends the chat again from its start.
        await this.deps.host.remove(container).catch(() => undefined);
        await this.deps.host.start(container, this.deps.image, this.deps.tenant).catch(() => {
            throw new ChatError('failed', 502);
        });
        this.chats.set(id, { id, ...(user ? { user } : {}), label, container, messages: options.continued ? 1 : 0, busy: false, lastActive: this.now(), tools: this.deps.toolsUrl ? toolsOf(tools) : [], token: randomBytes(24).toString('hex'), calls: new Map(), ...(options.files ? { files: true } : {}), ...(options.prepared ? { prepared: options.prepared } : {}), ...(options.beforeClose ? { beforeClose: options.beforeClose } : {}) });
        this.deps.log('chat started', { tenant: this.deps.tenant, chat: id, ...(user ? { user } : {}), ...label });
        return { id };
    }

    /** 2.10: the values of a chat never said (those its workflow marked secret). */
    secretsOf(id: string): string[] {
        const prepared = this.chats.get(id)?.prepared;
        return prepared ? prepared.secret.map((name) => prepared.env[name]).filter((value): value is string => typeof value === 'string' && value.length > 0) : [];
    }

    /** 2.10: the repository its workflow gave, cloned in the work area of a chat; false when it could not be (nothing said of why). */
    async clone(id: string, repository: ChatRepository, env: Record<string, string> = {}): Promise<boolean> {
        const chat = this.chats.get(id);
        if (!chat) return false;
        const code = await this.deps.host.exec(chat.container, cloneScript(repository), {
            ...(chat.prepared?.env ?? {}),
            // Runner #22: variables for the clone only (the token of an agent chat), in no message after it.
            ...env,
            RUNNER_REPO_URL: repository.url,
            ...(repository.ref ? { RUNNER_REPO_REF: repository.ref } : {}),
        }, () => undefined).catch(() => 1);
        this.deps.log(code === 0 ? 'chat repository cloned' : 'chat repository not cloned', { tenant: this.deps.tenant, chat: id, ...(code === 0 ? {} : { code }) });
        return code === 0;
    }

    /** 2.8: the container of a chat (to copy files in and out of it). */
    containerOf(id: string): string | undefined {
        return this.chats.get(id)?.container;
    }

    /** Whether a chat can take tools (the runner knows where its containers call it back). */
    get takesTools(): boolean {
        return !!this.deps.toolsUrl;
    }

    get host(): ChatHost {
        return this.deps.host;
    }

    /** Runner #22: whether a chat is answering now. */
    isBusy(id: string): boolean {
        return !!this.chats.get(id)?.busy;
    }

    /** Whether a chat is there for this person. */
    has(id: string, user: string | undefined): boolean {
        const chat = this.chats.get(id);
        return !!chat && chat.user === user;
    }

    /** How many chats are open, and how many are answering now. */
    get load(): { open: number; busy: number } {
        const all = [...this.chats.values()];
        return { open: all.length, busy: all.filter((chat) => chat.busy).length };
    }

    /**
     * A message of the person, answered by the harness of `model` in the chat; its events as they come. With `tools`
     * (2.1) the tools of the chat become these, for this message and the next ones (the person moved to another page
     * of the app); without, the chat keeps the ones it had.
     */
    async send(id: string, text: string, model: ChatModel, emit: (event: ChatEvent) => void, files: ChatFile[] = [], tools?: unknown, launch: { context?: LaunchContext; system?: string } = {}): Promise<void> {
        const chat = this.chats.get(id);
        if (!chat) throw new ChatError('no-chat', 404);
        if (chat.busy) throw new ChatError('busy', 409);
        if (!text.trim() || text.length > MESSAGE_MAX) throw new ChatError('invalid', 400);
        // A long message without a way to write it in the container would not fit in a variable of the environment.
        if (text.length > MESSAGE_IN_ENV_MAX && !this.deps.host.write) throw new ChatError('invalid', 400);
        if (files.length && !this.deps.host.write) throw new ChatError('no-files', 400);
        const { env, accounts } = this.deps.keys(chat.user);
        const all = connectedAccounts(env, accounts)[model.provider] ?? [];
        if (!all.length) throw new ChatError('no-provider', 409);
        // Its accounts in their order, those out of credit left out: the next one when one runs out.
        const usable = all.filter((account) => !this.deps.credit?.exhausted(accountKey(model.provider, account)));
        if (!usable.length) throw new ChatError('no-credit', 409);
        const engine = model.provider === CLAUDE_CODE ? 'claude-code' : 'opencode';
        // How much Claude Code reasons; opencode by the variant of the model.
        const effort = engine === 'claude-code' && model.effort && /^(low|medium|high|xhigh|max)$/.test(model.effort) ? model.effort : undefined;
        chat.busy = true;
        // The same checks as at the start of the chat; the MCP server is written again for each message, nothing restarts.
        if (tools !== undefined) chat.tools = this.deps.toolsUrl ? toolsOf(tools) : [];
        // The files of the message in the container, each message in a folder of its own; the harness told where.
        if (files.length) {
            const folder = `${CHAT_FILES_DIR}/${chat.messages + 1}`;
            try {
                for (const file of files) await this.deps.host.write!(chat.container, `${folder}/${file.name}`, file.data);
            } catch {
                chat.busy = false;
                throw new ChatError('files', 502);
            }
            text += chatFilesNote(files.map((file) => ({ path: `${folder}/${file.name}`, mimeType: file.mimeType, bytes: file.data.length })));
            this.deps.log('chat files', { tenant: this.deps.tenant, chat: id, files: files.length, bytes: files.reduce((sum, file) => sum + file.data.length, 0) });
        }
        chat.emit = emit;
        chat.lastActive = this.now();
        const offered = chat.tools.length && this.deps.toolsUrl ? { list: chat.tools, url: this.deps.toolsUrl(chat.id), token: chat.token } : undefined;
        // The system prompt of the message (2.3) in its file; a host that cannot write one cannot take it.
        const system = !!launch.system;
        if (system) {
            try {
                if (!this.deps.host.write) throw new Error('no write');
                await this.deps.host.write(chat.container, SYSTEM_FILE, Buffer.from(launch.system!, 'utf8'));
            } catch {
                chat.busy = false;
                throw new ChatError(this.deps.host.write ? 'failed' : 'invalid', this.deps.host.write ? 502 : 400);
            }
        }
        // The message in a file of the container (read by the harness), never in a variable when it is long or the
        // container can take a file: the brief of an agent may be far longer than a variable of the environment holds.
        let input: 'env' | 'file' | 'attach' = 'env';
        if (this.deps.host.write) {
            try {
                await this.deps.host.write(chat.container, CHAT_MESSAGE_FILE, Buffer.from(text, 'utf8'));
                input = engine === 'opencode' && Buffer.byteLength(text, 'utf8') > MESSAGE_IN_ENV_MAX ? 'attach' : 'file';
            } catch {
                chat.busy = false;
                throw new ChatError('failed', 502);
            }
        }
        // Each message said in the log: where it runs, how it ended and how long it took. Never what it says.
        const began = this.now();
        this.deps.log('chat message', { tenant: this.deps.tenant, chat: id, ...chat.label, ...contextLabel(launch.context), provider: model.provider, model: model.model, ...(effort ? { effort } : {}), ...(model.variant ? { variant: model.variant } : {}) });
        // A harness that says nothing for long, no call of the client waiting for the person, is stuck: stopped, and said.
        let heard = this.now();
        chat.stopped = undefined;
        const watch = setInterval(() => {
            if (chat.calls.size) heard = this.now();
            else if (!chat.stopped && this.now() - heard > CHAT_SILENCE_MS) void this.interrupt(chat, 'silent');
        }, 30_000);
        try {
            for (const [index, account] of usable.entries()) {
                // 2.29 (#53): a family of Claude launched as its latest id, read from the provider with this account;
                // no listing, no message (never a guess).
                let launched = model.model;
                if (engine !== 'opencode' && CLAUDE_FAMILY.test(model.model)) {
                    const found = await this.claudeModel(model.model, accountSecret(CLAUDE_CODE, account, env));
                    if (typeof found !== 'string') {
                        emit({ type: 'error', message: found.error, outcome: { status: 'failed', paidBy: paidByOf(model.provider, account), model: model.model } });
                        break;
                    }
                    launched = found;
                }
                const candidate: Candidate = { provider: model.provider, model: engine === 'opencode' ? opencodeModel(model.provider, model.model) : launched, ...(model.variant ? { variant: model.variant } : {}), name: model.name ?? model.model, account };
                const keys = candidateEnv(candidate, effort, env);
                let tail = '';
                // Its end (done, error) held back until it is known whether the account ran out of credit: then the
                // message runs again on the next one, the person seeing only the reply.
                let shown = false;
                let ending: ChatEvent | undefined;
                const reader = chatReader(engine, (event) => {
                    if (event.type === 'done' || event.type === 'error') ending = event;
                    else {
                        shown = true;
                        emit(event);
                    }
                });
                const code = await this.deps.host.exec(chat.container, chatScript(engine, chat.messages > 0, !!offered, input, system, !!chat.files, !!chat.prepared), { ...(chat.prepared?.env ?? {}), ...keys, ...chatConfig(engine, offered, system, !!chat.files, !!chat.prepared), ...(input === 'env' ? { RUNNER_PROMPT: text } : {}), ...(launch.context ? { RUNNER_CONTEXT: JSON.stringify(launch.context) } : {}) }, (chunk) => {
                    heard = this.now();
                    tail = (tail + chunk).slice(-4000);
                    reader.push(chunk);
                });
                if (!chat.stopped) reader.end(code, tail);
                const credit = !chat.stopped && !shown && ending?.type === 'error' ? creditOf(reader.signals, tail, this.now()) : undefined;
                const usage = reader.signals.usage;
                // 2.28 (#51): the model a family of Claude ran as, said with the outcome of this message.
                const resolvedModel = engine !== 'opencode' && launched !== model.model ? launched : undefined;
                this.deps.log('chat answered', {
                    tenant: this.deps.tenant, chat: id, ...chat.label, code, seconds: Math.round((this.now() - began) / 1000), account: account.id,
                    ...(chat.stopped ? { stopped: chat.stopped } : {}),
                    ...(chat.stopped === 'silent' ? { silentAfter: silentAfter(reader.signals.last) } : {}),
                    ...(usage ? { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens } : {}),
                    ...(credit ? { outOfCreditUntil: new Date(credit.until).toISOString(), creditFrom: credit.from } : {}),
                    ...(code !== 0 && !chat.stopped ? { tail: this.secretsOf(id).reduce((text, secret) => text.split(secret).join('***'), tail).replace(/sk-ant-[A-Za-z0-9_-]+/g, '[token]').slice(-300) } : {}),
                });
                // The outcome of the message (3.0): how it ended, its tokens, the account that paid, the model.
                const outcome = (status: RunOutcome['status'], until?: number): RunOutcome => ({
                    status, ...(usage ? { usage } : {}), paidBy: paidByOf(model.provider, account), model: engine === 'opencode' ? candidate.model : model.model, ...(resolvedModel ? { resolvedModel } : {}),
                    ...(until ? { until: new Date(until).toISOString() } : {}),
                });
                if (credit !== undefined) {
                    // Out of credit: this account skipped (by the answers too) until it may have some again; the next one.
                    this.deps.credit?.spent(accountKey(model.provider, account), credit.until);
                    if (index < usable.length - 1) continue;
                    // The last one: the client is told until when, to offer another model.
                    emit({ type: 'error', message: `no-credit:${new Date(credit.until).toISOString()}`, outcome: outcome('no-credit', credit.until) });
                    break;
                }
                if (chat.stopped === 'silent') emit({ type: 'error', message: 'silent', after: silentAfter(reader.signals.last), outcome: outcome('failed') });
                else if (chat.stopped === 'stopped' || chat.stopped === 'ended') emit({ type: 'done', outcome: outcome('stopped') });
                else if (ending?.type === 'done') emit({ type: 'done', outcome: outcome('ok') });
                else if (ending?.type === 'error') emit({ ...ending, outcome: outcome('failed') });
                break;
            }
            chat.messages += 1;
        } finally {
            clearInterval(watch);
            chat.busy = false;
            chat.emit = undefined;
            // The calls still waiting end with the message.
            for (const answer of chat.calls.values()) answer({ result: 'The message ended before the client answered.', isError: true });
            chat.calls.clear();
            chat.lastActive = this.now();
        }
    }

    /** The full id of a family of Claude from the listing of the provider, or the error said to the client. */
    private async claudeModel(family: string, token: string | undefined): Promise<string | { error: 'models-unavailable' | 'no-model' }> {
        if (!this.deps.models || !token) return { error: 'models-unavailable' };
        try {
            return (await this.deps.models.resolveClaude(family, token)) ?? { error: 'no-model' };
        } catch (error) {
            if (!(error instanceof ProviderModelsError)) throw error;
            this.deps.log('models unavailable', { tenant: this.deps.tenant, provider: error.provider, detail: error.detail });
            return { error: 'models-unavailable' };
        }
    }

    /** Stops the message a chat is answering (the person stopped it, or its stream went away): its harness ended. */
    async stop(id: string): Promise<boolean> {
        const chat = this.chats.get(id);
        if (!chat?.busy || chat.stopped) return false;
        await this.interrupt(chat, 'stopped');
        return true;
    }

    private async interrupt(chat: { container: string; stopped?: 'silent' | 'stopped' | 'ended' }, why: 'silent' | 'stopped' | 'ended'): Promise<void> {
        chat.stopped = why;
        this.deps.log('chat interrupted', { chat: chat.container, why });
        await this.deps.host.interrupt?.(chat.container).catch(() => undefined);
    }

    /**
     * A call of a tool of the client by the harness of a chat (its MCP server, with the token of the chat): sent
     * to the client with the reply being written, answered when the client says what it gave.
     */
    async callTool(id: string, token: string, name: string, input: Record<string, unknown>): Promise<{ result?: unknown; isError?: boolean }> {
        const chat = this.chats.get(id);
        const expected = Buffer.from(chat?.token ?? '');
        const given = Buffer.from(token);
        if (!chat || expected.length !== given.length || !timingSafeEqual(expected, given)) throw new ChatError('bad token', 401);
        if (!chat.tools.some((tool) => tool.name === name)) throw new ChatError('unknown tool', 404);
        if (!chat.emit) throw new ChatError('no message', 409);
        const callId = randomBytes(6).toString('hex');
        const asked = this.now();
        const answered = new Promise<{ result?: unknown; isError?: boolean }>((resolve) => {
            const timer = setTimeout(() => {
                chat.calls.delete(callId);
                resolve({ result: 'The client did not answer in time.', isError: true });
            }, TOOL_CALL_TIMEOUT_MS);
            chat.calls.set(callId, (answer) => {
                clearTimeout(timer);
                chat.calls.delete(callId);
                this.deps.log('chat tool answered', { tenant: this.deps.tenant, chat: id, tool: name, seconds: Math.round((this.now() - asked) / 1000), ...(answer.isError ? { error: true } : {}) });
                resolve(answer);
                // A tool that ends the message (a draft shown as a card): the harness has a moment to close it, then
                // the message is ended for it, what it wrote kept.
                if (!answer.isError && chat.tools.find((tool) => tool.name === name)?.endsTurn) {
                    setTimeout(() => {
                        if (chat.busy && !chat.stopped) void this.interrupt(chat, 'ended');
                    }, ENDS_TURN_GRACE_MS).unref?.();
                }
            });
        });
        chat.lastActive = this.now();
        chat.emit({ type: 'tool-call', id: callId, name, input });
        this.deps.log('chat tool called', { tenant: this.deps.tenant, chat: id, tool: name });
        return answered;
    }

    /** What the client gave for a call of a tool; false when no call waits with that id. */
    answerTool(id: string, user: string | undefined, callId: string, answer: { result?: unknown; isError?: boolean }): boolean {
        if (!this.has(id, user)) return false;
        const resolve = this.chats.get(id)?.calls.get(callId);
        if (!resolve) return false;
        resolve(answer);
        return true;
    }

    async close(id: string): Promise<boolean> {
        const chat = this.chats.get(id);
        if (!chat) return false;
        this.chats.delete(id);
        // Runner #22: what is kept of it (its work area) taken before its container goes; never in the way of closing.
        if (chat.beforeClose) await chat.beforeClose().catch((error: Error) => this.deps.log('chat not kept', { tenant: this.deps.tenant, chat: id, error: error.message }));
        await this.deps.host.remove(chat.container);
        this.deps.log('chat closed', { tenant: this.deps.tenant, chat: id });
        return true;
    }

    /**
     * Makes room for a new chat of a person: their idle chat used least lately (not answering, no call of a tool
     * waiting) is closed. False when they have none.
     */
    async closeIdle(user: string | undefined): Promise<boolean> {
        const idle = [...this.chats.values()]
            .filter((chat) => chat.user === user && !chat.busy && chat.calls.size === 0)
            .sort((a, b) => a.lastActive - b.lastActive)[0];
        if (!idle) return false;
        this.deps.log('chat closed for room', { tenant: this.deps.tenant, chat: idle.id, ...(user ? { user } : {}) });
        return this.close(idle.id);
    }

    /** Closes every chat (the tenant taken off the runner, the runner stopping). */
    async closeAll(): Promise<void> {
        for (const id of [...this.chats.keys()]) await this.close(id);
    }

    /** Closes the chats no one wrote to for a while. */
    async sweep(): Promise<void> {
        for (const chat of [...this.chats.values()]) {
            if (!chat.busy && this.now() - chat.lastActive > CHAT_IDLE_MS) await this.close(chat.id);
        }
    }
}
