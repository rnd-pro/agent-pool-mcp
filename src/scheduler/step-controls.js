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

/**
 * The run guard and live model check of a Claude Code schedule or pipeline step, as on every other launch
 * path: the stage's guard (sub-agent model, tool guard, Google access) and a watch that stops the process
 * on an unauthorized model or a login violation. Other providers get nothing.
 *
 * @param {string|null} provider
 * @param {string} stage
 * @param {object|null} routing the resolved route
 * @param {string|null} [effort] the reasoning effort the step asks for
 */
export function claudeStepControls(provider, stage, routing, effort = null) {
  if (provider !== 'claude' || !routing) return null;
  let guard = claudeRunGuard({ stage, provider });
  let slotDir = mkdtempSync(join(tmpdir(), 'agent-pool-step-'));
  let controls = claudeRunControls(guard, {
    slotDir,
    effort,
  });
  let stop = null;
  let child = null;
  let watch = createModelWatch({
    route: routing,
    subagentModel: guard.subagents?.model ?? null,
    onStop: (violation) => {
      stop = violation;
      console.error(`[scheduler] ${violation.message}`);
      if (child?.pid) killGroup(child.pid);
    },
  });
  return {
    args: controls.args,
    env: controls.env,
    attach(process) {
      child = process;
    },
    feed: chunk => watch.feed(chunk),
    /**
     * The route check once the process ended: requested against actual model and the action taken.
     * @param {object[]} events
     */
    finish(events) {
      rmSync(slotDir, { recursive: true, force: true });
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
