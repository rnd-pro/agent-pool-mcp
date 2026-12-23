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
import { RUN_SETTINGS, claudeRunControls, claudeRunGuard } from '../runner/claude-run-guard.js';
import { createModelWatch } from '../runner/model-watch.js';
import { createRemotePidReader, killRemoteProcess } from '../runner/ssh.js';

/**
 * The run guard and live model check of a Claude Code schedule or pipeline step, as on every other launch
 * path: the stage's guard (sub-agent model, tool guard, Google access) and a watch that stops the process
 * on an unauthorized model or a login violation. Other providers get nothing. A step on a remote runner has the
 * watch and the settings that name no file of this machine: the guard's hook and the instruction files left out are
 * paths here.
 *
 * @param {string|null} provider
 * @param {string} stage
 * @param {object|null} routing the resolved route
 * @param {string|null} [effort] the reasoning effort the step asks for
 * @param {string|null} [host] the ssh host of a remote step
 * @param {string} [cwd] the step's working directory
 */
export function claudeStepControls(provider, stage, routing, effort = null, host = null, cwd = process.cwd()) {
  if (provider !== 'claude' || !routing) return null;
  let guard = claudeRunGuard({ stage, provider });
  let slotDir = host ? null : mkdtempSync(join(tmpdir(), 'agent-pool-step-'));
  let controls = host ? {
    args: ['--settings', JSON.stringify(RUN_SETTINGS)],
    env: {},
  } : claudeRunControls(guard, {
    slotDir,
    effort,
    cwd,
  });
  let remote = host ? createRemotePidReader() : null;
  let remoteStop = null;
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
      if (remote?.pid) remoteStop = killRemoteProcess(host, remote.pid);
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
      remote?.feed(chunk);
      watch.feed(chunk);
    },
    /**
     * The route check once the process ended: requested against actual model and the action taken. `doubt`
     * says that the process of a stopped remote step may still run, which holds until `remoteStop` resolves to true.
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
      let error = check.fail || stop ? (result.errors[0] ?? check.message) : null;
      let doubt = host && stop
        ? `The remote process on ${host} may still run: ${remoteStop ? 'its stop is not confirmed' : 'it reported no PID, so only the ssh connection was closed'}.`
        : null;
      return {
        routeCheck: result.routeCheck,
        failed: check.fail || Boolean(stop),
        error,
        doubt,
        remoteStop,
      };
    },
  };
}
