// What the dispatcher of the workflow on GitHub issues knows of a turn. In the runner the engine of the workflows runs the
// turns (the built-in agent `runner/github-issues-agent`), so the hooks never start one: only the shapes stay.

export interface TurnSpec {
    /** The container name: one turn per issue at a time. */
    name: string;
    env: Record<string, string>;
    /** Seconds; the agent stops itself at PLAYBOOK_TIMEOUT, this is the hard stop a bit later. */
    timeout: number;
    /** Each piece of output, as it comes. */
    onOutput?: (chunk: string) => void;
}

export interface TurnResult {
    code: number;
    /** The end of what the turn printed. */
    output: string;
}

export type RunTurn = (spec: TurnSpec) => Promise<TurnResult>;

/** Where a turn publishes its pictures: never given in the runner. */
export interface TurnPictures {
    open(repository: string, issue: number): string;
    close(secret: string): void;
}
