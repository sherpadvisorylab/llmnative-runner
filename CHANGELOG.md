# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).
Images and npm package share the version.

## [2.30.0] - 2026-12-30

### Added
- `GET /v1/models?fresh=1` (runner #55): the models of the subscriptions read again from their providers, for a menu
  opened to pick one; the copy is updated, and a read of the last 60 seconds counts as fresh (reopening is no call).
  A fresh read that fails gives `error: "models-unavailable"` for that provider, never the copy of before. Without
  `fresh` nothing changes: the copy of 6 hours, also what a launch resolves a family with. Client:
  `models({ fresh: true })`.

## [2.29.0] - 2026-12-30

### Changed
- The models of the subscriptions are read from their providers (runner #53), never from a list of the runner and with
  no fallback: a new model or family needs no new release. `GET /v1/models` reads Anthropic's `GET /v1/models` with the
  token of the first Claude Code account (cached 6 hours by a digest of the token): `models` are the families (the word
  after `claude-` in the ids, so `fable` appears with no change) and `resolved` the latest id of each by its date
  (`{ opus: "claude-opus-5-6" }`). OpenCode Go lists the ids of chat from `opencode.ai/zen/go/v1/models`.
- A family named in `/v1/complete`, a chat message or a run is launched as its latest id (`RUNNER_MODEL` is the full
  id), and `resolvedModel` says it; a full id runs as it is.
- A run with no model named (options, manifest, project, tenant default) is refused with `no-model`: the runner has no
  model of its own (it was `sonnet` for Claude Code and the first of a fixed list for OpenCode Go).

### Added
- `error: "models-unavailable"` on a provider of `GET /v1/models` whose listing could not be read (its `models` empty);
  the same error for `/v1/complete` (502) and a chat message (an `error` event) that names a family then, `no-model`
  (409) for a family the provider does not list. The log says `models unavailable` with the provider and the HTTP
  status, never the token.

### Removed
- `model-aliases.json` and the versions learnt from the runs of Claude Code (2.27): the provider says them.

## [2.28.0] - 2026-12-30

### Added
- The model a turn actually ran as (runner #51): the outcome of an answer (`/v1/complete`), of a chat message (`done`
  and `error`) and the result of a run (`/v1/run`) say `resolvedModel` next to `model` when `model` is an alias of
  Claude Code (`model: "opus"`, `resolvedModel: "claude-opus-5-6"`), from what Claude Code said in that run (the same
  signals `resolved` of `GET /v1/models` learns from). Absent for a full id, for opencode, or when Claude Code said
  nothing: a client shows the alias, never a version guessed.

## [2.27.3] - 2026-12-30

### Changed
- Claude Code 2.1.358 in the agent image (was 2.1.318, of 2026-11-03): its aliases `opus` and `sonnet` resolve to the
  latest models of the subscription (Opus 5.6, Sonnet 5.6), unknown to the version before. The options the runner passes
  to it are unchanged. `resolved` of `GET /v1/models` takes the new version of each alias at its first run.

## [2.27.2] - 2026-12-30

### Fixed
- The versions of the aliases of Claude Code (runner #45) are no longer forgotten when the runner starts with another
  agent image: a deploy that wrote the image otherwise (seen on Playbook after a second update to the same release)
  wiped them, and `GET /v1/models` lost `resolved`. Each alias keeps the version of its last run until it runs again;
  a value in the file that is not a model of the family of its alias is dropped.

## [2.27.1] - 2026-12-30

### Fixed
- The versions of the aliases of Claude Code (runner #45) are no longer all forgotten when a run reports another
  version of Claude Code: a run in another image, or with a full id, wiped them, and `GET /v1/models` lost `resolved`.
  Each alias now takes the version of its last run with it; only another agent image starts them anew.

## [2.27.0] - 2026-12-29

### Added
- The version of the aliases of Claude Code (runner #45): `GET /v1/models` says for `claude-code`, next to the
  aliases of `models` (unchanged), `resolved: { opus: "claude-opus-5-5", … }`, what each alias resolves to on this
  runner. Learned from what Claude Code says when it runs (`model` and `claude_code_version` of its `system`/`init`
  event, else the keys of `modelUsage` of its result, only a model of the family of the alias), in
  `<DATA_DIR>/model-aliases.json`; learned again with another version of Claude Code or another agent image. An alias
  not yet run on this image is not in `resolved`: never a value guessed.

## [2.26.0] - 2026-12-25

### Added
- The rollout of a release (runner #42): the type `github-issues` listens to `check_run`. With `rollout` in
  `.playbook/dispatch.json` (`branch`, `checks`, `label`, `status`, `failed`, `timeoutMinutes`), the check runs on the
  commit of the merge decide on the release issue that waits with its `rollout` marker: all those that count passed, it
  closes with no turn; one failed, or none in time (60 minutes by default), it goes to the agent of `failed` with what
  they say, and its turn starts. Each outcome once (`rollout-result`); without `rollout`, nothing changes.

## [2.25.0] - 2026-12-25

### Added
- Follow-ups (seguiti, runner #39): a tool whose work does not end with its call answers `follow: { tool, input,
  everySeconds, forMinutes }`. The runner takes `follow` off what the agent or the app sees and calls that tool (of the
  same group) again every `everySeconds` (30 s to 1 day), with the app, project and person of the call it comes from,
  until it answers `settled: true` (with `outcome`), its time is over (at most 24 hours; one last call with
  `followExpired`) or it fails 5 times in a row. A call may move it (`follow: { input?, everySeconds? }`). Its calls get
  `follow`, `followSince`, `followCalls` and `followExpired` in `RUNNER_CONTEXT`. What cannot be followed is said as
  `followRefused`. At most 20 open per tenant; a restart goes on with them.
- `GET /v1/tenant/follows` and `DELETE /v1/tenant/follows/<id>` (client `follows`, `stopFollow`): the follow-ups of the
  tenant, open and closed in the last 7 days, never their input. Taking a project away stops its follow-ups. The apps
  that installed the tool hear when one closes at their notify address (`type: "follow"`, `x-runner-event: follow`,
  signed as the runs of the workflows).
- The `google` connection of a tenant (`PUT /v1/tenant/connections/google { serviceAccount }`, a JSON key of a service
  account meant to read only), given to the tools that declare `connections: ["google"]` in `RUNNER_TOOL_CONNECTIONS`.

## [2.24.0] - 2026-12-23

### Added
- Agent chats run the tools of their agent that write (runner #36). A tool with `approval: "person"` waits for a
  person: event `approval` (tool, input, until), kept in the chat (`GET /v1/chats/<id>`, client `chats.get`), decided
  with `POST /v1/chats/<id>/approvals/<call>` (client `chats.approve`), event `approval-decided`. It waits as long as a
  call of a tool may (14 minutes less the time of the tool), then it is rejected as expired; stopping or closing the
  chat rejects it at once.
- Who wrote a message (`by` in the body of a message of an agent chat) and who approved a call reach the tool in
  `RUNNER_CONTEXT` (`user`, `userName`, `approvedBy`, `approvedByName`).
- Tool manifest: `connections` (`github`, `memory`), `github` (the permissions of its token), `project`, `display`.
  A tool with GitHub gets a token of the installation of the tenant asked for that call, limited to the repository of
  the project and its permissions, in `RUNNER_TOOL_CONNECTIONS`; never the private key of the App.
- The configuration of the projects of a tenant: `GET|PUT|DELETE /v1/tenant/projects/<project>` (client `project`,
  `setProject`, `removeProject`), given to the tools that declare `project` in `RUNNER_PROJECT`. A field named as a
  secret is refused.
- A tool with `display: "card"` sends its output to the chat too (event `tool-result`).

### Fixed
- `openapi/v1.yaml` is valid YAML again: the request body of `POST /v1/chats` had been cut inside its pattern, and an
  older copy of the paths of the chats followed it.

## [2.23.0] - 2026-12-23

### Changed
- A package has an identity of its own, not the app's (runner #33, Playbook #96): its name is `<group>/<name>`, the
  group chosen by the package (`PUT /v1/packages/<kind>/<group>/<name>`; `/v1/packages/<kind>/<name>` stays and is
  `<app>/<name>`), its folder `packages/<kind>s/<group>/<name>`. Any app may register or replace it: the apps that use
  it are kept with it (`installedBy: [{ app, version, at }]`), a version older than the one another app installed is
  refused (409 `newer-installed`), the log says the version before. `DELETE` takes the app off; the files go when no
  other app uses it (`DELETE /v1/packages` answers `{ removed, kept }`, 403 `not-installed` replaces `not-owner`).
  `owner` stays in the catalog, deprecated: the asking app when it uses the package. An index of before is read with
  its owner as the one app that installed each package: nothing moves and nothing stops.

### Added
- The copy of a package for a tenant (runner #33): `PUT|DELETE /v1/tenant/packages/<kind>/<group>/<name>` (platform
  key of an app with `X-Runner-Tenant`), in `tenants/<t>/packages`, with the same identity as the common one: for that
  tenant it takes its place in runs, agent chats, workflows and the catalog (its tools and agents found there first);
  another tenant never sees it. Its manifest says `tenant`. Client: `registerTenantPackage`, `removeTenantPackage`;
  `RunnerPackage.installedBy`, `tenant`.

## [2.22.0] - 2026-12-22

### Added
- The tools of an agent chat know their chat (runner #30): every call gets `RUNNER_CONTEXT`, with the `context` the
  app gave at its start (`POST /v1/chats` with `agent`, the limits of `/v1/complete`, kept with the chat: never a
  secret; invalid → 400), then `app` and `project` of its label, `chat` and `agent`, which win: neither the app nor the
  agent can name another project. Never in the log. A tool can so read only what belongs to the project of the chat
  (Playbook #88: the memories of the project). Client: `RunnerAgentChatOptions.context`.

## [2.21.1] - 2026-12-22

### Changed
- An agent chat opens an agent with `chat: false` too (runner #22, Agentico CR-084): the app names it on purpose, as the
  agent of its sessions that it does not offer in its chats. Until 2.20.0 `chat: false` was never enforced by the
  runner; 2.20.0 refused it in agent chats (`not-for-chats`), which is gone.

## [2.21.0] - 2026-12-21

### Added
- The services of the machine (runner #25): a container on the Docker of the runner labelled `llmnative.service=<name>`,
  with the mount of its data (`llmnative.service.data`), a secret file in it (`llmnative.service.secret`) and the apps
  that may use it (`llmnative.service.apps`). `GET /v1/platform/services` lists them, `POST …/<name>/backup` stops one
  and saves its data in `BACKUP_DIR` (the last `BACKUP_KEEP` kept, `restart` to start it again), `POST
  …/<name>/secret/reveal` reads its secret (never logged). `/v1/platform/status` says them. Client:
  `platform.services`, `platform.backupService`, `platform.revealServiceSecret`.

## [2.20.0] - 2026-12-21

### Added
- Agent chats (runner #22): `POST /v1/chats` with `agent` opens a chat of an agent `harness` of a package for the
  organization: the repository cloned at its start with a token used for the clone only (never kept, never in a
  message), its skills and its tools that read, its questions with choices as `question` events answered with the next
  message (`answers`), its files readable at any time (`GET /v1/chats/<id>/files`, `…/files/<path>`). Its work area and
  the conversation of its harness are kept when it closes, for `keepDays`, and given back at its next message;
  `DELETE /v1/chats/<id>?forget=true` takes them away. Client: `chats.start` with `RunnerAgentChatOptions`,
  `chats.send` with `answers`, `chats.close` with `forget`, `chats.files`, `chats.file`.
- Python 3 and `uv` (0.14.0, `UV_PYTHON_DOWNLOADS=never`) in the harness image, for the scripts of the skills.

### Fixed
- The files copied in a container of a chat (the work area of a session, the skills of a package) were root's: the
  harness could not change them. They are now its user's.

## [2.19.3] - 2026-12-21

### Fixed
- A turn whose agent left the issue was written as failed (`turn-failed`, counted towards `failuresToBlock`) when the
  CI gate had already sent it back to the same agent before the turn ended, with a CI faster than the end of a turn
  (runner #20, found with a real CI). `apply` now sees the leave of the agent after its last claim, written after the
  start of the run, as a move even when the labels say its agent again.
- An issue still at the CI gate was looked at again a minute later only by the dispatcher of before: for a workflow
  package the timer was lost with the container of the hook, so without the event `workflow_run` the issue waited for
  the reconciliation (up to ten minutes). `select` now says the repositories with an issue still at the gate
  (`repositories.again`) and the runner looks at each again after a minute, once at a time, until it moved.

## [2.19.2] - 2026-12-20

### Fixed
- The CI gate of an issue was settled twice, two equal comments `gate`, when the two labels of a leave came as two
  events at once (runner #18, found in the runs on a real runner): each `select` of a workflow `github-issues` moved the
  same issue. The launches of a repository now go one at a time, from `select` to the claims of its objects; those of
  other repositories, and the schedule, side by side.
- A pull request that no longer merged after a push to the working branch was handed over only at the next
  reconciliation (up to ten minutes): GitHub was still working out whether it merged, and the look again a minute later
  was lost with the container of the hook. It is now asked again in the same look, three times three seconds apart.

## [2.19.1] - 2026-12-19

### Fixed
- The address of the GitHub App of a tenant answered 404 when every workflow `github-issues` of the tenant was off,
  so GitHub marked its deliveries failed and the events were not counted (runner #16, found in the first runs on a real
  runner). It now verifies with a package of the type the tenant sees, on or off, counts the event `unrouted` and
  answers 202; 404 only for a tenant without any package of the type.
- The comments `turn-failed` and `limit` of the engine no longer end with an empty code block when the run printed
  nothing (a clone that failed).

## [2.19.0] - 2026-12-18

### Added
- The workflow on GitHub issues, a type of workflow of the runner (runner #14, docs/github-issues.md). The engine that
  works the issues of a GitHub App with a team of agents comes from the workflow package `playbook` of Playbook into
  the runner: its hooks (`server/src/types/githubIssues/`, run as the hooks of any workflow, in a container with the
  network of GitHub) and its built-in agent `runner/github-issues-agent`. A package `type: "github-issues"` carries no
  code: its `workflowId`, its agents, its times, its rules (with `maxChanges` and `failuresToBlock`).
- `tenant` in the manifest of a workflow: only that tenant sees it and switches it on.
- The connections of a tenant: `GET|PUT /v1/tenant/connections/github|memory` (its GitHub App, its memory), never
  read back. The workflows `github-issues` of a tenant share them and one address of webhook
  (`POST /v1/tenant/connections/github/webhook/rotate`), which sends each event to the workflow of its repository;
  the events of a workflow off or of a contract the runner does not know are counted (`events`).
- The contract with the repositories, versioned (`contract` of `dispatch.json`, 1 when none; `GITHUB_ISSUES_CONTRACTS`
  of the client): a repository of another version is never worked, and said.
- When a runner starts, the GitHub App and the memory a tenant gave the package `playbook` become its connections.
- Client: `connection`, `setConnection`, `rotateConnectionWebhook`, `GITHUB_ISSUES`, `GITHUB_ISSUES_CONTRACTS`,
  `RunnerWorkflowView.githubIssues`.

### Changed
- `select` of a workflow `github-issues` is told the issues the runner has a turn on: the rules leave them alone (a
  pull request in conflict no longer moves an issue while its agent works on it).
- The hooks of the type end as soon as they answer (the dispatcher kept a timer of a minute).

## [2.18.0] - 2026-12-16

### Added
- The image of a runner built FROM llmnative-runner (runner #13). Its Dockerfile declares `RUNNER_IMAGE` (the
  repository) and `RUNNER_IMAGE_VERSION` (its version), both or none, with `RUNNER_UPDATE_VARIABLE`. `/health` and
  `GET /v1/platform/status` say `image: { repository, version }`; `version` stays the base's. Client `RunnerImage`, in
  `RunnerHealth` and `RunnerStatus`.

### Fixed
- The update by itself of a runner built FROM llmnative-runner could not succeed: it compared, set and checked the
  version of the base, which the compose of that image does not use (agentico#50). It now takes versions of the
  image: the one running for `same`, the new one in its variable, checked on `image.version` of `/health`; no agent
  image of llmnative-runner pulled. The first update to a release built on 2.18 is still done by hand: the helper is
  the one of the runner running.

## [2.17.0] - 2026-12-15

### Added
- The project and the agent of a run of a workflow in its origin (runner #12). When its object names a choice
  (`choice: { project, agent }`, 2.16), the run carries it as `origin.choice`, in its record (`GET /v1/runs`,
  `GET /v1/runs/<id>`) and in every notification to the app. The app's log of the runs can say whose project and
  which role a run was (Agentico CR-064). A run whose object names no choice has the origin of before.

## [2.16.0] - 2026-12-14

### Added
- The model of an agent of a workflow resolved when its run starts (runner #11). `GET|PUT /v1/choices` keeps, for each
  project of the tenant, the model and effort chosen for each of its agents (`{ project, agents: { <agent>: { provider,
  model, effort? } } }`; none takes the project away), written by who administers the tenant (`accounts:tenant`), read
  by who uses it; saved in `choices.json` beside its defaults. Both answer the `default` of the tenant too: the first
  provider of its defaults with a model. Client `choices.get()`, `choices.set(project, agents)`.
- An object of `select` may say `choice: { project, agent }`: its run takes the choice of the project for the agent
  first (then the models of the object, for when that one is out of credit), else the models of the object, else the
  default of the tenant. With nothing the run does not start and `apply` gets `no-default`. An object without
  `choice` runs as before.

## [2.15.0] - 2026-12-14

### Added
- The rules of a workflow for a tenant (agentico #44): `GET|PUT /v1/tenant/workflows/<owner>/<name>/rules`
  (`packages:tenant`) with `runMinutes` (1 to `claimMinutes`), `failuresToError` (1-20) and `maxPerGroup` (1-100). Saved
  in `rules.json` of the workflow of the tenant, they win over the manifest's from the next run; `null` puts the
  manifest's back. Wrong values: 400 `invalid` with `problems`, nothing saved. The view of a workflow says `rules`, each
  with its `source` (`tenant`, `manifest`), the manifest's and `claimMinutes`. Client `workflowRules(name)`,
  `setWorkflowRules(name, patch)`.

## [2.14.0] - 2026-12-14

### Added
- The limits of the machine set by the platform (runner #10): `GET|PUT /v1/platform/limits` (platform key) with
  `maxRuns` (1-1000), `agentMemory` (`512m`, `3g`) and `agentCpus` (0.5-64, in halves). Saved in `limits.json` of the
  volume, they win over `MAX_RUNS`, `AGENT_MEMORY` and `AGENT_CPUS` of the environment and hold for the next agents,
  without restart; `null` goes back to the environment. Wrong values: 400 `invalid` with `problems`, nothing saved.
  `GET /v1/platform/status` says `limits`, each with its `source` (`saved`, `environment`, `none`). Client
  `platform.limits()`, `platform.setLimits(patch)`.

## [2.13.1] - 2026-12-13

### Fixed
- The commands of an opencode agent are steps of its run (and of its chat), as those of Claude Code: opencode says
  each once it ended, the command by its first line, anything like a token masked. Before, a run of opencode kept only
  its text, and what it did could not be read.
- A harness stopped as silent says what it was doing last: the run ends `timeout` with `problems`
  (`silent for 10 minutes waiting for the model`, `… running <command>`, `… after <command> ended`); the log line
  `chat answered` has `silentAfter`, the error of a chat `after`. opencode does not say its retries towards a provider:
  waiting for the model covers them.

## [2.13.0] - 2026-12-13

### Added
- `MAX_RUNS`: the agents "harness" of the runs at work at once on the whole runner, every tenant together (the
  workers of a studio). Past it a run waits in the queue of its tenant and starts when one ends; a run asked with
  `POST /v1/run` and no room answers `busy` (429). Empty or absent: as before, only `MAX_CHATS_PER_TENANT` limits them.
- `GET /v1/platform/status`: `load.runs` (the agents of the runs at work) and `load.maxRuns` when set.
- Client: `RunnerPlatformStatus.load.runs`, `load.maxRuns`.

## [2.12.0] - 2026-12-13

### Added
- An agent of a workflow only (runner #9, phase R6): the manifest of an agent takes `chat` (a boolean); `chat: false`
  is kept and in the catalog (`GET /v1/packages`), so the apps do not offer the agent in their chats. Absent or `true`:
  as before. Anything else is a problem of the manifest. The agent runs as the others (a workflow, `POST /v1/run`).
- Client: `RunnerAgentManifest.chat`.

## [2.11.0] - 2026-12-12

### Added
- The models of a run in order (runner #8, phase R5 of the runner by packages): `options.models`, 1 to 10
  `{ provider, model, effort? }`, first the preferred, in `POST /v1/run` and in the `options` of an object of
  `select`. The runner takes the first whose provider is connected with an account with credit; with all of those
  connected out of credit, the first connected (the run ends `no-credit` with `until`); with none connected,
  `no-provider`. It wins over `provider` and `model`; the `effort` of a model over `options.effort`. An object
  of `select` may give `options.provider` too. A list that is not one: `400`, or the object skipped as `invalid`.
- A run of an agent harness out of credit says `until`: the first moment an account of its provider may have some
  again.
- Workflows: a run `no-credit` is no failure. It is not counted for `rules.failuresToError` (the count stays as it
  was), `apply` gets `run: { status: "no-credit", until }` without `onError` and `failures`, and the object is
  released. When another of its `options.models` has credit, the object starts again at once: `select` gets
  `{ type: "credit", object, agent, until }`, as a chain (`step` + 1, up to `rules.maxSteps`). A run refused at once
  starts nothing again.
- Client: `RunnerRunModel` and `options.models` of `RunnerRunRequest`.

## [2.10.0] - 2026-12-12

### Added
- Workflows that prepare the container of their agent (runner #7, phase R4 of the runner by packages), for agents
  that work like a developer: they clone a repository, change it, run its tests, push, use its command line.
  - Hook `prepare` (optional): runs just before the agent of an object and answers `{ repository?, env?, secret? }`.
    The runner clones the repository in the work area (its token read by a credential helper from the variable
    `tokenEnv`: never in the address, `.git/config` or a log), puts the variables in the environment of the
    harness, and lets the agent use its own commands (Bash, edits). A **declared exception** to "no secret in the
    harness". What `prepare` answers is never kept; the values of `secret` are masked in the events, the result,
    `apply` and the logs. `prepare` that fails: no run, `skipped: prepare-failed`, `apply` with `onError`. A clone
    that fails: the run ends as `error: clone-failed`.
  - `group` of an object of `select` and `rules.maxPerGroup`: an object whose group is full waits (`skipped: group`)
    for the next event or time.
  - `rules.failuresToError` (default 1, as before): failures in a row per object (`failures.json`); under it the
    object is released without `apply`, at it `apply` gets `onError` and `failures`; a run that went well ends the
    count.
  - `rules.runMinutes`: a run of the workflow past it is stopped and ends as `error: run-timeout` (a failure).
  - `options: { model, effort }` of an object reach its run.
  - Client: `RunnerWorkflowManifest` with `hooks.prepare` and the new rules; `RunnerWorkflowLaunch` with the reasons
    `group` and `prepare-failed`.

### Unchanged
- Without `prepare`, and for the chats and the runs an app asks, the container and the rules of the harness are those
  of 2.9.

## [2.9.0] - 2026-12-11

### Added
- Workflows (runner #6, phase R3 of the runner by packages): work in the background that starts by itself.
  - Package `kind: "workflow"` (`PUT /v1/packages/workflow/<name>`): triggers `webhook`, `schedule` (cron of 5
    fields, in a time zone) and `run`; `routing` from the state of an object to an agent and command; `handoff`;
    `rules` (claim, objects per event, `onError`, `chain`/`maxSteps`, `holdWrites`, `approveApply`); its
    `agents` and `tools`; its `config` per organization; hooks `verify`, `select`, `apply` in Node or Python, each
    run as a tool in a container of its own (`RUNNER_HOOK`, `RUNNER_TOOL_CONFIG`). Broken while its agents or tools
    are missing.
  - A deterministic engine: verify → select → the route the source gives (its dispatch) or the routing by state → a
    claim per object (one run at a time, it expires) → a run of the agent in the background with
    `origin: { workflow, trigger, object, step }` → apply (with `onError` when it failed or was interrupted) → released.
    The state of the hooks is kept per organization (1 MB). A restart applies the steps of the runs interrupted.
  - Activation: `PUT /v1/tenant/packages` takes `workflows` (`409 workflow-incomplete` with what is missing);
    `GET /v1/tenant/workflows[/<owner>/<name>]`, `…/schedules` (`GET|PUT`: an expression of its own, off, the
    zone), `…/webhooks/<trigger>/rotate`, `…/applies/<run>/approve|reject`; `GET|PUT
    /v1/tenant/packages/workflow/<owner>/<name>/config`.
  - `POST /hooks/wh_<id>`: the webhook of a workflow of an organization, public, at an address nobody guesses;
    `202` then `verify`; `404` when the workflow is off, `413` over 1 MB, `429` over `WEBHOOKS_PER_MINUTE`.
  - `POST /v1/run` with `kind: "workflow"`: a workflow started by hand with an event (`202 { launched, skipped }`).
  - `PUT /v1/platform/notify`: the app hears of the runs of its workflows (started, needs-approval,
    apply-approval, finished) with a POST signed with HMAC, in order, tried again; `GET /v1/runs?origin=&since=`.
  - Client: `tenantWorkflows`, `tenantWorkflow`, `workflowConfig`, `setWorkflowConfig`, `workflowSchedules`,
    `setWorkflowSchedules`, `rotateWebhook`, `decideApply`, `runWorkflow`, `notify`, `setNotify`; types
    `RunnerWorkflowManifest`, `RunnerWorkflowView`, `RunnerRunOrigin`, `RunnerNotification`.
- Runs that do not stop for a person: `options.writes: "auto"` — the writes of the tools run at once and stay in
  `writes` with `approvedBy: "auto"` (and on the events); `"hold"` holds them, as in 2.8. The runs of a workflow are
  `auto` unless `rules.holdWrites` (all, or some tools).
- `/v1/info` capability `workflows`.

### Changed
- `RunnerClient.run(request)` without `how` is typed `RunnerRun` (overloads); with `how`, the union as in 2.8.
- `GET /v1/runs?since=` reads when a run last changed (`updatedAt`), not only when it was made.
- `holdWrites: false` in the background is `writes: "auto"`: its writes are now kept in the run.
- `RunnerActivePackages` has `workflows` (optional in the type: a list without it switches every workflow off).

## [2.8.0] - 2026-12-11

### Added
- Agents with tools and runs in the background (runner #5, phase R2 of the runner by packages).
  - Agent `execution: "harness"`: it works in a chat container of Claude Code or opencode (the account of the
    organization) with the tools it declares (20 at most), given as MCP tools; each call runs the tool in its own
    container, as in 2.7. Its skills go where the harness reads them; it may write files in its work area, never run a
    shell. Its final answer is checked against the output schema of the command. `409 no-harness` without a
    subscription, `409 tool-not-active` when one of its tools is off.
  - `POST /v1/run?wait=<seconds>` or `?async=true`: the run in the background, queued per organization
    (`MAX_QUEUED_PER_TENANT`, `429 queue-full`), kept on the volume (`RUN_RETENTION_DAYS`). `GET /v1/runs`,
    `GET /v1/runs/<id>`, `GET /v1/runs/<id>/events` (server-sent events), `POST /v1/runs/<id>/cancel`.
  - Writes held for a person: in the background a tool `effect: "write"` does not run; the run ends
    `needs-approval` with its `writes`. `POST /v1/runs/<id>/approve` runs them (inputs may be corrected) and the
    agent gives its final answer; `reject` skips them with a reason. `options.interactive`: each write is asked as
    an event `approval-required` while the run goes on.
  - `options.session`: the work area of an agent kept between its runs (`WORKSPACE_TTL_HOURS`,
    `DELETE /v1/sessions/<id>`).
  - A restart ends the runs under way as `error: interrupted`; those waiting for a person stay and can be approved.
  - Client: `run(request, { wait?, async? })`, `runs`, `getRun`, `runEvents`, `approveRun`, `rejectRun`,
    `cancelRun`, `deleteSession`; `RunnerRun` has `needs-approval`, `cancelled` and `writes`.
- `/v1/info` capabilities: `runs`, `harnessAgents`.

### Changed
- An agent `model` with tools is refused (`execution "harness" for an agent with tools`).
- `POST /v1/run` without `wait` or `async` stays synchronous, as in 2.7 (issue #5 asked for 202 by default: kept
  so for the clients of 2.7); `options.interactive` or `holdWrites` there answer `400`.

## [2.7.0] - 2026-12-11

### Added
- Packages (runner #4, phase R1 of the runner by packages): the runner is born empty and receives sub agents and
  tools from the apps that own them, one version each, on its volume (`/data/packages`).
  - `PUT /v1/packages/<agent|tool>/<name>` with a platform key of an app: a tar in gzip (20 MB at most) with
    `agentico.json`, checked (manifest, paths, the canonical digest in `X-Package-Digest`) and put in place at once;
    the same files again change nothing. `DELETE` of one, `DELETE /v1/packages` of every package of the app (it
    disconnects); another app's package is never touched (`403`). `GET /v1/packages`: the catalog, for every key.
  - Per tenant (permission `packages:tenant`): `GET|PUT /v1/tenant/packages`, the packages switched on;
    `GET|PUT /v1/tenant/packages/tool/<owner>/<name>/config`, the values a tool asks for (0600, never answered back).
  - `POST /v1/run` (permission `run`): a package switched on, synchronously, input and output checked against the
    schemas of its manifest. A tool runs in a container of its own (`node:24-slim` or `python:3.13-slim`, user nobody,
    no capabilities, no network unless it declares hosts, memory, cores and time limited); an agent `model` is one
    answer of the model of the tenant, `below-threshold` under its threshold. The log never has input, output or
    configuration.
  - Client: `packages`, `registerPackage`, `removePackage`, `removeAllPackages`, `tenantPackages`,
    `setTenantPackages`, `toolConfig`, `setToolConfig`, `run`; `RunnerError.problems`.
- `/health` says the tools running (`tools`).

## [2.6.2] - 2026-12-09

### Added
- `RunnerAccounts` takes `framed={false}`: only the providers, without its card, title and intro, for a host that puts
  them in a page or modal of its own (the Connections of Agentico, CR-040). A host may offer a person the keys by use
  too (`providers`): the runner already keeps them for a person and uses them before the tenant's.

## [2.6.1] - 2026-12-04

### Fixed
- A chat on Claude Code: a new block of text after one already written (the text before a tool, then the one after
  it) starts a new paragraph, no longer glued to the end of the other.

## [2.6.0] - 2026-12-03

### Added
- Runners on Coolify (runner #3, step 5). `install/coolify.yaml` takes the version of both images from the variable
  `RUNNER_VERSION`, so a runner there is updated through the API of Coolify: `@llmnative/runner/setup` has
  `coolifyCompose(version)` (the same file), `coolifyClient`, `checkCoolify(link)` and `updateOnCoolify(link, version)`
  (the variable set, the resource deployed again). The screen to add a runner has "On Coolify": the compose to paste,
  what to do in Coolify, then its address and the pairing code.

### Changed
- A runner on Coolify (label `coolify.managed`) does not update itself: Coolify recreates its containers from its own
  panel (`not-compose`, `updatable: false`).

## [2.5.0] - 2026-12-03

### Added
- The runner updates itself (runner #3, step 4), on the request of a platform key: `POST /v1/platform/update { version }`
  (202; refused when it is not a version, the one running, work in progress, another update running, or an install it
  cannot update by itself — `not-compose`, e.g. a Coolify resource) and `GET /v1/platform/update`; `/v1/platform/status`
  says `updatable` and the last `update`. A short-lived helper container (`docker:27-cli`, which has compose) gets the
  Docker socket, the folder of the install and the data of the runner (as the labels of its compose service say them):
  it keeps the `.env` (`.env.bak-<from>`), sets the version (`RUNNER_UPDATE_VARIABLE`, default `RUNNER_VERSION`), pulls
  the agent image and the service, recreates it, and waits for the new version to answer on the network of the runner;
  when it does not, the previous version goes back. The outcome (`running`, `done`, `failed` with `pull`, `unhealthy`
  or `start`) is in `update.json` of the data. Client: `platform.update(version)`, `platform.updateState()`.

## [2.4.0] - 2026-12-03

### Added
- The defaults of a tenant (runner #3, step 3): for each provider the model and the effort a launch starts with, kept by
  the runner so that every app of the organization reads the same. `GET /v1/defaults` (whoever uses the tenant: a person
  with `accounts`, the tenant with `accounts:tenant`) and `PUT /v1/defaults/<provider> { model?, effort? }` (only the
  tenant, with `accounts:tenant`; empty takes it away; a model or an effort that is not one is refused). Kept in
  `tenants/<tenant>/defaults.json`, said in the log (`defaults set`). Client: `defaults.get()`, `defaults.set()`;
  `forwardToRunner` lets `/v1/defaults` through.

## [2.3.0] - 2026-12-03

### Added
- The context of a launch (runner #3, step 2): `context` on `/v1/complete` and on a message of a chat, a few short fields
  (organization, project, memory, runId…; at most 12, strings of 200 characters, 2 KB): passed to the harness in
  `RUNNER_CONTEXT` and written in the log as labels (`organization`, `project`, `memory`, `runId`, `contextApp`,
  `agent`), never read by the runner. A context that is not one is refused (`400 invalid`).
- The system prompt of a launch: `system` (up to 200,000 characters), written in a file of the container and given to
  the harness apart from the message: Claude Code `--append-system-prompt-file`, opencode the prompt of an agent of its
  own (`--agent runner`). The instructions stay the same from one message to the next, so the cache of the provider
  holds. Never written in the log.

## [2.2.0] - 2026-12-03

### Added
- The outcome of every run, readable by a machine (runner #3, step 1): an answer brings `outcome`, a message of a chat
  ends with `done` (or `error`) carrying it: `{ status: 'ok' | 'no-credit' | 'failed' | 'stopped', usage, paidBy, model,
  until? }`. `usage` has the tokens read from and written to the cache apart (`cacheReadTokens`, `cacheWriteTokens`),
  the reasoning tokens and the cost the harness estimates (`costUsd`); `inputTokens` still holds the cache too.
  `paidBy` is the id of the account on the runner (`u:` of the person, `t:` of the tenant) and its kind
  (`subscription` or `key`): never a key, a label or an email. Chats on Claude Code report their tokens too.
- opencode runs with `--format json`: its text part by part, the tokens and the cost of each step, an error said as one
  (a plain text from an older opencode is still read).

### Changed
- An account out of credit is read from what the harness says in a structured way: the `rate_limit_event` of Claude
  Code refused by a limit of the subscription (its reset is the end of the wait), a 402 of the provider. The patterns
  on the text remain only for a harness that says nothing of it; the log tells which (`creditFrom: harness | text`),
  with the tokens of the run.

## [2.1.0] - 2026-12-02

### Added
- The tools of a chat follow the client: `POST /v1/chats/<id>/messages` takes `tools` (the same shape and checks as
  at the start of the chat), which become the tools of the chat for that message and the next ones; without `tools`
  the chat keeps the ones it had, an empty list leaves it with none. Nothing restarts: the MCP server of the tools is
  written again for each message. Client: `chats.send(id, { text, model, tools })`. For an assistant that stays open
  while the person moves through the pages of an app (Agentico CR-033, runner #2).

## [2.0.3] - 2026-12-02

### Fixed
- A tool of the client may have a hyphen or a capital in its name, as MCP and Claude allow (`^[A-Za-z0-9_-]{1,64}$`):
  `html-to-liquid_import` was left out of the chat in silence, and the agent could not hand the work to that subagent.

## [2.0.2] - 2026-12-02

### Fixed
- A message of a chat can be up to 1 MB (it was 20,000 characters): the brief of an agent carries what it collected
  (a page, a sitemap, a CSV) and was refused as `invalid`. The message reaches the harness from a file of the container
  (`/tmp/runner-message.txt`), never from a variable of the environment, which Linux limits to ~128 KB; opencode takes
  a message too long for an argument as an attached file.

## [2.0.1] - 2026-12-02

### Fixed
- A full runner no longer refuses a new chat of a person who has idle ones: their idle chat used least lately is closed
  to make room (`chat closed for room` in the log); never a chat of another person, nor one answering or waiting for
  a tool. Before, every conversation of a panel left its chat open until it was idle for 30 minutes, and the seventh
  answered `busy`.

## [2.0.0] - 2026-12-02

### Changed (breaking)
- A tenant is an organization (issue #1): the apps of a suite that work for the same organization share its tenant and
  its accounts. A platform key is paired for an app (`{ app }` in `/v1/pair` and `/v1/pair/requests`;
  `client.pair(code, name, { app })`, `client.requestPairing(name, { app })`) and sees the tenants it made and those the
  admin granted it. Making a tenant another app made answers 409 `needs-grant` and leaves a request for the admin.
- `client.pair` and `client.requestPairing` take a scope: a string is still the project of the keys before 2.0.

### Added
- Grants: `GET /v1/admin/grants`, `POST /v1/admin/grants/<id>/approve|deny`, `PUT|DELETE
  /v1/admin/tenants/<id>/platforms/<key>`; `client.grantRequests`, `answerGrant`, `grantTenant`; in the console, the
  organizations asked for and, on each tenant, the apps that see it.
- `X-Runner-App` and `X-Runner-Project` (client options `app`, `project`; `forwardToRunner` target): a label of
  completions and chats in the log, never a scope.
- Migration from 1.x: `POST /v1/admin/migrate-tenants` (`client.migrateTenants`, CLI `migrate-tenants [--apply]
  [<from>=<to>]`), a dry run by default. `<app>-<org>` → `<org>`; into an organization already there the accounts are
  merged (the same token once, the order of the one there first); keys, module data (`RunnerModule.renameTenant`) and
  grants follow; the platform keys of a project become keys of the app and keep seeing what they saw.

### Kept
- Platform keys of a project made before 2.0 keep owning `<project>` and `<project>-…` until the migration; keys with
  neither app nor project keep seeing every tenant.

## [1.5.0] - 2026-11-28

### Changed
- `RunnerAccounts` as the connections of the framework (CR-157 of @llmnative/react 3.22.0): a box per provider
  (Claude Code, OpenCode Go and, for a tenant, each provider by use) with how many accounts it has, or their state when
  all are out of credit; the box opens its modal with the accounts in the order they are used (`ConnectionList`):
  renamed, ordered, revoked, added with the sign-in of Anthropic or an API key, and what the host gives under them
  (`renderProvider`). `onStack` also when that modal opens. The peer `@llmnative/react` is now `^3.22.0`.

## [1.4.0] - 2026-11-27

### Added
- The name of an account: `PATCH /v1/accounts/<provider>/<id>` `{ label }` (the email of the account, say; empty
  takes it away), `client.accounts.rename`.
- `RunnerAccounts`: one section per subscription (Claude Code, OpenCode Go), each with several accounts in the order
  they are used (dragged, or moved with the arrows of the handle), their state (available, or the limit and when it
  comes back), their name, renamed in place; a second Claude account with the warning on personal subscriptions; a
  token of `claude setup-token` next to the sign-in, the link copied too; for a tenant, the API keys of the providers
  by use in their own section. `renderProvider` shows what the host gives under a subscription (e.g. the model its
  chats start with), `onStack` tells the host a modal of its own is open over it.
- `AddRunner` `position` (`'right'`): the modal on the right, over another.
- `forwardToRunner` forwards `PATCH` too (the name of an account, through the backend of a host).

## [1.3.1] - 2026-11-26

### Fixed
- The client names the permission `modules` (`RunnerPermission`) and the modules of `/v1/info`.

## [1.3.0] - 2026-11-26

### Added
- Modules (`server/src/modules.ts`): what a product builds on the runner without forking it. An image
  `FROM llmnative-runner` adds its modules and names them in `RUNNER_MODULES` (files or packages exporting a
  `RunnerModule`). Each one is started with the runner as it is — its tenants, their keys and accounts (`keysFor`),
  their credit, the containers of the harnesses, a folder of its own (`DATA_DIR/modules/<name>`) — and serves
  `/v1/modules/<name>/…` for one tenant (a project key with the new permission `modules`, or a platform key of its
  project with `X-Runner-Tenant`) and `/hooks/<name>/…` in public (a webhook: the module checks its signature). It hears
  when a tenant is removed. A module that fails to load or start is left out and said in the log. `/v1/info` lists the
  modules.

## [1.2.0] - 2026-11-26

### Added
- A platform key of a project: pairing (by code or by asking) can name a `project` (lowercase and digits, no hyphen).
  That key sees, makes, reaches and gives keys only for the tenants `<project>` and `<project>-<tenant>`, and sees and
  revokes only the platform keys of its project: several projects share a runner without seeing each other. The
  console shows the project of each request and lists the connected platforms («Connected platforms»), where the
  admin gives a project to a key made before (`PUT /v1/admin/keys/<id>/project`); until then it sees every tenant.
  `installAndPair({ project })`, client `pair(code, name, project)`, `requestPairing(name, project)`, `setKeyProject`.
- API keys of the providers by use (Anthropic, OpenAI, Gemini, Mistral, DeepSeek, OpenRouter) as accounts of a tenant
  or a person, run by opencode in answers and chats with the model named as opencode wants it (`gemini` →
  `google/<model>`); `/v1/models` says the kind of each provider (`subscription` | `usage`). `RunnerAccounts` adds the
  key of any provider (`providers` prop; a tenant gets them all by default).

## [1.1.2] - 2026-11-26

### Fixed
- Claude sign-in asked twice at once (the page of a person in React strict mode, two tabs): the second request killed
  the CLI of the first, and the first, ending without its link, closed the second: both failed with "could not start
  the sign-in". Now a sign-in going gives the same page of Anthropic to both, and an ending sign-in closes only itself.

## [1.1.1] - 2026-11-26

From the first try of 1.1.0 in a browser.

### Fixed
- Console: «Sign in» works with a token the password manager of the browser filled in (it was disabled until the
  token was typed).
- Adding a runner: one call lost while waiting for the approval (a cold start of the backend) no longer shows an
  error; only five in a row do.

### Changed
- Adding a runner asks no name: the runner is named after its address.
- The buttons of each step are in the footer of the modal, on the right.

## [1.1.0] - 2026-11-26

### Added
- Connecting a runner already installed by asking it (device flow), as signing in to a service from another
  device: the platform asks (`POST /v1/pair/requests`, public, bounded: 20 waiting, 60 in ten minutes, 10 minutes
  each), the admin of the runner approves in the console (`/console/?approve=<code>`, the same code shown on both
  sides, with who asked and from where), the platform asks again with its secret (`POST /v1/pair/requests/poll`) and
  gets its platform key once. No code to copy.
- Admin routes `GET /v1/admin/pairing/requests`, `POST /v1/admin/pairing/requests/<code>/approve|deny`; client
  `requestPairing`, `pollPairing`, `pairingRequests`, `answerPairing`.
- UI: «It is already installed» asks the address, then shows the code and «Open the runner to approve», and
  connects by itself when approved (`RunnerFleet.startPairing`/`pairingStatus`); the pairing code stays as «I have
  a pairing code». The console lists the requests and can remember the admin token on the browser.
- `npx @llmnative/runner setup` connects runners the same way.

## [1.0.3] - 2026-11-26

### Fixed
- `curl … | sh`: the installer is read whole before it runs (everything in `main`) and Docker commands get no
  standard input; before, `docker compose exec` could swallow the rest of the script, which then ended with
  "Syntax error: end of file unexpected" (seen upgrading a VPS to 1.0.2: the runner was up, the summary missing).

## [1.0.2] - 2026-11-26

From the first automatic installation on a new VPS (161.97.140.94).

### Fixed
- Docker while the mirrors of Ubuntu are syncing ("File has unexpected size"): when get.docker.com fails, Docker is
  installed from its own repository with the indexes already there, tried again up to 3 times.
- Without `--key`, the command line and the setup page use the key (and user) `~/.ssh/config` gives the host, then
  the default keys; the setup page offers "The SSH key of this computer".

### Changed
- The workflow that publishes is `publish.yml` (was `release.yml`), the same name as the other packages: one
  Trusted Publisher configuration for all of them.

## [1.0.1] - 2026-11-26

Compared with the runner in production (Playbook 0.53.0 on Coolify, the reference).

### Added
- `npx @llmnative/runner setup`: the screens to add runners on this computer (installed for you over SSH, the guide
  for dummies, or a runner already installed), SSH from here, the runners and their platform keys in
  `~/.llmnative-runner/fleet.json` (0600). The same `RunnersSettings` a platform shows.
- `install.sh --agent-memory 3g --agent-cpus 3`: limits of each container of a harness (`AGENT_CPUS` in compose too).

### Fixed
- Chat replies through Caddy: flushed at once and kept open when Caddy reloads (as the proxy of the runner in
  production does with `stream_close_delay`), with a Caddyfile instead of `caddy reverse-proxy`.
- Containers of chats and answers left by a runner before a restart are removed at start (in production some ran for
  weeks).

## [1.0.0] - 2026-11-25

The runner of Playbook (0.53.0, history kept) as a product of its own, without anything of Playbook.

### Added
- **API v1** (`openapi/v1.yaml`): platform keys from a pairing code, tenants and their project keys with
  permissions, accounts per tenant and **per person** (`X-Runner-User` with `act-as-user`), models, answers, chats with
  NDJSON replies and the tools of the client over MCP. Keys kept as hashes.
- **Accounts per person**: each person connects their own Claude subscription (sign-in of Anthropic run on the runner)
  or OpenCode Go key, used only for them; then the accounts of the tenant. Out of credit: the next account, then
  `no-credit` with the time of the reset.
- **Installer**: `install.sh` (Docker, compose with Caddy TLS, pairing code; run again or `--upgrade`), its checksum
  in each release, `coolify.yaml`.
- **Console** at `/console` with the admin token: state, pairing codes, tenants, keys, accounts of a tenant.
- **`@llmnative/runner`**: `/client` (`RunnerClient`, `forwardToRunner` for the backend of a host), `/ui`
  (`RunnerAccounts`, `RunnersSettings` with automatic install, guide or existing runner, `InstallGuide`,
  `RunnerConsole`, en/it), `/setup` (install over SSH), `/steps` (one description of the installation), CLI
  `npx @llmnative/runner install|guide|pair`.
- Image of the harnesses `llmnative-runner-agent`: Claude Code and opencode only (amd64, arm64).

### Removed (stay in Playbook)
- Turns on GitHub issues, webhooks, workflows, design sessions, knowledge, memory, backups.
