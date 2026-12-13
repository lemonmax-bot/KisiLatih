/**
 * Timer Engine — KisiLatih (M1)
 *
 * Pure deadline-based timer calculation functions (GATE3_ADDENDUM.md §C).
 * - Time is injected as a parameter (`nowMs`); never calls `Date.now()` internally.
 * - No DOM manipulation, no storage access, no submit side effects.
 * - Remaining time is computed from `deadlineTimestamp - nowMs` and clamped at 0
 *   when `nowMs >= deadlineTimestamp`.
 * - Known limitation: if the local device clock is moved backwards (`nowMs < start`),
 *   `getRemainingMs` returns the exact arithmetic difference (`deadlineTimestamp - nowMs`),
 *   which will exceed the initial duration. This is an inherent limitation of a local
 *   client-side timer without a server clock and is documented rather than hidden.
 */

/**
 * Computes the remaining time in milliseconds until `deadlineTimestamp`.
 *
 * @param {number} deadlineTimestamp - Target deadline in epoch milliseconds
 * @param {number} nowMs - Injected current time in epoch milliseconds
 * @returns {number} Remaining milliseconds (0 if nowMs >= deadlineTimestamp)
 */
export function getRemainingMs(deadlineTimestamp, nowMs) {
  if (typeof deadlineTimestamp !== 'number' || !Number.isFinite(deadlineTimestamp)) {
    throw new Error('Timer Engine error: deadlineTimestamp must be a finite number.');
  }
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
    throw new Error('Timer Engine error: nowMs must be a finite number.');
  }

  const diff = deadlineTimestamp - nowMs;
  return diff > 0 ? diff : 0;
}

/**
 * Determines whether the deadline has been reached or passed at `nowMs`.
 *
 * @param {number} deadlineTimestamp - Target deadline in epoch milliseconds
 * @param {number} nowMs - Injected current time in epoch milliseconds
 * @returns {boolean} True if nowMs >= deadlineTimestamp
 */
export function isExpired(deadlineTimestamp, nowMs) {
  if (typeof deadlineTimestamp !== 'number' || !Number.isFinite(deadlineTimestamp)) {
    throw new Error('Timer Engine error: deadlineTimestamp must be a finite number.');
  }
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
    throw new Error('Timer Engine error: nowMs must be a finite number.');
  }

  return nowMs >= deadlineTimestamp;
}
