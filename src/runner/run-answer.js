/**
 * The answer of a run that ended several turns: every turn's text in order, a separator line between them.
 * Agent Portal reads the same separator (its src/node/run-answer-turns.js), so keep the line unchanged.
 *
 * @module agent-pool/runner/run-answer
 */

export const ANSWER_TURN_SEPARATOR = '--- next turn of the same run ---';

/**
 * @param {string[]} answers
 * @returns {string} a single answer unchanged
 */
export function joinAnswerTurns(answers) {
  return answers.join(`\n\n${ANSWER_TURN_SEPARATOR}\n\n`);
}

/**
 * The last turn of an answer that matches the pattern, else the whole answer.
 *
 * @param {string} answer
 * @param {RegExp} pattern without the g flag
 * @returns {string}
 */
export function lastTurnMatching(answer, pattern) {
  return answer.split(`\n${ANSWER_TURN_SEPARATOR}\n`).findLast(turn => pattern.test(turn)) ?? answer;
}
