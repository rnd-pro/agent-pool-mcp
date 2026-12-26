// The one list of critical errors: a condition in which continuing the process can cause harm or unauthorized cost.
// Ordinary failures, usage limits, missing capacity and failed audits are not listed here.

/** @type {Readonly<Record<string, string>>} */
export const CRITICAL_ERRORS = Object.freeze({
  auth_mode: 'The provider reported an API key login where the policy requires the subscription. Continuing would bill the key.',
  paid_credits: 'The provider reported extra usage that is not confirmed as included. Continuing could cause an unconfirmed charge.',
  model_unauthorized: 'The run used a model its route does not authorize. Continuing would spend on a model no one approved.',
});

/**
 * @param {string|null|undefined} id
 * @returns {boolean}
 */
export function isCriticalError(id) {
  return typeof id === 'string' && Object.hasOwn(CRITICAL_ERRORS, id);
}
