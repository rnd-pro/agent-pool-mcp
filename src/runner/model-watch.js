/**
 * The live check of a Claude Code run's stream-json events, shared by every launch path (delegate_task,
 * consult_peer, the direct runner, schedules and pipeline steps):
 * - the login and quota reports are recorded for the next admission, and a run that reports an API key login or
 *   extra usage is stopped at its report (provider-availability.js);
 * - every model the run reports is judged against its route as it appears: an unauthorized model stops
 *   the run at once, before any further step, while an allowed deviation is recorded and judged when the
 *   run ends (observedRouteCheck: requested against actual model).
 *
 * @module agent-pool/runner/model-watch
 */

import { isReportedModel } from './claude-stream-events.js';
import { readModelRouting } from './model-routing.js';
import {
  claudeRunObservation,
  loginViolation,
  observedModelVerdict,
  recordProviderObservation,
} from './provider-availability.js';

/**
 * @typedef {object} RunStop
 * @property {'auth_mode'|'paid_credits'|'model_unauthorized'} reason
 * @property {string} message
 * @property {string} [model]
 */

/**
 * @param {object} options
 * @param {{model?: string|null, tier?: string|null, provider?: string|null}|null} options.route
 * @param {string|null} [options.subagentModel] the policy's native sub-agent and helper model
 * @param {string} [options.provider]
 * @param {(stop: RunStop) => void} options.onStop called once, with the first violation
 * @param {import('./model-routing.js').ModelRoutingPolicy} [options.policy]
 * @param {boolean} [options.record] keep login and quota reports for admission
 * @param {string|null} [options.host] the ssh host the run is on: its login is not the local one
 */
export function createModelWatch({ route, subagentModel = null, provider = 'claude', onStop, policy = readModelRouting(), record = true, host = null }) {
  /** @type {RunStop|null} */
  let stop = null;
  let buffer = '';

  function halt(violation) {
    if (stop) return;
    stop = violation;
    onStop(violation);
  }

  function judge(model, isMain) {
    if (!route?.model || !isReportedModel(model)) return;
    let verdict = observedModelVerdict(model, {
      route,
      subagentModel: isMain ? null : subagentModel,
      policy,
    });
    if (verdict !== 'unauthorized') return;
    halt({
      reason: 'model_unauthorized',
      model,
      message: `❌ The run reported ${model} where its route requested ${route.model}${route.tier ? ` (${route.tier} tier)` : ''}; this model is not authorized, so the run was stopped before any further step.`,
    });
  }

  /**
   * @param {object} event one stream-json event
   */
  function observe(event) {
    if (!event || typeof event !== 'object') return;
    if (event.type === 'rate_limit_event' || (event.type === 'system' && event.subtype === 'init')) {
      let observation = claudeRunObservation([event]);
      if (record) recordProviderObservation(provider, observation, { host });
      let breach = loginViolation(provider, observation, policy);
      if (breach) halt(breach);
      if (event.type === 'system') judge(event.model, true);
    }
    if (event.type === 'assistant') judge(event.message?.model, !event.parent_tool_use_id);
  }

  return {
    observe,
    /**
     * Raw stdout of the CLI, split into lines and observed.
     * @param {string|Buffer} chunk
     */
    feed(chunk) {
      buffer += chunk.toString();
      let lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (let line of lines) {
        let text = line.trim();
        if (!text) continue;
        try {
          observe(JSON.parse(text));
        } catch { /* not an event line */ }
      }
    },
    get stop() {
      return stop;
    },
  };
}
