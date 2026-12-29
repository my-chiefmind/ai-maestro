/**
 * The one merge path. Every automatic merge in the kit — `maestro run --auto-merge` and the
 * orchestrator Workflow — lands a branch through `land()` and treats its result as the only
 * evidence of a merge.
 *
 * The contract, whatever the entry point:
 *   1. One merge at a time per checkout: the merge lock (scripts/swarm-core.mjs) is taken first.
 *      That lock is a file in this checkout's git directory. It orders merges started from this
 *      checkout and its worktrees; it does not reach another clone or another host. Across
 *      hosts the git host is the authority: a rejected push, a failed required check or a
 *      refused PR merge comes back as "conflict", and nothing is forced.
 *   2. The merge is requested with fixed commands. No agent chooses them.
 *   3. "merged" is reported only when the commit is an ancestor of origin/<base> after a fresh
 *      fetch (and, for a PR, the forge reports the PR as MERGED with that commit).
 *
 * Result: { status: "merged" | "conflict" | "failed", commit?, pr?, verified, details }.
 * "conflict" means the merge was refused and nothing landed (content conflict, failed checks,
 * rejected push). "failed" means the outcome is unknown or could not be confirmed: read the
 * details before retrying.
 */
import { spawnSync } from "node:child_process";
import { acquireMergeLock, releaseMergeLock, inspectMergeLock } from "./swarm-core.mjs";

export const GH_TIMEOUT_MS = 120_000;
export const GIT_TIMEOUT_MS = 300_000;
export const LAND_STRATEGIES = ["pr", "local-push"];
const SHA = /^[0-9a-f]{40}$/i;

const defaultExec = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: "utf8", ...opts });
const text = (r) => `${r?.stdout || ""}${r?.stderr || ""}`.trim();
const lastLines = (r, n = 6) => text(r).split("\n").slice(-n).join("\n");

/**
 * The forge repository and host the `origin` remote names. gh is pointed at exactly this, so
 * neither GH_HOST nor gh's default repository can redirect a call to a same-named repository
 * elsewhere. Throws when the identity cannot be established.
 */
export function forgeTarget(repoDir, exec = defaultExec) {
  const remote = exec("git", ["-C", repoDir, "config", "--get", "remote.origin.url"]);
  if (remote.status !== 0 || !String(remote.stdout).trim()) throw new Error("origin remote identity unavailable");
  const origin = String(remote.stdout).trim();
  const info = exec("gh", ["repo", "view", origin, "--json", "nameWithOwner,url"], { cwd: repoDir, timeout: GH_TIMEOUT_MS });
  if (info.status !== 0) throw new Error("origin repository lookup failed");
  const value = JSON.parse(info.stdout);
  const url = new URL(value.url);
  if (!/^[^/]+\/[^/]+$/.test(value.nameWithOwner) || url.protocol !== "https:" || url.pathname.replace(/^\/|\/$/g, "") !== value.nameWithOwner) throw new Error("invalid origin repository identity");
  const originHost = origin.match(/^(?:https:\/\/|ssh:\/\/git@|git@)([^/:]+)[:/]/)?.[1];
  if (originHost && originHost.toLowerCase() !== url.hostname.toLowerCase()) throw new Error("forge host differs from origin");
  return { host: url.hostname, repository: `${url.hostname}/${value.nameWithOwner}`, name: value.nameWithOwner };
}

/**
 * A gh runner pinned to the origin's forge. `target()` resolves (and caches) the identity;
 * the runner adds --repo, or --hostname for `api`/`auth`, to every call. A call that never
 * returns is cut off after GH_TIMEOUT_MS unless the caller passes a longer `timeout`.
 */
export function forgeRunner(repoDir, exec = defaultExec) {
  let cache;
  const target = () => (cache ??= forgeTarget(repoDir, exec));
  const gh = (args, options = {}) => {
    const t = target();
    const flags = args[0] === "api" || args[0] === "auth" ? ["--hostname", t.host] : ["--repo", t.repository];
    return exec("gh", [...args, ...flags], { timeout: GH_TIMEOUT_MS, ...options });
  };
  return { target, gh };
}

function result(status, details, extra = {}) {
  return { status, verified: status === "merged", details: String(details || "").trim(), ...extra };
}

/** True when `commit` is on origin/<base> after a fresh fetch. */
function onRemoteBase(git, commit, base) {
  const fetched = git(["fetch", "origin", base]);
  if (fetched.status !== 0) return { ok: false, why: `git fetch origin ${base} failed: ${lastLines(fetched, 3)}` };
  const check = git(["merge-base", "--is-ancestor", commit, `origin/${base}`]);
  return check.status === 0 ? { ok: true } : { ok: false, why: `${commit} is not on origin/${base}` };
}

