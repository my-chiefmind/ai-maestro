import { deliveryInputs } from './delivery-contract.mjs';
import { deliverySettings, readRecord, assertReservation, git } from './delivery-store.mjs';
import { acquireOwnership } from './delivery-coordination.mjs';
import { applyGuardedBoardTransition, criteriaFor } from './delivery-policy.mjs';
/**
 * Supported public API for reading and applying targeted Maestro board changes.
 * Callers provide a board directory or data.json path; no whole-board replacement is exposed.
 */
import { withBoardLock, mutateBoard, boardVersion, effectiveVersion, snapshotVersion } from "./board-io.mjs";
import { join, resolve } from "node:path";
import { statSync, realpathSync, accessSync, constants } from "node:fs";
import { fileURLToPath } from "node:url";
import { localStatusSettings } from "./local-status.mjs";
import { loadBoardContext, resolveBoardPaths, validateBoardContext } from "./board-context.mjs";
import {
  validateBoard, ticketEligibilityVerdict, ELIGIBILITY_REASON_CODES, isSafeEligibilityReference,
} from "./board-core.mjs";
import { BoardConflictError, BoardInputError, BoardLockError, BoardNotFoundError } from "./board-errors.mjs";
import {
  createTicketOperation, editTicketOperation, editTicketsOperation, setTicketStatusOperation, setTicketEpicOperation,
  createEpicOperation, editEpicOperation, archiveTicketOperation, dropTicketOperation,
  unarchiveTicketOperation, archiveEpicOperation,
} from "./board-operations.mjs";

export { validateBoard };
export { ELIGIBILITY_REASON_CODES };
export {
  BoardInputError, BoardNotFoundError, BoardDuplicateError, BoardValidationError,
  BoardConflictError, BoardLockError,
} from "./board-errors.mjs";

export function getBoardVersion(options = {}) {
  const paths = resolveBoardPaths(options);
  return withBoardLock(paths.boardDir, () => effectiveVersion(paths.dataPath, paths), {
    op: "read-version", ...(options.lockOptions ?? {}),
  });
}

/** One canonical count projection of a coherent effective board snapshot. */
export function summarizeBoard(data, archive) {
  const counts = new Map();
  for (const t of data.tickets ?? []) counts.set(t.status, (counts.get(t.status) ?? 0) + 1);
  const byStatus = Object.fromEntries(counts);
  const activeRecords = (data.tickets ?? []).length;
  const activeDone = byStatus.done ?? 0;
  return { activeRecords, open: activeRecords - activeDone, activeDone, archived: (archive.tickets ?? []).length, byStatus };
}

function readSnapshot(options, paths) {
  const context = loadBoardContext(options);
  const verdict = validateBoardContext(context);
  return {
    data: context.data, archive: context.archive, config: context.config, plan: context.plan,
    summary: verdict.errors.length ? null : summarizeBoard(context.data, context.archive),
    version: snapshotVersion(paths.dataPath, context.localStatus),
    archiveVersion: snapshotVersion(paths.archivePath, context.localStatus),
    errors: verdict.errors, warnings: verdict.warnings,
    ...(context.localStatus ? { localStatus: { ref: context.localStatus.ref, oid: context.localStatus.oid } } : {}),
  };
}

export function readBoard(options = {}) {
  const paths = resolveBoardPaths(options);
  return withBoardLock(paths.boardDir, () => readSnapshot(options, paths), {
    op: "read-board", ...(options.lockOptions ?? {}),
  });
}

// Summaries alone may be reused. Mutation/CAS and full reads still hash the actual
// board bytes. A cache hit must match filesystem generations and the shared git
// status commit, not merely the worktree's data.json timestamp.
const summaryCache = new Map();
const SUMMARY_CACHE_LIMIT = 64;
const DEFAULT_AGENTS = fileURLToPath(new URL("../agents", import.meta.url));

function statGeneration(path) {
  try {
    const st = statSync(path, { bigint: true });
    accessSync(path, constants.R_OK | (st.isDirectory() ? constants.X_OK : 0));
    return [realpathSync(path), st.dev, st.ino, st.mode, st.size, st.mtimeNs, st.ctimeNs].map(String);
  } catch (error) {
    if (error.code === "ENOENT") return [path, "absent"];
    throw error;
  }
}

