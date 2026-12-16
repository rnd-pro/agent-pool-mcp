/**
 * Maps one `agy --output-format stream-json` line to the runner's event vocabulary: `init` (session id),
 * `message` (a finished assistant step), `tool_use` and `tool_result`, `result` and `error`. Unrecognized
 * lines pass through unchanged. Assistant text arrives as deltas, so it is buffered per step until the step ends.
 *
 * @returns {(raw: object) => object[]}
 */
export function createAntigravityStreamNormalizer() {
  let textByStep = new Map();

  return (raw) => {
    if (raw.event === 'init') return [{ type: 'init', session_id: raw.conversation_id }];
    if (raw.event === 'result') return normalizeResult(raw.result);
    if (raw.event === 'step_update') return normalizeStep(raw.step_update, textByStep);
    return [raw];
  };
}

function normalizeResult(result) {
  let events = [];
  if (result.status === 'ERROR' || result.error) events.push({ type: 'error', message: result.error || JSON.stringify(result) });
  events.push({
    type: 'result',
    session_id: result.conversation_id,
    response: result.response,
    stats: result.usage ?? null,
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
  if (step.state !== 'DONE') return [];
  return [
    {
      type: 'tool_use',
      name: step.tool_name,
      arguments: step.tool_info?.parameters ?? {},
    },
    {
      type: 'tool_result',
      name: step.tool_name,
      output: step.tool_info?.output ?? '',
    },
  ];
}
