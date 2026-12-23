/**
 * Maps one `agy --output-format stream-json` line to the runner's event vocabulary: `init` (session id
 * and observed model), `message` (a finished assistant step), `tool_use` and `tool_result` (both DONE
 * and ERROR tool outcomes), `result` and `error`. Unrecognized lines pass through unchanged. Assistant
 * text arrives as deltas, so it is buffered per step until the step ends.
 *
 * @returns {(raw: object) => object[]}
 */
export function createAntigravityStreamNormalizer() {
  let textByStep = new Map();

  return (raw) => {
    if (raw.event === 'init') {
      return [{
        type: 'init',
        session_id: raw.conversation_id,
        model: typeof raw.init?.model === 'string' && raw.init.model ? raw.init.model : null,
      }];
    }
    if (raw.event === 'result') return normalizeResult(raw.result);
    if (raw.event === 'step_update') return normalizeStep(raw.step_update, textByStep);
    return [raw];
  };
}

function normalizeResult(result) {
  let events = [];
  if (result.status === 'ERROR' || result.error) {
    events.push({ type: 'error', message: result.error || JSON.stringify(result), final: true });
  }
  events.push({
    type: 'result',
    session_id: result.conversation_id,
    response: result.response,
    usage: result.usage ?? null,
    stats: result.usage ?? null,
    durationMs: Number.isFinite(result.duration_seconds) ? Math.round(result.duration_seconds * 1000) : null,
    turns: Number.isFinite(result.num_turns) ? result.num_turns : null,
  });
  return events;
}

function normalizeStep(step, textByStep) {
  if (step.step_type === 'agent_response') return normalizeAssistantStep(step, textByStep);
  if (step.step_type === 'tool') return normalizeToolStep(step);
  return [];
}

function normalizeAssistantStep(step, textByStep) {
  let text = (textByStep.get(step.step_index) ?? '') + (step.text_delta ?? '');
  if (step.state !== 'DONE') {
    textByStep.set(step.step_index, text);
    return [];
  }
  textByStep.delete(step.step_index);
  let content = text.trim();
  return content ? [{ type: 'message', role: 'assistant', content }] : [];
}

function normalizeToolStep(step) {
  if (step.state !== 'DONE' && step.state !== 'ERROR') return [];
  let isError = step.state === 'ERROR';
  let id = Number.isInteger(step.step_index) ? `agy-step-${step.step_index}` : null;
  let name = step.tool_name ?? step.tool_info?.name ?? 'unknown';
  let output = isError
    ? (step.tool_info?.error?.message ?? step.tool_info?.output ?? 'Tool execution failed')
    : (step.tool_info?.output ?? '');
  return [
    {
      type: 'tool_use',
      ...(id ? { id } : {}),
      name,
      arguments: step.tool_info?.parameters ?? {},
      parameters: step.tool_info?.parameters ?? {},
    },
    {
      type: 'tool_result',
      ...(id ? { tool_use_id: id } : {}),
      name,
      output,
      status: isError ? 'error' : 'success',
      is_error: isError,
    },
  ];
}
