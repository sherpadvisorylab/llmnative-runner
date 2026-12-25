# LLMNative Runner

Claude Code and opencode on **your own VPS**, for many tenants, with **subscriptions per person**.

- One runner serves many tenants; a platform (a CMS, a studio) can connect several runners and spread its tenants on them.
- Each person connects **their own** Claude subscription (or OpenCode Go key): used only for their requests. Without one, a tenant can have accounts shared by everyone, and a host falls back to its own API keys.
- When an account reaches its limit, the runner goes on with the next one and says when it resets.
- Chats run in a container each; the harness changes nothing and calls the tools of the client through MCP.
- No dependency on Google or any cloud: any Linux VPS, a console served by the runner itself.

This repository holds everything: the server (`server/`), the image of the harnesses (`agent/`), the installer (`install/`), the API (`openapi/v1.yaml`) and the npm package `@llmnative/runner`.

## Install a runner

On a VPS (Ubuntu 22.04+ or Debian 12+, 2 cores, 4 GB, ports 80 and 443 open) with a domain pointed at it:

```bash
curl -fsSL https://github.com/sherpadvisorylab/llmnative-runner/releases/download/v1.0.0/install.sh \
  | sudo sh -s -- --domain runner.example.com
```

It installs Docker if missing, starts the runner and Caddy (TLS by itself), and prints the address and a **pairing code**. Run it again at any time; `--upgrade <version>` moves to another release. To check the script first, download it with its `install.sh.sha256` from the release.

From your computer, with the screens (automatic install over SSH, the guide, or a runner already installed):

```bash
npx @llmnative/runner setup
```

Or from the command line, over SSH:

```bash
npx @llmnative/runner install --host 203.0.113.10 --domain runner.example.com --key ~/.ssh/id_ed25519 --pair
npx @llmnative/runner guide --domain runner.example.com   # the steps to do it by hand
```

On Coolify: `install/coolify.yaml`, then `node src/cli.ts pair` in the terminal of the service.

**Connecting a runner already installed, without copying codes** (device flow, as signing in to a service from
another device): the platform asks the runner (`POST /v1/pair/requests`) and shows a code; the person opens the
runner's console (`/console/?approve=<code>`, signed in with the admin token, which the browser can remember),
checks that the code is the same and approves; the platform gets its platform key by itself.

**An image built FROM the runner (2.18)**, with modules of its own and releases of its own: its Dockerfile declares
`RUNNER_IMAGE` (its repository, e.g. `ghcr.io/acme/app-runner`), `RUNNER_IMAGE_VERSION` (its version) and
`RUNNER_UPDATE_VARIABLE` (the variable of its compose that picks the image). `/health` and the status say
`image: { repository, version }`, and the update from the platform takes versions of that image: it sets them in that
variable and waits for `image.version` on `/health`. Without them, the image of llmnative-runner and its versions.

**Console**: `https://runner.example.com/console`, signed in with the admin token
(`docker compose -f /opt/llmnative-runner/compose.yaml exec runner node src/cli.ts admin-token`): state, pairing codes, tenants, keys, accounts of a tenant.

## Keys

| Key | Who has it | What it does |
|---|---|---|
| admin token | the machine (`/data/admin-token`) | the console; pairing codes |
| platform key `rk_platform_…` | the backend of an app, from a pairing code or an approved request | the tenants it made or was granted, and their keys; acts for them with `X-Runner-Tenant` |
| project key `rk_…` | the backend of a tenant | `complete`, `chat`, `chat:tools`, `accounts`, `accounts:tenant`, `act-as-user`, `keys`, `modules`, `packages:tenant`, `run` |

A tenant is an organization (2.0): the apps of a suite that work for the same organization share its tenant and its
accounts. A platform key is paired for an app (`client.pair(code, name, { app })`) and sees the organizations it makes;
one that another app made is granted by the admin in the console (a request appears there when the app asks for it).
Completions and chats carry the app and the project as a label of the log (`X-Runner-App`, `X-Runner-Project`).

