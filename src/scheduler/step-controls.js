/**
 * Controls of a Claude Code schedule or pipeline step started by the scheduler daemon.
 *
 * @module agent-pool/scheduler/step-controls
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { killGroup } from '../runner/process-manager.js';
import { claudeRunObservation } from '../runner/provider-availability.js';
import { checkAttemptRoute } from '../runner/launch-preflight.js';
import { claudeRunControls, claudeRunGuard } from '../runner/claude-run-guard.js';
import { createModelWatch } from '../runner/model-watch.js';
import { killRemoteProcess, parseRemotePid } from '../runner/ssh.js';

/**
 * The run guard and live model check of a Claude Code schedule or pipeline step, as on every other launch
 * path: the stage's guard (sub-agent model, tool guard, Google access) and a watch that stops the process
 * on an unauthorized model or a login violation. Other providers get nothing. A step on a remote runner has the
 * watch only: the guard's hook and settings are files of this machine.
 *
 * @param {string|null} provider
 * @param {string} stage
 * @param {object|null} routing the resolved route
 * @param {string|null} [effort] the reasoning effort the step asks for
 * @param {string|null} [host] the ssh host of a remote step
 */
export function claudeStepControls(provider, stage, routing, effort = null, host = null) {
  if (provider !== 'claude' || !routing) return null;
  let guard = claudeRunGuard({ stage, provider });
  let slotDir = host ? null : mkdtempSync(join(tmpdir(), 'agent-pool-step-'));
  let controls = host ? {
    args: [],
    env: {},
  } : claudeRunControls(guard, {
    slotDir,
    effort,
  });
  let head = '';
  let remotePid = null;
  let stop = null;
  let child = null;
  let watch = createModelWatch({
    route: routing,
    subagentModel: guard.subagents?.model ?? null,
    host,
    onStop: (violation) => {
      stop = violation;
      console.error(`[scheduler] ${violation.message}`);
      // Ending the ssh client leaves the remote process running.
      if (remotePid) killRemoteProcess(host, remotePid);
      if (child?.pid) killGroup(child.pid);
    },
  });
  return {
    args: controls.args,
    env: controls.env,
    attach(process) {
      child = process;
    },
    feed(chunk) {
      if (host && !remotePid) {
        head += chunk.toString();
        remotePid = head.split('\n').map(line => parseRemotePid(line.trim())).find(Boolean) ?? null;
      }
      watch.feed(chunk);
    },
    /**
     * The route check once the process ended: requested against actual model and the action taken.
     * @param {object[]} events
     */
    finish(events) {
      if (slotDir) rmSync(slotDir, { recursive: true, force: true });
      let result = {
        stats: { observed: claudeRunObservation(events) },
        errors: [],
        ...(stop ? { routeViolation: stop } : {}),
      };
      let check = checkAttemptRoute(result, routing, guard);
      return {
        routeCheck: result.routeCheck,
        failed: check.fail || Boolean(stop),
        error: check.fail || stop ? (result.errors[0] ?? check.message) : null,
      };
    },
  };
}