function summaryGeneration(paths, agentsDir) {
  const files = [paths.dataPath, paths.archivePath, paths.configPath,
    join(paths.boardDir, "plan.json"), agentsDir].map(statGeneration);
  const settings = localStatusSettings({ dataPath: paths.dataPath, configPath: paths.configPath });
  let local = null;
  if (settings) {
    const head = git(settings.repo, ["rev-parse", "--verify", "--quiet", settings.ref + "^{commit}"], { allowFailure: true });
    // An absent/corrupt/unavailable ref is never a cache hit. Full reads retain
    // canonical behavior on repositories that have not yet created a store.
    if (head.status !== 0) return null;
    local = [settings.common, settings.ref, head.stdout.trim()];
  }
  return { key: JSON.stringify([files, local]), oid: local?.[2] ?? null };
}

function compact(snapshot) {
  return {
    summary: snapshot.summary, version: snapshot.version,
    archiveVersion: snapshot.archiveVersion, errors: snapshot.errors, warnings: snapshot.warnings,
  };
}

/** Read the canonical effective counts and versions without retaining archive records.
 * Unchanged reads reuse a bounded, immutable projection; changed inputs always get
 * a full canonical validation. No stale cache fallback on missing/unreadable inputs.
 */
export function readBoardSummary(options = {}) {
  const paths = resolveBoardPaths(options);
  // Preserve explicit/custom context semantics by taking the ordinary read path.
  if (Object.keys(options).some((key) => !["boardPath", "dataPath", "archivePath", "configPath", "agentsDir", "lockOptions"].includes(key))) {
    return compact(readBoard(options));
  }
  const agentsDir = options.agentsDir ? resolve(options.agentsDir) : DEFAULT_AGENTS;
  const id = JSON.stringify([paths.dataPath, paths.archivePath, paths.configPath, agentsDir]);
  return withBoardLock(paths.boardDir, () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = summaryGeneration(paths, agentsDir);
      const cached = summaryCache.get(id);
      if (before && cached?.generation === before.key) {
        const after = summaryGeneration(paths, agentsDir);
        if (before.key !== after?.key) continue;
        // Refresh LRU order; callers cannot mutate a later cached response.
        summaryCache.delete(id);
        summaryCache.set(id, cached);
        return structuredClone(cached.value);
      }
      summaryCache.delete(id);
      const snapshot = readSnapshot(options, paths);
      const value = compact(snapshot);
      if (!before) return value; // no shared ref yet; avoid caching
      const after = summaryGeneration(paths, agentsDir);
      if (before.key !== after?.key || before.oid !== (snapshot.localStatus?.oid ?? null)) continue;
      if (!value.errors.length && value.summary) {
        summaryCache.set(id, { generation: before.key, value: structuredClone(value) });
        if (summaryCache.size > SUMMARY_CACHE_LIMIT) summaryCache.delete(summaryCache.keys().next().value);
      }
      return value;
    }
    throw new BoardInputError("Board changed repeatedly while reading the summary; retry.");
  }, { op: "read-board-summary", ...(options.lockOptions ?? {}) });
}

function eligibilitySnapshot(options = {}) {
  const paths = resolveBoardPaths(options);
  try {
    return withBoardLock(paths.boardDir, () => {
      const context = loadBoardContext(options);
      const verdicts = (context.data.tickets ?? []).map((ticket) => ticketEligibilityVerdict(ticket, {
        data: context.data,
        archivedTickets: context.archive.tickets ?? [],
        archivedEpics: context.archive.epics ?? [],
        plan: context.plan,
      }));
      return {
        verdicts,
        version: snapshotVersion(paths.dataPath, context.localStatus),
        archiveVersion: snapshotVersion(paths.archivePath, context.localStatus),
        planVersion: boardVersion(join(paths.boardDir, "plan.json")),
      };
    }, { op: "read-eligibility", ...(options.lockOptions ?? {}) });
  } catch (error) {
    if (!(error instanceof BoardLockError)) throw error;
    const holder = error.holder && typeof error.holder === "object"
      ? { pid: error.holder.pid, at: error.holder.at }
      : null;
    throw new BoardLockError(`Timed out after ${error.timeoutMs}ms waiting for the board lock.`, {
      holder, timeoutMs: error.timeoutMs,
    });
  }
}

function validateEligibilityOptions(options, single) {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new BoardInputError("Eligibility options must be an object.");
  }
  const allowed = new Set([
    "boardPath", "dataPath", "archivePath", "configPath", "agentsDir", "lockOptions", "executionRepo",
    ...(single ? ["id"] : []),
  ]);
  const unknown = Object.keys(options).filter((key) => !allowed.has(key));
  if (unknown.length) throw new BoardInputError(`Unknown eligibility option(s): ${unknown.join(", ")}.`);
}

/** Locked eligibility verdicts for every active ticket, preserving active-board order. */
export function listTicketEligibility(options = {}) {
  validateEligibilityOptions(options, false);
  return eligibilitySnapshot(options);
}

