/**
 * Priority labels of tasks, cards and operations as numbers (higher runs first). Shared by the agent
 * admission queue and operation leases; free of side effects, so a light CLI can import it.
 *
 * @module agent-pool/runner/priority
 */
const PRIORITY_ORDINALS = {
  low: 0,
  normal: 1,
  medium: 1,
  high: 2,
  urgent: 3,
  critical: 3,
};

/**
 * @param {unknown} value a label (low, normal, high, critical) or a number
 * @returns {number}
 */
export function priorityOrdinal(value) {
  if (Number.isFinite(Number(value)) && String(value).trim() !== '') return Number(value);
  return PRIORITY_ORDINALS[String(value ?? 'normal').trim().toLowerCase()] ?? 1;
}
