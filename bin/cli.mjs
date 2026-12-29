#!/usr/bin/env node
/**
 * maestro — the one command a newcomer runs.
 *
 *   maestro init [--dir <repo>] [--name <name>] [--areas a,b,c] [--starter orchestrated|lightweight] [--yes] [--no-github-actions]
 *   maestro update [--kit <dir>] [--from <dir>] [--base <dir>] [--force] [--offline] [--no-github-actions]   (bring a set-up kit to this CLI's version)
 *   maestro sync [...]        (thin passthrough to render/sync.mjs)
 *   maestro validate [...]    (thin passthrough to scripts/validate-board.mjs)
 *   maestro run <id> [...]    (thin passthrough to scripts/run-ticket.mjs)
 *   maestro swarm <op> [...]  (enable, disable, or inspect continuous pool policy)
 *   maestro status <op> [...] (machine-local ticket status shared by every worktree; opt-in)
 *   maestro usage [...]       (thin passthrough to scripts/usage-report.mjs)
 *   maestro spec [...]        (thin passthrough to scripts/spec-write.mjs)
 *
 * `init` is interactive: it asks a few questions, copies a starter into <repo>/maestro/,
 * writes config.json for you, renders the agents/skills, validates the board, and prints
 * exactly what to run next. No hand-editing of paths, no memorising flags.
 *
 * No third-party dependencies.
 */

import { existsSync, readFileSync, writeFileSync, cpSync, mkdirSync, rmSync, readdirSync, statSync, realpathSync } from "fs";
import { resolve, dirname, join, relative, basename, sep, isAbsolute } from "path";
import { fileURLToPath } from "url";
import { spawnSync } from "child_process";
import { createInterface } from "readline";
import { createHash } from "crypto";
import { readRegistry, findKitDir } from "../scripts/registry.mjs";
import { tryBackup } from "../scripts/board-backup.mjs";
import { emptyPlan, renderPlanMd, planCompleteness } from "../scripts/plan-core.mjs";
import { repairRootPackageScripts } from "../scripts/root-scripts.mjs";
import { formatMenuLines } from "../scripts/menu-format.mjs";
import { fileHashes, refreshMergedEntries, VENDOR_BASE_DIR } from "../scripts/kit-vendor.mjs";
import {
  TRACKER_SERVICES, TRACKER_RUNTIMES, TRACKER_DESTINATIONS, SERVER_NAME, validDestination,
  trackerServices, connectTracker, loginTracker,
} from "../scripts/tracker-core.mjs";

const __dir = dirname(fileURLToPath(import.meta.url));
const KIT_ROOT = resolve(__dir, "..");
const NODE = process.execPath;

// Minimal ANSI colorizer — respects NO_COLOR and non-TTY output (colors are stripped when
// the output isn't an interactive terminal, so piped/CI logs stay clean).
const COLOR = process.stdout.isTTY && !process.env.NO_COLOR;
const sgr = (code) => (s) => (COLOR ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const C = {
  b: sgr("1"), dim: sgr("2"),
  indigo: sgr("38;5;99"), pink: sgr("38;5;211"), green: sgr("38;5;42"),
  cyan: sgr("38;5;44"), yellow: sgr("38;5;220"),
};

// True when the CLI runs from an npm/npx install rather than a clone of the kit repo. The
// package copy is then ephemeral (npx cache) or shared (global install) — never write into
// it; vendor the kit into the user's repo instead, mirroring the clone layout.
const IS_PACKAGED = KIT_ROOT.split(sep).includes("node_modules") || KIT_ROOT.includes("_npx");

// What `setup` copies into <repo>/maestro/ when installed from npm. Everything the clone
// flow relies on. The visual board is the separate @mychiefmind/ai-maestro-web-ui package
// (fetched by `npm run board`), so nothing UI-related is vendored. An old dashboard folder left
// by an older release is simply ignored by `update` — it is not in this list, so never touched.
const VENDORED = ["agents", "skills", "render", "scripts", "board", "starters", "docs", "bin", "VERSION", "README.md", "LICENSE"];

// Never carry these into the user's repo — they're rebuildable and heavy.
const VENDOR_SKIP = new Set(["node_modules", "dist", ".backups", ".git"]);

// The vendored board folder mixes kit files (schema, README) with the project's live tickets —
// these two are the user's work and must survive an update.
const BOARD_USER_FILES = new Set(["data.json", "archive.json", "application-usage.jsonl"]);

// Free-form workspace folders a project grows under board/ on its own (specs/, reports/ — see
// the starter README) that the kit never shipped as template content in the first place, even
// though this repo's OWN board now happens to have them (its specs/ holds ai-maestro's own
// tickets, not example content — T-001). Never seed them into a project, and — belt and
// braces alongside the lock-based removal below — never remove them either.
const BOARD_NEVER_VENDOR = new Set(["specs", "reports"]);

// Records, per board file, the content hash THIS tool last vendored — written by vendorKit /
// refreshVendoredKit, read back on the next update. Lets refreshVendoredKit tell "the kit
// stopped shipping this" (safe to remove) apart from "this was never ours to begin with" (a
// project's own board content, e.g. an unlisted future workspace folder — never remove without
// this), and lets it tell "the project hand-edited a kit file" (e.g. board/README.md — keep
// their edit) apart from "unedited since we wrote it" (safe to overwrite). See T-001.
const VENDOR_LOCK_FILE = ".maestro-vendor.lock";
const sha256 = (data) => "sha256:" + createHash("sha256").update(data).digest("hex");

/** Two paths naming the same directory. Compared through symlinks, since process.cwd() resolves
 * them and a --kit argument does not — on macOS that alone makes /var and /private/var differ. */
function samePath(a, b) {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return resolve(a) === resolve(b);
  }
}

// Where a project's OWN agents/skills live, safe from every sweep below because `custom` is
// not a VENDORED entry. render/sync.mjs merges it over the kit's roster.
const CUSTOM_DIR = "custom";
// custom/<RESCUED_DIR>/ holds user edits `update` had to keep but cannot render (see
// refreshOverlayEntry). The renderer only reads custom/agents and custom/skills.
const RESCUED_DIR = "rescued";
// Present while an update is between "kit files refreshed" and "re-rendered". A re-run that
// finds it finishes the job instead of reporting "already up to date" (VERSION already moved).
const UPDATE_PENDING_FILE = ".maestro-update-pending";

// Vendored folders that mix kit files with files the project may have added itself. Handled
// like board/ rather than by the blind remove-and-recopy the other entries get: that swept
// away any agent or skill a project had added, silently, on every single update — while the
// docs told people to put them exactly there (T-011). `file` entries are `<name>.md`,
// `dir` entries are `<name>/SKILL.md`.
const OVERLAY_ENTRIES = { agents: "file", skills: "dir" };

// Every other vendored entry is refreshed file by file with a 3-way merge (scripts/kit-vendor.mjs),
// so a project's own edits to kit scripts survive an update. VERSION is the kit's, never merged.
const ALWAYS_REPLACED = ["VERSION"];
const MERGED_ENTRIES = VENDORED.filter((e) => e !== "board" && !(e in OVERLAY_ENTRIES) && !ALWAYS_REPLACED.includes(e));

/** Identity of one overlay item, for the vendor lock: its content, or its SKILL.md's. */
function overlayItemHash(abs, kind) {
  if (kind === "file") return sha256(readFileSync(abs));
  const skill = join(abs, "SKILL.md");
  return existsSync(skill) ? sha256(readFileSync(skill)) : "dir";
}

/** The items of an overlay-style folder, keyed by name. Ignores anything of the wrong shape. */
function overlayItems(dir, kind) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => {
    if (VENDOR_SKIP.has(f) || f === VENDOR_LOCK_FILE) return false;
    const abs = join(dir, f);
    return kind === "file" ? f.endsWith(".md") && statSync(abs).isFile() : statSync(abs).isDirectory();
  });
}

function overlayVendorHashes(dir, kind) {
  const hashes = {};
  for (const f of overlayItems(dir, kind)) hashes[f] = overlayItemHash(join(dir, f), kind);
  return hashes;
}

function readVendorLock(dest) {
  const p = join(dest, VENDOR_LOCK_FILE);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null; // corrupt/foreign file — treat as "no lock", the safe (never-remove) default
  }
}

function writeVendorLock(dest, lock) {
  writeFileSync(join(dest, VENDOR_LOCK_FILE), JSON.stringify(lock, null, 2) + "\n");
}