/** Locked eligibility verdict for one active ticket. */
export function getTicketEligibility(options = {}) {
  validateEligibilityOptions(options, true);
  if (!isSafeEligibilityReference(options.id)) {
    throw new BoardNotFoundError("Ticket id is required.");
  }
  const snapshot = eligibilitySnapshot(options);
  const verdict = snapshot.verdicts.find((row) => row.ticketId === options.id);
  if (!verdict) throw new BoardNotFoundError(`Ticket ${options.id} was not found.`, { id: options.id });
  const { verdicts: _ignored, ...versions } = snapshot;
  return { verdict, ...versions };
}

function validateClaimOptions(options) {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new BoardInputError("Claim options must be an object.");
  }
  const allowed = new Set([
    "boardPath", "dataPath", "archivePath", "configPath", "agentsDir", "lockOptions", "executionRepo",
    "id", "coordination", "forgeAdapter", "owner", "requestId", "branch", "expectVersion", "expectArchiveVersion", "expectPlanVersion", "dryRun",
  ]);
  const unknown = Object.keys(options).filter((key) => !allowed.has(key));
  if (unknown.length) throw new BoardInputError(`Unknown claim option(s): ${unknown.join(", ")}.`);
  if (!isSafeEligibilityReference(options.id)) throw new BoardNotFoundError("Ticket id is required.");
  const expected = [options.expectVersion, options.expectArchiveVersion, options.expectPlanVersion];
  if (expected.some((value) => value != null) && !expected.every((value) => typeof value === "string" && value)) {
    throw new BoardInputError("Claim snapshot requires board, archive, and plan versions together.");
  }
  if (options.coordination != null) {
    if (typeof options.coordination !== "object" || Array.isArray(options.coordination)) {
      throw new BoardInputError("Claim coordination must be an object.");
    }
    const allowedCoordination = new Set(["execution_mode", "agent_plan", "currentAgent", "nextAgent"]);
    const unknownCoordination = Object.keys(options.coordination).filter((key) => !allowedCoordination.has(key));
    if (unknownCoordination.length) {
      throw new BoardInputError(`Unknown claim coordination field(s): ${unknownCoordination.join(", ")}.`);
    }
  }
}

/**
 * Atomically claim one eligible ticket. The current board, archive and plan are loaded and
 * judged while the shared board lock is held. Optional snapshot versions are a three-file CAS:
 * a change to any eligibility input fails closed instead of claiming from a mixed generation.
 */
export function claimTicket(options = {}) {
  validateClaimOptions(options);
  const paths = resolveBoardPaths(options);
  const planPath = join(paths.boardDir, "plan.json");
  return mutateBoard({
    dataPath: paths.dataPath,
    archivePath: paths.archivePath,
    configPath: paths.configPath,
    dryRun: options.dryRun === true,
    op: "claim-ticket",
    lockOptions: options.lockOptions,
    mutate: ({ data, archive }) => {
      const context = { ...loadBoardContext(options), data, archive };
      const ticket = (data.tickets ?? []).find((row) => row?.id === options.id);
      if (!ticket) throw new BoardNotFoundError("Ticket was not found on the active board.", { kind: "ticket" });
      const verdict = ticketEligibilityVerdict(ticket, {
        data, archivedTickets: archive.tickets ?? [], archivedEpics: archive.epics ?? [], plan: context.plan,
      });
      const versions = {
        version: effectiveVersion(paths.dataPath, paths),
        archiveVersion: effectiveVersion(paths.archivePath, paths),
        planVersion: boardVersion(planPath),
      };
      const expected = {
        version: options.expectVersion,
        archiveVersion: options.expectArchiveVersion,
        planVersion: options.expectPlanVersion,
      };
      const conflicts = Object.keys(versions)
        .filter((key) => expected[key] != null && expected[key] !== versions[key])
        .map((key) => ({ source: key === "version" ? "board" : key === "archiveVersion" ? "archive" : "plan" }));
      if (!verdict.eligible || conflicts.length) {
        return { write: false, result: { claimed: false, verdict, conflicts } };
      }
      const settings = deliverySettings(context, { write: true });
      if (settings) criteriaFor(ticket);
      if (settings) acquireOwnership(context, options);
      const before = structuredClone({ data, archive });
      const changed = setTicketStatusOperation(context, {
        id: options.id, status: "in-progress", coordination: options.coordination ?? {},
      });
      applyGuardedBoardTransition(context, before, { data: changed.data, archive });
      return {
        data: changed.data,
        result: { claimed: true, verdict, conflicts: [], transition: changed.result },
      };
    },
    validate: ({ data, archive }) => {
      const context = { ...loadBoardContext(options), data, archive };
      return validateBoardContext(context);
    },
  });
}

