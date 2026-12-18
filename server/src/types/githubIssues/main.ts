// The program of the hooks of the type `github-issues` (hooks.ts): the hook in RUNNER_HOOK, the input on stdin, what
// the runner gives (the connections of the tenant, the workflow of the package) in RUNNER_TOOL_CONFIG, JSON on stdout.
import { runHook, type GitHubIssuesConfig } from './hooks.ts';

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
try {
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    const config = JSON.parse(process.env.RUNNER_TOOL_CONFIG || '{}') as GitHubIssuesConfig;
    const output = JSON.stringify(await runHook(process.env.RUNNER_HOOK || input.hook, input, config));
    // Out as soon as the answer is written: a timer of the rules (a pull request looked at again in a minute) is for
    // a dispatcher that keeps running, not for a hook.
    process.stdout.write(output, () => process.exit(0));
} catch (error) {
    // Never the configuration or a token: only what went wrong.
    process.stderr.write(`${(error as Error).message}\n`);
    process.exit(1);
}