function landByPr({ git, gh, cwd, wt, branch, base, pr, matchHead, title, body, timeoutMs, deleteRemoteBranch, log }) {
  let ref = pr;
  if (!ref) {
    const pushed = git(["push", "-u", "origin", branch], wt);
    if (pushed.status !== 0) return result("conflict", `Could not push ${branch}: ${lastLines(pushed)}`);
    const existing = gh(["pr", "view", branch, "--json", "url,state"], { cwd });
    let known = null;
    if (existing.status === 0) { try { known = JSON.parse(existing.stdout); } catch { known = null; } }
    if (known?.state === "OPEN" && known.url) ref = known.url;
    else {
      const created = gh(["pr", "create", "--head", branch, "--base", base, "--title", title || branch, "--body", body || `Automated delivery of ${branch}.`], { cwd });
      if (created.status !== 0) return result("failed", `Could not open a pull request for ${branch}: ${lastLines(created)}`);
      ref = String(created.stdout || "").trim().split("\n").filter((line) => /^https:\/\//.test(line)).pop() || branch;
    }
  }
  const view = (fields) => {
    const r = gh(["pr", "view", ref, "--json", fields], { cwd });
    if (r.status !== 0) return null;
    try { return JSON.parse(r.stdout); } catch { return null; }
  };
  const before = view("state,headRefOid,statusCheckRollup,mergeCommit,number,url");
  if (!before) return result("failed", `Could not read pull request ${ref}; its state is unknown.`, { pr: ref });
  const prId = before.url || ref;
  if (matchHead && before.headRefOid !== matchHead) return result("conflict", `Pull request head is ${before.headRefOid}, not the reviewed ${matchHead}.`, { pr: prId });
  if (before.state !== "MERGED") {
    if (before.state !== "OPEN") return result("conflict", `Pull request is ${before.state}.`, { pr: prId });
    if (!Array.isArray(before.statusCheckRollup)) return result("failed", "Pull request check state is unknown.", { pr: prId });
    if (before.statusCheckRollup.length) {
      log(`Waiting for checks on ${prId}…`);
      const checks = gh(["pr", "checks", ref, "--watch", "--fail-fast"], { cwd, timeout: timeoutMs });
      if (checks.error?.code === "ETIMEDOUT") return result("failed", `Checks did not finish within ${Math.round(timeoutMs / 1000)}s; nothing was merged.`, { pr: prId });
      if (checks.status !== 0) return result("conflict", `Required checks failed: ${lastLines(checks)}`, { pr: prId });
    }
    const head = matchHead || before.headRefOid;
    const merge = gh(["pr", "merge", ref, "--squash", ...(SHA.test(head || "") ? ["--match-head-commit", head] : [])], { cwd });
    if (merge.status !== 0) {
      // A timeout or a dropped connection leaves the outcome unknown: read it back below.
      const after = view("state,mergeCommit");
      if (after?.state !== "MERGED") {
        return result(after ? "conflict" : "failed", `gh pr merge was refused or did not complete: ${lastLines(merge)}`, { pr: prId });
      }
    }
  }
  const merged = view("state,mergeCommit");
  const commit = merged?.mergeCommit?.oid;
  if (merged?.state !== "MERGED" || !SHA.test(commit || "")) return result("failed", "The forge does not report the pull request as MERGED with a merge commit.", { pr: prId });
  const remote = onRemoteBase(git, commit, base);
  if (!remote.ok) return result("failed", `The forge reports ${commit} merged, but ${remote.why}.`, { pr: prId, commit });
  if (deleteRemoteBranch) {
    const gone = git(["push", "origin", "--delete", branch]);
    if (gone.status !== 0) log(`Remote branch ${branch} was not deleted (already gone, or not allowed).`);
  }
  return result("merged", `Squash-merged ${prId} as ${commit}.`, { pr: prId, commit });
}

function landLocally({ git, branch, base, message }) {
  const dirty = git(["status", "--porcelain", "--untracked-files=no"]);
  if (dirty.status !== 0) return result("failed", `Could not read the primary checkout's state: ${lastLines(dirty, 3)}`);
  if (String(dirty.stdout).trim()) return result("failed", "The primary checkout has uncommitted changes to tracked files; commit or stash them, then retry. Nothing was merged.");
  const checkout = git(["checkout", base]);
  if (checkout.status !== 0) return result("failed", `Could not check out ${base}: ${lastLines(checkout, 3)}`);
  const pull = git(["pull", "--ff-only", "origin", base]);
  if (pull.status !== 0) return result("failed", `Could not fast-forward ${base} from origin: ${lastLines(pull, 3)}`);
  const start = String(git(["rev-parse", "HEAD"]).stdout || "").trim();
  if (!SHA.test(start)) return result("failed", `Could not read ${base}'s commit.`);
  const merge = git(["merge", "--no-ff", branch, "-m", message]);
  if (merge.status !== 0) {
    const files = String(git(["diff", "--name-only", "--diff-filter=U"]).stdout || "").trim().split("\n").filter(Boolean);
    git(["merge", "--abort"]);
    return result("conflict", files.length ? `Merge conflict in: ${files.join(", ")}` : `git merge failed: ${lastLines(merge)}`);
  }
  const commit = String(git(["rev-parse", "HEAD"]).stdout || "").trim();
  const push = git(["push", "origin", base]);
  if (push.status !== 0) {
    // A local-only merge is not a merge. Take it back off the local base (the branch still
    // holds the work) so the next attempt starts from origin's history. Never force-push.
    const undo = git(["reset", "--keep", start]);
    return result("conflict", `Push to origin/${base} was rejected: ${lastLines(push, 4)}` +
      (undo.status === 0 ? "" : ` The local ${base} still holds the unpushed merge ${commit}; reset it by hand.`));
  }
  const remote = onRemoteBase(git, commit, base);
  if (!remote.ok) return result("failed", `Pushed, but ${remote.why}.`, { commit });
  return result("merged", `Merged ${branch} into ${base} as ${commit} and pushed.`, { commit });
}

/**
 * Land `branch` on origin/<base>.
 *
 * @param {object} o
 * @param {string} o.repoDir       the primary checkout
 * @param {string} o.branch        the branch to land
 * @param {"pr"|"local-push"} o.strategy
 * @param {string} [o.worktreeDir] where the branch is checked out (pr: pushed from here)
 * @param {string} [o.base="main"]
 * @param {string} [o.pr]          an existing PR (URL or number): skips push and PR creation
 * @param {string} [o.matchHead]   the reviewed head SHA; the merge is refused if the PR moved
 * @param {string} [o.title] @param {string} [o.body] @param {string} [o.message]
 * @param {number} [o.timeoutMs]   how long to wait for PR checks
 * @param {boolean} [o.deleteRemoteBranch] @param {boolean} [o.syncBase]
 * @param {string} [o.lockHolder]  a holder that already has the merge lock (the swarm
 *                                 coordinator); the lock is then left as it is
 * @param {Function} [o.exec] @param {Function} [o.gh] @param {Function} [o.log]
 */
export function land(o) {
  const { repoDir, branch, strategy, worktreeDir, base = "main", exec = defaultExec, log = () => {} } = o;
  if (!repoDir || !branch) return result("failed", "A repository and a branch are required.");
  if (!LAND_STRATEGIES.includes(strategy)) return result("failed", `Unknown merge strategy "${strategy}".`);
  if (branch === base) return result("failed", `Refusing to land ${base} onto itself.`);
  const git = (args, dir = repoDir) => exec("git", ["-C", dir, ...args], { timeout: GIT_TIMEOUT_MS });

  // One merge at a time. A caller that already holds the lock names itself; anyone else waits
  // for a later attempt rather than merging beside the holder.
  let lock = null;
  const current = inspectMergeLock(repoDir);
  const heldByCaller = o.lockHolder && current.held && !current.stale && current.holder?.holder === o.lockHolder;
  if (!heldByCaller) {
    lock = acquireMergeLock({ repoRoot: repoDir, holder: { holder: o.lockHolder || `land:${branch}`, pid: process.pid, branch } });
    if (!lock.acquired) return result("failed", `${lock.reason} Nothing was merged; retry when the lock is free.`, { lockHeld: true });
  }
  try {
    let gh = o.gh;
    if (strategy === "pr" && !gh) {
      const runner = forgeRunner(repoDir, exec);
      try { runner.target(); } catch (error) { return result("failed", `The forge repository is unknown: ${error.message}.`); }
      gh = runner.gh;
    }
    const out = strategy === "pr"
      ? landByPr({ git, gh, cwd: repoDir, wt: worktreeDir || repoDir, branch, base, pr: o.pr, matchHead: o.matchHead, title: o.title, body: o.body, timeoutMs: o.timeoutMs ?? 1_800_000, deleteRemoteBranch: !!o.deleteRemoteBranch, log })
      : landLocally({ git, branch, base, message: o.message || `Merge ${branch}` });
    if (out.status === "merged" && strategy === "pr" && o.syncBase) {
      // Best effort: the merge is already on origin, so a primary checkout that cannot move is not a failure.
      if (git(["checkout", base]).status !== 0 || git(["pull", "--ff-only", "origin", base]).status !== 0) log(`The primary checkout was not moved to the new ${base}.`);
    }
    return out;
  } catch (error) {
    return result("failed", `The merge stopped unexpectedly (${error.message}); its outcome is unknown.`);
  } finally {
    if (lock) releaseMergeLock({ repoRoot: repoDir, holder: lock.holder.holder, token: lock.holder.token });
  }
}
