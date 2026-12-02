import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Commands run inside the container of the runner (`docker compose exec runner node src/cli.ts <command>`):
//   pair         a new pairing code (15 minutes, once), to connect a platform or the console
//   admin-token  the admin token of the machine, to sign in to the console
//   migrate-tenants [--apply] [<from>=<to> …]
//                the 2.0 migration of the tenants (`<app>-<org>` → `<org>`): a dry run without --apply
// They talk to the runner on localhost with the admin token, never over the network.

const dataDir = (process.env.DATA_DIR || '/data').replace(/\/+$/, '');
const port = process.env.PORT || '8080';
const token = () => readFileSync(join(dataDir, 'admin-token'), 'utf8').trim();

async function main(command: string | undefined) {
    if (command === 'admin-token') {
        console.log(token());
        return;
    }
    if (command === 'pair') {
        const response = await fetch(`http://127.0.0.1:${port}/v1/admin/pairing`, { method: 'POST', headers: { authorization: `Bearer ${token()}` } });
        if (!response.ok) throw new Error(`the runner answered ${response.status}`);
        const { code, expiresAt } = await response.json() as { code: string; expiresAt: string };
        // The installer reads this line.
        console.log(`PAIRING_CODE=${code}`);
        console.log(`valid until ${expiresAt}`);
        return;
    }
    if (command === 'migrate-tenants') {
        const args = process.argv.slice(3);
        const map = Object.fromEntries(args.filter((arg) => arg.includes('=')).map((arg) => arg.split('=', 2) as [string, string]));
        const response = await fetch(`http://127.0.0.1:${port}/v1/admin/migrate-tenants`, {
            method: 'POST',
            headers: { authorization: `Bearer ${token()}`, 'content-type': 'application/json' },
            body: JSON.stringify({ apply: args.includes('--apply'), map }),
        });
        if (!response.ok) throw new Error(`the runner answered ${response.status}`);
        const plan = await response.json() as { applied: boolean; moves: Array<{ from: string; to: string; merge: boolean }>; skipped: Array<{ tenant: string; reason: string }>; keys: string[] };
        for (const move of plan.moves) console.log(`${move.from} -> ${move.to}${move.merge ? ' (merged)' : ''}`);
        for (const item of plan.skipped) console.log(`${item.tenant}: left as it is (${item.reason})`);
        console.log(plan.applied ? `done: ${plan.moves.length} tenants moved, ${plan.keys.length} platform keys now of their app` : 'dry run: nothing changed (add --apply)');
        return;
    }
    console.error('usage: node src/cli.ts pair | admin-token | migrate-tenants [--apply] [<from>=<to> …]');
    process.exit(64);
}

main(process.argv[2]).catch((error: Error) => {
    console.error(`[runner] ${error.message}`);
    process.exit(1);
});
