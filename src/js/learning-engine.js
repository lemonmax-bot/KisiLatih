/**
 * M3 Learning Mode & Error Bank Engine — KisiLatih
 *
 * Implements:
 * 1. Configurable Learning Mode drills (category, subcategory, difficulty, question count,
 *    optional deadline-based timer vs untimed, standard bank vs additional spatial practice
 *    vs active Error Bank vs bookmarks).
 * 2. Strict Content Release Policy: only `status === "released"` questions may enter
 *    normal Learning Mode drills (`draft`, `in_review`, `quarantined`, and `retired`
 *    are strictly excluded).
 * 3. Honest Question Availability: when fewer released questions match the filter than
 *    requested, returns the exact available count with `"${count} soal tersedia untuk filter ini"`
 *    and never pads with duplicate questions.
 * 4. Answer Confirmation Gate & Post-Confirmation Explanation Unlock:
 *    - Selecting an option records a draft choice (`selected_option_id`) without persisting
 *      an attempt or exposing the answer key / explanation.
 *    - Confirming an answer (`confirmAnswer`) persists the attempt to IndexedDB (`attempts` store),
 *      locks the confirmed choice for that drill step, and unlocks the full explanation payload
 *      (correct/incorrect status, answer key, TKP 1–5 weights & rationales, step-by-step solution,
 *      `fast_method`, `reference`, and programmatic visual step-by-step SVG from `figure_explanation_spec`).
 * 5. Error Bank & Mastery Separation (`GATE3_ADDENDUM.md §D`):
 *    - Separates Active Unresolved Errors from Historical Errors (historical records are preserved
 *      even after a question is resolved on retry).
 *    - Strictly separates First-Attempt (`is_first_attempt === true`) statistics from Retry
 *      (`attempt_no > 1`) statistics, and separates official kisi-kisi items from Additional Practice.
 */

import {
  createSession,
  saveAnswer,
  getSession,
  finalizeSession,
  getAllSessions,
  getAllAttempts,
  getBookmarks,
  toggleBookmark,
  persistQuestionBankToDb,
  loadPersistedQuestionsFromDb,
  exportLearningProgressJson,
  importLearningProgressJson,
  getSetting,
  setSetting
} from './session-store.js';
import { createQuestionBank } from './question-bank.js';
import { normalizeLegacySubcategory } from './question-validator.js';
import {
  renderFiguralSpecToSvgString,
  renderOptionVisualSvg,
  describeFiguralSpecKeyFree,
  describeOptionVisualKeyFree
} from './figural-renderer.js';
import { getRemainingMs, isExpired } from './timer-engine.js';
import { createExamModeController } from './exam-engine.js';

export const REAL_DB_NAME = 'kisilatih_db';
export const TECHNICAL_TEST_DB_NAME = 'kisilatih-test';

export const DEFAULT_SUBCATEGORY_MIN_SAMPLE_SIZE = 10;
export const DEFAULT_CATEGORY_MIN_SAMPLE_SIZE = 20;

export const DEFAULT_MIN_SAMPLE_SIZE = Object.freeze({
  per_subcategory: DEFAULT_SUBCATEGORY_MIN_SAMPLE_SIZE,
  per_category: DEFAULT_CATEGORY_MIN_SAMPLE_SIZE
});

export const APPROVED_MASTERY_BANDS = Object.freeze([
  Object.freeze({ code: 'sangat_lemah', min_pct: 0, max_pct: 39, label: 'Sangat lemah' }),
  Object.freeze({ code: 'belum_dikuasai', min_pct: 40, max_pct: 59, label: 'Belum dikuasai' }),
  Object.freeze({ code: 'cukup', min_pct: 60, max_pct: 74, label: 'Cukup' }),
  Object.freeze({ code: 'baik', min_pct: 75, max_pct: 89, label: 'Baik' }),
  Object.freeze({ code: 'sangat_baik', min_pct: 90, max_pct: 100, label: 'Sangat baik' })
]);

export const SUPPORTED_SELECTION_STRATEGIES = Object.freeze([
  'sequential',
  'random',
  'unseen_first',
  'unresolved_errors_first'
]);

/**
 * Returns true if a question record is a technical UI fixture (`SKD-FIXTURE-*`).
 *
 * @param {object} question
 * @returns {boolean}
 */
export function isTechnicalFixtureQuestion(question) {
  if (!question || typeof question !== 'object') return false;
  if (question.is_technical_fixture === true) return true;
  return typeof question.id === 'string' && question.id.startsWith('SKD-FIXTURE-');
}

/**
 * Formats remaining milliseconds into HH:MM:SS string.
 *
 * @param {number} remainingMs
 * @returns {string}
 */