From 1.x: `node src/cli.ts migrate-tenants` (a dry run) shows how the tenants `<app>-<org>` become `<org>`, with the
accounts of the same organization merged; `--apply` does it, `crm=consuletica` names the tenant of an app without
organizations.

Keys are kept as hashes. A host never puts a key in the browser of its people: its backend verifies the person and forwards with `X-Runner-User` (`forwardToRunner`).

## Packages (2.7)

The runner is born empty: what it can do in the background it receives as **packages**, sub agents and tools, kept
on its volume (`/data/packages`), one version each. An app registers its own with its platform key when it connects
the runner and at each deploy (`client.registerPackage(kind, name, archive, digest)`, a tar in gzip with
`agentico.json` at its root); disconnecting takes it off them (`removeAllPackages`). Every app sees every package
(`client.packages()`); each organization switches on those it wants (`setTenantPackages`, a copy of
what Agentico keeps) and gives the configuration a tool asks for (`setToolConfig`). Agents and tools know nothing of
the data of an app: they get it in their input, and their output is what the app applies.

**2.23: a package has an identity of its own** (runner #33). Its name is `<group>/<name>`, the group chosen by the
package (`software-delivery/developer`, `designers/bmad`), not by the app: `registerPackage(kind, 'software-delivery/developer', …)`
(a name alone is `<app>/<name>`, as before). More apps can install the same package: the last files win, the apps that
use it are kept with it (`installedBy`, with the version each registered), a version older than the one another app
installed is refused (409 `newer-installed`), and its files go only when the last app takes it off. The copy of an
organization has the same identity in its tenant (`registerTenantPackage`, `/data/tenants/<t>/packages`): for that
organization it takes the place of the common one, another never sees it. An index of before is read as it was: each
package with its app as the one that installed it.

`client.run({ kind, name: '<group>/<name>', input })` runs one synchronously: a tool in a container of its own
(Node or Python, no network unless it declares it, its limits), an agent `model` as one answer of the model of the
organization. Settings: `TOOL_IMAGE_NODE`, `TOOL_IMAGE_PYTHON`, `TOOL_MEMORY`, `TOOL_CPUS`, `MAX_TOOLS_PER_TENANT`.

### Agents with tools and runs in the background (2.8)

An agent `execution: "harness"` works in a chat container of Claude Code or opencode (the account of the
organization) with the tools it declares (20 at most), each called as an MCP tool and run in its own container as
above; its skills (`skills/`) are where the harness reads them, and it may write files in its work area (no shell).
Its final answer is JSON checked against the output schema of the command.

`client.run(request, { wait: 30 })` or `{ async: true }` runs in the background: queued per organization
(`MAX_QUEUED_PER_TENANT`, then `429 queue-full`), kept on the volume (`RUN_RETENTION_DAYS`), followed with
`getRun`, `runs` and `runEvents` (server-sent events). There the writes of the tools (`effect: "write"`) wait for
a person: the run ends `needs-approval` with its `writes`, `approveRun` runs them (or `rejectRun` skips them) and
the agent is told and answers again; with `options.interactive` each write is asked as it comes. `options.session`
keeps the work area of an agent between runs (`WORKSPACE_TTL_HOURS`, `deleteSession`). A restart ends the runs
under way as `error: interrupted`; those waiting for a person stay. Without `wait` or `async` a run stays
synchronous, as in 2.7: its writes run as they come. 2.9: `options.writes: "auto"` runs them without stopping for
a person and keeps them in the run (`approvedBy: "auto"`); `"hold"` holds them (the default in the background).

### Agent chats (2.20)

A chat of an agent of the organization (`client.chats.start(id, { agent, repository, env, keepDays })`, a key of the
organization, never one of a person): the agent `harness` of a package works with a person in its own container, on
the repository cloned at its start (the token in `env`, named by `tokenEnv`, used for the clone only), with its skills,
its tools that read, its own commands, and Python 3 with `uv`. When it needs a choice of the person it asks with a
`question` event; the answers come with the next message (`answers`). `chats.files` and `chats.file` read what it
wrote or changed, while it is open and after. When it closes (by the client, idle for 30 minutes, a restart) its work
area and its conversation are kept for `keepDays` (7 by default): the next message opens it again where it was.
`close(id, { forget: true })` takes it away.

Its tools know which chat they work for (runner #30): each call gets `RUNNER_CONTEXT` with the `context` given at its
start (`chats.start(id, { agent, context })`), then the app and the project of the chat (`X-Runner-App`,
`X-Runner-Project` at its start), its id (`chat`) and its agent (`agent`). These last win: neither the app's context
nor the agent can say another project. The context never goes to the log.

**Tools that write, approved by a person (runner #36).** The tools of the agent that write (`effect: "write"`) run in
its chat too. One that says `approval: "person"` waits first: the chat sends an `approval` event (the tool, its input,
until when) and keeps it (`chats.get(id)` gives it back to a page that opens again); `chats.approve(id, call, {
approved, by, reason?, input? })` decides it, and the agent is told when it was rejected. It waits as long as a call
of a tool may (14 minutes, less the time of the tool), then it is rejected as `expired`; stopping or closing the chat
rejects it at once. The app says who wrote each message (`by` in `chats.send`) and who decided: the tool gets them in
`RUNNER_CONTEXT` (`user`, `userName`, `approvedBy`, `approvedByName`); the runner does not check who they are, the
app decides who may write and approve. A tool with `display: "card"` also sends its output to the chat
(`tool-result`).

A tool may ask for what the organization has on the runner: `connections: ["github"]` gets, in
`RUNNER_TOOL_CONNECTIONS`, a token of the installation of its GitHub App asked for that call only, limited to the
repository of the project and to the permissions in `github` (`{ "issues": "write" }`), never the private key;
`"memory"` the address and key of its memory. `project: true` gets the configuration of the project of its chat or
run in `RUNNER_PROJECT`, which the app pushes with `client.setProject(project, { repository, … })` (no secrets: it
names them, never their values). Without them the tool answers `needs-config`. `"google"` gets the JSON key of a
service account of the organization (`setConnection('google', { serviceAccount })`), meant to read only.

**Follow-ups (runner #39).** A tool whose work goes on after its call (a release it started, a rollout after a merge)
answers `follow: { tool, input, everySeconds, forMinutes }`. The runner takes `follow` off what the agent sees and
calls that tool of the same group again, every `everySeconds`, with the app, project and person of the call it comes
from (`RUNNER_CONTEXT` also gets `follow`, `followSince`, `followCalls`), until it answers `settled: true`, its time is
over (one last call with `followExpired`) or it fails 5 times in a row; a restart goes on with them. The app lists
them (`client.follows()`), stops one (`client.stopFollow(id)`) and hears when one closes at its notify address
(`type: "follow"`). Taking a project away stops its follow-ups.

### Workflows (2.9)

A **workflow** is work in the background that starts by itself: a package (`kind: "workflow"`) with its triggers
(`webhook`, `schedule` with a cron of 5 fields in the zone of the organization, `run` by hand), its routing (from
the state of an object to an agent and command), its rules and three **hooks** — `verify` (the signature of a
webhook), `select` (the objects of an event, each with its key, state, input and, when the source says it, its
route) and `apply` (the writes on the source from the output of the agent). The hooks are the only code that reads
and writes the source; each runs as a tool does, in a container of its own with the configuration of the
organization. The engine is deterministic: no model decides a step.

```
event → verify → select → route (the source's, or the routing by state) → claim on the object → run of the agent
(in the background, writes auto) → apply → released
```

The next step starts from the event the writes make in the source (a label changed on an issue), as a dispatcher
does; `rules.chain` chains the steps from the handoff of the agent for a source without events (`maxSteps`). An
organization switches a workflow on with its agents, tools and configuration (`setTenantPackages({ …, workflows })`,
`409 workflow-incomplete` otherwise); then each webhook has an address nobody guesses (`tenantWorkflow(name)`,
`rotateWebhook`), its times can change or go off (`setWorkflowSchedules`), and `runWorkflow(name, event)` starts it by
hand. The app that owns a workflow hears of its runs at its address (`setNotify({ url })`: a POST signed with HMAC,
tried again) and catches up with `runs({ origin: 'workflow', since })`. Settings: `WEBHOOKS_PER_MINUTE` (60).

**2.19: the workflow on GitHub issues.** A type of workflow of the runner, `github-issues` (docs/github-issues.md):
the engine that works the issues of a GitHub App with a team of agents (labels `needs:` and `status:`, hand-overs,
priority, one CR with its pull request open per repository, the CI gate, conflicts, the answers of a person). A package
of the type carries no code: its workflow (`workflowId`), its agents, its times and rules; the runner fills in its
hooks and its built-in agent `runner/github-issues-agent`. A package may be of one tenant (`tenant`). The workflows of
a tenant share its **connections** (`GET|PUT /v1/tenant/connections/github|memory`: its GitHub App, its memory; never
read back) and one address of webhook, which sends each event to the workflow of its repository.

**2.17: whose run it is.** A run of a workflow whose object names a choice carries it in its origin
(`origin.choice: { project, agent }`), read and heard, so the app's log of the runs can say its project and its role.

**2.16: the model of a run resolved when it starts.** Agentico writes, with `PUT /v1/choices`, the model and effort the
tenant chose for each agent of each project. A workflow object that says whose it is (`choice: { project, agent }`) runs
on that choice, then on the models it carries, then on the default of the tenant (its first provider with a model);
with none, the run does not start (`no-default`). Changing a model needs no new package.

**2.15: the rules of a workflow for a tenant.** `PUT /v1/tenant/workflows/<group>/<name>/rules` sets how long a run
may last (`runMinutes`, up to `claimMinutes`), the failed runs in a row before `onError` (`failuresToError`) and the runs
at once in a group (`maxPerGroup`) for the tenant, over the manifest's, from the next run; `null` puts the manifest's
back. `GET` (and `rules` in the view of the workflow) says those in force and where each comes from.

**2.14: the limits of the machine from the platform.** `PUT /v1/platform/limits` (a platform key) sets `maxRuns`,
`agentMemory` (`512m`, `3g`) and `agentCpus` (in halves) without SSH nor restart: they hold for the next agents, saved
in `limits.json` of the volume over `MAX_RUNS`, `AGENT_MEMORY` and `AGENT_CPUS`; `null` goes back to the environment.
`GET /v1/platform/limits` (and `limits` in the status) says those in force and where each comes from.

**2.21: the services of the machine.** A container of the same installation (a memory next to the runner) becomes
a service of the machine with its labels: `llmnative.service=memory`, `llmnative.service.data=/data` (the mount of its
data), `llmnative.service.secret=/data/api-key` (a secret it made for itself) and, if only some apps may use it,
`llmnative.service.apps=playbook`. A platform key lists them (`GET /v1/platform/services`), saves the data of one before
an update (`POST …/memory/backup`: stopped, its volume in `BACKUP_DIR` as `memory-<date>.tgz`, the last `BACKUP_KEEP`
kept, `restart: true` to start it again) and reads its secret (`POST …/memory/secret/reveal`, never logged).

**2.13: the workers of the machine.** `MAX_RUNS` limits the agents of the runs at work at once on the whole runner,
every tenant together: the others wait in their queue and start as one ends (`load.runs` and `load.maxRuns` in
`GET /v1/platform/status`). Empty: as before, only the chats of each tenant (`MAX_CHATS_PER_TENANT`) limit them.

**2.12: agents of a workflow only.** An agent says `chat: false` in its manifest when it exists for a workflow only
(it works in the container its workflow prepares): the catalog keeps it, and the apps do not offer it in their chats.
2.21.1: an agent chat opens it all the same, as the agent of the sessions of an app that names it on purpose.

**2.11: models in order, credit in the workflows.** A run (and an object of `select`) may name its models in order,
`options.models: [{ provider, model, effort? }]`: the runner takes the first on a provider connected with credit. In a
workflow a run out of credit is no failure: `apply` hears it with `until`, and the object starts again at once on the
next of its models that has credit.

**2.10: agents that work like a developer.** A fourth hook, `prepare`, runs just before the agent of an object and
gives its container a repository and variables:

```json
{ "repository": { "url": "https://github.com/acme/shop.git", "ref": "main", "tokenEnv": "GITHUB_TOKEN" },
  "env": { "GITHUB_TOKEN": "…", "GITHUB_REPOSITORY": "acme/shop" }, "secret": ["GITHUB_TOKEN"] }
```

The runner clones the repository in the work area of the agent (the token read from its variable by a credential
helper: never in the address, `.git/config` or a log), puts the variables in its environment, and lets the agent use
its own commands (git, the tests, the command line of the project). This is a **declared exception** to "no secret in
the harness": the token is in the container of the agent, with the permissions the workflow gives it and its expiry.
What `prepare` answers is never kept; the values in `secret` are masked in the events, the result and `apply`. A
`prepare` that fails launches no run, and `apply` gets `onError`. Only the agents of a workflow with `prepare` get
this: chats and runs asked by an app stay as they were. Three rules come with it: `maxPerGroup` (objects of one
`group` of `select` at once: one open pull request per repository), `failuresToError` (failed runs in a row before
`onError`; under it the object is released and tried again at the next event) and `runMinutes` (the longest run). An
object may also give `options: { model, effort }` for its run.

## The package `@llmnative/runner`

| Entry | For | What |
|---|---|---|
| `@llmnative/runner/client` | browser, Node | `RunnerClient` (API v1: platform, accounts, models, complete, chats as async iterables), `RunnerError`, `forwardToRunner(request, path, { url, key, user })` for the backend of a host |
| `@llmnative/runner/ui` | React on `@llmnative/react` | `RunnerAccounts` (“My subscriptions”, or a tenant’s), `RunnersSettings` + `RunnerFleet` (the runners of a platform: add one automatically over SSH, with the guide, or already installed; default, draining, tenants), `InstallGuide`, `RunnerConsole`; texts in English and Italian (`texts` to override) |
| `@llmnative/runner/setup` | Node | `installOverSsh`, `installAndPair` (the same install.sh, its log streamed, the SSH access never kept) |
| `@llmnative/runner/steps` | browser, Node | the requirements, `installCommand`, `GUIDE_STEPS`, `parseInstallOutput`, `lookupDomain`, `checkRunner` |
| `npx @llmnative/runner` | command line | `setup` (the screens on localhost), `install`, `guide`, `pair` |

The UI components need what the fields of `@llmnative/react` need around them: a router, a `DataProvider` and the `I18nProvider`.

```tsx
// In the backend of a host (e.g. a Cloud Function): the person verified by the host.
import { forwardToRunner } from '@llmnative/runner/client';
export const runner = (request: Request, uid: string) =>
  forwardToRunner(request, new URL(request.url).pathname.replace(/^\/api\/runner/, ''), { url: RUNNER_URL, key: TENANT_KEY, user: uid });

// In the page: the client talks to the backend of the host, not to the runner.
import { RunnerClient } from '@llmnative/runner/client';
import { RunnerAccounts } from '@llmnative/runner/ui';
const client = new RunnerClient({ url: '/api/runner', headers: async () => ({ authorization: `Bearer ${await idToken()}` }) });
<RunnerAccounts client={client} scope="user" locale="it" />
```

## Develop

```bash
npm install
npm run typecheck   # library and server
npm test            # Vitest
npm run build       # dist/: client, ui, setup, steps
npm run build:console
cd server && DATA_DIR=/tmp/runner CONSOLE_DIR=../dist/console node src/main.ts   # the server, without Docker for chats
```

The server is plain Node 24 (TypeScript run as is, no dependencies). Releases: a tag `v<version>` builds the images (amd64, arm64), the GitHub release with `install.sh` and publishes the package (`.github/workflows/publish.yml`). Images and package share the version.

## Terms of the subscriptions

Claude Pro and Max are personal. Connect only your own, used for your own requests. Check the terms of Anthropic before offering subscriptions to the people of a product.

## License

Apache-2.0
