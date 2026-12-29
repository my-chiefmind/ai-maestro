#!/usr/bin/env node
/**
 * maestro tracker check|connect|write-check — the MCP side of the optional external tracker.
 *
 * Reads the `tracker` block of config.json (see scripts/tracker-core.mjs). `check` reports each
 * configured service per runtime; `connect` adds a missing hosted server and never replaces an
 * existing one; `connect --login` hands sign-in to the runtime's own OAuth flow. Destination and
 * write access always stay "unverified" here: only the tracker skill, inside a session with the
 * real tools, can establish them.
 *
 * `write-check --service <s> --destination <d> [--item <text>] [--change <text>]` is the gate
 * before an external write: it passes only for a configured service and its saved destination,
 * and prints the confirmation the agent must put to the user. It performs no write and is not
 * itself the user's confirmation.
 *
 * Exit 0: nothing needs attention (write-check: the write may be put to the user). 1: a
 * connection needs attention (write-check: refused). 2: bad arguments or config.
 * MCP CLI output is never printed, since it can carry tokens.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { checkTrackerWrite, connectTracker, inspectService, loginTracker, noneTracker, trackerServices, validateTrackerSettings } from './tracker-core.mjs';

const args = process.argv.slice(2);
const op = args.shift();
const options = {};
try {
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (['--json', '--login'].includes(key)) options[key] = true;
    else if (['--config', '--runtime', '--service', '--destination', '--item', '--change'].includes(key) && args[i + 1] && !args[i + 1].startsWith('--')) options[key] = args[++i];
    else throw new Error('Unknown argument or missing value. Use tracker help.');
  }
  if (!op || ['help', '--help'].includes(op)) {
    console.log('maestro tracker check|connect [--config <path>] [--runtime claude|codex] [--json]\nmaestro tracker write-check --service jira|confluence|monday|other --destination <key or name> [--item <text>] [--change <text>] [--runtime claude|codex] [--json]\n  Run before every external write: passes only for the configured destination and prints what to confirm with the user.\nconnect --login starts the selected runtimes’ OAuth flows; Claude also supports /mcp.\nRun the tracker skill in each runtime to verify destination access and write permissions.');
  } else if (op === 'write-check') {
    if (options['--login']) throw new Error('--login requires connect.');
    if (options['--runtime'] && !['claude', 'codex'].includes(options['--runtime'])) throw new Error('Runtime must be claude or codex.');
    if (!options['--service'] || !options['--destination']) throw new Error('write-check needs --service and --destination.');
    const path = resolve(options['--config'] || (existsSync('maestro/config.json') ? 'maestro/config.json' : 'config.json'));
    const config = JSON.parse(readFileSync(path, 'utf8'));
    const verdict = checkTrackerWrite(config.tracker || noneTracker(), {
      service: options['--service'], destination: options['--destination'], runtime: options['--runtime'],
      item: options['--item'], change: options['--change'],
    });
    if (options['--json']) console.log(JSON.stringify(verdict, null, 2));
    else if (verdict.allowed) console.log(`OK: ${verdict.reason}\nConfirm with the user before writing, and wait for their yes:\n  ${verdict.confirm}\nNo user to ask (unattended run, workflow stage, subagent): do not write.`);
    else console.log(`REFUSED: ${verdict.reason}\nDo not write.`);
    if (!verdict.allowed) process.exitCode = 1;
  } else {
    if (!['check', 'connect'].includes(op)) throw new Error('Expected tracker check, connect or write-check.');
    if (options['--runtime'] && !['claude', 'codex'].includes(options['--runtime'])) throw new Error('Runtime must be claude or codex.');
    if (options['--login'] && (op !== 'connect' || options['--json'])) throw new Error('--login requires connect without --json.');
    if (options['--login'] && !process.stdin.isTTY) throw new Error('--login requires an interactive terminal.');
    const path = resolve(options['--config'] || (existsSync('maestro/config.json') ? 'maestro/config.json' : 'config.json'));
    const config = JSON.parse(readFileSync(path, 'utf8'));
    const settings = validateTrackerSettings(config.tracker || noneTracker());
    const services = trackerServices(settings);
    const cwd = resolve(dirname(path), config.outDir || '.');
    const runtimes = !services.length ? [] : options['--runtime'] ? [options['--runtime']] : settings.runtimes;
    const results = [];
    for (const runtime of runtimes) {
      if (!settings.runtimes.includes(runtime) || config.targets?.[runtime] === false) throw new Error('Runtime is not enabled for this tracker.');
      for (const service of services) {
        const state = op === 'connect' ? connectTracker(runtime, service, cwd) : inspectService(runtime, service, cwd);
        const row = { runtime, provider: service.provider, server: service.server, ...state, destinationAccess: 'unverified', writeAccess: 'unverified' };
        if (!service.server) row.action = 'manual-configuration-required';
        if (options['--login'] && state.configured === true && state.connection !== 'disabled') {
          row.login = loginTracker(runtime, state.server || service.server, cwd);
          if (row.login === 'completed') Object.assign(row, inspectService(runtime, service, cwd));
        }
        results.push(row);
      }
    }
    if (options['--json']) console.log(JSON.stringify({ results }, null, 2));
    else {
      if (!results.length) console.log('No external tracker selected.');
      for (const row of results) {
        const hint = row.provider === 'other' && !row.server ? ' Set the existing MCP server name with: maestro setup --force --tracker other --tracker-server <name>.' : '';
        console.log(`${row.runtime}/${row.provider}: ${row.connection}${row.action ? ` (${row.action})` : ''}; destination and write access unverified.${hint}`);
      }
      if (results.length) console.log('Sign in: maestro tracker connect --login (older Claude versions: /mcp).\nThen run the tracker skill in each runtime for an authenticated destination read. Retry with maestro tracker check.');
    }
    if (results.some((r) => r.configured !== true || ['failed', 'disabled', 'needs-authentication', 'pending-approval', 'check-failed', 'ambiguous'].includes(r.connection) || r.login === 'failed')) process.exitCode = 1;
  }
} catch {
  console.error('Tracker command failed: check arguments, project config, and runtime availability. Run maestro tracker help. No credentials are printed.');
  process.exitCode = 2;
}
