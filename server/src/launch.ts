// What a launch brings besides its message (2.3, runner #3): its context — the organization, the project, the memory,
// the run — which the runner passes to the harness and writes in its log without reading it, and its system prompt,
// which the harness gets apart from the message (Claude Code `--append-system-prompt-file`, opencode an agent of its
// own), so that the instructions stay the same from one message to the next and the cache of the provider holds.

/** Where the system prompt of a launch is written in its container. */
export const SYSTEM_FILE = '/tmp/runner-system.txt';
/** The longest system prompt (the instructions and the tools of an agent). */
export const SYSTEM_MAX = 200_000;
/** The context of a launch: a few short fields. */
const CONTEXT_FIELDS_MAX = 12;
const CONTEXT_BYTES_MAX = 2048;
const CONTEXT_KEY = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;

export type LaunchContext = Record<string, string | number | boolean>;

/** The context of a launch, checked: undefined when none was given, null when it is not one. */
export function contextOf(value: unknown): LaunchContext | undefined | null {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'object' || Array.isArray(value)) return null;
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length > CONTEXT_FIELDS_MAX) return null;
    const context: LaunchContext = {};
    for (const [key, field] of entries) {
        if (!CONTEXT_KEY.test(key)) return null;
        if (typeof field === 'string') {
            if (field.length > 200) return null;
            context[key] = field;
        } else if ((typeof field === 'number' && Number.isFinite(field)) || typeof field === 'boolean') {
            context[key] = field;
        } else return null;
    }
    return Buffer.byteLength(JSON.stringify(context), 'utf8') > CONTEXT_BYTES_MAX ? null : context;
}

/** The system prompt of a launch, checked: undefined when none was given, null when it is not one. */
export function systemOf(value: unknown): string | undefined | null {
    if (value === undefined || value === null || value === '') return undefined;
    return typeof value === 'string' && value.length <= SYSTEM_MAX ? value : null;
}

/** What the context says in the log: the fields that name where the work is, never what it says. */
export function contextLabel(context: LaunchContext | undefined): Record<string, string | number | boolean> {
    if (!context) return {};
    const shown: Record<string, string | number | boolean> = {};
    for (const key of ['organization', 'project', 'memory', 'runId', 'app', 'agent']) {
        if (context[key] !== undefined) shown[key === 'app' ? 'contextApp' : key] = context[key];
    }
    return shown;
}

/** The configuration of opencode with the system prompt as the prompt of an agent of its own (`--agent runner`). */
export function opencodeConfigWith(config: Record<string, unknown>, system: boolean): Record<string, unknown> {
    if (!system) return config;
    return { ...config, agent: { ...((config.agent as Record<string, unknown> | undefined) ?? {}), runner: { mode: 'primary', prompt: `{file:${SYSTEM_FILE}}` } } };
}