export function formatHhMmSs(remainingMs) {
  const totalSeconds = Math.max(0, Math.ceil((remainingMs || 0) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return [hours, minutes, seconds].map((v) => String(v).padStart(2, '0')).join(':');
}

const DEFAULT_LEARNING_CONFIG_SNAPSHOT = Object.freeze({
  schema_version: 1,
  config_version: 'skd-2026-v1',
  verification_status:
    'provisional — Kepmen 674 text read via JDIH mirror, Surat BKN 7758 headline dates confirmed via BPK Pengumuman No. 01; direct official PDFs not yet opened',
  exam: {
    total_questions: 110,
    duration_minutes: 100
  },
  subtests: [
    { code: 'TWK', count: 30, duration_minutes: 27, passing_grade: 65, max_score: 150 },
    { code: 'TIU', count: 35, duration_minutes: 32, passing_grade: 80, max_score: 175 },
    { code: 'TKP', count: 45, duration_minutes: 41, passing_grade: 166, max_score: 225 }
  ],
  scoring: {
    twk_tiu: { correct: 5, wrong: 0, blank: 0 },
    tkp: { weights: [1, 2, 3, 4, 5], blank: 0 },
    max_total: 550,
    cumulative_311_is_not_a_general_gate: true
  },
  min_sample_size: {
    per_subcategory: DEFAULT_MIN_SAMPLE_SIZE.per_subcategory,
    per_category: DEFAULT_MIN_SAMPLE_SIZE.per_category
  }
});

/**
 * Escapes plain text for safe HTML rendering (XSS prevention per GATE3_TECH_SPEC.md §14).
 *
 * @param {any} value
 * @returns {string}
 */
export function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Determines mastery band classification per Gate 3 specification (FIX-M3-01):
 * - Default thresholds: minimum 10 unique first-attempt questions per subcategory,
 *   minimum 20 unique first-attempt questions per category (both configurable).
 * - Displays "Data belum cukup" when the applicable threshold is not reached.
 * - Preserves the 5 approved mastery bands:
 *   0–39: "Sangat lemah"
 *   40–59: "Belum dikuasai"
 *   60–74: "Cukup"
 *   75–89: "Baik"
 *   90–100: "Sangat baik"
 *
 * @param {number} sampleCount Number of unique first-attempt questions
 * @param {number} percentage 0..100
 * @param {number | {
 *   minSampleSize?: number,
 *   scope?: 'subcategory' | 'category',
 *   minSubcategorySampleSize?: number,
 *   minCategorySampleSize?: number
 * }} [options]
 * @returns {{
 *   code: 'insufficient' | 'sangat_lemah' | 'belum_dikuasai' | 'cukup' | 'baik' | 'sangat_baik',
 *   label: string,
 *   min_required: number,
 *   sample_count: number,
 *   min_pct?: number,
 *   max_pct?: number
 * }}
 */
export function classifyMasteryBand(sampleCount, percentage, options = {}) {
  let minSampleSize = DEFAULT_MIN_SAMPLE_SIZE.per_subcategory;

  if (typeof options === 'number' && Number.isFinite(options) && options > 0) {
    minSampleSize = Math.floor(options);
  } else if (options && typeof options === 'object') {
    if (
      typeof options.minSampleSize === 'number' &&
      Number.isFinite(options.minSampleSize) &&
      options.minSampleSize > 0
    ) {
      minSampleSize = Math.floor(options.minSampleSize);
    } else if (options.scope === 'category') {
      minSampleSize =
        typeof options.minCategorySampleSize === 'number' &&
        Number.isFinite(options.minCategorySampleSize) &&
        options.minCategorySampleSize > 0
          ? Math.floor(options.minCategorySampleSize)
          : DEFAULT_MIN_SAMPLE_SIZE.per_category;
    } else {
      minSampleSize =
        typeof options.minSubcategorySampleSize === 'number' &&
        Number.isFinite(options.minSubcategorySampleSize) &&
        options.minSubcategorySampleSize > 0
          ? Math.floor(options.minSubcategorySampleSize)
          : DEFAULT_MIN_SAMPLE_SIZE.per_subcategory;
    }
  }

  const normalizedSampleCount =
    typeof sampleCount === 'number' && Number.isFinite(sampleCount) && sampleCount > 0
      ? Math.floor(sampleCount)
      : 0;

  if (normalizedSampleCount < minSampleSize) {
    return {
      code: 'insufficient',
      label: 'Data belum cukup',
      min_required: minSampleSize,
      sample_count: normalizedSampleCount
    };
  }

  const clampedPct = Math.max(0, Math.min(100, Number(percentage) || 0));

  if (clampedPct >= 90) {
    return {
      code: 'sangat_baik',
      label: 'Sangat baik',
      min_pct: 90,
      max_pct: 100,
      min_required: minSampleSize,
      sample_count: normalizedSampleCount
    };
  }
  if (clampedPct >= 75) {
    return {
      code: 'baik',
      label: 'Baik',
      min_pct: 75,
      max_pct: 89,
      min_required: minSampleSize,
      sample_count: normalizedSampleCount
    };
  }
  if (clampedPct >= 60) {
    return {
      code: 'cukup',
      label: 'Cukup',
      min_pct: 60,
      max_pct: 74,
      min_required: minSampleSize,
      sample_count: normalizedSampleCount
    };
  }
  if (clampedPct >= 40) {
    return {
      code: 'belum_dikuasai',
      label: 'Belum dikuasai',
      min_pct: 40,
      max_pct: 59,
      min_required: minSampleSize,
      sample_count: normalizedSampleCount
    };
  }
  return {
    code: 'sangat_lemah',
    label: 'Sangat lemah',
    min_pct: 0,
    max_pct: 39,
    min_required: minSampleSize,
    sample_count: normalizedSampleCount
  };
}

/**
 * Evaluates whether a single attempt record represents an error / suboptimal choice.
 * - TWK / TIU: `is_correct !== true`
 * - TKP: `(tkp_weight_earned ?? 0) < 5`
 *
 * @param {object} attempt
 * @param {object} [question]
 * @returns {boolean}
 */
export function isAttemptErrorOrSuboptimal(attempt, question = null) {
  const category = question?.category || attempt.category || null;
  if (category === 'TKP' || typeof attempt.tkp_weight_earned === 'number') {
    return (attempt.tkp_weight_earned ?? 0) < 5;
  }
  return attempt.is_correct !== true;
}

/**
 * Computes Error Bank (Active Unresolved vs Historical) and strictly separated
 * First-Attempt vs Retry statistics from persisted attempts and a question lookup map.
 *
 * Enforces FIX-M3-01:
 * - Only unique first-attempt questions (`is_first_attempt === true`, `attempt_no === 1`,
 *   deduplicated by `question_id`) count toward mastery sample size.
 * - Retries NEVER count as new mastery samples.
 * - Configurable `minSubcategorySampleSize` (default 10) and `minCategorySampleSize` (default 20).
 *
 * @param {Array<object>} attempts
 * @param {Array<object> | Map<string, object>} questionsOrMap
 * @param {{
 *   minSubcategorySampleSize?: number,
 *   minCategorySampleSize?: number,
 *   min_sample_size?: { per_subcategory?: number, per_category?: number },
 *   excludeTechnicalFixtures?: boolean
 * }} [options]
 * @returns {{
 *   active_errors: Array<object>,
 *   historical_errors: Array<object>,
 *   first_attempt_stats: object,
 *   retry_stats: object,
 *   thresholds: { per_subcategory: number, per_category: number }
 * }}
 */
export function computeErrorBankAndStats(attempts, questionsOrMap = [], options = {}) {
  const minSubcategorySampleSize =
    typeof options.minSubcategorySampleSize === 'number' && options.minSubcategorySampleSize > 0
      ? Math.floor(options.minSubcategorySampleSize)
      : typeof options.min_sample_size?.per_subcategory === 'number' &&
          options.min_sample_size.per_subcategory > 0
        ? Math.floor(options.min_sample_size.per_subcategory)
        : DEFAULT_MIN_SAMPLE_SIZE.per_subcategory;

  const minCategorySampleSize =
    typeof options.minCategorySampleSize === 'number' && options.minCategorySampleSize > 0
      ? Math.floor(options.minCategorySampleSize)
      : typeof options.min_sample_size?.per_category === 'number' &&
          options.min_sample_size.per_category > 0
        ? Math.floor(options.min_sample_size.per_category)
        : DEFAULT_MIN_SAMPLE_SIZE.per_category;

  const excludeFixtures = Boolean(options.excludeTechnicalFixtures);

  const rawMap =
    questionsOrMap instanceof Map
      ? questionsOrMap
      : new Map((Array.isArray(questionsOrMap) ? questionsOrMap : []).map((q) => [q.id, q]));

  const questionMap = new Map();
  for (const [id, q] of rawMap.entries()) {
    if (excludeFixtures && isTechnicalFixtureQuestion(q)) continue;
    questionMap.set(id, q);
  }

  const filteredAttempts = (attempts || []).filter((att) => {
    if (!att || typeof att.question_id !== 'string') return false;
    if (excludeFixtures && att.question_id.startsWith('SKD-FIXTURE-')) return false;
    return true;
  });

  const sortedAttempts = [...filteredAttempts].sort((a, b) => {
    if ((a.answered_at || 0) !== (b.answered_at || 0)) {
      return (a.answered_at || 0) - (b.answered_at || 0);
    }
    return (a.attempt_no || 0) - (b.attempt_no || 0);
  });

  // Group attempts by question_id
  const attemptsByQuestion = new Map();
  for (const att of sortedAttempts) {
    if (!attemptsByQuestion.has(att.question_id)) {
      attemptsByQuestion.set(att.question_id, []);
    }
    attemptsByQuestion.get(att.question_id).push(att);
  }

  const activeErrors = [];
  const historicalErrors = [];

  for (const [questionId, qAttempts] of attemptsByQuestion.entries()) {
    const question = questionMap.get(questionId) || null;
    const errorAttempts = qAttempts.filter((a) => isAttemptErrorOrSuboptimal(a, question));

    if (errorAttempts.length === 0) {
      continue;
    }

    const firstAttempt = qAttempts.find((a) => a.is_first_attempt === true) || qAttempts[0];
    const latestAttempt = qAttempts[qAttempts.length - 1];
    const latestIsError = isAttemptErrorOrSuboptimal(latestAttempt, question);
    const isResolved = !latestIsError;

    const category =
      question?.category ||
      (typeof latestAttempt.tkp_weight_earned === 'number' ? 'TKP' : 'TWK');

    const latestTkpWeight =
      category === 'TKP' ? (latestAttempt.tkp_weight_earned ?? 0) : null;
    const weightGap =
      category === 'TKP' ? Math.max(0, 5 - (latestTkpWeight ?? 0)) : latestIsError ? 5 : 0;

    const record = {
      question_id: questionId,
      category,
      subcategory: normalizeLegacySubcategory(question?.subcategory || latestAttempt?.subcategory || 'tidak-diketahui'),
      difficulty: question?.difficulty ?? null,
      is_official_kisi: question ? question.is_official_kisi !== false : true,
      question_preview: question?.question || questionId,
      total_attempts: qAttempts.length,
      error_count: errorAttempts.length,
      first_attempt_option_id: firstAttempt.option_id,
      first_attempt_correct: !isAttemptErrorOrSuboptimal(firstAttempt, question),
      latest_option_id: latestAttempt.option_id,
      latest_tkp_weight: latestTkpWeight,
      weight_gap: weightGap,
      is_resolved: isResolved,
      last_answered_at: latestAttempt.answered_at || 0,
      resolved_at: isResolved ? latestAttempt.answered_at || 0 : null
    };

    historicalErrors.push(record);
    if (!isResolved) {
      activeErrors.push(record);
    }
  }

  // Sort active errors: highest weight_gap first, then highest error_count, then most recent
  activeErrors.sort((a, b) => {
    if (b.weight_gap !== a.weight_gap) return b.weight_gap - a.weight_gap;
    if (b.error_count !== a.error_count) return b.error_count - a.error_count;
    return b.last_answered_at - a.last_answered_at;
  });

  // Sort historical errors: unresolved first, then most recent
  historicalErrors.sort((a, b) => {
    if (a.is_resolved !== b.is_resolved) return a.is_resolved ? 1 : -1;
    return b.last_answered_at - a.last_answered_at;
  });

  // First-Attempt vs Retry statistics (strictly separated per GATE3_ADDENDUM.md §D & FIX-M3-01)
  const firstAttemptBuckets = {
    TWK: { attempts: 0, correct: 0, points_earned: 0, points_max: 0 },
    TIU: { attempts: 0, correct: 0, points_earned: 0, points_max: 0 },
    TKP: { attempts: 0, optimal_5: 0, points_earned: 0, points_max: 0 },
    additional: { attempts: 0, correct: 0, points_earned: 0, points_max: 0 }
  };
  const firstAttemptBySubcategory = new Map();

  const retryBuckets = {
    total_retries: 0,
    twk_tiu_retries: 0,
    twk_tiu_retry_correct: 0,
    tkp_retries: 0,
    tkp_retry_optimal_5: 0,
    tkp_retry_points_earned: 0,
    tkp_retry_points_max: 0,
    resolved_questions_count: historicalErrors.filter((h) => h.is_resolved).length
  };

  // Deduplicate first-attempt questions by unique question_id so retries can never be counted as mastery samples
  const seenFirstAttemptQuestionIds = new Set();

  for (const att of sortedAttempts) {
    const q = questionMap.get(att.question_id) || null;
    const isAdditional =
      q ? q.is_official_kisi === false || (Array.isArray(q.bank) && q.bank.includes('additional')) : false;
    const category =
      q?.category || att.category || (typeof att.tkp_weight_earned === 'number' ? 'TKP' : 'TWK');
    const normalizedSubcategory = normalizeLegacySubcategory(q?.subcategory || att.subcategory || 'umum');
    const subcatKey = `${category}:${normalizedSubcategory}`;

    const isGenuineUniqueFirstAttempt =
      att.is_first_attempt === true &&
      (att.attempt_no === undefined || att.attempt_no === 1) &&
      !seenFirstAttemptQuestionIds.has(att.question_id);

    if (isGenuineUniqueFirstAttempt) {
      seenFirstAttemptQuestionIds.add(att.question_id);

      if (isAdditional) {
        firstAttemptBuckets.additional.attempts += 1;
        if (att.is_correct) firstAttemptBuckets.additional.correct += 1;
        firstAttemptBuckets.additional.points_earned += att.is_correct ? 5 : 0;
        firstAttemptBuckets.additional.points_max += 5;
        continue;
      }

      if (category === 'TKP') {
        const w = typeof att.tkp_weight_earned === 'number' ? att.tkp_weight_earned : 0;
        firstAttemptBuckets.TKP.attempts += 1;
        if (w === 5) firstAttemptBuckets.TKP.optimal_5 += 1;
        firstAttemptBuckets.TKP.points_earned += w;
        firstAttemptBuckets.TKP.points_max += 5;
      } else if (category === 'TWK' || category === 'TIU') {
        const b = firstAttemptBuckets[category];
        b.attempts += 1;
        if (att.is_correct) b.correct += 1;
        b.points_earned += att.is_correct ? 5 : 0;
        b.points_max += 5;
      }

      if (!firstAttemptBySubcategory.has(subcatKey)) {
        firstAttemptBySubcategory.set(subcatKey, {
          category,
          subcategory: normalizedSubcategory,
          attempts: 0,
          points_earned: 0,
          points_max: 0
        });
      }
      const subStat = firstAttemptBySubcategory.get(subcatKey);
      subStat.attempts += 1;
      subStat.points_earned +=
        category === 'TKP'
          ? (typeof att.tkp_weight_earned === 'number' ? att.tkp_weight_earned : 0)
          : (att.is_correct ? 5 : 0);
      subStat.points_max += 5;
    } else {
      retryBuckets.total_retries += 1;
      if (category === 'TKP') {
        const w = typeof att.tkp_weight_earned === 'number' ? att.tkp_weight_earned : 0;
        retryBuckets.tkp_retries += 1;
        if (w === 5) retryBuckets.tkp_retry_optimal_5 += 1;
        retryBuckets.tkp_retry_points_earned += w;
        retryBuckets.tkp_retry_points_max += 5;
      } else {
        retryBuckets.twk_tiu_retries += 1;
        if (att.is_correct) retryBuckets.twk_tiu_retry_correct += 1;
      }
    }
  }

  const formatCategoryFirstStat = (cat) => {
    const b = firstAttemptBuckets[cat];
    const pct = b.points_max > 0 ? Math.round((b.points_earned / b.points_max) * 1000) / 10 : 0;
    return {
      ...b,
      percentage: pct,
      band: classifyMasteryBand(b.attempts, pct, {
        scope: 'category',
        minCategorySampleSize
      })
    };
  };

  const subcategoryList = Array.from(firstAttemptBySubcategory.values()).map((s) => {
    const pct = s.points_max > 0 ? Math.round((s.points_earned / s.points_max) * 1000) / 10 : 0;
    return {
      ...s,
      percentage: pct,
      band: classifyMasteryBand(s.attempts, pct, {
        scope: 'subcategory',
        minSubcategorySampleSize
      })
    };
  });

  return {
    active_errors: activeErrors,
    historical_errors: historicalErrors,
    thresholds: {
      per_subcategory: minSubcategorySampleSize,
      per_category: minCategorySampleSize
    },
    first_attempt_stats: {
      TWK: formatCategoryFirstStat('TWK'),
      TIU: formatCategoryFirstStat('TIU'),
      TKP: formatCategoryFirstStat('TKP'),
      additional: formatCategoryFirstStat('additional'),
      subcategories: subcategoryList
    },
    retry_stats: {
      ...retryBuckets,
      twk_tiu_retry_accuracy_pct:
        retryBuckets.twk_tiu_retries > 0
          ? Math.round((retryBuckets.twk_tiu_retry_correct / retryBuckets.twk_tiu_retries) * 1000) / 10
          : 0,
      tkp_retry_score_pct:
        retryBuckets.tkp_retry_points_max > 0
          ? Math.round((retryBuckets.tkp_retry_points_earned / retryBuckets.tkp_retry_points_max) * 1000) / 10
          : 0
    }
  };
}

/**
 * Normalizes a selection strategy string to one of the 4 supported strategies (FIX-M3-05):
 * - 'sequential'
 * - 'random'
 * - 'unseen_first' (also accepts 'unseen-first')
 * - 'unresolved_errors_first' (also accepts 'unresolved-errors-first')
 *
 * @param {string} [strategy]
 * @returns {'sequential' | 'random' | 'unseen_first' | 'unresolved_errors_first'}
 */
export function normalizeSelectionStrategy(strategy) {
  if (!strategy || typeof strategy !== 'string') return 'sequential';
  const cleaned = strategy.trim().toLowerCase().replace(/-/g, '_');
  if (cleaned === 'random') return 'random';
  if (cleaned === 'unseen_first') return 'unseen_first';
  if (cleaned === 'unresolved_errors_first') return 'unresolved_errors_first';
  if (cleaned === 'sequential') return 'sequential';
  throw new Error(
    `Invalid selectionStrategy "${strategy}". Supported strategies: random, unseen-first, unresolved-errors-first, sequential.`
  );
}

/**
 * Deterministic PRNG (Mulberry32) used when a numeric seed is provided for random selection.
 *
 * @param {number} seed
 * @returns {() => number}
 */
function createSeededRandom(seed) {
  let state = seed >>> 0;
  return function nextRandom() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Selects up to `requestedCount` unique questions from `pool` according to the requested
 * lightweight selection strategy (FIX-M3-05), preventing duplicate questions within a drill.
 *
 * @param {Array<object>} pool
 * @param {{
 *   strategy?: string,
 *   requestedCount?: number,
 *   attempts?: Array<object>,
 *   seed?: number
 * }} [options]
 * @returns {{
 *   strategy: 'sequential' | 'random' | 'unseen_first' | 'unresolved_errors_first',
 *   selected: Array<object>
 * }}
 */
export function selectQuestionsByStrategy(pool, options = {}) {
  const strategy = normalizeSelectionStrategy(options.strategy);
  const requestedCount =
    typeof options.requestedCount === 'number' && options.requestedCount > 0
      ? Math.floor(options.requestedCount)
      : (pool || []).length;

  // Deduplicate questions by id while preserving pool order
  const uniqueQuestions = [];
  const seenIds = new Set();
  for (const q of pool || []) {
    if (!q || typeof q.id !== 'string' || seenIds.has(q.id)) continue;
    seenIds.add(q.id);
    uniqueQuestions.push(q);
  }

  const attempts = Array.isArray(options.attempts) ? options.attempts : [];

  if (strategy === 'sequential') {
    const sorted = [...uniqueQuestions].sort((a, b) => a.id.localeCompare(b.id));
    return {
      strategy,
      selected: sorted.slice(0, requestedCount)
    };
  }

  if (strategy === 'random') {
    const shuffled = [...uniqueQuestions];
    const rand =
      typeof options.seed === 'number' && Number.isFinite(options.seed)
        ? createSeededRandom(options.seed)
        : Math.random;
    for (let i = shuffled.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rand() * (i + 1));
      const tmp = shuffled[i];
      shuffled[i] = shuffled[j];
      shuffled[j] = tmp;
    }
    return {
      strategy,
      selected: shuffled.slice(0, requestedCount)
    };
  }

  // Build per-question attempt frequency and last-answered timestamp lookup
  const attemptStatsByQ = new Map();
  for (const att of attempts) {
    if (!att || typeof att.question_id !== 'string') continue;
    const prev = attemptStatsByQ.get(att.question_id) || { count: 0, lastAnsweredAt: 0 };
    prev.count += 1;
    if ((att.answered_at || 0) > prev.lastAnsweredAt) {
      prev.lastAnsweredAt = att.answered_at || 0;
    }
    attemptStatsByQ.set(att.question_id, prev);
  }

  if (strategy === 'unseen_first') {
    const ordered = [...uniqueQuestions].sort((a, b) => {
      const statA = attemptStatsByQ.get(a.id) || { count: 0, lastAnsweredAt: 0 };
      const statB = attemptStatsByQ.get(b.id) || { count: 0, lastAnsweredAt: 0 };
      const unseenA = statA.count === 0 ? 0 : 1;
      const unseenB = statB.count === 0 ? 0 : 1;
      if (unseenA !== unseenB) return unseenA - unseenB;
      if (statA.count !== statB.count) return statA.count - statB.count;
      if (statA.lastAnsweredAt !== statB.lastAnsweredAt) {
        return statA.lastAnsweredAt - statB.lastAnsweredAt;
      }
      return a.id.localeCompare(b.id);
    });
    return {
      strategy,
      selected: ordered.slice(0, requestedCount)
    };
  }

  // strategy === 'unresolved_errors_first'
  const errorStats = computeErrorBankAndStats(attempts, uniqueQuestions);
  const activeErrorByQ = new Map(errorStats.active_errors.map((e) => [e.question_id, e]));

  const ordered = [...uniqueQuestions].sort((a, b) => {
    const errA = activeErrorByQ.get(a.id) || null;
    const errB = activeErrorByQ.get(b.id) || null;
    if (Boolean(errA) !== Boolean(errB)) {
      return errA ? -1 : 1;
    }
    if (errA && errB) {
      if (errB.weight_gap !== errA.weight_gap) return errB.weight_gap - errA.weight_gap;
      if (errB.error_count !== errA.error_count) return errB.error_count - errA.error_count;
      if (errB.last_answered_at !== errA.last_answered_at) {
        return errB.last_answered_at - errA.last_answered_at;
      }
      return a.id.localeCompare(b.id);
    }

    // After active unresolved errors, prioritize unseen questions before already-resolved questions
    const statA = attemptStatsByQ.get(a.id) || { count: 0, lastAnsweredAt: 0 };
    const statB = attemptStatsByQ.get(b.id) || { count: 0, lastAnsweredAt: 0 };
    const unseenA = statA.count === 0 ? 0 : 1;
    const unseenB = statB.count === 0 ? 0 : 1;
    if (unseenA !== unseenB) return unseenA - unseenB;
    if (statA.count !== statB.count) return statA.count - statB.count;
    return a.id.localeCompare(b.id);
  });

  return {
    strategy,
    selected: ordered.slice(0, requestedCount)
  };
}

/**
 * Formats a complete post-confirmation explanation payload for a question and confirmed attempt.
 *
 * @param {object} question
 * @param {object} attemptRecord
 * @returns {object}
 */
export function buildPostConfirmationExplanationPayload(question, attemptRecord) {
  let figureExplanationSvg = null;
  if (question.figure_explanation_spec && typeof question.figure_explanation_spec === 'object') {
    figureExplanationSvg = renderFiguralSpecToSvgString(question.figure_explanation_spec, {
      ariaLabel: `Diagram pembahasan visual ${question.id}: ${describeFiguralSpecKeyFree(question.figure_explanation_spec)}`
    });
  }

  let highestWeightOptionId = null;
  if (question.category === 'TKP' && question.tkp_weights) {
    for (const [optId, weight] of Object.entries(question.tkp_weights)) {
      if (weight === 5) {
        highestWeightOptionId = optId;
        break;
      }
    }
  }

  return {
    question_id: question.id,
    category: question.category,
    selected_option_id: attemptRecord.option_id,
    is_correct: attemptRecord.is_correct,
    is_first_attempt: attemptRecord.is_first_attempt,
    attempt_no: attemptRecord.attempt_no,
    key: question.category === 'TKP' ? highestWeightOptionId : question.key,
    tkp_weight_earned: attemptRecord.tkp_weight_earned,
    tkp_max_weight: question.category === 'TKP' ? 5 : null,
    tkp_weights: question.tkp_weights ? structuredClone(question.tkp_weights) : null,
    tkp_weight_reasons: question.tkp_weight_reasons
      ? structuredClone(question.tkp_weight_reasons)
      : null,
    explanation: question.explanation,
    explanation_steps: Array.isArray(question.explanation_steps)
      ? [...question.explanation_steps]
      : [],
    fast_method: question.fast_method || null,
    reference: question.reference || null,
    figure_explanation: question.figure_explanation || null,
    figure_explanation_svg: figureExplanationSvg,
    tkp_disclaimer:
      question.category === 'TKP'
        ? 'Bobot TKP 1–5 merupakan kunci pembobotan internal KisiLatih berdasarkan kisi-kisi resmi KepmenPANRB No. 674/2026 (bukan kunci resmi BKN).'
        : null
  };
}

/**
 * Creates a stateful M3 Learning Mode controller coordinating an in-memory `questionBank`
 * with IndexedDB persistence (`sessions`, `attempts`, `bookmarks`, `questions`).
 *
 * Enforces:
 * - FIX-M3-01: Configurable mastery sample thresholds (default 10 subcategory / 20 category)
 * - FIX-M3-02: Technical fixture isolation (`SKD-FIXTURE-*` rejected/excluded in real personal mode)
 * - FIX-M3-03: Staged validation + transactional IndexedDB persistence + concurrency lock
 * - FIX-M3-04: Genuinely untimed learning drills (`deadline_timestamp: null`, never expires)
 * - FIX-M3-05: Selection strategies (`sequential`, `random`, `unseen_first`, `unresolved_errors_first`)
 *
 * @param {{
 *   questionBank: ReturnType<import('./question-bank.js').createQuestionBank>,
 *   dbName?: string,
 *   isTechnicalTestMode?: boolean,
 *   configSnapshot?: object,
 *   masteryThresholds?: { per_subcategory?: number, per_category?: number }
 * }} params
 */
export function createLearningModeController(params) {
  if (!params || !params.questionBank) {
    throw new Error('createLearningModeController error: questionBank instance is required.');
  }

  const { questionBank } = params;
  const effectiveDbName = params.dbName || REAL_DB_NAME;

  // By default, real personal database ('kisilatih_db') is NOT in technical test mode
  // and strictly blocks SKD-FIXTURE-* from entering real Learning/Exam banks or analytics.
  const isTechnicalTestMode =
    params.isTechnicalTestMode !== undefined
      ? Boolean(params.isTechnicalTestMode)
      : effectiveDbName === TECHNICAL_TEST_DB_NAME ||
        effectiveDbName.startsWith('kisilatih_m3_test_');

  const configSnapshot = params.configSnapshot || DEFAULT_LEARNING_CONFIG_SNAPSHOT;
  let masteryThresholds = {
    per_subcategory:
      params.masteryThresholds?.per_subcategory ??
      configSnapshot?.min_sample_size?.per_subcategory ??
      DEFAULT_MIN_SAMPLE_SIZE.per_subcategory,
    per_category:
      params.masteryThresholds?.per_category ??
      configSnapshot?.min_sample_size?.per_category ??
      DEFAULT_MIN_SAMPLE_SIZE.per_category
  };

  let activeDrill = null;
  let importInProgress = false;

  /**
   * Updates configurable mastery sample thresholds at runtime (FIX-M3-01).
   *
   * @param {{ per_subcategory?: number, per_category?: number }} nextThresholds
   */
  function setMasteryThresholds(nextThresholds = {}) {
    if (
      typeof nextThresholds.per_subcategory === 'number' &&
      Number.isFinite(nextThresholds.per_subcategory) &&
      nextThresholds.per_subcategory > 0
    ) {
      masteryThresholds.per_subcategory = Math.floor(nextThresholds.per_subcategory);
    }
    if (
      typeof nextThresholds.per_category === 'number' &&
      Number.isFinite(nextThresholds.per_category) &&
      nextThresholds.per_category > 0
    ) {
      masteryThresholds.per_category = Math.floor(nextThresholds.per_category);
    }
    return { ...masteryThresholds };
  }

  function getMasteryThresholds() {
    return { ...masteryThresholds };
  }

  /**
   * Synchronizes the in-memory questionBank with persisted questions in IndexedDB `questions` store.
   *
   * @returns {Promise<{ loaded_count: number, released_count: number }>}
   */
  async function loadPersistedBankFromIndexedDB() {
    const persisted = await loadPersistedQuestionsFromDb({ dbName: effectiveDbName });
    const sanitized = isTechnicalTestMode
      ? persisted
      : persisted.filter((q) => !isTechnicalFixtureQuestion(q));

    if (sanitized.length > 0) {
      questionBank.importQuestionsJson(sanitized, {
        mode: 'replace',
        confirmOverwrite: true
      });
    }
    const releasedCount = questionBank
      .filterQuestions({ status: 'released' })
      .filter((q) => isTechnicalTestMode || !isTechnicalFixtureQuestion(q)).length;
    return {
      loaded_count: sanitized.length,
      released_count: releasedCount
    };
  }

  /**
   * Atomically imports a JSON question pack (FIX-M3-03 & FIX-M3-02):
   * 1. Rejects concurrent import operations immediately.
   * 2. Parses and validates into an isolated temporary staging QuestionBank.
   * 3. Rejects technical UI fixtures (`SKD-FIXTURE-*`) when not in isolated Technical Test Mode.
   * 4. Persists the staged questions inside a single IndexedDB transaction.
   * 5. Updates the active in-memory `questionBank` ONLY AFTER the IndexedDB transaction completes (`tx.oncomplete`).
   *
   * On any validation or persistence error, both the previous in-memory state and previous
   * persisted IndexedDB state are preserved intact.
   *
   * @param {string | object | Array<object>} jsonOrObject
   * @param {{
   *   mode?: 'append' | 'replace',
   *   confirmOverwrite?: boolean,
   *   allowVersionUpgrade?: boolean,
   *   failAfterWrites?: boolean,
   *   simulateTransactionFailure?: boolean
   * }} [importOptions]
   */
  async function importAndPersistQuestionBank(jsonOrObject, importOptions = {}) {
    if (importInProgress) {
      throw new Error(
        'Import rejected: concurrent import operation already in progress. Wait for the active import to finish.'
      );
    }

    const mode = importOptions.mode || 'append';
    if (mode === 'replace' && importOptions.confirmOverwrite !== true) {
      throw new Error(
        'importAndPersistQuestionBank refused: mode "replace" requires explicit user confirmation (confirmOverwrite: true).'
      );
    }

    importInProgress = true;
    try {
      // Step 1: Parse and validate into a temporary staging QuestionBank without mutating active questionBank
      const existingQuestions = questionBank.filterQuestions({ includeNonReleased: true });
      const stagingBank = createQuestionBank(existingQuestions);

      const importSummary = stagingBank.importQuestionsJson(jsonOrObject, {
        mode,
        confirmOverwrite: importOptions.confirmOverwrite === true,
        allowVersionUpgrade: Boolean(importOptions.allowVersionUpgrade)
      });

      const stagedQuestions = stagingBank.filterQuestions({ includeNonReleased: true });

      // Step 2 (FIX-M3-02): Enforce technical fixture isolation in real personal mode
      if (!isTechnicalTestMode && stagedQuestions.some((q) => isTechnicalFixtureQuestion(q))) {
        throw new Error(
          'Import rejected: technical UI fixtures (SKD-FIXTURE-*) cannot enter the real personal question bank (kisilatih_db). Switch to isolated Technical Test Mode (kisilatih-test) first.'
        );
      }

      // Step 3: Persist inside a single IndexedDB transaction
      await persistQuestionBankToDb(stagedQuestions, {
        mode: 'replace',
        confirmOverwrite: true,
        dbName: effectiveDbName,
        failAfterWrites: importOptions.failAfterWrites,
        simulateTransactionFailure: Boolean(importOptions.simulateTransactionFailure)
      });

      // Step 4: Update active in-memory state ONLY AFTER IndexedDB tx.oncomplete succeeded
      questionBank.importQuestionsJson(stagedQuestions, {
        mode: 'replace',
        confirmOverwrite: true
      });

      return {
        ...importSummary,
        released_in_bank: questionBank
          .filterQuestions({ status: 'released' })
          .filter((q) => isTechnicalTestMode || !isTechnicalFixtureQuestion(q)).length
      };
    } finally {
      importInProgress = false;
    }
  }

  /**
   * Previews how many released questions match a given Learning Mode filter configuration.
   * Strictly excludes `draft`, `in_review`, `quarantined`, and `retired` questions,
   * and excludes technical fixtures (`SKD-FIXTURE-*`) when not in Technical Test Mode.
   *
   * @param {{
   *   source?: 'standard' | 'additional' | 'error_bank_active' | 'error_bank_historical' | 'bookmarks',
   *   category?: 'TWK' | 'TIU' | 'TKP' | 'ALL' | null,
   *   subcategory?: string | null,
   *   difficulty?: number | null
   * }} [filterConfig]
   */
  async function previewAvailableQuestions(filterConfig = {}) {
    const rawSource = filterConfig.source || 'standard';
    const source =
      rawSource === 'additional_practice'
        ? 'additional'
        : rawSource === 'error_bank'
          ? 'error_bank_active'
          : rawSource === 'bookmark'
            ? 'bookmarks'
            : rawSource;
    const category =
      filterConfig.category && filterConfig.category !== 'ALL' ? filterConfig.category : null;
    const subcategory = filterConfig.subcategory || null;
    const difficulty =
      typeof filterConfig.difficulty === 'number' || ['easy','medium','hard'].includes(filterConfig.difficulty) ? filterConfig.difficulty : null;

    // Base candidate pool MUST ONLY contain status === 'released'
    let pool = [];
    if (source === 'additional') {
      pool = questionBank.getAdditionalPracticeBankQuestions({
        category: category || undefined,
        subcategory: subcategory || undefined,
        difficulty: difficulty || undefined
      });
    } else if (source === 'standard') {
      pool = questionBank
        .getLearningBankQuestions({
          category: category || undefined,
          subcategory: subcategory || undefined,
          difficulty: difficulty || undefined
        })
        .filter((q) => q.is_official_kisi !== false);
    } else {
      const allReleased = questionBank
        .getLearningBankQuestions({
          category: category || undefined,
          subcategory: subcategory || undefined,
          difficulty: difficulty || undefined
        })
        .filter((q) => isTechnicalTestMode || !isTechnicalFixtureQuestion(q));
      const releasedMap = new Map(allReleased.map((q) => [q.id, q]));

      if (source === 'bookmarks') {
        const bookmarks = await getBookmarks({ dbName: effectiveDbName });
        const bookmarkedIds = new Set(bookmarks.map((b) => b.question_id));
        pool = allReleased.filter((q) => bookmarkedIds.has(q.id));
      } else if (source === 'error_bank_active' || source === 'error_bank_historical') {
        const attempts = await getAllAttempts({ dbName: effectiveDbName });
        const stats = computeErrorBankAndStats(attempts, releasedMap, {
          minSubcategorySampleSize: masteryThresholds.per_subcategory,
          minCategorySampleSize: masteryThresholds.per_category,
          excludeTechnicalFixtures: !isTechnicalTestMode
        });
        const targetList =
          source === 'error_bank_active' ? stats.active_errors : stats.historical_errors;
        pool = targetList
          .map((entry) => releasedMap.get(entry.question_id))
          .filter(Boolean);
      }
    }

    // Strict content release policy + technical fixture isolation
    pool = pool.filter(
      (q) => q.status === 'released' && (isTechnicalTestMode || !isTechnicalFixtureQuestion(q))
    );

    // Deduplicate by question ID
    const uniquePool = [];
    const seenIds = new Set();
    for (const q of pool) {
      if (!seenIds.has(q.id)) {
        seenIds.add(q.id);
        uniquePool.push(q);
      }
    }

    return {
      available_count: uniquePool.length,
      questions: uniquePool,
      notice: `${uniquePool.length} soal tersedia untuk filter ini`
    };
  }

  /**
   * Starts a new Learning Mode drill session and persists it to IndexedDB (`mode: 'learning'`).
   *
   * Enforces:
   * - FIX-M3-04: Untimed learning drills have `timer_enabled: false`, `duration_ms: null`,
   *   and `deadline_timestamp: null` so they never expire.
   * - FIX-M3-05: Supports `selectionStrategy` (`'sequential'`, `'random'`, `'unseen_first'`,
   *   `'unresolved_errors_first'`), prevents duplicates, and preserves selected question order
   *   in the session snapshot.
   *
   * @param {{
   *   source?: 'standard' | 'additional' | 'error_bank_active' | 'error_bank_historical' | 'bookmarks',
   *   category?: 'TWK' | 'TIU' | 'TKP' | 'ALL' | null,
   *   subcategory?: string | null,
   *   difficulty?: number | null,
   *   requestedCount?: number,
   *   selectionStrategy?: 'sequential' | 'random' | 'unseen_first' | 'unseen-first' | 'unresolved_errors_first' | 'unresolved-errors-first',
   *   seed?: number,
   *   timerMode?: 'untimed' | 'timed',
   *   durationMinutes?: number,
   *   startedAtMs?: number,
   *   sessionId?: string
   * }} [drillConfig]
   */
  async function startLearningDrill(drillConfig = {}) {
    const requestedCount =
      typeof drillConfig.requestedCount === 'number' && drillConfig.requestedCount > 0
        ? Math.floor(drillConfig.requestedCount)
        : 10;

    const strategy = normalizeSelectionStrategy(
      drillConfig.selectionStrategy || drillConfig.strategy || 'sequential'
    );

    const preview = await previewAvailableQuestions(drillConfig);
    if (preview.available_count === 0) {
      throw new Error(
        'Tidak ada soal berstatus "released" yang cocok dengan filter ini (0 soal tersedia untuk filter ini).'
      );
    }

    let attemptsForStrategy = [];
    if (strategy === 'unseen_first' || strategy === 'unresolved_errors_first') {
      attemptsForStrategy = await getAllAttempts({ dbName: effectiveDbName });
    }

    const { selected: selectedQuestions } = selectQuestionsByStrategy(preview.questions, {
      strategy,
      requestedCount,
      attempts: attemptsForStrategy,
      seed: drillConfig.seed
    });

    const isPartial = preview.available_count < requestedCount;
    const availabilityNotice = `${preview.available_count} soal tersedia untuk filter ini`;

    const startedAtMs =
      typeof drillConfig.startedAtMs === 'number' && Number.isFinite(drillConfig.startedAtMs)
        ? drillConfig.startedAtMs
        : Date.now();

    const proportional = drillConfig.timerMode === 'pace';
    const timerEnabled = proportional || drillConfig.timerMode === 'timed';
    const durationMinutes = proportional ? Math.round(6000 * selectedQuestions.length / 110) / 60 : timerEnabled
      ? typeof drillConfig.durationMinutes === 'number' && drillConfig.durationMinutes > 0
        ? drillConfig.durationMinutes
        : Math.max(5, selectedQuestions.length * 1)
      : null;

    const durationMs = timerEnabled ? Math.round(durationMinutes * 60 * 1000) : null;
    const deadlineTimestamp = timerEnabled ? startedAtMs + durationMs : null;

    const sessionRecord = await createSession(
      {
        session_id: drillConfig.sessionId,
        mode: 'learning',
        pack_id: `learning-${drillConfig.source || 'standard'}`,
        pack_version: 1,
        timer_enabled: timerEnabled,
        selection_strategy: strategy,
        config_snapshot: {
          ...configSnapshot,
          learning_drill: {
            source: drillConfig.source || 'standard',
            category: drillConfig.category || 'ALL',
            subcategory: drillConfig.subcategory || null,
            difficulty: drillConfig.difficulty ?? null,
            requested_count: requestedCount,
            available_count: preview.available_count,
            is_partial: isPartial,
            selection_strategy: strategy,
            timer_enabled: timerEnabled,
            duration_minutes: durationMinutes,
            is_technical_test_mode: isTechnicalTestMode
          }
        },
        question_snapshot: selectedQuestions,
        started_at: startedAtMs,
        duration_ms: durationMs,
        deadline_timestamp: deadlineTimestamp
      },
      { dbName: effectiveDbName }
    );

    const bookmarks = await getBookmarks({ dbName: effectiveDbName });
    const bookmarkedSet = new Set(bookmarks.map((b) => b.question_id));

    activeDrill = {
      session: sessionRecord,
      questions: selectedQuestions,
      selectionStrategy: strategy,
      currentIndex: 0,
      requestedCount,
      availableCount: preview.available_count,
      isPartial,
      availabilityNotice,
      timerEnabled,
      durationMinutes,
      draftOptionsByQuestionId: new Map(),
      confirmedAttemptsByQuestionId: new Map(),
      bookmarkedQuestionIds: bookmarkedSet,
      questionShownAtMs: startedAtMs
    };

    return getDrillSummaryState(startedAtMs);
  }

  /**
   * Selects a draft option (`A`–`E`) for a question WITHOUT confirming or revealing the explanation.
   *
   * @param {string} questionId
   * @param {string} optionId
   */
  function selectDraftOption(questionId, optionId) {
    if (!activeDrill) {
      throw new Error('selectDraftOption error: no active learning drill session.');
    }
    const q = activeDrill.questions.find((item) => item.id === questionId);
    if (!q) {
      throw new Error(`selectDraftOption error: question "${questionId}" is not in the active drill.`);
    }
    if (activeDrill.confirmedAttemptsByQuestionId.has(questionId)) {
      throw new Error(
        `selectDraftOption refused: answer for question "${questionId}" has already been confirmed in this drill.`
      );
    }
    const validIds = new Set(q.options.map((o) => o.option_id));
    if (!validIds.has(optionId)) {
      throw new Error(`selectDraftOption error: invalid option_id "${optionId}" for question "${questionId}".`);
    }

    activeDrill.draftOptionsByQuestionId.set(questionId, optionId);
    return getQuestionViewState(questionId);
  }

  /**
   * Confirms the selected option for `questionId`, persists the attempt to IndexedDB,
   * and unlocks the post-confirmation explanation payload.
   *
   * @param {string} questionId
   * @param {{ optionId?: string, nowMs?: number, timeSpentSeconds?: number }} [confirmParams]
   */
  async function confirmAnswer(questionId, confirmParams = {}) {
    if (!activeDrill) {
      throw new Error('confirmAnswer error: no active learning drill session.');
    }
    const q = activeDrill.questions.find((item) => item.id === questionId);
    if (!q) {
      throw new Error(`confirmAnswer error: question "${questionId}" is not in the active drill.`);
    }

    if (activeDrill.confirmedAttemptsByQuestionId.has(questionId)) {
      return getQuestionViewState(questionId);
    }

    const chosenOptionId =
      confirmParams.optionId !== undefined
        ? confirmParams.optionId
        : activeDrill.draftOptionsByQuestionId.get(questionId);

    if (typeof chosenOptionId !== 'string' || !chosenOptionId) {
      throw new Error('Pilih salah satu opsi jawaban (A–E) terlebih dahulu sebelum melakukan konfirmasi.');
    }

    const nowMs =
      typeof confirmParams.nowMs === 'number' && Number.isFinite(confirmParams.nowMs)
        ? confirmParams.nowMs
        : Date.now();

    const elapsedSeconds =
      typeof confirmParams.timeSpentSeconds === 'number' && confirmParams.timeSpentSeconds >= 0
        ? confirmParams.timeSpentSeconds
        : Math.max(0, Math.round((nowMs - (activeDrill.questionShownAtMs || nowMs)) / 1000));

    const storedAttempt = await saveAnswer(
      {
        session_id: activeDrill.session.session_id,
        question_id: questionId,
        option_id: chosenOptionId,
        nowMs,
        time_spent_seconds: elapsedSeconds
      },
      { dbName: effectiveDbName }
    );

    activeDrill.draftOptionsByQuestionId.set(questionId, chosenOptionId);
    activeDrill.confirmedAttemptsByQuestionId.set(questionId, storedAttempt);

    return getQuestionViewState(questionId);
  }

  /**
   * Returns the complete UI view state for a question in the active drill, enforcing:
   * - `explanation_visible: false` and `explanation_payload: null` before confirmation
   * - `explanation_visible: true` and full `explanation_payload` after confirmation
   * - Programmatically rendered sanitized SVG for stem `figure` and option `figure_spec`/`image_svg`
   *
   * @param {string} [questionId] Defaults to current question in activeDrill
   */
  function currentDrill(){ return activeDrill }
  async function reviewFinishedDrill(id){
    const found=await getSession(id,{dbName:effectiveDbName})
    const session=found?.session
    if(session?.mode!=='learning'||!['submitted','auto_submitted','completed'].includes(session.status))
      throw new Error('Pembahasan tersedia setelah sesi latihan selesai.')
    const questions=session.question_snapshot
    const saved={session,questions,bookmarkedQuestionIds:new Set(),draftOptionsByQuestionId:new Map(),
      confirmedAttemptsByQuestionId:new Map(found.attempts.filter(a=>a.option_id).map(a=>[a.question_id,a]))}
    const {items,optimalCount,totalScore,maxPossibleScore}=buildDrillItemsSummary(saved)
    const views=new Map(questions.map(q=>[q.id,getQuestionViewState(q.id,saved)]))
    return {views,summary:{session_id:id,status:session.status,completed_at:session.completed_at||session.submitted_at,
      total_questions:questions.length,confirmed_count:items.filter(a=>a.confirmed).length,
      optimal_count:optimalCount,total_score:totalScore,max_possible_score:maxPossibleScore,items}}
  }
  function getQuestionViewState(questionId, activeDrill = currentDrill()) {
    if (!activeDrill) {
      throw new Error('getQuestionViewState error: no active learning drill session.');
    }
    const targetQ = questionId
      ? activeDrill.questions.find((item) => item.id === questionId)
      : activeDrill.questions[activeDrill.currentIndex];

    if (!targetQ) {
      throw new Error(`getQuestionViewState error: question "${String(questionId)}" not found.`);
    }

    const index = activeDrill.questions.findIndex((item) => item.id === targetQ.id);
    const confirmedAttempt = activeDrill.confirmedAttemptsByQuestionId.get(targetQ.id) || null;
    const isConfirmed = Boolean(confirmedAttempt);
    const selectedOptionId = isConfirmed
      ? confirmedAttempt.option_id
      : activeDrill.draftOptionsByQuestionId.get(targetQ.id) || null;

    const stemVisualDescription =
      targetQ.figure && targetQ.figure.spec
        ? describeFiguralSpecKeyFree(targetQ.figure.spec, { prefix: 'Gambar soal' })
        : null;

    const stemFigureSvg =
      targetQ.figure && targetQ.figure.spec
        ? renderFiguralSpecToSvgString(targetQ.figure.spec, {
            ariaLabel: stemVisualDescription
          })
        : null;

    const renderedOptions = targetQ.options.map((opt) => {
      const visualSvg = renderOptionVisualSvg(opt);
      const visualAlt = visualSvg ? describeOptionVisualKeyFree(opt) : null;
      return {
        option_id: opt.option_id,
        text: opt.text,
        visual_svg: visualSvg,
        visual_alt: visualAlt,
        media: visualSvg ? { svg: visualSvg, alt: visualAlt } : null
      };
    });

    const expPayload = isConfirmed
      ? buildPostConfirmationExplanationPayload(targetQ, confirmedAttempt)
      : null;

    const isTkp = targetQ.category === 'TKP';
    const scoreAwarded = isConfirmed
      ? isTkp
        ? Number(confirmedAttempt.tkp_weight_earned || 0)
        : confirmedAttempt.is_correct
          ? 5
          : 0
      : 0;
    const isOptimal = isConfirmed
      ? isTkp
        ? scoreAwarded === 5
        : Boolean(confirmedAttempt.is_correct)
      : false;

    const immediateFeedback =
      isConfirmed && expPayload
        ? {
            is_optimal: isOptimal,
            selected_option_id: selectedOptionId,
            correct_answer: expPayload.key,
            optimal_option_id: expPayload.key,
            score_awarded: scoreAwarded,
            max_score: 5,
            explanation: expPayload.explanation,
            explanation_steps: expPayload.explanation_steps,
            fast_method: expPayload.fast_method,
            figure_explanation: expPayload.figure_explanation,
            figure_explanation_svg: expPayload.figure_explanation_svg,
            tkp_disclaimer: expPayload.tkp_disclaimer,
            source_references: expPayload.reference ? [expPayload.reference] : [],
            tkp_weight_breakdown:
              isTkp && expPayload.tkp_weights
                ? ['A', 'B', 'C', 'D', 'E'].map((optKey) => ({
                    option_id: optKey,
                    score: Number(expPayload.tkp_weights[optKey] || 0),
                    reason: expPayload.tkp_weight_reasons?.[optKey] || ''
                  }))
                : null
          }
        : null;

    return {
      session_id: activeDrill.session.session_id,
      question_index: index,
      current_index: index,
      total_questions: activeDrill.questions.length,
      confirmed_count: activeDrill.confirmedAttemptsByQuestionId.size,
      question_id: targetQ.id,
      version: targetQ.version,
      category: targetQ.category,
      subcategory: targetQ.subcategory,
      difficulty: targetQ.difficulty,
      is_official_kisi: targetQ.is_official_kisi !== false,
      question_text: targetQ.question,
      question_math: targetQ.question_math || null,
      table: targetQ.table ? structuredClone(targetQ.table) : null,
      stem_figure_svg: stemFigureSvg,
      stem_figure_alt: stemVisualDescription,
      options: renderedOptions,
      selected_option_id: selectedOptionId,
      is_confirmed: isConfirmed,
      is_bookmarked: activeDrill.bookmarkedQuestionIds.has(targetQ.id),
      explanation_visible: isConfirmed,
      explanation_payload: expPayload,
      question: {
        ...targetQ,
        scoring_type: isTkp ? 'weighted' : 'binary',
        is_official_kisi_kisi: targetQ.is_official_kisi !== false,
        media: stemFigureSvg
          ? { svg: stemFigureSvg, alt: stemVisualDescription }
          : null,
        options: renderedOptions
      },
      answer_state: {
        confirmed: isConfirmed,
        confirmed_option_id: isConfirmed ? selectedOptionId : null,
        draft_option_id: selectedOptionId
      },
      immediate_feedback: immediateFeedback
    };
  }

  /**
   * Navigates to a specific question index (or next/previous) within the active drill.
   *
   * @param {number} targetIndex
   * @param {{ nowMs?: number }} [navOptions]
   */
  function navigateToQuestionIndex(targetIndex, navOptions = {}) {
    if (!activeDrill) {
      throw new Error('navigateToQuestionIndex error: no active learning drill session.');
    }
    if (
      typeof targetIndex !== 'number' ||
      targetIndex < 0 ||
      targetIndex >= activeDrill.questions.length
    ) {
      throw new Error(
        `navigateToQuestionIndex error: index ${targetIndex} out of bounds (0..${activeDrill.questions.length - 1}).`
      );
    }
    activeDrill.currentIndex = targetIndex;
    activeDrill.questionShownAtMs =
      typeof navOptions.nowMs === 'number' ? navOptions.nowMs : Date.now();
    return getQuestionViewState(activeDrill.questions[targetIndex].id);
  }

  /**
   * Toggles bookmark state for a question and updates both IndexedDB and active drill state.
   *
   * @param {string} questionId
   * @param {{ nowMs?: number, note?: string, forceState?: boolean }} [bookmarkParams]
   */
  async function toggleQuestionBookmark(questionId, bookmarkParams = {}) {
    if (!isTechnicalTestMode && typeof questionId === 'string' && questionId.startsWith('SKD-FIXTURE-')) {
      throw new Error(
        'Technical UI fixtures (SKD-FIXTURE-*) cannot be bookmarked in the real personal database (kisilatih_db).'
      );
    }
    const res = await toggleBookmark(questionId, bookmarkParams, { dbName: effectiveDbName });
    if (activeDrill) {
      if (res.bookmarked) {
        activeDrill.bookmarkedQuestionIds.add(questionId);
      } else {
        activeDrill.bookmarkedQuestionIds.delete(questionId);
      }
    }
    return res;
  }

  function buildDrillItemsSummary(activeDrill = currentDrill()) {
    if (!activeDrill) return { items: [], optimalCount: 0, totalScore: 0, maxPossibleScore: 0 };
    let optimalCount = 0;
    let totalScore = 0;
    const maxPossibleScore = activeDrill.questions.length * 5;

    const items = activeDrill.questions.map((q) => {
      const confirmedAttempt = activeDrill.confirmedAttemptsByQuestionId.get(q.id) || null;
      const isConfirmed = Boolean(confirmedAttempt);
      const draftOpt = activeDrill.draftOptionsByQuestionId.get(q.id) || null;
      const isTkp = q.category === 'TKP';
      const scoreAwarded = isConfirmed
        ? isTkp
          ? Number(confirmedAttempt.tkp_weight_earned || 0)
          : confirmedAttempt.is_correct
            ? 5
            : 0
        : 0;
      const isOptimal = isConfirmed
        ? isTkp
          ? scoreAwarded === 5
          : Boolean(confirmedAttempt.is_correct)
        : false;

      if (isConfirmed) {
        totalScore += scoreAwarded;
        if (isOptimal) optimalCount += 1;
      }

      return {
        question_id: q.id,
        category: q.category,
        subcategory: q.subcategory,
        question_text: q.question,
        explanation: q.explanation,
        confirmed: isConfirmed,
        draft_option_id: draftOpt,
        selected_option_id: isConfirmed ? confirmedAttempt.option_id : draftOpt,
        is_optimal: isOptimal,
        score_awarded: scoreAwarded,
        max_score: 5
      };
    });

    return { items, optimalCount, totalScore, maxPossibleScore };
  }

  /**
   * Returns overall summary state of the active drill session including timer countdown.
   *
   * @param {number} [nowMs]
   */
  function getDrillSummaryState(nowMs = Date.now()) {
    if (!activeDrill) return null;
    const hasDeadline =
      activeDrill.timerEnabled &&
      activeDrill.session.deadline_timestamp !== null &&
      activeDrill.session.deadline_timestamp !== undefined;

    const remainingMs = hasDeadline
      ? getRemainingMs(activeDrill.session.deadline_timestamp, nowMs)
      : null;
    const expired = hasDeadline
      ? isExpired(activeDrill.session.deadline_timestamp, nowMs)
      : false;

    const questionIds = activeDrill.questions.map((q) => q.id);
    const { items, optimalCount, totalScore, maxPossibleScore } = buildDrillItemsSummary();

    return {
      session_id: activeDrill.session.session_id,
      selection_strategy: activeDrill.selectionStrategy,
      question_order: questionIds,
      question_ids: questionIds,
      current_index: activeDrill.currentIndex,
      total_questions: activeDrill.questions.length,
      requested_count: activeDrill.requestedCount,
      available_count: activeDrill.availableCount,
      is_partial: activeDrill.isPartial,
      availability_notice: activeDrill.availabilityNotice,
      confirmed_count: activeDrill.confirmedAttemptsByQuestionId.size,
      optimal_count: optimalCount,
      total_score: totalScore,
      max_possible_score: maxPossibleScore,
      items,
      drill_filter: activeDrill.session.config_snapshot?.learning_drill || null,
      timer_enabled: activeDrill.timerEnabled,
      deadline_timestamp: activeDrill.session.deadline_timestamp,
      remaining_ms: remainingMs,
      remaining_formatted: remainingMs !== null ? formatHhMmSs(remainingMs) : null,
      is_expired: expired,
      is_technical_test_mode: isTechnicalTestMode,
      db_name: effectiveDbName,
      current_question: getQuestionViewState()
    };
  }

  /**
   * Completes/submits the active Learning Mode drill session and returns the drill score summary.
   *
   * @param {{ nowMs?: number, isAutoSubmit?: boolean }} [finishParams]
   */
  async function finishLearningDrill(finishParams = {}) {
    if (!activeDrill) {
      throw new Error('finishLearningDrill error: no active learning drill session.');
    }
    const nowMs =
      typeof finishParams.nowMs === 'number' && Number.isFinite(finishParams.nowMs)
        ? finishParams.nowMs
        : Date.now();

    const { items, optimalCount, totalScore, maxPossibleScore } = buildDrillItemsSummary();

    const finalized = await finalizeSession(
      {
        session_id: activeDrill.session.session_id,
        submit_token: activeDrill.session.submit_token,
        nowMs,
        is_auto_submit: Boolean(finishParams.isAutoSubmit)
      },
      { dbName: effectiveDbName }
    );

    const completedSummary = {
      session_id: finalized.session.session_id,
      status: finalized.session.status,
      completed_at: finalized.session.completed_at || nowMs,
      total_questions: activeDrill.questions.length,
      confirmed_count: activeDrill.confirmedAttemptsByQuestionId.size,
      optimal_count: optimalCount,
      total_score: totalScore,
      max_possible_score: maxPossibleScore,
      items,
      result: finalized.result
    };

    activeDrill = null;
    return completedSummary;
  }

  /**
   * Computes current Error Bank and First-Attempt vs Retry statistics across all persisted attempts.
   *
   * @param {{
   *   minSubcategorySampleSize?: number,
   *   minCategorySampleSize?: number
   * }} [analyticsOptions]
   */
  async function getLearningAnalytics(analyticsOptions = {}) {
    const attempts = await getAllAttempts({ dbName: effectiveDbName });
    const allReleased = questionBank
      .filterQuestions({ status: 'released' })
      .filter((q) => isTechnicalTestMode || !isTechnicalFixtureQuestion(q));
    const rawBookmarks = await getBookmarks({ dbName: effectiveDbName });
    const bookmarks = isTechnicalTestMode
      ? rawBookmarks
      : rawBookmarks.filter((b) => !String(b.question_id || '').startsWith('SKD-FIXTURE-'));

    const stats = computeErrorBankAndStats(attempts, allReleased, {
      minSubcategorySampleSize:
        analyticsOptions.minSubcategorySampleSize ?? masteryThresholds.per_subcategory,
      minCategorySampleSize:
        analyticsOptions.minCategorySampleSize ?? masteryThresholds.per_category,
      excludeTechnicalFixtures: !isTechnicalTestMode
    });

    const allSessions = await getAllSessions({ dbName: effectiveDbName });
    const learningSessions = allSessions.filter((s) => s && s.mode === 'learning');
    const completedLearningSessions = learningSessions.filter(
      (s) => s.status === 'submitted' || s.status === 'auto_submitted' || s.status === 'completed'
    );

    const filteredAttempts = isTechnicalTestMode
      ? attempts
      : attempts.filter((a) => !String(a?.question_id || '').startsWith('SKD-FIXTURE-'));
    const uniqueFirstAttempts = new Set(
      filteredAttempts
        .filter((a) => a && (a.is_first_attempt === true || a.is_first_attempt === 1 || a.attempt_no === 1))
        .map((a) => a.question_id)
    );

    const normalizedCategories = {};
    for (const catKey of ['TWK', 'TIU', 'TKP']) {
      const cStat = stats.first_attempt_stats[catKey];
      const catAttemptsCount = filteredAttempts.filter((a) => {
        const q = questionBank.getById(a.question_id);
        return q && q.category === catKey;
      }).length;
      normalizedCategories[catKey] = {
        category: catKey,
        sample_size: cStat ? cStat.attempts : 0,
        required_sample_size: stats.thresholds.per_category,
        total_attempts: catAttemptsCount,
        mastery: {
          band_key: cStat?.band?.code || 'insufficient',
          label: cStat?.band?.label || 'Data belum cukup',
          percentage: cStat ? cStat.percentage : 0
        }
      };
    }

    const normalizedSubcategories = {};
    for (const subStat of stats.first_attempt_stats.subcategories || []) {
      const key = `${subStat.category}:${subStat.subcategory}`;
      normalizedSubcategories[key] = {
        category: subStat.category,
        subcategory: subStat.subcategory,
        sample_size: subStat.attempts,
        required_sample_size: stats.thresholds.per_subcategory,
        mastery: {
          band_key: subStat.band?.code || 'insufficient',
          label: subStat.band?.label || 'Data belum cukup',
          percentage: subStat.percentage
        }
      };
    }

    return {
      ...stats,
      is_technical_test_mode: isTechnicalTestMode,
      db_name: effectiveDbName,
      bookmarks_count: bookmarks.length,
      bookmarks,
      released_questions_count: allReleased.length,
      total_attempts: filteredAttempts.length,
      daily_activity: filteredAttempts.map(a => ({
        at: a.answered_at, seconds: a.time_spent_seconds, correct: a.is_correct,
        category: questionBank.getById(a.question_id)?.category
      })),
      unique_first_attempts_count: uniqueFirstAttempts.size,
      active_error_bank_count: stats.active_errors.length,
      completed_learning_sessions_count: completedLearningSessions.length,
      learning_session_history: learningSessions.map((s) => ({
        session_id: s.session_id,
        status:
          s.status === 'submitted' || s.status === 'auto_submitted' ? 'completed' : s.status,
        raw_status: s.status,
        started_at: s.started_at,
        completed_at: s.completed_at || s.submitted_at || null,
        total_questions: Array.isArray(s.question_snapshot) ? s.question_snapshot.length : 0,
        drill_filter: s.config_snapshot?.learning_drill || null
      })),
      categories: normalizedCategories,
      subcategories: normalizedSubcategories
    };
  }

  async function getErrorBankItems(filter = {}) {
    const analytics = await getLearningAnalytics();
    const sourceList =
      filter.status === 'historical' ? analytics.historical_errors : analytics.active_errors;
    return sourceList
      .filter((item) => {
        if (filter.category && item.category !== filter.category) return false;
        if (filter.subcategory && item.subcategory !== filter.subcategory) return false;
        return true;
      })
      .map((item) => ({
        ...item,
        wrong_count: item.error_count || item.error_attempts || 1,
        consecutive_optimal_streak: item.is_resolved ? 1 : 0,
        question: questionBank.getById(item.question_id) || null
      }));
  }

  async function getBookmarkedQuestions() {
    const rawBookmarks = await getBookmarks({ dbName: effectiveDbName });
    const filtered = isTechnicalTestMode
      ? rawBookmarks
      : rawBookmarks.filter((b) => !String(b.question_id || '').startsWith('SKD-FIXTURE-'));
    return filtered.map((b) => {
      const q = questionBank.getById(b.question_id) || null;
      return {
        ...b,
        category: q ? q.category : 'UMUM',
        subcategory: q ? q.subcategory : 'umum',
        question: q
      };
    });
  }

  async function findInterruptedLearningSessions() {
    const allSessions = await getAllSessions({ dbName: effectiveDbName });
    return allSessions.filter((s) => s && s.mode === 'learning' && s.status === 'in_progress');
  }

  async function resumeLearningDrill(sessionId) {
    const found = await getSession(sessionId, { dbName: effectiveDbName });
    if (!found || !found.session) {
      throw new Error(`Sesi latihan "${sessionId}" tidak ditemukan.`);
    }
    const sess = found.session;
    const snapQuestions = Array.isArray(sess.question_snapshot) ? sess.question_snapshot : [];
    const bookmarks = await getBookmarks({ dbName: effectiveDbName });
    const bookmarkedSet = new Set(bookmarks.map((b) => b.question_id));

    const drillMeta = sess.config_snapshot?.learning_drill || {};
    const restoredDrafts = new Map();
    const restoredConfirmed = new Map();
    for (const att of found.attempts || []) {
      if (att && typeof att.question_id === 'string' && att.option_id) {
        restoredDrafts.set(att.question_id, att.option_id);
        restoredConfirmed.set(att.question_id, att);
      }
    }
    const firstUnconfirmedIndex = snapQuestions.findIndex((q) => !restoredConfirmed.has(q.id));
    activeDrill = {
      session: sess,
      questions: snapQuestions,
      selectionStrategy: sess.selection_strategy || drillMeta.selection_strategy || 'sequential',
      currentIndex: firstUnconfirmedIndex >= 0 ? firstUnconfirmedIndex : 0,
      requestedCount: drillMeta.requested_count || snapQuestions.length,
      availableCount: drillMeta.available_count || snapQuestions.length,
      isPartial: Boolean(drillMeta.is_partial),
      availabilityNotice: `${snapQuestions.length} soal tersedia untuk filter ini`,
      timerEnabled: Boolean(sess.timer_enabled),
      durationMinutes: drillMeta.duration_minutes || null,
      draftOptionsByQuestionId: restoredDrafts,
      confirmedAttemptsByQuestionId: restoredConfirmed,
      bookmarkedQuestionIds: bookmarkedSet,
      questionShownAtMs: Date.now()
    };

    return getDrillSummaryState();
  }

  async function exportQuestionBankJson() {
    const allQuestions = questionBank.filterQuestions({ includeNonReleased: true });
    return {
      schema_version: 2,
      pack_id: isTechnicalTestMode ? 'kisilatih-test-export' : 'kisilatih-personal-export',
      pack_version: 1,
      exported_at: new Date().toISOString(),
      question_count: allQuestions.length,
      questions: allQuestions
    };
  }

  return {
    dbName: effectiveDbName,
    isTechnicalTestMode,
    isImportInProgress: () => importInProgress,
    setMasteryThresholds,
    getMasteryThresholds,
    loadPersistedBankFromIndexedDB,
    importAndPersistQuestionBank,
    previewAvailableQuestions,
    startLearningDrill,
    selectDraftOption,
    confirmAnswer,
    getQuestionViewState,
    navigateToQuestionIndex,
    toggleQuestionBookmark,
    getDrillSummaryState,
    finishLearningDrill,
    reviewFinishedDrill,
    getLearningAnalytics,
    getErrorBankItems,
    getBookmarkedQuestions,
    findInterruptedLearningSessions,
    resumeLearningDrill,
    exportQuestionBankJson,
    exportLearningProgressJson: () => exportLearningProgressJson({ dbName: effectiveDbName }),
    importLearningProgressJson: async (payload, opts = {}) => {
      const res = await importLearningProgressJson(payload, {
        ...opts,
        dbName: effectiveDbName,
        excludeTechnicalFixtures: !isTechnicalTestMode
      });
      const activeErrorBank = await getErrorBankItems({ status: 'active' });
      return {
        ...res,
        restored_error_bank: activeErrorBank.length
      };
    },
    getSession: (sessionId) => getSession(sessionId, { dbName: effectiveDbName })
  };
}

/**
 * Persistent storage key used to remember the active learning environment mode
 * ('real' | 'technical_test') across page refreshes and browser restarts.
 */
export const ACTIVE_MODE_STORAGE_KEY = 'kisilatih_active_mode_v1';

/**
 * Safely reads the persisted active mode ('real' | 'technical_test') from storage.
 *
 * @param { Pick<Storage, 'getItem'> | null } [storage]
 * @returns {'real' | 'technical_test'}
 */
export function readPersistedActiveMode(storage = undefined) {
  try {
    const targetStorage =
      storage !== undefined
        ? storage
        : typeof globalThis !== 'undefined' && globalThis.localStorage
          ? globalThis.localStorage
          : null;
    if (!targetStorage || typeof targetStorage.getItem !== 'function') {
      return 'real';
    }
    const raw = targetStorage.getItem(ACTIVE_MODE_STORAGE_KEY);
    return raw === 'technical_test' ? 'technical_test' : 'real';
  } catch (_err) {
    return 'real';
  }
}

/**
 * Safely persists the active mode ('real' | 'technical_test') to storage.
 *
 * @param {'real' | 'technical_test'} mode
 * @param { Pick<Storage, 'setItem'> | null } [storage]
 * @returns {'real' | 'technical_test'}
 */
export function writePersistedActiveMode(mode, storage = undefined) {
  const normalized = mode === 'technical_test' ? 'technical_test' : 'real';
  try {
    const targetStorage =
      storage !== undefined
        ? storage
        : typeof globalThis !== 'undefined' && globalThis.localStorage
          ? globalThis.localStorage
          : null;
    if (targetStorage && typeof targetStorage.setItem === 'function') {
      targetStorage.setItem(ACTIVE_MODE_STORAGE_KEY, normalized);
    }
  } catch (_err) {
    // Ignore storage quota or security errors in restricted environments
  }
  return normalized;
}

/**
 * Isolated Learning Environment Manager (FIX-M3-02 & Revision 7 P0)
 *
 * Manages strict separation between:
 * - Real Personal Learning Mode (`REAL_DB_NAME = 'kisilatih_db'`)
 * - Technical Test Mode (`TECHNICAL_TEST_DB_NAME = 'kisilatih-test'`)
 *
 * Entering, refreshing, or exiting Technical Test Mode never modifies or deletes personal
 * learning data in `kisilatih_db` OR existing test progress in `kisilatih-test`, and
 * fixture records in `kisilatih-test` never leak into real Learning Bank, Exam Bank,
 * mastery analytics, Error Bank, bookmarks, or history.
 *
 * @param {{
 *   realDbName?: string,
 *   testDbName?: string,
 *   initialRealQuestions?: Array<object>,
 *   fixtureQuestions?: Array<object>,
 *   masteryThresholds?: { per_subcategory?: number, per_category?: number },
 *   storage?: Pick<Storage, 'getItem' | 'setItem'> | null,
 *   persistModePreference?: boolean,
 *   initialMode?: 'real' | 'technical_test'
 * }} [options]
 */
export function createIsolatedLearningEnvironment(options = {}) {
  const realDbName = options.realDbName || REAL_DB_NAME;
  const testDbName = options.testDbName || TECHNICAL_TEST_DB_NAME;
  const persistModePreference = options.persistModePreference !== false;
  const modeStorage =
    options.storage !== undefined
      ? options.storage
      : typeof globalThis !== 'undefined' && globalThis.localStorage
        ? globalThis.localStorage
        : null;

  const initialFixturePool = Array.isArray(options.fixtureQuestions)
    ? structuredClone(options.fixtureQuestions)
    : [];

  const realBank = createQuestionBank(
    (options.initialRealQuestions || []).filter((q) => !isTechnicalFixtureQuestion(q))
  );
  const testBank = createQuestionBank(initialFixturePool);

  const realController = createLearningModeController({
    questionBank: realBank,
    dbName: realDbName,
    isTechnicalTestMode: false,
    masteryThresholds: options.masteryThresholds
  });

  const testController = createLearningModeController({
    questionBank: testBank,
    dbName: testDbName,
    isTechnicalTestMode: true,
    masteryThresholds: options.masteryThresholds
  });

  const realExamController = createExamModeController({
    questionBank: realBank,
    dbName: realDbName,
    isTechnicalTestMode: false
  });

  const testExamController = createExamModeController({
    questionBank: testBank,
    dbName: testDbName,
    isTechnicalTestMode: true
  });

  let activeMode =
    options.initialMode === 'technical_test' || options.initialMode === 'real'
      ? options.initialMode
      : persistModePreference
        ? readPersistedActiveMode(modeStorage)
        : 'real';

  async function enterTechnicalTestMode(fixtureQuestionsToLoad = null) {
    // 1. Non-destructively load any existing persisted questions from kisilatih-test first
    await testController.loadPersistedBankFromIndexedDB();

    // 2. Determine which fixture questions need to be seeded (only missing IDs, never overwrite/replace)
    const candidateFixtures =
      Array.isArray(fixtureQuestionsToLoad) && fixtureQuestionsToLoad.length > 0
        ? fixtureQuestionsToLoad
        : initialFixturePool;

    const missingFixtures = candidateFixtures.filter(
      (q) => q && typeof q.id === 'string' && !testBank.getById(q.id)
    );

    if (missingFixtures.length > 0) {
      await testController.importAndPersistQuestionBank(missingFixtures, {
        mode: 'append',
        allowVersionUpgrade: true
      });
    } else if (testBank.size() > 0) {
      // Ensure any in-memory initial fixtures that aren't yet in IndexedDB are persisted via append
      const persistedRecords = await loadPersistedQuestionsFromDb({ dbName: testDbName });
      const persistedIdSet = new Set(
        (persistedRecords || []).map((q) => q.id)
      );
      const unpersistedInMemory = testBank
        .filterQuestions({ includeNonReleased: true })
        .filter((q) => !persistedIdSet.has(q.id));
      if (unpersistedInMemory.length > 0) {
        await persistQuestionBankToDb(
          testBank.filterQuestions({ includeNonReleased: true }),
          { dbName: testDbName, mode: 'append' }
        );
      }
    }

    activeMode = 'technical_test';
    if (persistModePreference) {
      writePersistedActiveMode('technical_test', modeStorage);
      try {
        await setSetting(ACTIVE_MODE_STORAGE_KEY, 'technical_test', { dbName: realDbName });
        await setSetting(ACTIVE_MODE_STORAGE_KEY, 'technical_test', { dbName: testDbName });
      } catch (_err) {
        // Ignore IndexedDB setting sync errors
      }
    }

    return {
      mode: activeMode,
      is_technical_test_mode: true,
      active_db_name: testDbName,
      real_db_name: realDbName
    };
  }

  function exitTechnicalTestMode() {
    activeMode = 'real';
    if (persistModePreference) {
      writePersistedActiveMode('real', modeStorage);
      Promise.all([
        setSetting(ACTIVE_MODE_STORAGE_KEY, 'real', { dbName: realDbName }),
        setSetting(ACTIVE_MODE_STORAGE_KEY, 'real', { dbName: testDbName })
      ]).catch(() => {});
    }
    return {
      mode: activeMode,
      is_technical_test_mode: false,
      active_db_name: realDbName,
      real_db_name: realDbName
    };
  }

  async function initializeEnvironment(fixtureQuestionsToLoad = null) {
    await realController.loadPersistedBankFromIndexedDB();
    await testController.loadPersistedBankFromIndexedDB();

    if (persistModePreference && !options.initialMode) {
      const localMode = readPersistedActiveMode(modeStorage);
      if (localMode === 'technical_test') {
        activeMode = 'technical_test';
      } else {
        try {
          const idbRealMode = await getSetting(ACTIVE_MODE_STORAGE_KEY, { dbName: realDbName });
          const idbTestMode = await getSetting(ACTIVE_MODE_STORAGE_KEY, { dbName: testDbName });
          if (idbRealMode === 'technical_test' || idbTestMode === 'technical_test') {
            activeMode = 'technical_test';
            writePersistedActiveMode('technical_test', modeStorage);
          } else {
            activeMode = 'real';
          }
        } catch (_err) {
          activeMode = localMode;
        }
      }
    }

    if (activeMode === 'technical_test') {
      await enterTechnicalTestMode(fixtureQuestionsToLoad);
    }

    return {
      mode: activeMode,
      is_technical_test_mode: activeMode === 'technical_test',
      active_db_name: activeMode === 'technical_test' ? testDbName : realDbName,
      real_db_name: realDbName,
      test_db_name: testDbName
    };
  }

  function getActiveController() {
    return activeMode === 'technical_test' ? testController : realController;
  }

  function getActiveExamController() {
    return activeMode === 'technical_test' ? testExamController : realExamController;
  }

  function getActiveQuestionBank() {
    return activeMode === 'technical_test' ? testBank : realBank;
  }

  return {
    realBank,
    testBank,
    realController,
    testController,
    realExamController,
    testExamController,
    isTechnicalTestModeActive: () => activeMode === 'technical_test',
    getActiveMode: () => activeMode,
    getActiveController,
    getActiveExamController,
    getActiveQuestionBank,
    enterTechnicalTestMode,
    exitTechnicalTestMode,
    initializeEnvironment
  };
}

