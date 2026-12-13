import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

// 2.14 (runner #10): the limits of the machine, set by the platform (Agentico) without SSH nor restart: the agents of the
// runs at work at once (MAX_RUNS), the memory and the cores of each container of an agent (AGENT_MEMORY, AGENT_CPUS).
// The environment gives the values to start with; those saved in the volume win over them. The runner reads them each
// time it starts an agent: a change holds for the next one, those at work stay as they started.

export type MachineLimits = { maxRuns?: number; agentMemory?: string; agentCpus?: number };
export type LimitName = keyof MachineLimits;
export const LIMIT_NAMES: LimitName[] = ['maxRuns', 'agentMemory', 'agentCpus'];

/** What `GET /v1/platform/limits` says: the values in force (null: no limit), and where each comes from. */
export type LimitsView = {
    maxRuns: number | null;
    agentMemory: string | null;
    agentCpus: number | null;
    source: Record<LimitName, 'saved' | 'environment' | 'none'>;
    /** The values of the environment, the ones a `null` goes back to. */
    environment: MachineLimits;
};

export class LimitsError extends Error {
    readonly problems: string[];

    constructor(problems: string[]) {
        super(problems.join('; '));
        this.problems = problems;
    }
}

const MEMORY = /^[1-9]\d{0,5}[mg]$/;

type Checked = { value: number | string } | { problem: string };

/** A value checked: a whole number of agents (1-1000), a memory as Docker takes it, cores in halves (0.5-64). */
function checked(name: LimitName, value: unknown): Checked {
    if (name === 'maxRuns') {
        return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 1000
            ? { value }
            : { problem: 'maxRuns: a whole number from 1 to 1000' };
    }
    if (name === 'agentMemory') {
        const memory = typeof value === 'string' ? value.trim().toLowerCase() : '';
        return MEMORY.test(memory) ? { value: memory } : { problem: 'agentMemory: a whole number with m or g, e.g. 512m or 3g' };
    }
    return typeof value === 'number' && value >= 0.5 && value <= 64 && Number.isInteger(value * 2)
        ? { value }
        : { problem: 'agentCpus: cores in halves, from 0.5 to 64' };
}

export class PlatformLimits {
    private saved: MachineLimits;
    private readonly file: string;
    private readonly environment: MachineLimits;

    constructor(file: string, environment: MachineLimits = {}) {
        this.file = file;
        this.environment = environment;
        this.saved = PlatformLimits.read(file);
    }

    private static read(file: string): MachineLimits {
        let raw: Record<string, unknown> = {};
        try {
            if (existsSync(file)) raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
        } catch {
            return {};
        }
        const kept: MachineLimits = {};
        for (const name of LIMIT_NAMES) {
            if (raw?.[name] === undefined || raw[name] === null) continue;
            const result = checked(name, raw[name]);
            // A file changed by hand into something wrong: that value left out, the environment holds.
            if ('value' in result) Object.assign(kept, { [name]: result.value });
        }
        return kept;
    }

    /** The limits in force: the saved ones, else those of the environment. */
    current(): MachineLimits {
        const now: MachineLimits = { ...this.environment };
        for (const name of LIMIT_NAMES) if (this.saved[name] !== undefined) Object.assign(now, { [name]: this.saved[name] });
        return now;
    }

    view(): LimitsView {
        const now = this.current();
        const source = Object.fromEntries(LIMIT_NAMES.map((name) => [
            name,
            this.saved[name] !== undefined ? 'saved' : this.environment[name] !== undefined ? 'environment' : 'none',
        ])) as LimitsView['source'];
        return {
            maxRuns: now.maxRuns ?? null,
            agentMemory: now.agentMemory ?? null,
            agentCpus: now.agentCpus ?? null,
            source,
            environment: { ...this.environment },
        };
    }

    /**
     * Saves the limits given (those not given stay as they are); `null` takes a saved value away, back to the environment.
     * Anything wrong: refused whole, with every problem.
     */
    set(given: Record<string, unknown>): LimitsView {
        const problems = Object.keys(given)
            .filter((name) => !LIMIT_NAMES.includes(name as LimitName))
            .map((name) => `${name}: not a limit (${LIMIT_NAMES.join(', ')})`);
        const next: MachineLimits = { ...this.saved };
        for (const name of LIMIT_NAMES) {
            if (!(name in given)) continue;
            if (given[name] === null) {
                delete next[name];
                continue;
            }
            const result = checked(name, given[name]);
            if ('problem' in result) problems.push(result.problem);
            else Object.assign(next, { [name]: result.value });
        }
        if (problems.length) throw new LimitsError(problems);
        mkdirSync(dirname(this.file), { recursive: true });
        writeFileSync(this.file, JSON.stringify(next, null, 2), { mode: 0o600 });
        this.saved = next;
        return this.view();
    }
}
