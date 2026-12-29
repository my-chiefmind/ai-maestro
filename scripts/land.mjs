#!/usr/bin/env node
/**
 * maestro land — merge one branch through the kit's single merge path (scripts/land-core.mjs).
 *
 * Takes the merge lock, requests the merge with fixed commands, and reports "merged" only when
 * the commit is on origin/<base> after a fresh fetch. It does not review, test or archive:
 * callers decide whether a branch may land, and act on the result.
 *
 * The last line of stdout is always one JSON object:
 *   { "status": "merged"|"conflict"|"failed", "commit"?, "pr"?, "verified", "details" }
 * Exit 0: merged and verified. 1: conflict or failed. 2: bad arguments.
 */
import { resolve } from "node:path";
import { land, LAND_STRATEGIES } from "./land-core.mjs";

const HELP = `maestro land --branch <name> --strategy pr|local-push [options]

  --repo <dir>              the primary checkout (default: the current directory)
  --worktree <dir>          where the branch is checked out (pr: it is pushed from here)
  --base <branch>           the branch to land on (default: main)
  --pr <url|number>         an existing pull request: skips push and PR creation
  --match-head <sha>        refuse the merge if the pull request head is not this commit
  --title <text>            pull request title          --body <text>   pull request body
  --message <text>          merge commit message (local-push)
  --timeout <seconds>       how long to wait for pull request checks (default 1800)
  --delete-remote-branch    delete the branch on origin once the merge is verified
  --sync-base               after a pr merge, move the primary checkout to the new base
  --lock-holder <id>        a holder that already has the merge lock (maestro swarm lock)

pr:         push the branch, open (or reuse) its pull request, wait for checks, squash-merge.
local-push: merge --no-ff into the base in the primary checkout, then push the base.
Nothing is ever force-pushed. The last line printed is the JSON result; exit 0 only when the
merge commit is on origin/<base>.`;

const VALUES = new Set(["repo", "worktree", "branch", "strategy", "base", "pr", "match-head", "title", "body", "message", "timeout", "lock-holder"]);
const SWITCHES = new Set(["delete-remote-branch", "sync-base"]);

function usage(message) {
  console.error(`✗ ${message}\n\n${HELP}`);
  console.log(JSON.stringify({ status: "failed", verified: false, details: message }));
  process.exit(2);
}

const argv = process.argv.slice(2);
if (!argv.length || argv.includes("--help") || argv[0] === "help") { console.log(HELP); process.exit(0); }
const opts = {};
for (let i = 0; i < argv.length; i++) {
  const name = argv[i].startsWith("--") ? argv[i].slice(2) : null;
  if (name && SWITCHES.has(name)) opts[name] = true;
  else if (name && VALUES.has(name) && i + 1 < argv.length) opts[name] = argv[++i];
  else usage(`Unknown argument or missing value: ${argv[i]}`);
}
if (!opts.branch) usage("--branch is required.");
if (!LAND_STRATEGIES.includes(opts.strategy)) usage(`--strategy must be one of: ${LAND_STRATEGIES.join(", ")}.`);
const seconds = Number(opts.timeout ?? 1800);
if (!Number.isFinite(seconds) || seconds <= 0) usage("--timeout must be a positive number of seconds.");
if (opts["match-head"] && !/^[0-9a-f]{40}$/i.test(opts["match-head"])) usage("--match-head takes a full commit SHA.");

const result = land({
  repoDir: resolve(opts.repo || process.cwd()),
  worktreeDir: opts.worktree ? resolve(opts.worktree) : undefined,
  branch: opts.branch,
  strategy: opts.strategy,
  base: opts.base || "main",
  pr: opts.pr,
  matchHead: opts["match-head"],
  title: opts.title,
  body: opts.body,
  message: opts.message,
  timeoutMs: seconds * 1000,
  deleteRemoteBranch: !!opts["delete-remote-branch"],
  syncBase: !!opts["sync-base"],
  lockHolder: opts["lock-holder"],
  log: (line) => console.error(line),
});
console.error(`${result.status === "merged" ? "✓" : "✗"} ${result.details}`);
console.log(JSON.stringify(result));
process.exit(result.status === "merged" ? 0 : 1);