function runOperation(options, operation, operationName) {
  const paths = resolveBoardPaths(options);
  return mutateBoard({
    dataPath: paths.dataPath,
    archivePath: paths.archivePath,
    configPath: paths.configPath,
    expectVersion: options.expectVersion,
    dryRun: options.dryRun === true,
    op: operationName,
    lockOptions: options.lockOptions,
    mutate: ({ data, archive }) => {
      // archive.json CAS, checked under the same lock mutateBoard holds for data.json.
      if (options.expectArchiveVersion != null) {
        const actual = effectiveVersion(paths.archivePath, paths);
        if (actual !== options.expectArchiveVersion) {
          throw new BoardConflictError(
            `The archive at ${paths.archivePath} changed on disk since you read it ` +
            `(expected ${options.expectArchiveVersion}, found ${actual}). Re-read it and retry.`,
            { expected: options.expectArchiveVersion, actual, path: paths.archivePath },
          );
        }
      }
      const context = { ...loadBoardContext(options), data, archive };
      const settings = deliverySettings(context, { write: true });
      let trusted = {};
      if (settings) {
        if (settings.mode === 'git' && operationName === 'create-ticket') {
          assertReservation(settings, options.id, options.reservation);
          trusted.reservationVerified = true;
        }
        if (settings.mode === 'git' && operationName === 'set-ticket-status' && options.status === 'in-progress') throw new BoardInputError('Shared implementation must use claimTicket.');
        if (operationName === 'archive-ticket' && (options.status ?? 'done') === 'done') {
          const saved = readRecord(settings, 'ownership', options.id);
          if (!saved || saved.record.ownerSessionId !== options.deliveryOwnership?.owner || saved.record.generation !== options.deliveryOwnership?.generation) throw new BoardInputError('Guarded archive requires current ownership credentials.');
          const ticket = data.tickets.find(t => t.id === options.id);
          if (!['in-progress', 'review'].includes(ticket.status)) throw new BoardInputError('Ticket status blocks guarded completion.');
          const eligibility = ticketEligibilityVerdict({ ...ticket, status: 'todo' }, { data, archivedTickets: archive.tickets ?? [], archivedEpics: archive.epics ?? [], plan: context.plan });
          if (!eligibility.eligible) throw new BoardInputError(eligibility.reasons.map(reason => reason.message).join('; '));
          trusted = { deliveryRecord: saved.record, currentScopeDigest: deliveryInputs(context, settings, ticket).scope };
        }
      }
      const before = structuredClone({ data, archive });
      const changed = operation(context, options);
      applyGuardedBoardTransition(context, before, { data: changed.data ?? data, archive: changed.archive ?? archive }, { approval: options.approval, ...trusted });
      return changed;
    },
    validate: ({ data, archive }) => {
      const context = { ...loadBoardContext(options), data, archive };
      return validateBoardContext(context);
    },
  });
}

export const createTicket = (options = {}) => runOperation(options, createTicketOperation, "create-ticket");
export const editTicket = (options = {}) => runOperation(options, editTicketOperation, "edit-ticket");
export const editTickets = (options = {}) => runOperation(options, editTicketsOperation, "edit-tickets");
export const setTicketStatus = (options = {}) => runOperation(options, setTicketStatusOperation, "set-ticket-status");
export const setTicketEpic = (options = {}) => runOperation(options, setTicketEpicOperation, "set-ticket-epic");
export const createEpic = (options = {}) => runOperation(options, createEpicOperation, "create-epic");
export const editEpic = (options = {}) => runOperation(options, editEpicOperation, "edit-epic");
export const archiveTicket = (options = {}) => runOperation(options, archiveTicketOperation, "archive-ticket");
export const dropTicket = (options = {}) => runOperation(options, dropTicketOperation, "drop-ticket");
export const unarchiveTicket = (options = {}) => runOperation(options, unarchiveTicketOperation, "unarchive-ticket");
export const archiveEpic = (options = {}) => runOperation(options, archiveEpicOperation, "archive-epic");

/**
 * Machine-local shared status (opt-in, `config.localStatus`). Every read above already returns
 * the overlaid board; these read one ticket, overlay contents read elsewhere, and run the daily
 * sync, backups and the change log. See docs/LOCAL-STATUS.md.
 */
export {
  readTicket, overlayLocalStatus, readLocalStatus, localStatusLog,
  syncLocalStatus, exportLocalStatus, importLocalStatus,
} from "./local-status-api.mjs";
export { DEFAULT_STATUS_FIELDS } from "./local-status.mjs";