// Minimal package.json so `npm run sync` / `npm run validate` / `npm run board` work from
// the folder, matching what the docs tell clone users to run. `board` runs the web dashboard
// from the project root (the parent of this folder), where it finds ./maestro. `update` goes through
// npx: the vendored copy is dependency-free and can't fetch a newer version itself.
function writeVendorPackageJson(dest) {
  const pkg = {
    name: "maestro",
    private: true,
    type: "module",
    scripts: {
      setup: "node bin/cli.mjs setup",
      sync: "node render/sync.mjs --project .",
      validate: "node scripts/validate-board.mjs board/data.json",
      ticket: "node scripts/board-write.mjs",
      plan: "node scripts/plan-write.mjs",
      spec: "node scripts/spec-write.mjs",
      lanes: "node scripts/lane-plan.mjs",
      swarm: "node scripts/swarm-config.mjs",
      update: "npx @mychiefmind/ai-maestro@latest update --kit .",
      // Pinned to the dashboard line this kit's exports were checked against: an unpinned npx runs
      // whatever is newest (or whatever is cached), which is neither repeatable nor reviewed.
      board: "cd .. && npx --yes @mychiefmind/ai-maestro-web-ui@0.1",
    },
  };
  writeFileSync(join(dest, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
}

/**
 * Create `custom/` at setup, with the empty folders and a README.
 *
 * The docs name `custom/agents/` and `custom/skills/<name>/SKILL.md` as where your own agents
 * go, but nothing created either — the folder only ever appeared when `update` or the renderer
 * rescued a file into it. So the documented path didn't exist in a fresh install, which reads
 * as "that isn't really how this works" and sends people back to hand-editing generated
 * runtime folders — exactly what the renderer overwrites.
 *
 * Never overwrites: on a `--force` re-run the README may have been edited, and any agent
 * already there is the whole point of the folder.
 */
function seedCustomDir(kit) {
  const dir = join(kit, CUSTOM_DIR);
  for (const sub of Object.keys(OVERLAY_ENTRIES)) mkdirSync(join(dir, sub), { recursive: true });
  const readme = join(dir, "README.md");
  if (existsSync(readme)) return;
  writeFileSync(
    readme,
    `# Your agents and skills

This folder is yours. \`maestro update\` replaces the kit's folders wholesale and never touches
this one, so anything here survives every upgrade — unlike hand-editing \`.claude/\`,
\`.agents/\`, or \`.codex/\`, which the renderer regenerates.

| You want to | Put it in |
| --- | --- |
| Add an agent of your own | \`custom/agents/<name>.md\` |
| Add a skill of your own | \`custom/skills/<name>/SKILL.md\` |
| Add rules to a kit agent | \`custom/agents/<name>.overlay.md\` |
| Add rules to a kit skill | \`custom/skills/<name>/OVERLAY.md\` |
| Replace a kit agent outright | \`custom/agents/<name>.md\` (same name as the kit's) |

Prefer an **overlay** over a replacement: an overlay is appended under a \`## Project overlay\`
heading and the kit's half keeps improving underneath, while a replacement opts this project out
of every future update to that file. \`sync\` reports which you have.

Your own agents and skills need no \`config.json\` entry — \`roster\` and \`skills\` select which
*kit* files you take; everything here is always rendered. Run \`npm run sync\` after changing
anything in this folder.
`
  );
}

// Whether this project wants the GitHub PR template — repos hosted on GitLab, Bitbucket, or
// elsewhere can opt out (--no-github-actions at setup/init/update; the flag keeps its old name
// so existing scripts still work). `false` is persisted in config.json so later `update` runs
// keep honoring it without repeating the flag. Missing the field defaults to true.
function githubActionsWanted(config) {
  return config.githubActions !== false;
}

// Install the repository-level GitHub PR template that connects every PR to the work board.
// It lives outside maestro/, so vendoring the kit cannot place it by itself. Never overwrite a
// project's existing template. No GitHub Actions workflow is seeded: checks run locally (T-076),
// and a workflow a project already has is left alone.
// Callers must check githubActionsWanted() first — this always writes when called.
function seedGitHubFiles(repoRoot, kit) {
  const source = join(kit, "starters", "github");
  if (!existsSync(source)) return;

  const githubDir = join(repoRoot, ".github");
  mkdirSync(githubDir, { recursive: true });
  const template = join(githubDir, "PULL_REQUEST_TEMPLATE.md");
  if (!existsSync(template)) cpSync(join(source, "PULL_REQUEST_TEMPLATE.md"), template);
}

// `setup` and `init` always stamp outDir="..", while a kit configured directly at a repo
// root may omit it. Resolve the rendered project root from config instead of assuming every
// installed kit is physically named maestro/.
function projectRootForKit(kit) {
  try {
    const config = JSON.parse(readFileSync(join(kit, "config.json"), "utf8"));
    return typeof config.outDir === "string" && config.outDir.trim()
      ? resolve(kit, config.outDir)
      : kit;
  } catch {
    return dirname(kit);
  }
}

function vendorKit(dest) {
  mkdirSync(dest, { recursive: true });
  const filter = (src) => !VENDOR_SKIP.has(basename(src));
  const boardFilter = (src) => filter(src) && !BOARD_NEVER_VENDOR.has(basename(src));
  for (const entry of VENDORED) {
    const src = join(KIT_ROOT, entry);
    if (existsSync(src)) cpSync(src, join(dest, entry), { recursive: true, filter: entry === "board" ? boardFilter : filter });
  }
  writeVendorPackageJson(dest);
  const lock = { kitVersion: readKitVersion(KIT_ROOT), board: boardVendorHashes(join(dest, "board")) };
  for (const [entry, kind] of Object.entries(OVERLAY_ENTRIES)) {
    lock[entry] = overlayVendorHashes(join(dest, entry), kind);
  }
  lock.files = fileHashes(dest, [...MERGED_ENTRIES, ...ALWAYS_REPLACED], VENDOR_SKIP);
  writeVendorLock(dest, lock);
}

// Hashes what vendorKit's initial copy just wrote under board/, for the vendor lock. Only
// correct for a brand-new vendor: nothing has diverged yet, so "what's on disk" and "what we
// vendored" are the same thing. refreshVendoredKit tracks its own lock entries as it goes
// instead, precisely to keep divergence (a hand-edited board/README.md, say) distinguishable
// from "unedited since we wrote it" across repeated updates.
function boardVendorHashes(destBoard) {
  const hashes = {};
  if (!existsSync(destBoard)) return hashes;
  for (const f of readdirSync(destBoard)) {
    if (BOARD_USER_FILES.has(f) || BOARD_NEVER_VENDOR.has(f) || VENDOR_SKIP.has(f) || f === VENDOR_LOCK_FILE) continue;
    const abs = join(destBoard, f);
    hashes[f] = statSync(abs).isFile() ? sha256(readFileSync(abs)) : "dir";
  }
  return hashes;
}

// Re-vendor over an existing kit copy. Each entry is removed before copying so files deleted
// upstream disappear too — a plain overwrite would leave them behind forever. board/ is the
// exception: it mixes kit-owned files with the project's own workspace, so nothing there is
// removed on "not shipped upstream" alone — only files THIS tool vendored last time (per the
// vendor lock) and that the new release no longer ships. See T-001: the old rule read a
// project's own board/specs/, board/reports/, or any future workspace folder as "deleted
// upstream" and deleted it right along with actual removals.
function refreshVendoredKit(dest, { before = "0.0.0", baseDir = null, offline = false } = {}) {
  const filter = (src) => !VENDOR_SKIP.has(basename(src));
  const priorLock = readVendorLock(dest) ?? {};
  const priorBoard = priorLock.board ?? {};
  const target = readKitVersion(KIT_ROOT);
  const newLock = { kitVersion: target };
  const rescued = []; // project-owned files moved to custom/ — reported by update()
  // Kit files other than board/, agents/ and skills/: merged, never blindly replaced.
  const merge = refreshMergedEntries({
    kitRoot: KIT_ROOT, dest, entries: MERGED_ENTRIES, overwrite: ALWAYS_REPLACED,
    priorFiles: priorLock.files && typeof priorLock.files === "object" ? priorLock.files : null,
    skip: VENDOR_SKIP, before, target, baseDir, offline, pkg: PKG_NAME,
    rescueDir: join(dest, CUSTOM_DIR, RESCUED_DIR),
  });
  for (const entry of VENDORED) {
    if (MERGED_ENTRIES.includes(entry) || ALWAYS_REPLACED.includes(entry)) continue;
    const src = join(KIT_ROOT, entry);
    if (!existsSync(src)) continue;
    if (entry === "board") {
      const destBoard = join(dest, "board");
      mkdirSync(destBoard, { recursive: true });
      for (const f of readdirSync(destBoard)) {
        if (BOARD_USER_FILES.has(f) || VENDOR_SKIP.has(f) || f === VENDOR_LOCK_FILE) continue;
        if (!(f in priorBoard)) continue; // never vendored by us — leave it, whatever it is
        if (existsSync(join(src, f))) continue; // still shipped upstream — copy loop below handles it
        rmSync(join(destBoard, f), { recursive: true, force: true });
      }
      const newBoardLock = {};
      for (const f of readdirSync(src)) {
        if (VENDOR_SKIP.has(f) || BOARD_NEVER_VENDOR.has(f)) continue;
        if (BOARD_USER_FILES.has(f)) {
          if (!existsSync(join(destBoard, f))) cpSync(join(src, f), join(destBoard, f), { recursive: true, filter });
          continue; // never tracked in the lock — the project's own data, never touched again
        }
        const srcAbs = join(src, f);
        const destAbs = join(destBoard, f);
        const srcIsFile = statSync(srcAbs).isFile();
        const srcHash = srcIsFile ? sha256(readFileSync(srcAbs)) : "dir";
        // The project hand-edited this since we last vendored it (its on-disk content no
        // longer matches what we wrote) — most concretely board/README.md, which projects
        // commonly make their own. Keep their edit; keep recording OUR hash, not theirs, so
        // the divergence keeps being detected on every future run, not just this one.
        if (srcIsFile && existsSync(destAbs) && f in priorBoard && priorBoard[f] !== "dir"
            && sha256(readFileSync(destAbs)) !== priorBoard[f]) {
          newBoardLock[f] = priorBoard[f];
          continue;
        }
        rmSync(destAbs, { recursive: true, force: true });
        cpSync(srcAbs, destAbs, { recursive: true, filter });
        newBoardLock[f] = srcHash;
      }
      newLock.board = newBoardLock;
    } else if (entry in OVERLAY_ENTRIES) {
      newLock[entry] = refreshOverlayEntry(dest, entry, OVERLAY_ENTRIES[entry], priorLock[entry], rescued);
    }
  }
  newLock.files = merge.files;
  writeVendorLock(dest, newLock);
  writeVendorPackageJson(dest);
  rescued.push(...merge.rescued);
  return { rescued, merge };
}

/**
 * Refresh one overlay-style folder (agents/, skills/), moving anything the project owns into
 * `custom/` FIRST so the remove-and-recopy below cannot take it. Two things get rescued:
 *
 *   - items this release doesn't ship — the project added them;
 *   - items it does ship, whose content no longer matches what we vendored — the project
 *     hand-edited a kit file, i.e. forked it. Moving the fork to custom/ preserves both the
 *     edit AND its effect, since custom/ overrides the kit file of the same name.
 *
 * The hand-edit case needs a prior lock entry to detect, so it only works from the second
 * update after this landed. The unshipped case needs no history and works immediately —
 * which is the one that was destroying people's work.
 *
 * Nothing here deletes: without a lock we cannot tell "the project added this" from "the kit
 * removed it two versions ago", and rescuing a stale kit file into custom/ is a nuisance
 * while deleting someone's agent is not recoverable.
 */
function refreshOverlayEntry(dest, entry, kind, prior, rescued) {
  const filter = (src) => !VENDOR_SKIP.has(basename(src));
  const src = join(KIT_ROOT, entry);
  const destDir = join(dest, entry);
  const customDir = join(dest, CUSTOM_DIR, entry);
  const shipped = new Set(overlayItems(src, kind));

  for (const f of overlayItems(destDir, kind)) {
    const abs = join(destDir, f);
    const why = !shipped.has(f)
      ? "not shipped by this release"
      : prior?.[f] && prior[f] !== overlayItemHash(abs, kind)
        ? "hand-edited kit file"
        : null;
    if (!why) continue;

    // A hand-edited kit file whose name ALSO has an overlay in custom/ can't become a full
    // override there: the renderer rejects override + overlay for one name (so the update
    // itself would fail), and for skills the overlay's folder made the fork look like an
    // existing custom/ copy and it was dropped. Keep the fork where nothing renders it — the
    // overlay keeps applying to the fresh kit file — and say where it went.
    const overlay = kind === "file" ? join(customDir, f.replace(/\.md$/, ".overlay.md")) : join(customDir, f, "OVERLAY.md");
    if (shipped.has(f) && existsSync(overlay)) {
      const keep = join(dest, CUSTOM_DIR, RESCUED_DIR, entry, f);
      if (!existsSync(keep)) {
        mkdirSync(dirname(keep), { recursive: true });
        cpSync(abs, keep, { recursive: true, filter });
      }
      rescued.push({ from: join(entry, f), to: join(CUSTOM_DIR, RESCUED_DIR, entry, f), why: `${why}; your overlay still applies, the edited copy is kept for reference (not rendered)` });
      continue;
    }

    const target = join(customDir, f);
    if (existsSync(target)) {
      // custom/ already holds this name, and custom/ is what renders — the copy here is a
      // stale duplicate that has been having no effect. Say so rather than silently dropping it.
      rescued.push({ from: join(entry, f), to: join(CUSTOM_DIR, entry, f), why: "duplicate of custom/ — custom/ kept" });
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    cpSync(abs, target, { recursive: true, filter });
    rescued.push({ from: join(entry, f), to: join(CUSTOM_DIR, entry, f), why });
  }

  rmSync(destDir, { recursive: true, force: true });
  cpSync(src, destDir, { recursive: true, filter });
  return overlayVendorHashes(destDir, kind);
}

const [cmd, ...rest] = process.argv.slice(2);

function flag(args, name) {
  const i = args.indexOf(`--${name}`);
  return i !== -1 ? args[i + 1] : null;
}
const has = (args, name) => args.includes(`--${name}`);

function run(scriptRel, args, root = KIT_ROOT) {
  const r = spawnSync(NODE, [join(root, scriptRel), ...args], { stdio: "inherit" });
  return r.status ?? 1;
}

// One readline interface for the whole questionnaire, opened on first use. Opening and closing
// one per question drops input that readline had already buffered, which a multi-question run
// hits immediately when answers are piped in — so share it and close it when the questions end
// (an open interface keeps the process alive).
let RL = null;
let inputEnded = false;   // stdin hit EOF — every later question takes its default
let closingOnPurpose = false;

function promptsOpen() {
  if (!RL) {
    RL = createInterface({ input: process.stdin, output: process.stdout });
    RL.once("close", () => {
      RL = null;
      if (!closingOnPurpose) inputEnded = true;
      closingOnPurpose = false;
    });
  }
  return RL;
}
function closePrompts() {
  if (!RL) return;
  closingOnPurpose = true;
  RL.close();
}

// Prompt, resolving to the raw answer. Resolves "" once stdin hits EOF (e.g. piped input runs
// out) so an awaiting caller never hangs and never reads a closed interface.
function prompt(question) {
  if (inputEnded) return Promise.resolve("");
  return new Promise((res) => {
    const iface = promptsOpen();
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      iface.off("close", onClose);
      res(v);
    };
    const onClose = () => finish("");
    iface.once("close", onClose);
    try {
      iface.question(question, finish);
    } catch {
      finish(""); // interface closed underneath us — fall back to the default
    }
  });
}

async function ask(question, fallback) {
  if (!process.stdin.isTTY) return fallback;
  const suffix = fallback ? ` (${fallback})` : "";
  const answer = await prompt(`${question}${suffix}: `);
  return answer.trim() || fallback;
}

// Yes/no prompt. Non-interactive (no TTY) falls back to `def` so scripted runs don't hang.
async function askYesNo(question, def = true) {
  if (!process.stdin.isTTY) return def;
  const answer = await prompt(`${question} (${def ? "Y/n" : "y/N"}): `);
  const a = answer.trim().toLowerCase();
  if (!a) return def;
  return a === "y" || a === "yes";
}

// ── The project brief ──────────────────────────────────────────────────────────
// `setup` asks these once and writes context.md from the answers, so nobody has to hand-edit
// the brief or paste a wall of instructions into their coding tool. Every field defaults to
// "propose one": an unanswered field becomes an explicit open question the agents must resolve
// from the real repo, which is honest, whereas a silent blank reads as "no constraints".
const PROPOSE = "propose one";
const BRIEF_FIELDS = [
  { key: "outcome", flag: "outcome", q: "Product outcome — what the finished product should do" },
  { key: "users", flag: "users", q: "Primary users — who it is for" },
  { key: "stack", flag: "stack", q: "Stack — languages, frameworks, database, hosting" },
  { key: "constraints", flag: "constraints", q: "Constraints — non-negotiable technical or product rules" },
  { key: "runCmd", flag: "run", q: "How it should run locally" },
  { key: "testCmd", flag: "test", q: "How it should be tested" },
];

async function askBrief(args, yes) {
  const brief = {};
  for (const f of BRIEF_FIELDS) {
    brief[f.key] = flag(args, f.flag) || (yes ? PROPOSE : await ask(f.q, PROPOSE));
  }
  return brief;
}

// ── Tracker onboarding ─────────────────────────────────────────────────────────
// Which external tracker the project mirrors to. "none" is the default, and a project with no
// `tracker` block in config.json means the same, so existing projects behave as before. Only the
// choice and the destinations are saved here: sign-in stays in each runtime's own storage.
// The shapes live in scripts/tracker-core.mjs, shared with `maestro tracker`.

// Checks the tracker flags before setup writes anything, so a bad value exits 2 with nothing
// copied or saved. Returns the parsed flag values; a missing flag is undefined.
function trackerFlags(args) {
  const fail = (msg) => { console.error(`✗ ${msg}`); process.exit(2); };
  const choiceRaw = flag(args, "tracker");
  let choice;
  if (choiceRaw != null) {
    choice = String(choiceRaw).trim().toLowerCase();
    if (!Object.hasOwn(TRACKER_SERVICES, choice)) fail(`--tracker must be one of: ${Object.keys(TRACKER_SERVICES).join(", ")} (got "${choiceRaw}").`);
  }
  let runtimes;
  const rtRaw = flag(args, "tracker-runtimes");
  if (rtRaw && String(rtRaw).trim()) {
    runtimes = [...new Set(String(rtRaw).split(",").map((r) => r.trim()).filter(Boolean))];
    const unknown = runtimes.filter((r) => !TRACKER_RUNTIMES.includes(r));
    if (unknown.length) fail(`--tracker-runtimes accepts ${TRACKER_RUNTIMES.join(", ")} (got ${unknown.join(", ")}).`);
  }
  const destinations = {};
  for (const d of TRACKER_DESTINATIONS) {
    const v = flag(args, d.flag);
    if (typeof v === "string" && v.trim()) {
      if (!validDestination(v.trim())) fail(`--${d.flag} takes a key, an ID or a board name, not a URL or credential (got "${v}").`);
      destinations[d.key] = { value: v.trim(), service: d.service, flag: d.flag };
    }
  }
  let server;
  const serverRaw = flag(args, "tracker-server");
  if (typeof serverRaw === "string" && serverRaw.trim()) {
    server = serverRaw.trim();
    if (!SERVER_NAME.test(server)) fail(`--tracker-server takes the name of an MCP server your runtime already has, not a URL or credential (got "${serverRaw}").`);
  }
  return { choice, runtimes, destinations, server };
}

// Builds the `tracker` block. A re-run over a configured project keeps its saved block; tracker
// flags passed on that re-run update it, so setup never re-asks questions already answered.
async function askTracker(args, yes, fresh, previous) {
  const flags = trackerFlags(args);
  const base = previous && typeof previous === "object" && Object.hasOwn(TRACKER_SERVICES, previous.choice) ? previous : null;
  let choice = flags.choice;
  if (!choice && !fresh) choice = base?.choice ?? "none";
  while (!choice) {
    const answer = yes ? "none" : (await ask("Which tracker do you use? none / atlassian / monday / both / other", "none")).trim().toLowerCase();
    if (Object.hasOwn(TRACKER_SERVICES, answer)) choice = answer;
    else console.log(`  Please answer one of: ${Object.keys(TRACKER_SERVICES).join(", ")}.`);
  }
  const services = TRACKER_SERVICES[choice];
  const keepSaved = !fresh && !flags.choice && base;
  const destinations = {};
  for (const d of TRACKER_DESTINATIONS) {
    const given = flags.destinations[d.key];
    if (!services.includes(d.service)) {
      if (given) console.log(`  ⚠ --${d.flag} ignored: the "${choice}" tracker has no ${d.service}.`);
      continue;
    }
    if (given) { destinations[d.key] = given.value; continue; }
    if (keepSaved) { if (base.destinations?.[d.key]) destinations[d.key] = base.destinations[d.key]; continue; }
    let v = yes ? "" : (await ask(d.q, "")).trim();
    while (v && !validDestination(v)) v = (await ask(`  A key, an ID or a board name, not a URL. ${d.q}`, "")).trim();
    if (v) destinations[d.key] = v;
  }
  const runtimes = flags.runtimes ?? (keepSaved && Array.isArray(base.runtimes) ? base.runtimes : [...TRACKER_RUNTIMES]);
  const block = { choice, services, destinations, runtimes, updatesEnabled: false };
  // Other has no hosted adapter: it reuses an MCP server the runtime already has, by name.
  if (services.includes("other")) {
    let server = flags.server ?? (keepSaved && typeof base.server === "string" ? base.server : "");
    if (!server && !yes) {
      server = (await ask("Name of the MCP server your runtime already has for it (optional)", "")).trim();
      while (server && !SERVER_NAME.test(server)) server = (await ask("  A server name, not a URL. MCP server name (optional)", "")).trim();
    }
    if (server) block.server = server;
    else if (fresh || flags.choice) console.log("  ⚠ Other: saved without an MCP server name. 'maestro tracker check' reports it until you add one (--tracker-server <name>).");
  } else if (flags.server) {
    console.log(`  ⚠ --tracker-server ignored: it names the server for "other", and the tracker is "${choice}".`);
  }
  // A custom name for the Atlassian or monday.com server is set by hand in config.json; keep it.
  if (keepSaved && base.servers && typeof base.servers === "object") block.servers = base.servers;
  return block;
}

// Offer to add the missing tracker MCP servers and sign in. Asked with the other questions;
// run by connectTrackers() once config.json is written. --connect-trackers answers yes to the
// first. Without a terminal (answers piped in) nothing is asked, so a runtime's MCP config is
// only changed on that flag; sign-in always needs a terminal for the runtime's own OAuth flow.
async function askTrackerConnect(args, yes, tracker) {
  if (!tracker.services.length) return { connect: false, login: false };
  const interactive = !yes && !!process.stdin.isTTY;
  const connect = has(args, "connect-trackers") || (interactive && await askYesNo("Add missing tracker MCP connections to your runtimes now?", true));
  const login = connect && interactive && await askYesNo("Start tracker sign-in now (opens your runtime's sign-in)?", true);
  return { connect, login };
}

function connectTrackers(config, repoRoot, { connect, login }) {
  if (!config.tracker.services.length) return;
  if (connect) {
    console.log("\n→ Connecting your tracker…");
    for (const runtime of config.tracker.runtimes) {
      if (config.targets?.[runtime] === false) { console.log(`  · ${runtime}: skipped, it is turned off in config.json targets`); continue; }
      for (const service of trackerServices(config.tracker)) {
        const result = connectTracker(runtime, service, repoRoot);
        const action = service.server ? result.action : "manual-configuration-required";
        console.log(`  ${runtime}/${service.provider}: ${action}; ${result.connection}. Destination and write access unverified.`);
        if (login && result.configured === true && result.connection !== "disabled") {
          console.log(`  ${runtime}/${service.provider}: sign-in ${loginTracker(runtime, result.server || service.server, repoRoot)}.`);
        }
      }
    }
  }
  console.log(C.dim("  Tracker: 'maestro tracker check' shows each connection; 'maestro tracker connect --login' signs in\n  (or /mcp in Claude Code). Then run the tracker skill to verify access. Local work never waits on it."));
}

// An answer the user left to the agents ("propose one", or empty) vs. a real one.
const isOpen = (v) => !v || v.trim().toLowerCase() === PROPOSE;
const answered = (v) => (isOpen(v) ? null : v.trim());
const OPEN_LINE = `_Not specified — propose one, then replace this line._`;
const orOpen = (v) => answered(v) ?? OPEN_LINE;

// A run/test answer can be an exact command ("npm test") or a sentence describing an approach
// ("Node's test runner plus a manual browser smoke test"). Only the first is safe to render as
// code: formatting prose as a command invents one that doesn't exist, and a release gate that
// tries to execute it fails for the wrong reason.
const looksLikeCommand = (s) =>
  !!s && s.length <= 60 && !s.includes("\n") && !/[.;,]$/.test(s) &&
  s.split(/\s+/).length <= 6 && !/,|\band\b/i.test(s);
const fmtCmd = (v) => {
  const a = answered(v);
  if (!a) return "_propose one_";
  return looksLikeCommand(a) ? `\`${a}\`` : a;
};

// Render context.md — the one file every agent reads — from the answers. Kept in the same
// shape as the starter's brief so the sections agents look for are always present.
function renderContext(name, areas, brief) {
  // One exact command can serve every area; a prose answer can't, so each area keeps an open
  // slot rather than inheriting a sentence that won't run.
  const testCmd = answered(brief.testCmd);
  const perArea = looksLikeCommand(testCmd) ? `\`${testCmd}\`` : "_propose one_";

  const openItems = BRIEF_FIELDS.filter((f) => isOpen(brief[f.key])).map(
    (f) => `- **${f.q.split(" — ")[0]}** — not specified. Propose one (from this codebase where possible), record it above, and remove this line.`
  );
  if (perArea === "_propose one_" && testCmd) {
    openItems.push(`- **Test command per area** — the brief describes the testing approach ("${testCmd}") but not the exact command each area runs. Record one per area above.`);
  }
  const openSection = openItems.length
    ? `\n## Open questions — resolve these before relying on them\n\n${openItems.join("\n")}\n`
    : "";

  return `# ${name} — project context

_Every agent reads this. Written by \`maestro setup\` from your answers — keep it accurate and
short, and correct anything that's wrong._

## What this is

${orOpen(brief.outcome)}

**Primary users:** ${orOpen(brief.users)}

## Stack & conventions

${orOpen(brief.stack)}

- Match existing code style; don't introduce new patterns without a ticket.

## Running & testing locally

- **Run:** ${fmtCmd(brief.runCmd)}
- **Test:** ${fmtCmd(brief.testCmd)}

## Test commands by area

| Area | Command |
| --- | --- |
${areas.map((a) => `| ${a} | ${perArea} |`).join("\n")}

## Constraints

${orOpen(brief.constraints)}

## Guardrails

- \`main\` is protected — branch + PR, don't push directly.
- Prod deploys are a **separate, human-gated track** — never block a dev ticket on them, and
  never reach prod hosts/DB/secrets without explicit go-ahead.
- Secrets come from a documented local source, never committed.
${openSection}`;
}

/**
 * Seed `board/plan.json` from the brief, and render its `plan.md` mirror.
 *
 * Only the goal is seeded, and only when the user actually answered. The rest of the plan —
 * the scope boundary, deliverables, use cases, functional and non-functional requirements — is
 * a set of commitments nobody but the user can make, and a plausible guess written here would
 * count as "filled" toward the completeness percentage while being no one's decision. The
 * percentage is only worth printing if it is honest.
 *
 * Returns the plan's completeness percentage, or null if the plan couldn't be written (an
 * older starter with no board, say) — setup then just doesn't mention it.
 *
 * @param {string} kit @param {string} name @param {Record<string,string>} brief
 * @returns {number | null}
 */
function seedPlan(kit, name, brief) {
  const boardDir = join(kit, "board");
  if (!existsSync(boardDir)) return null;
  const planPath = join(boardDir, "plan.json");

  try {
    // An existing plan is the user's own work — a --force re-run must not blank it.
    let plan;
    if (existsSync(planPath)) {
      try { plan = JSON.parse(readFileSync(planPath, "utf8")); } catch { plan = emptyPlan(); }
      const hasGoal = plan?.sections?.goal?.text?.trim();
      if (hasGoal) return planCompleteness(plan).percent;
    } else {
      plan = emptyPlan();
    }

    const outcome = answered(brief.outcome);
    if (outcome) plan.sections.goal.text = outcome;

    writeFileSync(planPath, JSON.stringify(plan, null, 2) + "\n");
    writeFileSync(join(boardDir, "plan.md"), renderPlanMd(plan, name));
    return planCompleteness(plan).percent;
  } catch {
    return null; // never let a plan-seeding hiccup abort an otherwise-good setup
  }
}

// AI Maestro runs each ticket in a git worktree, so the project must be a repository. Create
// one when the folder isn't a repo yet; never touch an existing repo's state.
function ensureGitRepo(repoRoot) {
  const inside = spawnSync("git", ["rev-parse", "--git-dir"], { cwd: repoRoot, stdio: "ignore" });
  if (inside.error) return "no-git"; // git isn't installed — worktrees will fail later, so say so
  if (inside.status === 0) return "existing";
  const r = spawnSync("git", ["init"], { cwd: repoRoot, stdio: ["ignore", "ignore", "pipe"] });
  return r.status === 0 ? "created" : "failed";
}

// Start the visual board — the @mychiefmind/ai-maestro-web-ui package, fetched via npx.
// Blocks until the dev server is stopped — this is intentionally the last thing setup does.
function launchBoard(kitDir, kitName) {
  console.log("\n→ Starting the visual board (downloads the web dashboard on first run)…");
  // Not a fixed URL: the dashboard takes the next free port when 3021 is busy — which it is
  // whenever another project's board is open — and prints the one it settled on below.
  console.log("   → serves http://maestro.localhost:3021 (or the next free port it prints)    (press Ctrl+C to stop)\n");
  const r = spawnSync("npm", ["run", "board"], {
    cwd: kitDir,
    stdio: "inherit",
    shell: process.platform === "win32", // npm is npm.cmd on Windows
  });
  if (r.status !== 0) {
    console.error(`\n✗ Couldn't start the board. Start it yourself:  cd ${kitName} && npm run board`);
  }
}

async function init(args) {
  console.log("\n🎼  AI Maestro — set up a board in your repo\n");

  const yes = has(args, "yes");
  const repoDir = resolve(flag(args, "dir") || process.cwd());
  const defaultName = basename(repoDir);

  const name = flag(args, "name") || (yes ? defaultName : await ask("Project name", defaultName));
  const starter = (flag(args, "starter") || (yes ? "orchestrated" : await ask("Starter — orchestrated or lightweight", "orchestrated"))).toLowerCase();
  const areasRaw = flag(args, "areas") || (yes ? "backend, frontend, infra, docs" : await ask("Areas (comma-separated)", "backend, frontend, infra, docs"));
  const areas = areasRaw.split(",").map((s) => s.trim()).filter(Boolean);
  // Same brief as `setup` — the capsule flow is still an install, so it shouldn't leave the
  // user to hand-write context.md.
  const brief = await askBrief(args, yes);
  closePrompts();

  const starterDir = join(KIT_ROOT, "starters", starter === "lightweight" ? "lightweight-project" : "orchestrated-project");
  if (!existsSync(starterDir)) {
    console.error(`✗ Unknown starter "${starter}". Use "orchestrated" or "lightweight".`);
    process.exit(2);
  }

  const projectDir = join(repoDir, "maestro");
  if (existsSync(join(projectDir, "config.json"))) {
    console.error(`✗ ${projectDir} already has a config.json — refusing to overwrite. Delete it first, or run 'maestro sync' to re-render.`);
    process.exit(2);
  }

  // 1. Copy the capsule into <repo>/maestro/
  mkdirSync(projectDir, { recursive: true });
  cpSync(starterDir, projectDir, { recursive: true });

  // 2. Write config.json (name, areas, kit location) — no hand-editing required.
  const configPath = join(projectDir, "config.json");
  const config = existsSync(configPath) ? JSON.parse(readFileSync(configPath, "utf8")) : {};
  config.project = { ...(config.project || {}), name, areas };
  // From npm there is no stable kit path to point at — leave kitSource pathless so sync
  // resolves the kit from the installed package (`npx @mychiefmind/ai-maestro sync` re-fetches it).
  config.kitSource = IS_PACKAGED
    ? { mode: "npm", package: "@mychiefmind/ai-maestro" }
    : { mode: "sibling", path: relative(projectDir, KIT_ROOT) || "." };
  config.outDir = ".."; // render native runtime files to the repo root (parent of the capsule)
  if (has(args, "no-github-actions")) config.githubActions = false;
  writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n");

  // 2b. Replace the starter's placeholder brief with one written from the answers.
  writeFileSync(join(projectDir, "context.md"), renderContext(name, areas, brief));

  // 2c. Tickets run in git worktrees, so the repo must exist.
  const git = ensureGitRepo(repoDir);
  if (git === "created") console.log(`\n✓ Initialized a git repository in ${relative(process.cwd(), repoDir) || "."}/`);
  else if (git === "failed" || git === "no-git") console.error("\n  ⚠ no git repository here — create one before starting the orchestrator (tickets run in worktrees).");

  if (githubActionsWanted(config)) seedGitHubFiles(repoDir, KIT_ROOT);

  console.log(`\n✓ Created ${relative(process.cwd(), projectDir) || projectDir}/  (from the ${starter} starter)\n`);

  // 3. Render the agents & skills.
  console.log("→ Rendering agents & skills…");
  if (run("render/sync.mjs", ["--project", projectDir, "--kit", KIT_ROOT]) !== 0) {
    console.error("✗ Render failed. Fix the errors above and run 'maestro sync' again.");
    process.exit(1);
  }

  // 4. Validate the board (best-effort; a fresh board is often empty).
  const boardData = join(projectDir, "board", "data.json");
  if (existsSync(boardData)) {
    console.log("\n→ Validating the board…");
    run("scripts/validate-board.mjs", [boardData, "--agents", join(KIT_ROOT, "agents")]);
  }

  // 5. Tell them exactly what to do next.
  const rel = relative(process.cwd(), projectDir) || ".";
  const boardStep = !existsSync(boardData)
    ? `   2. This starter has no board — drive the agents directly from ${rel}/context.md.`
    : IS_PACKAGED
      ? `   2. Review the work on the board (${rel}/board/data.json).`
      : `   2. Review the work on the board (${rel}/board/data.json), or open the visual board:
        cd ${relative(process.cwd(), KIT_ROOT) || "."} && npm run board   (→ http://maestro.localhost:3021, or the next free port it prints)`;
  const syncCmd = IS_PACKAGED
    ? `npx @mychiefmind/ai-maestro sync --project ${rel}`
    : `node ${rel}/render/sync.mjs --project ${rel}`;
  console.log(`
✅ Done. Next steps:

${existsSync(boardData)
  ? `   1. Open this repo in Claude Code or Codex and run '/project-plan' — your brief in
      ${rel}/context.md becomes epics and dependency-ordered tickets, then it stops for review.`
  : `   1. Open this repo in Claude Code or Codex — your brief is in ${rel}/context.md; correct anything
      the agents should know before they start.`}
${boardStep}
${existsSync(boardData)
  ? `   3. Approve the plan, then run '/orchestrator' to build a ticket. Agents & skills are in
      ./.claude/ for Claude and ./.agents/ + ./.codex/ for Codex.`
  : `   3. Agents & skills are ready for Claude and Codex at your repo root — ask one of them for the work
      you need.`}

   Re-run '${syncCmd}' after changing config.json or context.md.
`);
}

/**
 * setup — the whole onboarding, in one questionnaire: it asks for the project brief (outcome,
 * users, stack, constraints, run/test commands), writes config.json + context.md from the
 * answers, initializes a git repo if the folder isn't one, renders the agents/skills, and
 * validates the board — so the only thing left is to ask Claude Code or Codex to plan the work.
 *
 * Two equivalent entry points:
 *
 *   cd ~/code/my-app
 *   npx @mychiefmind/ai-maestro setup                # vendors the kit into ./maestro/, then sets it up
 *
 *   git clone <maestro> maestro
 *   node maestro/bin/cli.mjs setup      # same, on a clone — answer 2 questions, done
 *
 * The cloned kit holds your config.json / context.md / board; the generated agents land in
 * native Claude Code and Codex files at your REPO ROOT (where coding tools discover them). No npm
 * install, no server — the core kit is dependency-free. The visual board is the separate @mychiefmind/ai-maestro-web-ui package.
 * Idempotent: re-running detects an existing config and does nothing.
 */
/**
 * What a board directory holds that a starter seed would destroy, as human-readable lines.
 * Empty when the directory is absent, or holds only files a starter itself would have written.
 *
 * "Real content" deliberately includes sample-flagged items being ABSENT rather than present:
 * a board is safe to overwrite when it is empty or still entirely the starter's own placeholder
 * epic and ticket. Anything else — one real ticket, one archived ticket, a plan with a goal — is
 * someone's work.
 */
function liveBoardContent(boardDir) {
  const found = [];
  const read = (f) => {
    try { return JSON.parse(readFileSync(join(boardDir, f), "utf8")); } catch { return null; }
  };
  const data = read("data.json");
  if (data) {
    const tickets = (data.tickets ?? []).filter((t) => !t.sample);
    const epics = (data.epics ?? []).filter((e) => !e.sample);
    if (tickets.length) found.push(`data.json — ${tickets.length} ticket(s): ${tickets.slice(0, 8).map((t) => t.id).join(", ")}${tickets.length > 8 ? "…" : ""}`);
    else if (epics.length) found.push(`data.json — ${epics.length} epic(s): ${epics.map((e) => e.id).join(", ")}`);
  }
  const archive = read("archive.json");
  const archived = (archive?.tickets ?? []).filter((t) => !t.sample);
  // The archive is the irreplaceable one: it is the only record of work that is finished, and
  // nothing regenerates it.
  if (archived.length) found.push(`archive.json — ${archived.length} completed ticket(s): ${archived.slice(0, 8).map((t) => t.id).join(", ")}${archived.length > 8 ? "…" : ""}`);
  const plan = read("plan.json");
  const sections = plan?.sections ?? {};
  const planItems = ["deliverables", "useCases", "functional", "nonFunctional", "milestones", "risks"]
    .reduce((n, k) => n + (Array.isArray(sections[k]) ? sections[k].length : 0), 0);
  if (planItems || String(sections.goal?.text ?? "").trim()) {
    found.push(`plan.json — a project plan${planItems ? ` with ${planItems} item(s)` : ""}`);
  }
  return found;
}

async function setup(args) {
  // Under npx / an npm install the package copy is ephemeral — vendor the kit into
  // <cwd>/maestro/ first, then set that copy up exactly like the cloned-kit flow.
  let kit = KIT_ROOT;
  // Whether THIS run put the board there. vendorKit copies the kit's own board/ wholesale, so
  // in the packaged flow the "existing" board is a copy this invocation made seconds ago — not
  // the user's work, and the starter seed below is exactly what should replace it.
  let vendoredNow = false;
  trackerFlags(args); // a bad tracker value exits 2 before anything is copied or written
  if (IS_PACKAGED) {
    kit = join(process.cwd(), "maestro");
    if (!existsSync(join(kit, "config.json"))) {
      console.log(`→ Copying the AI Maestro kit into ${relative(process.cwd(), kit) || kit}/ …`);
      vendorKit(kit);
      vendoredNow = true;
    }
  } else {
    // Not packaged: this is the "clone ai-maestro into your repo as maestro/, then run
    // maestro/bin/cli.mjs setup" flow, where the project root is dirname(KIT_ROOT) — the
    // kit's own physical location decides the target, not cwd. That's correct when cwd is
    // the kit itself or somewhere above it (the documented flow), but an invocation from an
    // unrelated cwd silently targets whatever dirname(KIT_ROOT) happens to be — kit-075 §2d:
    // this scaffolded context.md/board/.claude straight into an uninvolved directory with no
    // warning. Refuse rather than guess; cd to the right place is a one-word fix.
    const cwd = process.cwd();
    const relToKit = relative(cwd, KIT_ROOT);
    const cwdRelatedToKit = cwd === KIT_ROOT || (!relToKit.startsWith("..") && !isAbsolute(relToKit));
    if (!cwdRelatedToKit) {
      console.error(`✗ Refusing to guess which project this is for.

  You're running this kit's setup from:
    ${cwd}
  but the kit itself lives at:
    ${KIT_ROOT}

  That combination would target ${dirname(KIT_ROOT)}/ as the project — which has nothing to
  do with where you are, and is very likely not what you meant.

  Fix: cd to the project you actually want to set up (the kit should sit at
  <project>/maestro/, so cd into <project> or into the maestro/ clone itself), then re-run.
  Or use the npx flow instead, which always targets your current directory:
    npx @mychiefmind/ai-maestro setup`);
      process.exit(2);
    }
  }

  const configPath = join(kit, "config.json");
  const kitName = basename(kit);
  // Whether this is a genuinely first-time setup, as opposed to a --force re-run over an
  // already-configured project — decides below whether the board gets reseeded from the
  // starter or left alone as the project's own live data.
  const fresh = !existsSync(configPath);
  // Only a run that would seed can destroy a board, and only content this run did not itself
  // place there can be the user's.
  if (fresh && !vendoredNow) {
    // REFUSE TO SEED OVER A LIVE BOARD, even though `fresh` says this is a first setup.
    //
    // Those two facts are decided by different files: freshness by config.json, destruction by
    // board/. On a kit checkout that has a real board and no root config.json they disagree —
    // and on 2026-08-28 that combination silently replaced this repo's own board and its entire
    // archive with the starter sample. No prompt, no backup, and `archive.json` had no backup
    // path at all. Same class of failure as T-001 ("maestro update destroys user content in
    // board/"), reached through a different door.
    //
    // The test is what is ABOUT to be overwritten, not what config.json implies.
    const boardDir = join(kit, "board");
    const occupied = liveBoardContent(boardDir);
    if (occupied.length) {
      console.error(`✗ Refusing to seed a starter board over work that is already here.

  ${relative(process.cwd(), boardDir) || boardDir}/ holds real content:
${occupied.map((l) => `    • ${l}`).join("\n")}

  Setup treats this as a first-time run because there is no ${kitName}/config.json, but seeding
  the starter board would destroy the above. Those are two different questions, and this is the
  one that matters.

  If this project is already running AI Maestro, you do not need setup. If you really do want a
  starter board here, move or delete the files above first — deliberately, so the loss is a
  decision rather than a side effect.`);
      process.exit(2);
    }
  }

  if (!fresh && !has(args, "force")) {
    console.log(`✓ Already set up. Edit ${kitName}/context.md, then run 'npm run sync' from the ${kitName}/ folder.`);
    return;
  }

  console.log("\n🎼  AI Maestro — tell me about the project and you're set up\n");
  console.log(C.dim("  Press Enter to accept the default. \"propose one\" lets the agents work it\n  out from your codebase and show you what they chose.\n"));
  const yes = has(args, "yes");
  // The kit lives at <project>/maestro, so the parent dir names the project.
  const repoRoot = dirname(kit);
  const defaultName = basename(repoRoot);
  const name = flag(args, "name") || (yes ? defaultName : await ask("Project name", defaultName));
  const brief = await askBrief(args, yes);
  const areasRaw = flag(args, "areas") || (yes ? "backend, frontend, infra, docs" : await ask("Areas of work (comma-separated)", "backend, frontend, infra, docs"));
  const areas = areasRaw.split(",").map((s) => s.trim()).filter(Boolean);
  // A re-run keeps the tracker the project already saved; a config without one reads as "none".
  let previousTracker = null;
  if (!fresh) {
    try { previousTracker = JSON.parse(readFileSync(configPath, "utf8")).tracker ?? null; } catch { previousTracker = null; }
  }
  const tracker = await askTracker(args, yes, fresh, previousTracker);
  const trackerConnect = await askTrackerConnect(args, yes, tracker);
  closePrompts(); // the questions are done — don't hold stdin open through the work below

  // Seed config.json from the orchestrated starter, then stamp in the answers.
  const starter = join(kit, "starters", "orchestrated-project");
  const config = JSON.parse(readFileSync(join(starter, "config.json"), "utf8"));
  config.project = { name, areas };
  config.tracker = tracker;
  config.kitSource = { mode: "self", path: "." };
  config.outDir = ".."; // render native runtime files to the repo root, where tools look
  if (has(args, "no-github-actions")) config.githubActions = false;
  writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n");

  // Seed the initial board from the starter, not from whatever ended up at kit/board/ —
  // vendorKit() (packaged) copies the whole kit board/ wholesale, and a clone checkout
  // (kit === KIT_ROOT) IS this kit's own board/ on disk. Both hold ai-maestro's own tickets,
  // not example content a new project should start from (see T-001's archive note). Only on
  // a genuinely fresh setup — a --force re-run must never clobber a project's live board.
  if (fresh) {
    for (const f of ["data.json", "archive.json", "plan.json", "plan.md"]) {
      const starterFile = join(starter, "board", f);
      if (!existsSync(starterFile)) continue;
      const target = join(kit, "board", f);
      // Belt and braces: anything replaced here is copied aside first. liveBoardContent above
      // should already have refused, so reaching this with a non-empty file means the emptiness
      // test has a hole — and a backup is the difference between finding that out and losing
      // the data to it.
      tryBackup([target], { boardDir: dirname(target) });
      cpSync(starterFile, target);
    }
  }

  seedCustomDir(kit);

  // Write the brief from the answers. An existing context.md is the user's own work (only a
  // `--force` re-run gets here with one) — keep it rather than overwrite their edits.
  const contextPath = join(kit, "context.md");
  const keptContext = existsSync(contextPath);
  if (keptContext) {
    console.log(`\n  ⚠ kept your existing ${kitName}/context.md — your answers weren't written to it.`);
  } else {
    writeFileSync(contextPath, renderContext(name, areas, brief));
  }

  // Seed the project plan from the one brief answer that maps to it cleanly. Only the goal:
  // everything else in the plan (scope boundary, deliverables, use cases, requirements) is a
  // commitment the user has to actually make, and a seeded guess would count as "filled" while
  // being nobody's decision. A 15% plan that says what's missing beats a 100% one that lies.
  const planned = seedPlan(kit, name, brief);

  // A git repo is a hard requirement (tickets run in worktrees) — create one if needed.
  const git = ensureGitRepo(repoRoot);
  if (git === "created") console.log(`\n✓ Initialized a git repository in ${relative(process.cwd(), repoRoot) || "."}/`);
  else if (git === "failed") console.error("\n  ⚠ 'git init' failed — run it yourself before starting the orchestrator (tickets run in worktrees).");
  else if (git === "no-git") console.error("\n  ⚠ git isn't installed — install it before starting the orchestrator (tickets run in worktrees).");

  if (githubActionsWanted(config)) seedGitHubFiles(repoRoot, kit);

  // Render agents & skills to the repo root (config.outDir="..").
  console.log("\n→ Setting up your agents & skills…");
  run("render/sync.mjs", ["--project", kit], kit);
  connectTrackers(config, repoRoot, trackerConnect);

  // Validate the seeded board so a broken starting point surfaces now, not mid-run.
  const boardData = join(kit, "board", "data.json");
  if (existsSync(boardData)) {
    console.log("\n→ Checking the board…");
    run("scripts/validate-board.mjs", [boardData, "--agents", join(kit, "agents")], kit);
  }

  const openCount = keptContext ? 0 : BRIEF_FIELDS.filter((f) => isOpen(brief[f.key])).length;
  const openNote = openCount
    ? `\n${C.dim(`  ${openCount} question${openCount > 1 ? "s" : ""} left to the agents — planning proposes an answer for each and shows you.`)}`
    : "";
  console.log(`
${C.green(C.b(`✅  "${name}" is ready.`))}

${C.dim("  What was created")}
   ${C.indigo("./.claude/")}              Claude agents & skills, at your repo root
   ${C.indigo("./.agents/ + ./.codex/")}  Codex skills & subagents, at your repo root
   ${C.indigo(`${kitName}/context.md`)}       your brief, written from your answers
   ${C.indigo(`${kitName}/board/data.json`)}  your work board
   ${C.indigo(`${kitName}/board/plan.json`)}  your project plan${planned == null ? "" : C.dim(`  — ${planned}% complete`)}

${C.pink(C.b("  ▶  Next — in Claude Code or Codex:"))}
   ${C.cyan("1.")}  Open this repo:   ${C.yellow("claude")} ${C.dim("or")} ${C.yellow("codex")}
   ${C.cyan("2.")}  Plan the work:    ${C.yellow("/project-plan")}
       ${C.dim("writes the project plan — goal, scope, deliverables, use cases,")}
       ${C.dim("requirements — then turns it into epics and dependency-ordered")}
       ${C.dim("tickets, stopping for your review at each step.")}
       ${C.dim("Fill in any section later with")} ${C.yellow("/plan-update")} ${C.dim("or the board's Plan tab.")}
   ${C.cyan("3.")}  Approve it, then build:   ${C.yellow("/orchestrator")}   ${C.dim("— one ticket per run")}
       ${C.dim("It only runs tickets the plan covers — that's the point of the plan.")}
${openNote}
${C.dim("  Re-render after edits:")}   ${C.yellow("npm run sync")}   ${C.dim(`(from the ${kitName}/ folder)`)}
${C.dim("  Full cheat sheet:")}        the ${C.b("Help")} tab on the board, or the README`);

  // Offer to open the visual board. `--yes` launches without asking; `--no-board` skips it.
  // Launch only in a terminal: the server blocks until Ctrl+C, so a run without a TTY
  // (CI, scripts) must never start it — even with `--yes`, which otherwise means
  // "launch without asking".
  const wantsBoard = has(args, "no-board") || !process.stdin.isTTY ? false
    : yes ? true
    : await askYesNo("Open the visual board now?", true);
  closePrompts(); // the board server takes over stdin from here
  if (wantsBoard) {
    launchBoard(kit, kitName);
  } else {
    console.log(`   • Visual board (later):   cd ${kitName} && npm run board   → http://maestro.localhost:3021 (or the next free port it prints)\n`);
  }
}

const readKitVersion = (dir) =>
  existsSync(join(dir, "VERSION")) ? readFileSync(join(dir, "VERSION"), "utf8").trim() : "0.0.0";

const PKG_NAME = "@mychiefmind/ai-maestro";

/**
 * The newest version published to npm, or null when the lookup can't be made — offline, npm
 * missing, package unpublished. Same contract as the one in scripts/maestro-drift.mjs: a
 * failure is "unknown", never an error, because updating must not require the network.
 */
function latestPublishedVersion() {
  const r = spawnSync("npm", ["view", PKG_NAME, "version"], { encoding: "utf8", timeout: 5000 });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

/**
 * Is this CLI itself out of date? `npx <pkg>` with no `@latest` reuses whatever the npx cache
 * already holds, so a months-old CLI can run against a months-old project and find them in
 * perfect agreement. Returns the newer published version, or null when the CLI is current /
 * the lookup didn't happen. Only meaningful for a packaged copy — a clone updates via git.
 */
function newerPublishedThan(version, args) {
  if (!IS_PACKAGED || has(args, "offline")) return null;
  const latest = latestPublishedVersion();
  return latest && cmpSemver(latest, version) > 0 ? latest : null;
}

function cmpSemver(a, b) {
  const pa = a.split(/[.+-]/, 3).map(Number);
  const pb = b.split(/[.+-]/, 3).map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

// A clone updates via git — but only when KIT_ROOT is itself the top of a repository. A kit
// vendored into a user's project sits *inside* their repo, so a bare "am I in a repo?" check
// would happily `git pull` the user's project instead of the kit.
function isKitClone() {
  const r = spawnSync("git", ["-C", KIT_ROOT, "rev-parse", "--show-toplevel"], { encoding: "utf8" });
  return r.status === 0 && resolve(r.stdout.trim()) === KIT_ROOT;
}

/**
 * update — bring an installed kit up to the version this CLI ships.
 *
 * From npm/npx/global (IS_PACKAGED): refreshes the kit that `setup` vendored into
 * <repo>/maestro/ — kit files are replaced, the user's config.json / context.md / board data
 * are kept — then re-renders all enabled runtime targets and re-checks the board. The registry is the update
 * channel, so run it through the latest package:
 *
 *   npx @mychiefmind/ai-maestro@latest update      # at the repo root
 *   npm run update                                 # from the maestro/ folder (same thing)
 *
 * From a clone of the kit repo: `git pull --ff-only`, then re-render (or, for a shared kit
 * with no config.json of its own, print the per-project re-render command).
 */
/**
 * update --all — bring every project in a registry to this CLI's version.
 *
 * With a portfolio of repos, the recurring cost of a kit release is a manual pass over every
 * one of them, which is how installs quietly drift versions apart. Each project runs in its own
 * subprocess (the isolation `sync --all` already uses) so one broken project reports and the
 * batch continues, and `--dry-run` shows what would change before anything is touched.
 *
 * Parked projects are excluded by readRegistry itself — that is what parked means.
 */
async function updateAll(args) {
  const registryPath = resolve(flag(args, "registry") || "maestro-registry.json");
  const dryRun = has(args, "dry-run");
  let projects;
  try {
    ({ projects } = readRegistry(registryPath));
  } catch (e) {
    console.error(`✗ ${e.message}`);
    process.exit(2);
  }
  if (!projects.length) {
    console.error(`✗ ${registryPath} lists no active projects.`);
    process.exit(2);
  }

  const target = readKitVersion(KIT_ROOT);
  // Asked once for the whole batch, not once per project: walking a registry and moving every
  // project onto a version that is itself out of date is the one outcome nobody wants here.
  const stale = newerPublishedThan(target, args);
  if (stale) {
    console.error(`✗ This CLI ships v${target}, but v${stale} is published — refusing to move ${projects.length} project(s) onto a stale version.
  Re-run: npx ${PKG_NAME}@latest update --all`);
    process.exit(2);
  }
  console.log(`\n🎼  Updating ${projects.length} project(s) to v${target}${dryRun ? "  (dry run — nothing will be written)" : ""}\n`);

  // Passed through to each project so a batch behaves like the single-project command.
  // --offline goes with it unconditionally: the staleness check above already covered the
  // batch, and without it every project would repeat the same registry lookup.
  const passthrough = [...["force"].filter((f) => has(args, f)).map((f) => `--${f}`), "--offline"];

  let failures = 0, skipped = 0, changed = 0;
  for (const { name, path: projectPath } of projects) {
    const kitDir = existsSync(projectPath) ? findKitDir(projectPath) : null;
    if (!kitDir) {
      // Not a failure: a registry legitimately lists repos that haven't adopted the kit yet.
      console.log(`  ${C.dim("–")} ${name}: not set up — skipped`);
      skipped++;
      continue;
    }
    const current = readKitVersion(kitDir);
    if (dryRun) {
      const verdict = current === target ? "already up to date" : `v${current} → v${target}`;
      console.log(`  ${current === target ? C.dim("·") : C.cyan("→")} ${name}: ${verdict}`);
      if (current !== target) changed++;
      continue;
    }
    const r = spawnSync(NODE, [join(KIT_ROOT, "bin", "cli.mjs"), "update", "--kit", kitDir, ...passthrough], {
      encoding: "utf8",
    });
    process.stdout.write(r.stdout || "");
    process.stderr.write(r.stderr || "");
    if (r.status !== 0) {
      console.error(`✗ ${name}: update failed (exit ${r.status})`);
      failures++;
    } else if (current !== target) {
      changed++;
    }
  }

  const summary = [`${projects.length - failures - skipped}/${projects.length} ok`];
  if (changed) summary.push(`${changed} ${dryRun ? "would change" : "updated"}`);
  if (skipped) summary.push(`${skipped} not set up`);
  if (failures) summary.push(`${failures} failed`);
  console.log(`\n${failures ? "✗" : "✓"} ${summary.join(", ")}.`);
  process.exit(failures ? 1 : 0);
}

/**
 * After the kit is refreshed, tell the project what the new kit ships that its config doesn't
 * name — and offer to adopt it.
 *
 * WHY: `config.roster` / `config.skills` select which KIT agents and skills a project takes, and
 * `update` never edits a project's config. So a roster stays frozen at whatever the starter
 * shipped the day the project was set up, and everything added to the kit afterwards is simply
 * absent: not rendered, not mentioned, no error. Until 0.1.27 those filters were a no-op in the
 * vendored layout, which hid the drift completely — then the fix made the filters real and the
 * accumulated omissions surfaced all at once as deletions.
 *
 * Two lists, because they answer different questions:
 *   - "new in this release" comes from the vendor lock, which records what we vendored last
 *     time. Precise, and the common case.
 *   - "unlisted" is everything the kit ships that the config omits, which also catches drift
 *     that accumulated silently over many releases — the case that actually bit.
 *
 * Never adopted silently: `roster` is also how a project deliberately drops an agent it doesn't
 * want, and a command that quietly re-adds it makes the list untrustworthy. So: report always,
 * ask when there's a terminal, and require an explicit flag otherwise.
 */
async function reconcileRoster(kit, kitRel, args, preRefreshLock) {
  const configPath = join(kit, "config.json");
  if (!existsSync(configPath)) return;
  let config;
  try {
    config = JSON.parse(readFileSync(configPath, "utf8"));
  } catch {
    return; // a broken config is the renderer's error to report, with a better message
  }
  // No roster/skills key at all means "take everything" — nothing can be missing.
  if (!Array.isArray(config.roster) && !Array.isArray(config.skills)) return;

  const kitAgents = existsSync(join(kit, "agents"))
    ? readdirSync(join(kit, "agents")).filter((f) => f.endsWith(".md")).map((f) => f.replace(/\.md$/, ""))
    : [];
  const kitSkills = existsSync(join(kit, "skills"))
    ? readdirSync(join(kit, "skills")).filter((d) => existsSync(join(kit, "skills", d, "SKILL.md")))
    : [];

  const unlistedAgents = Array.isArray(config.roster) ? kitAgents.filter((a) => !config.roster.includes(a)) : [];
  // The tracker skill only renders for a project with an external tracker, so it isn't "missing" elsewhere.
  const unlistedSkills = Array.isArray(config.skills)
    ? kitSkills.filter((s) => !config.skills.includes(s) && (s !== "tracker" || config.tracker?.services?.length))
    : [];
  if (!unlistedAgents.length && !unlistedSkills.length) return;

  // What THIS release added, from the lock written before the refresh overwrote it.
  const priorAgents = new Set(Object.keys(preRefreshLock?.agents ?? {}).map((f) => f.replace(/\.md$/, "")));
  const priorSkills = new Set(Object.keys(preRefreshLock?.skills ?? {}));
  const isNew = (name, prior) => prior.size > 0 && !prior.has(name);
  const newAgents = unlistedAgents.filter((a) => isNew(a, priorAgents));
  const newSkills = unlistedSkills.filter((s) => isNew(s, priorSkills));

  const line = (label, all, fresh) =>
    all.length
      ? `     ${label}: ${all.map((n) => (fresh.includes(n) ? `${n} ${C.green("(new)")}` : n)).join(", ")}`
      : null;

  console.log(`\n  ${C.yellow("⚠")} this kit ships ${unlistedAgents.length + unlistedSkills.length} item(s) your config.json doesn't list, so they are NOT rendered:`);
  for (const l of [line("agents", unlistedAgents, newAgents), line("skills", unlistedSkills, newSkills)]) {
    if (l) console.log(l);
  }
  if (newAgents.length || newSkills.length) {
    console.log(C.dim(`     ${C.green("(new)")} = added by this release; the rest have been unlisted for longer.`));
  }

  const adopt = has(args, "adopt-new")
    ? true
    : has(args, "no-adopt") || has(args, "yes") || !process.stdin.isTTY
      ? false
      : await askYesNo("  Add them to config.json so they render?", true);
  closePrompts();

  if (!adopt) {
    console.log(C.dim(`     Left as-is. Add them to "roster"/"skills" in ${kitRel}/config.json, or re-run with --adopt-new.`));
    return;
  }

  if (Array.isArray(config.roster)) config.roster = [...config.roster, ...unlistedAgents];
  if (Array.isArray(config.skills)) config.skills = [...config.skills, ...unlistedSkills];
  writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n");
  console.log(`  ${C.green("✓")} added ${unlistedAgents.length + unlistedSkills.length} entry(ies) to ${kitRel}/config.json`);
}

/** A vendored kit reachable from the current directory: ./maestro, or the current directory itself. */
function findVendoredKit(cwd = process.cwd()) {
  const isKit = (d) => existsSync(join(d, "config.json")) && existsSync(join(d, "render", "sync.mjs")) && existsSync(join(d, "bin", "cli.mjs"));
  return [join(cwd, "maestro"), cwd].find(isKit) ?? null;
}

/** Run `update --kit <kit>` with another CLI (`cmd`), passing this run's flags through. */
function delegateUpdate(cmd, kit, args) {
  const passthrough = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--kit" || args[i] === "--from") { i++; continue; }
    passthrough.push(args[i]);
  }
  const r = spawnSync(cmd[0], [...cmd.slice(1), "update", "--kit", kit, ...passthrough], {
    stdio: "inherit", shell: process.platform === "win32" && cmd[0] === "npx",
  });
  return r.status ?? 1;
}

async function update(args) {
  if (has(args, "all")) return updateAll(args);
  // `--kit <dir>` names a vendored kit to refresh — a different job from bringing THIS copy of
  // the kit up to date, so it wins over the clone branch below. It used to be read only after
  // that branch, which meant `update --all` run from a git clone of the kit sent every project
  // through `git pull` on the shared clone, ignored --kit, updated nothing, and still exited 0
  // — a batch that reported "n/n ok" having done none of the work.
  let explicitKit = flag(args, "kit");
  // `--from <dir>`: update from that copy of the kit (a clone, or an extracted package) instead
  // of this one. It runs that copy's CLI against the kit being updated.
  const from = flag(args, "from");
  if (from) {
    const fromRoot = resolve(from);
    if (!existsSync(join(fromRoot, "bin", "cli.mjs"))) {
      console.error(`✗ --from ${from} is not an AI Maestro kit (no bin/cli.mjs).`);
      process.exit(2);
    }
    const kit = resolve(explicitKit || findVendoredKit() || "");
    if (!explicitKit && !findVendoredKit()) {
      console.error("✗ No vendored kit found here (maestro/config.json or ./config.json) — pass --kit <dir>.");
      process.exit(2);
    }
    process.exit(delegateUpdate([NODE, join(fromRoot, "bin", "cli.mjs")], kit, args));
  }
  if (!IS_PACKAGED && !isKitClone()) {
    // A vendored copy (this CLI is <project>/maestro/bin/cli.mjs, or another plain copy). It
    // cannot update itself from itself, but it knows which kit to update: its own folder when
    // config.json sits next to it, else a vendored kit found from the current directory.
    const self = existsSync(join(KIT_ROOT, "config.json")) ? KIT_ROOT : null;
    const kit = explicitKit ? resolve(explicitKit) : self ?? findVendoredKit();
    if (kit && !samePath(kit, KIT_ROOT)) {
      explicitKit = kit; // a different kit: this copy can refresh it, like `--kit`
    } else if (kit) {
      if (has(args, "offline")) {
        console.error(`✗ ${relative(process.cwd(), kit) || "."}/ is this vendored kit itself, and --offline rules out the registry.
  Update it from another copy of the kit instead:  node ${join(relative(process.cwd(), kit) || ".", "bin", "cli.mjs")} update --from <kit-checkout>`);
        process.exit(2);
      }
      console.log(`→ ${relative(process.cwd(), kit) || "."}/ is a vendored kit — updating it from the registry (${PKG_NAME}@latest) …`);
      process.exit(delegateUpdate(["npx", "--yes", `${PKG_NAME}@latest`], kit, args));
    } else {
      console.error(`✗ This kit copy has no update channel of its own, and no vendored kit was found here
  (looked for maestro/config.json and ./config.json). Update from the registry at your repo root:

    npx @mychiefmind/ai-maestro@latest update`);
      process.exit(2);
    }
  }
  if (!IS_PACKAGED && !explicitKit) {
    const before = readKitVersion(KIT_ROOT);
    console.log(`→ Pulling the kit clone at ${KIT_ROOT} …`);
    const pull = spawnSync("git", ["-C", KIT_ROOT, "pull", "--ff-only"], { stdio: "inherit" });
    if (pull.status !== 0) {
      console.error("✗ 'git pull --ff-only' failed — resolve that in the kit clone, then re-run.");
      process.exit(1);
    }
    const after = readKitVersion(KIT_ROOT);
    console.log(before === after ? `✓ Already up to date (v${after}).` : `✓ Kit updated v${before} → v${after}.`);
    if (existsSync(join(KIT_ROOT, "config.json"))) {
      console.log("\n→ Re-rendering agents & skills…");
      if (run("render/sync.mjs", ["--project", KIT_ROOT]) !== 0) process.exit(1);
    } else {
      // A shared kit serves several repos and doesn't know where they are.
      console.log(`  This kit has no project of its own — re-render each repo that uses it:
    node ${join(KIT_ROOT, "render", "sync.mjs")} --project <repo>/maestro`);
    }
    return;
  }

  // Find the vendored kit to refresh. `--kit` wins; then a kit at the cwd (npm run update from
  // inside maestro/); then the default vendoring spot, <cwd>/maestro.
  const cwdIsKit = existsSync(join(process.cwd(), "config.json")) && existsSync(join(process.cwd(), "render", "sync.mjs"));
  const kit = resolve(explicitKit || (cwdIsKit ? process.cwd() : join(process.cwd(), "maestro")));
  const kitRel = relative(process.cwd(), kit) || ".";
  // Refreshing a kit INTO itself would have refreshVendoredKit delete each vendored folder and
  // then copy it from the path it just deleted. Reachable via `--kit .` from a clone, or a
  // registry entry pointing at the kit itself, and it damages the kit rather than failing.
  if (samePath(kit, KIT_ROOT)) {
    console.error(`✗ ${kitRel}/ is this kit itself — 'update' refreshes a kit vendored into a project.
  From a clone of the kit, run 'maestro update' with no --kit to pull it instead.`);
    process.exit(2);
  }
  if (!existsSync(join(kit, "config.json"))) {
    console.error(`✗ No set-up kit at ${kitRel}/ — nothing to update.
  Run 'npx @mychiefmind/ai-maestro setup' first, or point at the kit folder with --kit <dir>.`);
    process.exit(2);
  }

  const before = readKitVersion(kit);
  const target = readKitVersion(KIT_ROOT);
  const pendingPath = join(kit, UPDATE_PENDING_FILE);
  const pending = existsSync(pendingPath);
  if (pending) console.log(`→ A previous update of ${kitRel}/ did not finish — completing it.`);
  if (before === target && !has(args, "force") && !pending) {
    // "The project matches this CLI" only means "up to date" if the CLI is itself current. A
    // stale npx cache makes those two agree at any age, and this branch then reported a project
    // several releases behind as current — wrong, and reassuring, which is the worst pairing.
    // The neighbouring downgrade branch already told people to run @latest; this one didn't.
    const latest = newerPublishedThan(target, args);
    if (latest) {
      console.error(`✗ ${kitRel}/ is at v${before} and so is this CLI — but v${latest} is published.
  npx reuses whatever it has cached unless you name a version, so this ran an old copy. Re-run:

    npx ${PKG_NAME}@latest update${explicitKit ? ` --kit ${kitRel}` : ""}`);
      process.exit(2);
    }
    console.log(`✓ Already up to date (v${target}).`);
    return;
  }
  if (cmpSemver(target, before) < 0 && !has(args, "force")) {
    console.error(`✗ ${kitRel}/ is at v${before} but this CLI ships v${target} — refusing to downgrade.
  Run the latest CLI ('npx @mychiefmind/ai-maestro@latest update'), or pass --force to downgrade anyway.`);
    process.exit(2);
  }

  console.log(`→ Updating ${kitRel}/ v${before} → v${target} …`);
  // Read BEFORE the refresh overwrites it: this is the only record of what the previous
  // version shipped, and it's what makes "new in this release" distinguishable from
  // "unlisted for the last six releases".
  const preRefreshLock = readVendorLock(kit);
  writeFileSync(pendingPath, `${target}\n`);
  const { rescued, merge } = refreshVendoredKit(kit, {
    before: preRefreshLock?.kitVersion ?? before, baseDir: flag(args, "base") ? resolve(flag(args, "base")) : null,
    offline: has(args, "offline"),
  });
  console.log(`  ✓ kit files refreshed — your config.json, context.md, and board data were kept`);
  if (merge.merged.length) {
    console.log(`  ${C.green("✓")} kept your edits to ${merge.merged.length} kit file(s), merged with v${target}${merge.baseSource ? C.dim(` (base: ${merge.baseSource})`) : ""}:`);
    for (const f of merge.merged) console.log(`     ${kitRel}/${f}`);
  }
  if (merge.kept.length) {
    console.log(`  ${C.dim("·")} left ${merge.kept.length} file(s) of your own in kit folders untouched: ${merge.kept.map((f) => `${kitRel}/${f}`).join(", ")}`);
  }

  // config.json is a project file update() never overwrites (see refreshVendoredKit) — read it
  // fresh to honor a persisted opt-out, and persist one passed here for the first time.
  const configPath = join(kit, "config.json");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  if (has(args, "no-github-actions") && config.githubActions !== false) {
    config.githubActions = false;
    writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n");
    console.log(`  ✓ disabled the GitHub PR template in ${kitRel}/config.json — future updates won't re-add it (delete .github/PULL_REQUEST_TEMPLATE.md yourself if you want the existing file gone too)`);
  }
  if (githubActionsWanted(config)) seedGitHubFiles(projectRootForKit(kit), kit);
  // A vendored kit renders from itself. A kitSource.path that names no kit (typically
  // ../node_modules/@mychiefmind/ai-maestro, left from an npm-installed setup) breaks `sync` and
  // the usage hook, so point it at the vendored copy.
  const kitPath = config.kitSource?.path;
  if (typeof kitPath === "string" && !existsSync(join(resolve(kit, kitPath), "render", "sync.mjs"))) {
    config.kitSource = { mode: "self", path: "." };
    writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n");
    console.log(`  ✓ kitSource.path "${kitPath}" named no kit — ${kitRel}/config.json now uses the vendored kit (path ".")`);
  }
  // Name what moved. The line above used to be the whole report, which read as an all-clear
  // even on updates that had just deleted a project's own agents and skills (T-011).
  if (rescued.length) {
    console.log(`\n  ${C.yellow("↪")} moved ${rescued.length} file(s) of your own into ${kitRel}/${CUSTOM_DIR}/ — they're safe there, and every future update leaves them alone:`);
    for (const r of rescued) console.log(`     ${r.from}  →  ${r.to}   ${C.dim(`(${r.why})`)}`);
    console.log(C.dim(`     custom/ overrides the kit file of the same name, so they keep working as before.`));
  }

  // Root package.json scripts from older kit versions ran the node_modules CLI, which drifts
  // from the vendored kit this command just refreshed — and breaks a `npm run check` commit hook.
  const projectRoot = projectRootForKit(kit);
  const rootKitRel = relative(projectRoot, kit).split(sep).join("/");
  const scriptFixes = repairRootPackageScripts(projectRoot, rootKitRel);
  if (scriptFixes.length) {
    console.log(`  ✓ repaired ${scriptFixes.length} outdated kit script(s) in package.json:`);
    for (const f of scriptFixes) console.log(`     ${f.name}: ${f.from}  →  ${f.to}`);
  }

  // Merge conflicts in kit files: stop before re-rendering, with the update still pending, so a
  // re-run after resolving them finishes the job.
  if (merge.conflicts.length) {
    console.error(`
${C.yellow("✗")} ${merge.conflicts.length} kit file(s) you edited conflict with v${target}. They now hold conflict markers:
${merge.conflicts.map((f) => `     ${kitRel}/${f}`).join("\n")}

  Between "<<<<<<< local" and "=======" is your version; after it, up to ">>>>>>> kit v${target}", the
  release's. Resolve each file (keep what both sides need, delete the markers), then re-run
  this update to finish: it re-renders and re-checks the board.
  The pristine v${target} copies are in ${kitRel}/${VENDOR_BASE_DIR}/files/ for reference.`);
    process.exit(1);
  }

  await reconcileRoster(kit, kitRel, args, preRefreshLock);

  console.log("\n→ Re-rendering agents & skills…");
  if (run("render/sync.mjs", ["--project", kit], kit) !== 0) {
    console.error(`✗ Render failed. Fix the errors above, then run 'npm run sync' from ${kitRel}/.`);
    process.exit(1);
  }

  const boardData = join(kit, "board", "data.json");
  if (existsSync(boardData)) {
    console.log("\n→ Checking the board…");
    // The update stays pending on a failed check, so a re-run after fixing the board re-checks it.
    if (run("scripts/validate-board.mjs", [boardData, "--agents", join(kit, "agents")], kit) !== 0) {
      console.error(`✗ ${kitRel}/ now holds the v${target} files, but the board check failed. Fix the errors above, then re-run this update to finish.`);
      process.exit(1);
    }
  }

  rmSync(pendingPath, { force: true });
  console.log(`\n${C.green(C.b(`✅  ${kitRel}/ is on v${target}.`))}`);
}

function help() {
  console.log(`ai-maestro <command>

  setup       Set up AI Maestro in your project — a short questionnaire (start here)
              Asks for your project brief, writes config.json + context.md from the answers,
              runs 'git init' if needed, renders Claude + Codex files, and checks the board.
              Offers to open the visual board at the end (--no-board to skip, --yes to auto-open)
              Answer non-interactively with: --name, --areas, --outcome, --users, --stack,
              --constraints, --run, --test  (anything omitted defaults to "propose one")
              --no-github-actions skips the GitHub PR template it otherwise adds
              to .github/ — for repos hosted outside GitHub. Remembered in
              config.json, so later 'update' runs keep honoring it.
              --tracker none|atlassian|monday|both|other picks an external tracker (default
              none), with --jira-project, --confluence-space, --monday-board for where work
              goes and --tracker-runtimes claude,codex. Saved in config.json; a re-run keeps it.
              --tracker-server <name> names the MCP server for "other"; --connect-trackers adds
              the missing tracker MCP servers to each runtime (asked interactively otherwise).
  update      Bring a set-up kit to this CLI's version
              Refreshes the kit files in maestro/ and re-renders Claude + Codex targets; your config.json,
              context.md, board data, and anything in maestro/custom/ are kept. Run it through
              the latest package: 'npx @mychiefmind/ai-maestro@latest update' (or 'npm run
              update' from maestro/). On a git clone of the kit it pulls and re-renders instead.
              --all --registry <file> updates every project in a registry, each isolated so one
              failure doesn't stop the batch; --dry-run reports what would change.
              Lists any agent/skill the kit ships that your config.json doesn't name (those are
              not rendered) and offers to add them: --adopt-new adds without asking, --no-adopt
              reports and leaves them out.
              If the project already matches this CLI, it checks that the CLI is itself current
              before saying so — npx runs a cached copy unless you name a version, and a stale
              one would otherwise call a months-old project up to date. --offline skips it.
              --no-github-actions disables the GitHub PR template (persisted to
              config.json) if you didn't already opt out at setup — it only stops future
              re-adds, it doesn't remove files already in .github/.
              Kit files you edited (a patched script, say) are kept: each is merged 3-way with
              the new release. A conflict leaves markers in the file and stops the update until
              you resolve it and re-run. --base <dir> names a copy of the previous release when
              the merge base can't be found locally (otherwise it is fetched from npm).
              Run from a vendored copy (maestro/bin/cli.mjs update), it updates that copy from
              the registry; --from <kit-dir> updates from a local kit checkout instead.
  sync        Re-render Claude + Codex targets from config.json + context.md
              --all --registry <file> renders every project in a registry (same format as
              'drift', below), one subprocess each, so one broken project can't abort the rest.
  validate    Check the board's integrity (default: board/data.json, then maestro/board/data.json)
  tracker     Check or connect the optional external tracker's MCP servers — check | connect
              [--runtime claude|codex] [--json] [--config <path>]; connect --login signs in.
              Destination and write access stay unverified: the tracker skill checks those.
  ticket      Change the board safely — add | import | set-status | set-routing | retrace | archive | drop
              The only supported way to write a board: locked, validated and atomic, so two
              writers can't silently overwrite each other. 'import' bulk-adds a whole planned
              board in one write and only ever ADDS — an existing id is an error, never an
              overwrite. Run 'maestro ticket --help' for the full list.
  status      Machine-local ticket status shared by every worktree — show | list | sync | log | export | import
              Opt-in with "localStatus": { "enabled": true } in config.json. Status, agent and
              evidence then live in one store in the git common dir instead of data.json, so
              a status change or archive needs no commit. 'maestro status sync' writes it into
              the board files once a day for one PR. See docs/LOCAL-STATUS.md.
  delivery    Guarded delivery: preflight | claim | qa | gate | submit | merge | accept | repair | archive
              Run maestro delivery --help for structured evidence and recovery operations.
  run         Run a cross-review-enabled ticket: dev → PR → reviewer
              A triggered, one-shot pipeline, not a daemon — checks the ticket is eligible
              (todo, no human_gate, deps done, in scope), then runs the dev role in its own
              git worktree (never your primary checkout) under its chosen runtime/model. A
              reviewer (its own runtime/model) then reviews the PR and takes one real
              'gh pr review' action, verified from GitHub's own review history, not the
              agent's say-so. Never merges without --auto-merge. Needs dev_runtime/
              reviewer_runtime on the ticket or config.json's crossReview.
              Run 'maestro run --help' for the headless-permissions flags it requires.
  lanes       What can safely run in parallel — plan | next | check
              A lane is a worktree running a QUEUE of tickets one at a time. Two tickets go in
              different lanes only when nothing suggests they touch the same files. Pool size
              is config.orchestration.maxWorktrees (default 3, ceiling 5, or "unlimited").
  swarm       Configure the optional continuous delivery pool — enable | disable | status | lock | unlock
              Enabling stores bounded staffing, lane, wave, timeout and auto-merge policy;
              it does not install a daemon or bypass the harness concurrency limit. The
              rendered swarm skill runs the supervised wave loop. 'lock'/'unlock' take and
              release the exclusive merge lock: one merge at a time across every worktree.
  land        Merge one branch through the kit's single merge path — --branch <b> --strategy pr|local-push
              Takes the merge lock, merges with fixed commands, and reports "merged" only when
              the commit is on the remote base. 'maestro run --auto-merge' and the orchestrator
              both land through it. Run 'maestro land --help' for the options.
  merge-driver  Merge board data.json/archive.json by ticket id in git — install | status | uninstall
              Opt-in. Registers a git merge driver in this clone and .gitattributes lines, so
              two branches that change different tickets merge without conflicts.
  check       Delivery-process checks over git history — process-ratio | evidence-budget
              Opt-in, configured by config.json "checks". process-ratio reports how much of the
              recent work was process (evidence, board, docs) rather than code or tests;
              evidence-budget fails a branch that commits raw evidence or oversized reports.
  plan        The project plan every ticket is scoped against — status | questions | add | ...
              'maestro plan status' prints how complete the plan is and what's still thin;
              'coverage' shows which requirements no ticket is working. Written under the same
              lock as the board. Run 'maestro plan --help' for ops.
  spec        List, read, and safely write versioned board specs
              Reads emit exact content. Writes require --expect-version and take the shared
              board lock, so a stale editor cannot overwrite a newer change. Use --file - for
              stdin and --json for stable machine output. Run 'maestro spec --help' for ops.
  usage       Time and tokens per ticket — by agent, model, runtime, stage and date
              Measured from run telemetry (board/telemetry.jsonl, written by 'maestro run')
              and, opt-in, reconstructed from local Claude Code transcripts with a stated
              confidence. --json / --csv / --html export the same figures. Tokens only.
              'maestro usage sync' records into the untracked board/.usage-pending.jsonl;
              'maestro usage commit' folds it into the tracked board/usage.jsonl (run it
              on a branch before a PR so the records reach git by a normal commit).
  drift       Report version + hand-edit drift across a registry of projects
              Needs a registry file (default ./maestro-registry.json): { "projects": [
              { "name": "...", "path": "..." } ] }. --offline skips the npm version check;
              --strict exits 1 if anything needs attention (for CI).
  init        Alternative: set up as a small capsule pointing at a kit elsewhere
  version     Print this CLI's version (also --version, -v)

The usual flow — one command in your repo:

  cd ~/code/my-app
  npx @mychiefmind/ai-maestro setup        # copies the kit into ./maestro/ and sets you up

Or clone the kit yourself (same result):

  git clone https://github.com/my-chiefmind/ai-maestro.git maestro
  node maestro/bin/cli.mjs setup

Examples:
  npx @mychiefmind/ai-maestro setup
  node maestro/render/sync.mjs --project maestro
  node maestro/scripts/validate-board.mjs maestro/board/data.json
`);
}

// The commands the interactive picker offers, in menu order.
const COMMANDS = [
  { key: "setup", label: "Set up AI Maestro in your project (start here)" },
  { key: "update", label: "Bring a set-up kit to this CLI's version" },
  { key: "sync", label: "Re-render Claude + Codex files from config.json + context.md" },
  { key: "validate", label: "Check the board's integrity" },
  { key: "ticket", label: "Change the board safely (add | import | set-status | set-routing | archive)" },
  { key: "plan", label: "The project plan and its completeness (status | questions | add)" },
  { key: "spec", label: "List, read, and safely write versioned specs" },
  { key: "run", label: "Run a cross-review-enabled ticket: dev → PR → reviewer" },
  { key: "lanes", label: "What can safely run in parallel (plan | next | check)" },
  { key: "swarm", label: "Enable, disable, or inspect continuous delivery pool policy" },
  { key: "merge-driver", label: "Merge board files by ticket id in git (install | status)" },
  { key: "check", label: "Delivery-process checks (process-ratio | evidence-budget)" },
  { key: "usage", label: "Time and tokens per ticket, by agent, model, runtime and stage" },
  { key: "drift", label: "Report version + hand-edit drift across a registry of projects" },
  { key: "init", label: "Set up as a small capsule pointing at a kit elsewhere" },
];

// `sync` alone (no --project, no --all) can't run: render/sync.mjs requires a project dir and
// would otherwise just print a bare "--project <dir> is required" and exit — the one command in
// COMMANDS that fails outright instead of showing usage when the interactive menu invokes it
// with empty args. Resolve a default the way `update` does (cwd if it's the kit, else
// <cwd>/maestro) and, interactively, let the user override it before falling back to that error.
async function sync(args) {
  if (!flag(args, "project") && !has(args, "all")) {
    const cwdIsKit = existsSync(join(process.cwd(), "config.json")) && existsSync(join(process.cwd(), "render", "sync.mjs"));
    const defaultDir = cwdIsKit ? process.cwd() : join(process.cwd(), "maestro");
    const projectDir = existsSync(join(defaultDir, "config.json"))
      ? defaultDir
      : resolve(await ask("Project directory (contains config.json)", defaultDir));
    if (!existsSync(join(projectDir, "config.json"))) {
      console.error(`✗ No config.json at ${projectDir} — pass --project <dir>, or run 'maestro setup' first.`);
      process.exit(2);
    }
    args = [...args, "--project", projectDir];
  }
  process.exit(run("render/sync.mjs", args));
}

function validate(args) {
  // Option values are not board paths. Put the resolved path first for the standalone
  // validator, whose positional parser expects it before flags. With no path, validate the
  // board of the kit in the current directory: ./board/data.json, then ./maestro/board/data.json.
  const options = [];
  const paths = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--agents" || args[i] === "--config") options.push(args[i], args[++i]);
    else paths.push(args[i]);
  }
  if (paths.length > 1) {
    console.error("✗ validate takes one board path.");
    return 2;
  }
  const board = paths[0] ?? ["board/data.json", "maestro/board/data.json"].find((p) => existsSync(p));
  if (!board) {
    console.error("✗ No board found at board/data.json or maestro/board/data.json.\n  Run 'npx @mychiefmind/ai-maestro setup' first (menu option 1), or pass a board path to validate.\n  Validate checks an existing board; it does not create one.");
    return 1;
  }
  return run("scripts/validate-board.mjs", [board, ...options]);
}

// ── Argument policy (T-033) ─────────────────────────────────────────────────────────────
// Parsing fails CLOSED. In the 2026-08-28 board-loss incident `setup --dir <tmp>` silently
// ignored --dir (setup never had it) and ran against the current directory. So each command
// this file handles itself declares every flag it reads in ONE table below — booleans and
// value flags — plus the shared globals (--help, --yes). Anything else exits 2, naming flag
// and command, before any filesystem work. `--` ends option parsing: only plain positionals
// may follow it (validate's board path), forwarded as-is; a `--`-prefixed token after it is
// rejected with exit 2, since no command here takes a flag-like positional and the command
// bodies (and child scripts) would otherwise still read it as a flag. sync/validate forward to render/sync.mjs and scripts/validate-board.mjs, so
// their tables list those scripts' flags. Delegated subcommands (ticket, plan, spec, run,
// lanes, swarm, usage, drift) keep their own parsers and are passed through untouched —
// scripts/swarm-config.mjs is the strict precedent this follows.
const BRIEF_FLAGS = ["outcome", "users", "stack", "constraints", "run", "test"];
const GLOBAL_FLAGS = { bool: ["help", "yes"], value: [] };
const COMMAND_FLAGS = {
  setup: {
    bool: ["no-board", "no-github-actions", "force", "connect-trackers"],
    value: ["name", "areas", "tracker", "tracker-runtimes", "tracker-server", "jira-project", "confluence-space", "monday-board", ...BRIEF_FLAGS],
  },
  init: { bool: [], value: ["dir", "name", "starter", "areas", ...BRIEF_FLAGS] },
  update: {
    bool: ["all", "dry-run", "force", "offline", "adopt-new", "no-adopt", "no-github-actions"],
    value: ["registry", "kit", "from", "base"],
  },
  sync: { bool: ["all", "check"], value: ["project", "kit", "registry", "out"] },
  validate: { bool: [], value: ["agents", "config"] },
};

function editDistance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return d[a.length][b.length];
}

// Validates `args` for `command` and returns the args the command should see: the option
// tokens plus positionals, with a `--` separator removed. Commands without a table are
// returned untouched. Exits 2 on an unknown flag or a value flag missing its value.
function parseArgs(command, args) {
  const table = COMMAND_FLAGS[command];
  if (!table) return args;
  const bool = new Set([...GLOBAL_FLAGS.bool, ...table.bool]);
  const value = new Set([...GLOBAL_FLAGS.value, ...table.value]);
  const fail = (msg) => { console.error(`✗ ${msg}\n  Run 'ai-maestro --help' for the flags each command accepts.`); process.exit(2); };
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      const rest = args.slice(i + 1);
      const flagLike = rest.find((r) => r.startsWith("--"));
      if (flagLike) fail(`'${command}' takes no flag-like arguments after '--' (got ${flagLike}).`);
      out.push(...rest);
      break;
    }
    if (!a.startsWith("--")) { out.push(a); continue; }
    const name = a.slice(2);
    if (name.includes("=")) fail(`--${name.split("=")[0]}=<value> syntax isn't supported for '${command}' — use --${name.split("=")[0]} <value>.`);
    if (bool.has(name)) { out.push(a); continue; }
    if (value.has(name)) {
      const v = args[i + 1];
      if (v === undefined || v.startsWith("--")) fail(`--${name} needs a value.`);
      out.push(a, v); i++;
      continue;
    }
    const near = [...bool, ...value]
      .map((f) => [f, editDistance(name, f)])
      .filter(([, dist]) => dist <= 2)
      .sort((x, y) => x[1] - y[1])[0];
    fail(`Unknown flag ${a} for '${command}'.${near ? ` Did you mean --${near[0]}?` : ""}`);
  }
  return out;
}

