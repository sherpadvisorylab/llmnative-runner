# The workflow on GitHub issues (`github-issues`)

A type of workflow of the runner (2.19, issue #14): the engine that works the issues of the repositories of a GitHub
App, as a team of agents would. It came from Playbook, whose studio designs the workflows and writes them in the
repositories; the runner runs them. This document is the contract between the two: what a repository says, what the
engine reads and writes, what a package of the type carries.

## A package of the type

A package of the type carries no code. The runner fills in its hooks, their network (`api.github.com`), its agent and
its webhook:

```jsonc
{
  "kind": "workflow",
  "type": "github-issues",
  "name": "acme--software_delivery",         // unique for the app; the organization in it when it has several
  "tenant": "acme",                          // only this tenant sees it and switches it on (any workflow may say it)
  "version": "4.0.0",                        // the version of the workflow where it is designed
  "label": "Software delivery",
  "description": "…",
  "workflowId": "software_delivery",         // the workflow of the repositories it works (their dispatch.json)
  "agents": [{ "id": "developer", "name": "Leo" }],   // its agents as people see them
  "triggers": [{ "id": "reconcile", "type": "schedule", "cron": "*/10 * * * *" }, { "id": "manual", "type": "run" }],
  "rules": { "maxChanges": 1, "failuresToBlock": 2 }
}
```

- **Refused**: `hooks`, `runtime`, `network`, `config`, `routing`, `handoff`, `tools`, `timeoutSeconds` (the runner's),
  a trigger `webhook` (the webhook is the one of the GitHub App of the tenant, trigger `github`).
- **Triggers**: none given, a reconciliation every ten minutes (`reconcile`) and a start by hand (`manual`).
- **Rules** and their defaults: `claimMinutes` 90, `runMinutes` 60 (not over `claimMinutes`), `maxObjects` 100,
  `failuresToError` 1, `maxSteps` 30, `maxPerGroup` 1; the rules of the process `maxChanges` (CRs of a repository with
  their pull request open at once, 1–10, default 1) and `failuresToBlock` (failed turns in a row on an issue before it
  goes to a person, 1–10, default 2). Always `chain`, `onError: "failed"`, no write held, no `apply` to approve.
- **Its agent** is built in: `runner/github-issues-agent` (harness, command `turn`, `chat: false`). It is switched on
  for every tenant, in no catalog, and runs only in the container its workflow prepares (`POST /v1/run` refuses it,
  `403 built-in`). It reads its role from the agent file of the repository.

A package of a tenant (`tenant`) is in the catalog of that tenant only (`GET /v1/packages` with a key of a project, the
workflows of `GET /v1/tenant/workflows`); another tenant cannot switch it on (`409 workflow-incomplete`, `of another
tenant`).

## The connections of the tenant

The workflows of a tenant share its **connections**, written by its app and never read back:

| Connection | Fields | |
|---|---|---|
| `github` | `appId`, `privateKey` (secret), `installationId` (optional), `webhookSecret` (secret) | the GitHub App and the secret of its webhook |
| `memory` | `url`, `key` (secret) | the memory of the tenant, for the command line of the repository |

`GET|PUT /v1/tenant/connections/<name>` (`packages:tenant`): `PUT` sets the strings given and takes away those given as
`null`; `GET` says the fields given and missing, never a value. A workflow of the type switches on only with `github`
complete. **The first time** a runner of this version starts, the values a tenant gave the package `playbook` of before
(its GitHub App, its memory) become its connections: copied inside the runner, its log names the tenant only.

## One webhook per tenant

`github` has one address, `/hooks/wh_…` (`webhook` in `GET /v1/tenant/connections/github`, and the trigger `github` of
each workflow of the type); `POST /v1/tenant/connections/github/webhook/rotate` gives a new one (the old answers 404).
The GitHub App sends there the events `issues`, `issue_comment`, `workflow_run`, `push` and, with `checks: read`,
`check_run` (the rollout of a release, runner #42).

`verify` checks the signature with `webhookSecret` and reads `.playbook/dispatch.json` of the repository of the event:

- the workflow of a package of the tenant switched on (`workflowId`): the event goes to that package (`select`);
- a repository without `dispatch.json`: ignored;
- a workflow of no package switched on (also when every package of the type of the tenant is off): counted,
  `events.unrouted`, and the answer is still 202;
- a contract the runner does not know: counted, `events.contract`;

The address answers 404 only when the tenant has no package of the type at all. `events` of
`GET /v1/tenant/connections/github` has the two counts and the last one (`{ repository, reason, at }`). The
reconciliation of a package looks only at the repositories of the installation whose `workflowId` is its own.

The events of one repository go to `select` one at a time, each up to the claims of the issues it found (runner #18): two
events a moment apart (the two labels of a leave) never move the same issue twice. Those of other repositories, and
the schedule, go side by side. A pull request GitHub is still working out (a push a moment ago) is asked again in the
same look, three times three seconds apart, before its conflicts wait for the next reconciliation.

An issue still at the CI gate after a look (its CI still running) makes `select` say its repository in
`repositories.again`: the runner looks at that repository again after a minute, once at a time, until no issue waits
there (runner #20), also when the GitHub App is not subscribed to `workflow_run`. A turn whose agent left the issue in
it is not a failure even when the gate already sent the issue back to the same agent before the turn ended: `apply`
reads the leave in the comments, after the agent's last claim and the start of the run.

## The repository

What the studio writes in a repository, and the engine reads.

### `.playbook/dispatch.json`

On the default branch (else `develop`):

| Field | |
|---|---|
| `workflow`, `workflowId` | its name and id; `workflowId` says the package (a repository without it: no package works it) |
| `version` | the version of the workflow in the studio |
| `contract` | the version of this contract it is written for; none: **1**. The runner knows `GITHUB_ISSUES_CONTRACTS` (client), today `[1]`; another is never worked, said in `githubIssues.contract` of the view of the workflow and counted |
| `workBranch` | the working branch |
| `needsPrefix`, `statusPrefix` | the prefixes of the labels (`needs:`, `status:`) |
| `human`, `blocked`, `interrupted` | the `needs` of a person, the status of what is blocked, where work that stopped goes |
| `agents` | by `needs`: `name`, `opencodeAgent` (its agent file), `permissions` (of its token), `opensPullRequests`, `claim` (its status while it works, `in-<needs>`), `effort`, `models` (`[{ name, offers: [{ provider, model }] }]`), `choice` (its key in the choices of models of the project) |
| `project` | the project whose choices of models its runs take |
| `sources`, `answered`, `conflicts`, `ci` | where a source merged in `sources/` goes; the answer of a person; a pull request that no longer merges; the CI gate |
| `knowledgeTag` | the tag of the memory with its knowledge |
| `rollout` | runner #42, optional: the rollout of a release (below) |

`rollout` is `{ branch, checks, label?, status, failed: { to, status }, timeoutMinutes? }`. The hosting rolls out the
pushes to `branch` and writes on the commit check runs; those named in `checks` count, by their name or by their name
followed by ` (…)` (`App Hosting - Rollout (<project>/<region>/<backend>)`). A release issue waits for its rollout open,
with `label` and the status `status`, and a comment whose marker is `{ "event": "rollout", "sha": "<merge commit>",
"at"?: "<ISO time>" }`. At a `check_run` that ended on `branch`, and at each reconciliation, the engine reads the check
runs of that commit:

- one that counts ended other than `success`, `neutral` or `skipped`: the issue goes to `failed.to` (an agent, else the
  person) with `failed.status`, a comment with the checks that failed and what they say, and its turn;
- every name of `checks` has its check, and all ended well: the issue closes (`needs:none`), no turn;
- else it waits; past `timeoutMinutes` (none: 60) from the marker it goes to `failed.to`, saying which checks never came.

Each outcome is written once (`rollout-result`). Without `rollout`, a `check_run` does nothing.

`.playbook/state.yaml` on the working branch: `paused: true` stops the workflow in the repository, `priority:
high|normal|low` ranks it.

### Labels

`needs:<agent>` says whose turn it is; `status:<status>` where it is. `needs:<human>` is with a person; `needs:ide` is
worked in an IDE, never by the runner. The engine gives a turn to an open issue with the `needs:` of an agent of the
workflow, not blocked by another issue, within `maxChanges` when its agent opens pull requests (the group
`<owner>/<repo>:changes`), the repository of higher priority first, then the Priority of the issue in its Project.

### Comments

The engine reads and writes comments with a marker `<!-- playbook {json} -->`: `claim` (an agent took it, `from` its
status before), `leave` (it handed it over), `turn-failed` (the count of `failuresToBlock`), `interrupted` (a turn
stopped without ending, or out of credit: `reason: credit`), `conflict`, `rollout` (the release waits for its rollout,
written by the package) and `rollout-result` (its outcome). A comment of a person on an issue waiting for
one (`answered`) hands it back to the agent that asked.

### The turn

The agent gets `{ repository, issue, agent, agentFile, name, workBranch, opensPullRequests }`, the repository cloned at
`workBranch`, a token of the installation with the `permissions` of its agent (`GITHUB_TOKEN`, an hour), `PLAYBOOK_*`
variables and the memory (`PLAYBOOK_MEMORY`). It reads `.claude/agents/<agentFile>.md` (else `.opencode/agents/…`),
works, and leaves the issue with `node .playbook/playbook.mjs`. It answers `{ issue, left, next, summary }`; `next`
chains the next turn at once. `apply` checks that the issue moved; if not, a comment and another turn, after
`failuresToBlock` in a row a person.

## Changing the contract

A change a repository of before would not follow is a new version of the contract: the runner adds it to the versions
it knows, the studio writes it in `contract`, and a repository keeps the version it was written for until its package
is updated.
