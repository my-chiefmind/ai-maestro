# Getting started

The handbook for running AI Maestro in a real repo: what you maintain, how to tune it, the
alternative layouts, and what to do when something breaks.

Two shorter reads come first, and this guide assumes them rather than repeating them:

| If you want… | Go to |
| --- | --- |
| The pitch and the shortest path in | the [README](../README.md) |
| A step-by-step first run on a brand-new project, in plain language | the [new-project demo](https://mychiefmind.com/ai-maestro/demo) |

This guide is for the next part: adopting the kit into an **existing** codebase, and living with
it afterwards.

## Jargon, once

- **Agent** — an AI role with a focused job (a planner, a backend dev, a reviewer).
- **Model** — which AI runs an agent (e.g. `opus`, `sonnet`, `haiku`); bigger = smarter/slower/pricier.
- **Worktree** — a throwaway second copy of your repo on its own branch, so an agent can work
  without touching your `main` checkout. AI Maestro creates and cleans these up for you.
- **Rendering** — AI Maestro generates the agent/skill files for your project from a couple of
  config files. You edit the config; a script writes the rest.
- **Initiative** — an optional grouping above epics, for a project with several independently
  valuable outcomes. Most projects never use one; see [Initiatives](#initiatives-optional).

## Before you start

You'll need:

- **git** and a repo (new or existing — both work the same way).
- **Node.js 18+** — check with `node --version`.
- **An agentic coding tool** that can run subagents — [Claude Code](https://claude.com/claude-code),
  Codex, or a compatible harness.

That's it. The core kit is **dependency-free**, so setup needs no `npm install` and starts
nothing running.

## Set up — one command, a few questions

The command and the questionnaire are covered in the
[README quickstart](../README.md#path-1--instant-setup-with-npx). The rest of this section is
what that summary leaves out.

**Answering non-interactively** — for scripts, CI, or an agent running setup on your behalf —
pass any of `--name`, `--areas`, `--outcome`, `--users`, `--stack`, `--constraints`, `--run`,
`--test`, plus `--yes`. Anything you omit falls back to `propose one`, which becomes an open
question in your brief rather than a silent blank. The optional tracker takes `--tracker`
(`none`, `atlassian`, `monday`, `both` or `other`; default `none`), `--jira-project`,
`--confluence-space`, `--monday-board` and `--tracker-runtimes claude,codex`. A re-run keeps
the saved tracker, and any of these flags passed on the re-run update it. `other` reuses an
MCP server your runtime already has: name it with `--tracker-server <name>`.

**Connecting the tracker** — `--connect-trackers` adds the missing Atlassian or monday.com MCP
servers to each runtime (`claude mcp add --scope local …`, `codex mcp add …`); an interactive
setup asks instead, and offers to start sign-in. A server the runtime already has, even under
another name, is kept and never overwritten. Afterwards:

```sh
maestro tracker check            # each service, per runtime; --json for scripts
maestro tracker connect --login  # add what's missing and start each runtime's own sign-in
```

`check` exits 0 when nothing needs attention, 1 when a connection does, and 2 when the command
or the config can't be used. It never prints what the runtime returns, and destination and
write access always stay *unverified*: run the **tracker** skill (`/tracker` in Claude Code,
`$tracker` in Codex) to read the destination with the session's real tools. Tokens stay in
each runtime's own sign-in storage; nothing is synced in the background. If your organization
registers the server under its own name, set `"servers": { "atlassian": "<name>" }` in the
`tracker` block of `config.json`.

**Writing to the tracker** — an agent writes only on your request, and every write passes two
checks. `maestro tracker write-check --service jira --destination ENG` passes only for a
configured service and the destination saved in `config.json` (exit 1 otherwise), and prints
what the agent must confirm with you. The agent then shows you the destination, the item and
the change, and waits for your yes: one yes, one write. An unattended run, a workflow stage or
a subagent has no one to ask, so it does not write.

**From a clone** — cloning the kit instead of using npx gives the identical layout
(`git clone https://github.com/my-chiefmind/ai-maestro.git maestro`); `npm run setup`
then runs from inside the `maestro/` folder. If you'd rather stay at your project root,
`node maestro/bin/cli.mjs setup` is exactly equivalent.

**What it won't clobber** — existing root `CLAUDE.md` or `AGENTS.md` files are never overwritten,
nor are unmanaged `.codex/agents` or `.agents/skills` files. An existing `context.md` is kept
rather than replaced by your answers. `setup` is idempotent: re-running does nothing once you're set up.

**The board prompt** — `setup` ends by asking *"Open the visual board now?"*. `--yes` opens it
without asking; `--no-board` skips the prompt entirely. Both matter for scripted/CI runs, which
never auto-start the server (it blocks until stopped).

**No command at all** — running `ai-maestro` (or `maestro`) bare prints the help, then in an
interactive terminal shows a numbered picker for `setup` / `sync` / `validate` / `init`.

> **Adopting into an existing codebase?** Don't answer the questionnaire from memory — have your
> coding agent fill it in from the real repo, then plan a board of near-term work for you to
> review. The ready-made prompt for that is
> [Path 2 in the README](../README.md#path-2--hands-free-onboarding-with-an-ai-coding-agent).

## What you maintain

AI Maestro is a **sidecar** — the tooling lives in `maestro/`, the generated agents land at your
repo root, and your application code is never touched. See the
[layout diagram](../README.md#how-it-sits-in-your-project) in the README.

You maintain **three things** — `config.json`, `context.md`, and the **board**. Everything in
`.claude/`, `.agents/`, and `.codex/` is rendered from them, so it is never the thing you edit. After any change to
`config.json` or `context.md`, re-render (from inside the `maestro/` folder):

```bash
npm run sync
```

In CI or a pre-commit hook, add `--check` to fail if the generated files are stale. `sync` only
removes files it generated last time (tracked in `.maestro.lock`), so unmanaged runtime files
are left alone.

## The brief — `maestro/context.md`

This is the **brief every agent reads** — the single biggest lever on output quality. `setup`
writes it from your answers, and anything you left as `propose one` is listed under **Open
questions** for the agents to resolve and show you. Keep it short and true:

- What the app is and who it's for
- Stack and conventions per area
- **The test command for each area** (e.g. `backend → make test-api`)
- Guardrails: protected branches, where secrets come from, anything human-gated, known-failing tests

> **Existing project?** This is where you write down the tribal knowledge — how tests run, what
> not to touch, what's fragile.
> **New project?** Start with two lines and grow it as the project takes shape.

Re-run `sync` after editing so the context reaches the agents.

## The plan — `maestro/board/plan.json`

`context.md` says **how to work here**. The plan says **what this project is for and where its
boundary is** — and unlike the brief, it is enforced.

| Section | What goes in it |
| --- | --- |
| **Goal** | The outcome, plus a metric you could actually measure |
| **Scope** | In, and — the half that does the work — explicitly **out** |
| **Deliverables** | `D-1` … the artifacts that must exist at the end |
| **Use cases** | `UC-1` … an actor and what they're trying to get done |
| **Functional requirements** | `FR-1` … one behaviour each, with how it's verified |
| **Non-functional requirements** | `NFR-1` … a measurable bar: `p95 < 300ms`, `WCAG 2.2 AA` |
| **Milestones / Risks / Open questions** | Where they're real |
| **Gaps** | What reporting skills found the plan doesn't cover, split required / optional |

`setup` seeds the goal from your brief and leaves the rest empty — everything else is a
commitment only you can make, and a seeded guess would count as filled while being nobody's
decision. Three ways to fill it in:

- **`/plan-update`** — a section-by-section conversation. It proposes from your actual
  repository, writes what you agree to, and tells you the new percentage as it goes. You can
  also just say "add a requirement that exports are CSV" and skip the interview.
- **The web dashboard's Plan tab** — every section, editable in place.
- **`maestro plan`** — the same operations from a shell. `maestro plan status` is the quick look.

### Completeness, and why it's a number

The plan reports a percentage. Sections are **weighted** — a goal is worth more than a
milestone list — and placeholder text (`TBD`, `propose one`) never counts as filled. Open
**required** gaps are added to the denominator, so a report finding a hole in the plan visibly
lowers the number until someone accepts or declines it.

### Invariants — rules agents cannot violate

`verify` on a plan item says how a human would check it. **`enforce`** is a command that runs:

```bash
maestro plan add nonFunctional --text "No record written unencrypted" \
  --budget "zero plaintext writes" --enforce "npm run check:encryption"

maestro plan check          # runs every enforce command — put this in CI
maestro plan check --json   # exit 1 and machine-readable output on any violation
```

The release gate runs the invariants a ticket traces to, and a non-zero exit is a hard no-go —
not weighed against how good the change looks. This is the difference between a rule stated in
a brief (which a confident model can talk itself past) and a rule that fails the build.

The kit ships the mechanism and none of the rules: what must never be violated belongs to your
product, not to this framework.

### The scope gate

Every ticket carries `traces_to`: the plan item ids it serves. That is what makes the plan more
than a document.

| Where | What happens to an out-of-scope ticket |
| --- | --- |
| `validate` / the web dashboard's save button | **Warning.** The board stays valid — jot the ticket first, plan it after. |
| The orchestrator picking a ticket | **Refused.** Nothing runs that the plan doesn't cover. |

Out of scope means: traces to nothing, traces to an id the plan doesn't define, or traces to
something the plan explicitly excluded (`OUT-n`). Fix it by adding the requirement, dropping the
ticket, or — when a human really does want it anyway — writing a `scope_exception` with the
reason, which clears the gate and stays visible in every report.

The gate stays **off** until the plan names at least one deliverable, use case, or requirement.
A brand-new project isn't refused everything.

```bash
node maestro/scripts/plan-write.mjs status   --board maestro/board/data.json
node maestro/scripts/plan-write.mjs coverage --board maestro/board/data.json  # which FRs no ticket covers
```

### Initiatives (optional)

**Skip this section unless your project is large.** Most go straight from plan to epics, and
should — an initiative layer on a project that does not need one is a level to keep consistent
and nothing else.

```
Project plan   the boundary — nothing outside it may run
└── Initiative an independently valuable outcome, delivered by several epics
    └── Epic   a demonstrable delivery outcome, made of tickets
        └── Ticket  the executable, independently verifiable unit
```

Use initiatives when the answer to *"could we ship this half and stop, and it would still be
worth something?"* is yes for two or more separable halves. Aim for **2-6**, each with a
distinct outcome and boundary, and never named after a technical layer — "Customer onboarding"
is an initiative, "Backend" is not.

```bash
node maestro/scripts/plan-write.mjs initiative-add --board maestro/board/data.json \
  --name "Customer onboarding" \
  --outcome "A customer can create and activate an account without contacting support" \
  --metric "80% complete onboarding unaided"

# Give an initiative a requirement. Leave a project-wide one unassigned.
node maestro/scripts/plan-write.mjs edit FR-1 --initiative I-1 --board maestro/board/data.json

# Put an epic in it — a ticket derives its initiative through its epic and never stores one.
node maestro/scripts/board-write.mjs edit-epic e1 --initiative I-1 --board maestro/board/data.json
```

What the machinery then enforces:

- An epic with no initiative **warns**, and its tickets are **not picked**. That is a
  transitional state, not an error — so a board can be migrated one epic at a time.
- A trace across initiatives is an **error**. An epic or ticket may serve a project-wide item or
  one its own initiative owns. A `scope_exception` does not clear this: it is a decision about
  project scope, not about who owns a requirement.
- `coverage` and `status` then report delivery **per initiative**, derived from landed tickets.
  Nothing declares a percentage.

**Leave shared requirements project-wide.** "No PII in logs" applies to every initiative;
assigning it to one counts its delivery there and understates the others.

## Running work in parallel — lanes

By default one ticket runs at a time. Set `orchestration.maxWorktrees` to opt into **lanes**:

```jsonc
"orchestration": {
  "maxWorktrees": 3,                        // pool size: 1–5, or "unlimited"
  "serialFiles": ["infra/terraform/**"]     // added to the built-in serial patterns
}
```

A lane is a worktree that runs a *queue* of tickets, landing each before starting the next — so
the number of live branches is the number of lanes, never the number of tickets. That is what
keeps merges tractable; a worktree per ticket is the arrangement lanes exist to avoid.

Two tickets get different lanes only when nothing suggests they share files. Declaring
**`touches`** on a ticket is what unlocks parallelism:

```jsonc
{ "id": "T-014", "area": "backend", "touches": ["src/api/cart/**"] }
```

Without it the scheduler falls back to epic, then area, and puts anything it can't prove
independent in one lane. A ticket touching a **serial-only** file — migrations, lockfiles,
generated schema — runs alone with the pool drained first.

```bash
maestro lanes plan               # the schedule, and why each decision was made
maestro lanes next               # exactly what may start now
maestro lanes check T-004 T-007  # would these two conflict? (exit 1 if yes)
```

`maestro lanes plan` also lists the pairs held back **only** because their file scope is
undeclared — the one thing you can fix to get more parallelism.

### Continuous delivery pool — swarm mode

Swarm mode keeps safe lane heads moving through implementation, independent QA, repair,
delivery, and a serialized merge queue. It is an optional coordinator policy over lanes, not a
second scheduler, and is disabled by default:

```sh
maestro swarm enable --agents 10 --worktrees 5 --wave-minutes 30
maestro swarm enable --auto-merge   # requests it; status stays fail-closed without a real merge lock
maestro swarm status
maestro swarm disable
```

Run the generated `$swarm`/`/swarm` skill after enabling. The configured agent count is a
target; the active coding harness's concurrency limit remains authoritative. Disable performs
a graceful stop: no new dispatch, while active work checkpoints without losing its branch or
worktree. See [Swarm mode](SWARM.md) for policy and reuse evidence.

## Tuning areas & models — `maestro/config.json`

`setup` already wrote sensible defaults. Adjust to taste:

```jsonc
{
  "project": {
    "name": "my-app",
    "areas": ["backend", "frontend", "infra", "docs"]   // your real areas
  },
  "model": {
    "default": "sonnet",
    "floors": { "infra": "opus" }                        // per-area minimum model
  },
  "humanGates": ["prod release approved", "owner sign-off"]
}
```

- **`areas`** — the parts of your app. Every ticket is tagged with one.
- **`model.floors`** — a ticket runs on the **stronger** of its own `model` and its area's
  floor (a floor can raise a ticket, never lower it). `validate-board` warns on below-floor tickets.
- **`humanGates`** — the allowed `human_gate` phrases; the validator warns on anything else.

A few less common keys, for when you need them:

```jsonc
{
  "roster": ["orchestrator", "principal-engineer", "backend-developer", "qa"],  // narrow the kit's agents to just these (by file basename, no ".md")
  "skills": ["board-validate", "delivery-hygiene"],                            // same idea, for skills
  "targets": { "claude": true, "codex": true }                                // both default true; set either false to disable it
}
```

`roster`/`skills` default to everything the kit ships when omitted. A narrowed entry with a
typo warns (`config.roster: "xyz" matches no agent — typo?`) rather than silently vanishing —
check `sync`'s output after editing either. Claude Code and Codex output are both enabled by
default. Each `.codex/agents/<name>.toml` and `.agents/skills/<name>/SKILL.md` is derived from
the same canonical `agents/` and `skills/` sources as Claude's files, so the targets cannot drift.

## The board — what a ticket needs

`/project-plan` writes the plan and then the board for you, and the web dashboard edits both with
validated pickers — but this is the shape underneath, for when you hand-edit
`maestro/board/data.json`.

A ticket needs at minimum an `id` and a `status`; a **runnable** ticket also wants `name`, `area`,
`agent_plan`, and `model` (the validator warns when a `todo` ticket is missing them):

```jsonc
{
  "id": "T-001",
  "epicId": "e1",
  "name": "Add a health-check endpoint",
  "area": "backend",
  "status": "todo",
  "depends_on": [],                                 // ids of tickets that must finish first
  "agent_plan": ["pe", "backend", "qa", "merge"],   // the pipeline (qa → merge is appended if omitted)
  "model": "sonnet",                                 // the model to run it on
  "traces_to": ["FR-3"]                              // the plan items this serves — the scope gate reads this
}
```

### Writing the board

Don't hand-edit `data.json` — use `maestro ticket`, which is locked, validated and atomic, so a
tab and an agent writing at the same moment can't silently overwrite each other:

```bash
maestro ticket next-id --count 12                     # allocate free ids
maestro ticket add --name "…" --desc "…" --traces-to FR-3
maestro ticket import planned-board.json --replace-sample   # a whole planned board, one write
maestro ticket retrace T-014 --traces-to FR-3         # fix a scope-blocked ticket
maestro ticket drop T-014 --reason "superseded"       # leave the board unfinished, honestly
```

`import` only **adds** — an id that already exists is an error, never an overwrite — so it can't
damage work already on the board. `--replace-sample` clears the starter's placeholder epic and
ticket, and only items explicitly marked as samples. `/project-plan` uses exactly this path.

Validate before running:

```bash
node maestro/scripts/validate-board.mjs maestro/board/data.json
```

## Running the orchestrator

Open your agentic coding tool at your **repo root** (not inside `maestro/`) and invoke the
**`orchestrator`** skill (`/orchestrator` in Claude Code) or ask for the `orchestrator` agent by
name. The skill pre-flights the board and your working tree, then hands off to the agent. Each run it will:

1. Read `maestro/board/data.json` and pick the highest-priority unblocked `todo` ticket.
2. Create a worktree + branch for it (via the `git-branch` skill).
3. Run the ticket's resolved plan (`qa → merge` are appended if absent) on its effective model.
4. Land the change and archive the ticket, or file a blocker and stop.

It does **one ticket per run** unless you tell it to keep going, so you stay in the loop between
tickets. Claiming a ticket is atomic (`maestro ticket claim`), so two runs can never both claim the
same ticket.

### Harness mode (optional): the orchestrate Workflow

The `orchestrator` skill is model-driven — the agent reads the method and follows it. If your
tool supports **Workflow scripts** (Claude Code's Workflow tool) you can opt into a generated
harness where the control flow is deterministic code instead: fix loops capped at 3, security
and release gate verdicts enforced at merge (fail closed), one writer lease at a time, and a
resumable run record per ticket under `.maestro/run/`.

```jsonc
// maestro/config.json
"targets": { "workflow": true },
"orchestrator": {                      // all optional
  "mergeStrategy": "pr",               // "pr" for protected mains; default "local-push"
  "publishBoard": false,               // commit+push board transitions? default false
  "testCmd": { "backend": "npm test" } // per-area test commands the gates verify with
}
```

`sync` then generates `.claude/workflows/orchestrate.js`. Run it with
`Workflow({ name: "orchestrate" })` — no args picks the next unblocked `todo` ticket;
`"start <id>"`, `"status <id>"`, `"resume <id>"`, `"abort <id>"` address one ticket. Finished
tickets are archived (the land-and-archive convention), never left `done` on the live board.

The merge itself is one kit command, `maestro land`, whichever way a ticket is delivered: the
Workflow's merge stage runs it, and so does `maestro run --auto-merge`. It takes the merge lock,
merges with fixed commands (`pr`: push, pull request, checks, squash-merge; `local-push`:
`merge --no-ff`, then push), and reports `"merged"` only once the commit is on the remote base.
A refused merge is `"conflict"`, an unknown outcome is `"failed"`, and in both cases the ticket
is not archived. See `maestro land --help`.

## The visual board

The kit itself runs no server. The visual board is the separate
[web dashboard](../README.md#web-dashboard) package, `@mychiefmind/ai-maestro-web-ui`, and it's optional:

```bash
cd maestro && npm run board   # runs npx @mychiefmind/ai-maestro-web-ui from the project root → http://maestro.localhost:3021
npx ai-maestro-web-ui         # …or run it directly from the project root
```

If you keep boards open for more than one project, the ports move rather than collide: 3021
is only the starting point, and the dashboard prints the URL it settled on.
`npx ai-maestro-web-ui add <path>` registers more projects with it.

## Keeping it clean

- After a ticket lands, the `worktree-cleanup` skill removes its worktree/branch.
- Use the `gc` skill to catch a stale checkout up to `main`.
- Use the `delivery-hygiene` skill when the board starts to feel noisy.
- Use the `dev-report` skill for a read-only "where are we?" snapshot — every repo and
  worktree's branches and uncommitted work, correlated against the board. It changes nothing.
- Use the `atomic-report` skill for a terser, ten-second version of the same idea: flat
  bullets for what landed in the last 24h, what's open, what's next, and open branches.

## Updating the kit

A new kit release doesn't reach your project by itself: the kit you run is the copy `setup`
put in `maestro/`, not the npm package — so `npm update` alone changes nothing you use.
One command refreshes it:

```bash
npx @mychiefmind/ai-maestro@latest update    # from your repo root
npm run update                               # …or from the maestro/ folder — same thing
```

`update` replaces the kit's own files in `maestro/` with the new version's (upstream deletions
propagate too), keeps everything that's yours — `config.json`, `context.md`, and the board's
`data.json` / `archive.json` — then re-renders both runtime targets and re-checks the board. It's safe to
run any time: if you're already current it says so and stops, and it refuses to downgrade
unless you pass `--force`. Review the diff before committing, like any other change.

If you edited kit files in `maestro/` (a patched script, say), `update` merges each one with the
new release instead of overwriting it, and stops with conflict markers where both changed the
same lines. Commit `maestro/` after every update so the next one can find what it merged against.
See [Kit upgrades](./KIT-UPGRADES.md).

The same command covers the other install shapes:

| You installed via… | Update with |
| --- | --- |
| `npx` (the default) | `npx @mychiefmind/ai-maestro@latest update` |
| Local dependency | `npm update @mychiefmind/ai-maestro`, then `npx ai-maestro update` |
| Git clone | `node <kit>/bin/cli.mjs update` — pulls the clone, then re-renders |
| The vendored copy itself | `node maestro/bin/cli.mjs update` — updates it from the registry (`--from <dir>` for a local kit copy) |

For a **shared clone** used by several repos, `update` pulls once and prints the re-render
command to run per project. The old built-in dashboard folder an older release left in `maestro/` is no
longer used — `update` leaves it alone and you can delete it; `npm run board` now runs the web dashboard.

## Managing several projects

Once you're running the kit in more than one repo, a **registry** file lets a few commands
work across all of them at once instead of one `cd` at a time:

```jsonc
// maestro-registry.json — anywhere; pass its path explicitly or run from beside it
{ "projects": [
  { "name": "my-app",    "path": "~/code/my-app" },
  { "name": "other-app", "path": "~/code/other-app" }
] }
```

```bash
maestro drift  --registry maestro-registry.json         # version + hand-edit report per project
maestro update --all --registry maestro-registry.json   # bring every project to this CLI's version
node maestro/render/sync.mjs --all --registry maestro-registry.json --check   # re-render/--check all of them
```

Two optional fields per project, both defaulted so the two-key form above keeps working:

| Field | Values | What it does |
| --- | --- | --- |
| `status` | `active` (default), `parked` | `parked` keeps a repo on the list but out of every sweep. Use it instead of deleting the entry, so "deliberately not being worked" stays recorded. |
| `kind` | `product` (default), `ops` | `ops` marks portfolio-level tooling that has no delivery pipeline of its own. |

### Groups of groups

An entry with `registry` instead of `path` pulls in another registry, resolved relative to the
file naming it. Each group keeps its own list, and a parent composes them — so a group can be
moved, or read on its own, without rewriting anyone's paths:

```jsonc
// ~/source/maestro-registry.json — everything
{ "projects": [
  { "registry": "./platform/maestro-registry.json" },   // a group, with its own members
  { "registry": "./labs/maestro-registry.json" },
  { "name": "standalone", "path": "~/source/standalone" },
  { "name": "old-thing",  "path": "~/source/old-thing", "status": "parked",
    "note": "Superseded by standalone; kept for reference." }
] }
```

Project **names must be unique across the whole tree** — every tool keys on them, and the
web dashboard matches them exactly to decide which board a write lands on, so a duplicate is an error
rather than a race. Include cycles are detected and reported with the chain that formed them.

A registry that is missing or malformed is a **hard error**, never an empty list: "the list
failed to load" and "there is no work anywhere" must not look the same. The full shape is in
[`schemas/maestro-registry.schema.json`](../schemas/maestro-registry.schema.json).

`maestro drift` reports, per project: the installed kit version vs. the latest on npm
(`--offline` skips that check), and whether its generated files still match what its own
installed kit would render right now — a hand-edit is reported separately from being behind
on the kit version, since they call for different follow-up. Its output is the worklist for
promoting a local improvement upstream — see [CONTRIBUTING.md](../CONTRIBUTING.md#promoting-a-downstream-improvement).

`sync.mjs --all` renders every registry project in its own subprocess, so one broken project's
error doesn't abort the rest of the batch — useful for `--check` in a script that watches
several repos at once.

---

## Alternative layouts

The flow above is all most people need. Two variations for teams that reuse one kit across
several repos:

### A shared kit for several repos — `maestro init`

Clone the kit once, then `init` drops a small **capsule** (just `config.json`, `context.md`,
`board/` — not the whole kit) into each repo and points it at the shared kit:

```bash
git clone https://github.com/my-chiefmind/ai-maestro.git ~/maestro   # once, anywhere
cd ~/code/my-app
node ~/maestro/bin/cli.mjs init                               # writes maestro/, renders Claude + Codex files to the repo root
```

### Clone the kit in, but keep it out of your git

Clone into the repo, ignore the tooling (like `node_modules`), and let `init` write the tracked
capsule:

```bash
cd ~/code/my-app
git clone https://github.com/my-chiefmind/ai-maestro.git .maestro-kit
printf '\n.maestro-kit/\n.maestro/\n' >> .gitignore
node .maestro-kit/bin/cli.mjs init
```

Commit `maestro/`, `.claude/`, `.agents/`, `.codex/`, `CLAUDE.md`, and `AGENTS.md`; the kit stays untracked. Update with
`node .maestro-kit/bin/cli.mjs update` (pulls the clone, then re-render with
`node .maestro-kit/render/sync.mjs --project maestro`).

### By hand (or on Windows)

`init` just automates these steps — copy a starter capsule, edit the two config files (**set
`"outDir": ".."`** so generated runtime files render to the repo root), then render and validate:

```bash
cd ~/code/my-app
cp -R ~/maestro/starters/orchestrated-project/. maestro/    # PowerShell: Copy-Item ~\maestro\starters\orchestrated-project\* maestro\ -Recurse
# edit maestro/config.json — add "outDir": ".." — and fill in maestro/context.md
node ~/maestro/render/sync.mjs --project maestro --kit ~/maestro
node ~/maestro/scripts/validate-board.mjs maestro/board/data.json
```

### Detached / vendored

To make a project self-contained (no external kit to keep in sync), set
`"kitSource": { "mode": "vendor", "path": ".kit" }` in `config.json` and drop a kit snapshot at
`maestro/.kit/`, then re-run `sync`. The lock file pins the kit version so `--check` still
detects drift.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `kit not found at … (no agents/ dir)` | Your `--kit` path or `kitSource.path` is wrong — point it at the AI Maestro repo root. |
| Runtime files rendered inside `maestro/`, not the repo root | Add `"outDir": ".."` to `config.json` and re-run `sync` (`setup`/`init` set this for you). |
| `sync` reports drift under `--check` | A generated file was edited, or `config.json`/`context.md` changed without re-rendering. Re-run `sync` (without `--check`). |
| Board validation fails | An invalid/duplicate ticket id, a `depends_on`/`epicId` pointing at an id that doesn't exist, or a dependency cycle. Fix and re-validate. |
| Orchestrator picks nothing | No ticket is both `todo` and unblocked (all its `depends_on` must be `done`) with any `human_gate` cleared. |