async function dispatch(command, args) {
  args = parseArgs(command, args);
  if (COMMAND_FLAGS[command] && has(args, "help")) { help(); return; }
  switch (command) {
    case "setup": await setup(args); break;
    case "update": await update(args); break;
    case "init": await init(args); break;
    case "sync": await sync(args); break;
    case "validate": process.exit(validate(args)); break;
    case "check": process.exit(run("scripts/process-checks.mjs", args)); break;
    case "tracker": process.exit(run("scripts/tracker.mjs", args)); break;
    case "merge-driver": process.exit(run("scripts/board-merge-driver.mjs", args)); break;
    case "ticket": process.exit(run("scripts/board-write.mjs", args)); break;
    case "plan": process.exit(run("scripts/plan-write.mjs", args)); break;
    case "spec": process.exit(run("scripts/spec-write.mjs", args)); break;
    case "delivery": process.exit(run("scripts/delivery-write.mjs", args)); break;
    case "run": process.exit(run("scripts/run-ticket.mjs", args)); break;
    case "land": process.exit(run("scripts/land.mjs", args)); break;
    case "lanes": process.exit(run("scripts/lane-plan.mjs", args)); break;
    case "swarm": process.exit(run("scripts/swarm-config.mjs", args)); break;
    case "status": process.exit(run("scripts/status-write.mjs", args)); break;
    case "usage": process.exit(args[0] === "sync" ? run("scripts/usage-sync.mjs", args.slice(1))
      : args[0] === "commit" ? run("scripts/usage-commit.mjs", args.slice(1))
      : run("scripts/usage-report.mjs", args)); break;
    case "drift": process.exit(run("scripts/maestro-drift.mjs", args)); break;
    default: console.error(`Unknown command: ${command}\n`); help(); process.exit(2);
  }
}

// No command given: show help, then (in an interactive terminal) let the user pick one.
async function menu() {
  help();
  if (!process.stdin.isTTY) return;
  console.log("Pick a command:\n");
  console.log(formatMenuLines(COMMANDS).join("\n") + "\n");
  const answer = (await ask("Select 1-" + COMMANDS.length, "1")).toLowerCase();
  if (answer === "q" || answer === "quit") { closePrompts(); return; }
  const chosen = COMMANDS[Number(answer) - 1] || COMMANDS.find((c) => c.key === answer);
  if (!chosen) {
    console.error(`\n✗ "${answer}" isn't one of 1-${COMMANDS.length}. Run 'ai-maestro <command>' directly.`);
    process.exit(2);
  }
  console.log(`\n→ Running '${chosen.key}'…`);
  // Left open on purpose: the chosen command's own questions reuse this interface, and each
  // command closes it once its questionnaire is done.
  await dispatch(chosen.key, []);
  closePrompts();
}

switch (cmd) {
  case "-h": case "--help": case "help": help(); break;
  case "-v": case "--version": case "version": console.log(readKitVersion(KIT_ROOT)); break;
  case undefined: await menu(); break;
  default: await dispatch(cmd, rest);
}
