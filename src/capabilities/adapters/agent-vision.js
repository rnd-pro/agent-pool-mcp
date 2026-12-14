/**
 * Agent-native vision: the calling agent's own model looks at the image in its turn (no extra process,
 * no extra provider). The invocation resolves and records the route like any other, checks the image
 * reference, and hands the local file back to the caller, which holds the question; the analysis is part of the
 * caller's run result. A routed vision resource (another adapter) can replace it without a workflow change.
 *
 * @module agent-pool/capabilities/adapters/agent-vision
 */

/** @type {import('./index.js').CapabilityAdapter} */
export const agentVisionAdapter = {
  mode: 'inline',
  availability: () => ({
    available: true,
  }),
  async run(ctx) {
    let file = ctx.artifactPath(ctx.input.image);
    return {
      files: [],
      result: {
        mode: 'agent-native',
        analyzedBy: 'caller',
        model: ctx.resource.model,
        image: ctx.input.image,
        file,
      },
    };
  },
};
