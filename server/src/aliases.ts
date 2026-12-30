import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { writeJson } from './accounts.ts';

// 2.27 (#45): the version each alias of Claude Code (`haiku`, `sonnet`, `opus`) resolves to on this runner. Claude Code
// resolves an alias by itself to the latest model it knows: the runner keeps the alias (it updates by itself) and
// learns what it stands for from what Claude Code says when it runs (`model` of its `system`/`init` event, else the
// keys of `modelUsage` of its result). Never guessed: an alias not seen running has no version. 2.27.1: another version
// of Claude Code no longer forgets them (a run in another image, or with a full id, wiped all of them): each alias takes
// the version of its last run, the version of Claude Code kept with it. 2.27.2: a restart with another agent image no
// longer forgets them either (a deploy that wrote the image otherwise wiped them all): each alias keeps the version of
// its last run until it runs again; the image is kept with them, as the version of Claude Code.

const ALIASES = ['haiku', 'sonnet', 'opus'] as const;
const MODEL_ID = /^claude-[a-z0-9.-]{1,80}$/;

type Saved = { image?: string; claudeCode?: string; resolved: Record<string, string> };

/** What a run of Claude Code said of its model: from its `init` event and from its result. */
export type ClaudeModelSignals = { model?: string; modelsUsed?: string[]; claudeCode?: string };

/** A model id as Claude Code says it, without the suffix of its context (`[1m]`); undefined when not one. */
function modelIdOf(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const id = value.replace(/\[[^\]]*\]$/, '').trim().toLowerCase();
    return MODEL_ID.test(id) ? id : undefined;
}

/**
 * The model an alias ran as: the model of the `init` event, else one of those of the result, only when it is of the
 * family of the alias (a run of `opus` may use `haiku` for small tasks: never learned as `opus`).
 */
export function resolvedOf(alias: string, signals: ClaudeModelSignals): string | undefined {
    if (!(ALIASES as readonly string[]).includes(alias)) return undefined;
    const mine = (id: string | undefined) => (id && id.includes(alias) ? id : undefined);
    return mine(modelIdOf(signals.model)) ?? (signals.modelsUsed ?? []).map(modelIdOf).find((id) => !!mine(id));
}

export class ModelAliases {
    private saved: Saved;
    private readonly file: string;
    private readonly image: string;

    constructor(file: string, image: string) {
        this.file = file;
        this.image = image;
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        let saved: Saved | undefined;
        try {
            if (existsSync(file)) saved = JSON.parse(readFileSync(file, 'utf8')) as Saved;
        } catch {
            // Broken: learned again.
        }
        const valid = saved && typeof saved.resolved === 'object' && saved.resolved !== null && !Array.isArray(saved.resolved);
        const resolved = valid ? Object.fromEntries(ALIASES.flatMap((alias) => { const id = modelIdOf(saved!.resolved[alias]); return id && id.includes(alias) ? [[alias, id]] : []; })) : {};
        this.saved = { image, ...(valid && typeof saved!.claudeCode === 'string' ? { claudeCode: saved!.claudeCode } : {}), resolved };
    }

    /** The aliases with a known version (`{ opus: 'claude-opus-5-5' }`); none for one never seen running. */
    resolved(): Record<string, string> {
        return Object.fromEntries(ALIASES.filter((alias) => this.saved.resolved[alias]).map((alias) => [alias, this.saved.resolved[alias]!]));
    }

    /** What a run of `alias` said of its model: the version of that alias, the others kept (2.27.1). */
    learn(alias: string, signals: ClaudeModelSignals): void {
        const id = resolvedOf(alias, signals);
        if (!id) return;
        const claudeCode = typeof signals.claudeCode === 'string' && signals.claudeCode.length <= 40 ? signals.claudeCode : undefined;
        if (this.saved.resolved[alias] === id && (!claudeCode || this.saved.claudeCode === claudeCode)) return;
        this.saved = { image: this.image, ...(claudeCode ? { claudeCode } : this.saved.claudeCode ? { claudeCode: this.saved.claudeCode } : {}), resolved: { ...this.saved.resolved, [alias]: id } };
        writeJson(this.file, this.saved);
    }
}
