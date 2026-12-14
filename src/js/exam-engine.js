/**
 * KisiLatih — M4 CAT Exam Simulation Engine (Simulasi CAT SKD CPNS)
 *
 * Implements:
 * - Official SKD CAT composition (110 questions: 30 TWK, 35 TIU, 45 TKP; 100 minutes)
 *   plus Proportional/Fixture CAT Simulation when full 110-question released bank is not yet loaded.
 * - Strict exclusion of non-kisi / additional practice questions (is_official_kisi === true, bank includes 'exam').
 * - Configurable examination duration (default 100 minutes for full CAT, or configurable 1–180 minutes).
 * - Immediate write-through answer saving & answer clearing (option_id = 'A'..'E' or null).
 * - Question navigation palette with answer status indicators (answered, unanswered, flagged, current).
 * - Persistent flagged / ragu-ragu question tracking in IndexedDB settings store.
 * - Countdown timer with automatic submission on deadline expiry (isExpired).
 * - Active exam session recovery after refresh or browser restart (recoverActiveExamSession).
 * - Score breakdown (TWK, TIU, TKP, Total), per-subtest passing grade evaluation,
 *   post-exam review with unlocked explanations, and historical exam results.
 * - Explicit provisional regulatory verification status (KepmenPANRB No. 321/2024; 2026 provisional).
 */

import { validateExamConfig } from './exam-config.js';
import {
  getRemainingMs,
  isExpired
} from './timer-engine.js';
import {
  DB_NAME,
  createSession,
  saveAnswer,
  finalizeSession,
  recoverActiveExamSession,
  getSession,
  getAllSessions,
  getAllAttempts,
  getSetting,
  setSetting
} from './session-store.js';
import {
  renderFiguralSpecToSvgString,
  renderOptionVisualSvg,
  describeFiguralSpecKeyFree,
  describeOptionVisualKeyFree
} from './figural-renderer.js';
import { OFFICIAL_SUBCATEGORIES } from './question-validator.js';

export const DEFAULT_EXAM_CONFIG = Object.freeze({
  schema_version: 1,
  config_version: 'skd-2026-v1',
  verification_status:
    'provisional — KepmenPANRB No. 674/2026 verified against JDIH MENPAN PDF (110 soal, 100 menit, TWK 65 / TIU 80 / TKP 166, subkategori resmi); Surat BKN 7758 direct PDF remains provisional/unverified',
  regulatory_reference: 'KepmenPANRB No. 674/2026 (Terverifikasi) · Surat BKN 7758 (Provisional)',
  regulation: {
    name: 'KepmenPANRB No. 674/2026',
    verified_date: '2026-12-11',
    framework: 'PermenPANRB No. 18/2026'
  },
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
    max_total: 550
  }
});

const OFFICIAL_SUBTEST_TARGETS = Object.freeze({
  TWK: { count: 30, passing_grade: 65, max_score: 150 },
  TIU: { count: 35, passing_grade: 80, max_score: 175 },
  TKP: { count: 45, passing_grade: 166, max_score: 225 }
});

/**
 * Formats milliseconds into HH:MM:SS or MM:SS countdown string.
 * @param {number} remainingMs
 * @returns {string}
 */
export function formatExamCountdown(remainingMs) {
  const safeMs = Math.max(0, Math.floor(Number(remainingMs) || 0));
  const totalSec = Math.ceil(safeMs / 1000);
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

/**
 * Deterministic shuffle using a numeric seed or fallback LCG.
 * @param {Array<any>} items
 * @param {number} [seed]
 * @returns {Array<any>}
 */
function shuffleItems(items, seed) {
  const copy = [...items];
  let state = typeof seed === 'number' && Number.isFinite(seed)
    ? (seed >>> 0) || 1
    : Date.now() >>> 0;
  const nextRand = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(nextRand() * (i + 1));
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy;
}

/**
 * Normalizes the stored `session` / `result_snapshot` score shape into a consistent
 * breakdown object with per-subtest passing grades and max scores.
 *
 * @param {object} session
 * @returns {object}
 */
function buildNormalizedFinalScore(session) {
  const snap = session?.result_snapshot || {};
  const subtestConfigs = Array.isArray(session?.config_snapshot?.subtests)
    ? session.config_snapshot.subtests
    : DEFAULT_EXAM_CONFIG.subtests;

  const subtestConfigByCode = new Map(subtestConfigs.map((s) => [s.code, s]));

  const twkCfg = subtestConfigByCode.get('TWK') || OFFICIAL_SUBTEST_TARGETS.TWK;
  const tiuCfg = subtestConfigByCode.get('TIU') || OFFICIAL_SUBTEST_TARGETS.TIU;
  const tkpCfg = subtestConfigByCode.get('TKP') || OFFICIAL_SUBTEST_TARGETS.TKP;

  const twkScore = snap.twk ?? session?.score_twk ?? 0;
  const tiuScore = snap.tiu ?? session?.score_tiu ?? 0;
  const tkpScore = snap.tkp ?? session?.score_tkp ?? 0;
  const totalScore = snap.total ?? session?.score_total ?? (twkScore + tiuScore + tkpScore);

  const passedTwk = Boolean(snap.passed_twk ?? session?.passed_twk ?? (twkScore >= twkCfg.passing_grade));
  const passedTiu = Boolean(snap.passed_tiu ?? session?.passed_tiu ?? (tiuScore >= tiuCfg.passing_grade));
  const passedTkp = Boolean(snap.passed_tkp ?? session?.passed_tkp ?? (tkpScore >= tkpCfg.passing_grade));
  const overallPassed =
    snap.passed_overall !== undefined && snap.passed_overall !== null
      ? Boolean(snap.passed_overall)
      : passedTwk && passedTiu && passedTkp;

  return {
    total_score: totalScore,
    overall_passed: overallPassed,
    subtests: {
      TWK: {
        score: twkScore,
        passing_grade: twkCfg.passing_grade,
        max_score: twkCfg.max_score ?? twkCfg.count * 5,
        passed: passedTwk
      },
      TIU: {
        score: tiuScore,
        passing_grade: tiuCfg.passing_grade,
        max_score: tiuCfg.max_score ?? tiuCfg.count * 5,
        passed: passedTiu
      },
      TKP: {
        score: tkpScore,
        passing_grade: tkpCfg.passing_grade,
        max_score: tkpCfg.max_score ?? tkpCfg.count * 5,
        passed: passedTkp
      }
    }
  };
}

/**
 * Build a validated SKD exam config snapshot matching the selected question counts
 * and custom duration while preserving provisional verification status and max_total = 550
 * (required by validateExamConfig in exam-config.js).
 *
 * @param {object} params
 * @param {number} params.twkCount
 * @param {number} params.tiuCount
 * @param {number} params.tkpCount
 * @param {number} [params.durationMinutes]
 * @param {string} [params.simulationProfile]
 * @returns {object}
 */
export function buildExamConfigSnapshot({
  twkCount,
  tiuCount,
  tkpCount,
  durationMinutes,
  simulationProfile = 'auto'
}) {
  const isFullOfficial =
    twkCount === OFFICIAL_SUBTEST_TARGETS.TWK.count &&
    tiuCount === OFFICIAL_SUBTEST_TARGETS.TIU.count &&
    tkpCount === OFFICIAL_SUBTEST_TARGETS.TKP.count;

  const totalQuestions = twkCount + tiuCount + tkpCount;
  const resolvedDuration = Number.isInteger(durationMinutes) && durationMinutes > 0
    ? durationMinutes
    : (isFullOfficial ? DEFAULT_EXAM_CONFIG.exam.duration_minutes : Math.max(10, totalQuestions * 2));

  const computePassingGrade = (code, count) => {
    const official = OFFICIAL_SUBTEST_TARGETS[code];
    if (count === official.count) {
      return official.passing_grade;
    }
    return Math.max(1, Math.round((count / official.count) * official.passing_grade));
  };

  const configSnapshot = {
    ...structuredClone(DEFAULT_EXAM_CONFIG),
    verification_status: DEFAULT_EXAM_CONFIG.verification_status,
    simulation_profile:
      simulationProfile === 'fixed-cat' || simulationProfile === 'random-cat'
        ? simulationProfile
        : isFullOfficial
          ? 'full-skd-110'
          : (simulationProfile || 'proportional-cat'),
    is_full_official_110: isFullOfficial,
    exam: {
      ...DEFAULT_EXAM_CONFIG.exam,
      total_questions: totalQuestions,
      duration_minutes: resolvedDuration
    },
    subtests: [
      {
        ...DEFAULT_EXAM_CONFIG.subtests[0],
        code: 'TWK',
        count: twkCount,
        passing_grade: computePassingGrade('TWK', twkCount),
        max_score: twkCount * 5
      },
      {
        ...DEFAULT_EXAM_CONFIG.subtests[1],
        code: 'TIU',
        count: tiuCount,
        passing_grade: computePassingGrade('TIU', tiuCount),
        max_score: tiuCount * 5
      },
      {
        ...DEFAULT_EXAM_CONFIG.subtests[2],
        code: 'TKP',
        count: tkpCount,
        passing_grade: computePassingGrade('TKP', tkpCount),
        max_score: tkpCount * 5
      }
    ],
    scoring: {
      ...DEFAULT_EXAM_CONFIG.scoring,
      max_total: 550
    }
  };

  validateExamConfig(configSnapshot);
  return configSnapshot;
}

/**
 * Format a question for active exam display (strictly excludes answer keys, weights, and explanations).
 */
function formatActiveExamQuestionView(q, index, selectedOption, isFlagged) {
  let figuralSvg = null;
  let figuralAlt = null;
  const rawSpec = q.figure?.spec || q.content?.figure?.spec || q.content?.figure || null;
  if (rawSpec) {
    try {
      figuralAlt = describeFiguralSpecKeyFree(rawSpec, { prefix: `Gambar soal nomor ${index + 1}` });
      figuralSvg = renderFiguralSpecToSvgString(rawSpec, { ariaLabel: figuralAlt });
    } catch {
      figuralSvg = null;
      figuralAlt = null;
    }
  }

  return {
    index,
    number: index + 1,
    id: q.id,
    version: q.version,
    category: q.category,
    subcategory: q.subcategory,
    difficulty: q.difficulty,
    stem: q.question || q.content?.stem || '',
    question_math: q.question_math || null,
    table: q.table ? structuredClone(q.table) : null,
    figural_svg: figuralSvg,
    figural_alt: figuralAlt,
    options: (q.options || []).map((opt) => {
      const optId = opt.option_id || opt.id;
      let optSvg = null;
      let optAlt = null;
      try {
        optSvg = renderOptionVisualSvg(opt);
        optAlt = optSvg ? describeOptionVisualKeyFree(opt) : null;
      } catch {
        optSvg = null;
        optAlt = null;
      }
      return {
        id: optId,
        option_id: optId,
        text: opt.text || '',
        figural_svg: optSvg,
        figural_alt: optAlt
      };
    }),
    selected_option: selectedOption || null,
    is_flagged: Boolean(isFlagged)
  };
}

export const MAX_FIXED_CAT_PACKAGES = 10;

/**
 * Deterministically partitions the eligible official-kisi main bank into up to 10
 * complete non-overlapping Fixed CAT packages (each 30 TWK, 35 TIU, 45 TKP = 110 questions).
 *
 * @param {{ TWK: Array<object>, TIU: Array<object>, TKP: Array<object> }} byCategory
 * @param {number} [maxPackages=10]
 */
export function buildFixedCatPackages(byCategory, maxPackages = MAX_FIXED_CAT_PACKAGES) {
  const sortStable = (arr) =>
    [...(Array.isArray(arr) ? arr : [])].sort((a, b) =>
      String(a?.id || '').localeCompare(String(b?.id || ''))
    );

  const sortedTwk = sortStable(byCategory?.TWK);
  const sortedTiu = sortStable(byCategory?.TIU);
  const sortedTkp = sortStable(byCategory?.TKP);

  const packages = [];
  for (let i = 0; i < maxPackages; i += 1) {
    const pkgNum = i + 1;
    const twkSlice = sortedTwk.slice(
      i * OFFICIAL_SUBTEST_TARGETS.TWK.count,
      (i + 1) * OFFICIAL_SUBTEST_TARGETS.TWK.count
    );
    const tiuSlice = sortedTiu.slice(
      i * OFFICIAL_SUBTEST_TARGETS.TIU.count,
      (i + 1) * OFFICIAL_SUBTEST_TARGETS.TIU.count
    );
    const tkpSlice = sortedTkp.slice(
      i * OFFICIAL_SUBTEST_TARGETS.TKP.count,
      (i + 1) * OFFICIAL_SUBTEST_TARGETS.TKP.count
    );

    const unlocked =
      twkSlice.length === OFFICIAL_SUBTEST_TARGETS.TWK.count &&
      tiuSlice.length === OFFICIAL_SUBTEST_TARGETS.TIU.count &&
      tkpSlice.length === OFFICIAL_SUBTEST_TARGETS.TKP.count;

    packages.push({
      package_number: pkgNum,
      pack_id: `skd-cat-fixed-pkg-${pkgNum}`,
      label: `Fixed CAT — Paket ${pkgNum}`,
      unlocked,
      available_counts: {
        TWK: twkSlice.length,
        TIU: tiuSlice.length,
        TKP: tkpSlice.length,
        total: twkSlice.length + tiuSlice.length + tkpSlice.length
      },
      required_counts: {
        TWK: OFFICIAL_SUBTEST_TARGETS.TWK.count,
        TIU: OFFICIAL_SUBTEST_TARGETS.TIU.count,
        TKP: OFFICIAL_SUBTEST_TARGETS.TKP.count,
        total: 110
      },
      twk: unlocked ? twkSlice : [],
      tiu: unlocked ? tiuSlice : [],
      tkp: unlocked ? tkpSlice : []
    });
  }

  return packages;
}

/**
 * Create an M4 CAT Exam Mode controller bound to a question bank and IndexedDB database.
 *
 * @param {object} options
 * @param {object} options.questionBank
 * @param {string} [options.dbName]
 * @param {boolean} [options.isTechnicalTestMode]
 */
export function createExamModeController({
  questionBank,
  dbName = DB_NAME,
  isTechnicalTestMode = false
} = {}) {
  if (!questionBank) {
    throw new Error('createExamModeController requires a questionBank instance.');
  }

  let activeExam = null;

  function getFlagsSettingKey(sessionId) {
    return `exam_flags_${sessionId}`;
  }

  function getIndexSettingKey(sessionId) {
    return `exam_current_index_${sessionId}`;
  }

  function getMetaSettingKey(sessionId) {
    return `exam_meta_${sessionId}`;
  }

  async function loadSessionAnswersMap(sessionId) {
    const allAttempts = await getAllAttempts({ dbName });
    const answersByQuestionId = new Map();
    for (const a of allAttempts) {
      if (a && a.session_id === sessionId && a.question_id) {
        if (a.option_id === null || a.option_id === undefined) {
          answersByQuestionId.delete(a.question_id);
        } else {
          answersByQuestionId.set(a.question_id, a.option_id);
        }
      }
    }
    return answersByQuestionId;
  }

  async function loadPreviouslyAttemptedQuestionIds() {
    const allAttempts = await getAllAttempts({ dbName });
    const attempted = new Set();
    for (const a of allAttempts) {
      if (a && a.question_id && a.option_id !== null && a.option_id !== undefined) {
        attempted.add(a.question_id);
      }
    }
    return attempted;
  }

  function sampleWithUnseenPreference(pool, count, attemptedIds, preferUnseen, seed) {
    if (!preferUnseen) {
      return shuffleItems(pool, seed).slice(0, count);
    }
    const unseen = pool.filter((q) => !attemptedIds.has(q.id));
    const seen = pool.filter((q) => attemptedIds.has(q.id));
    const pickedUnseen = shuffleItems(unseen, seed).slice(0, count);
    if (pickedUnseen.length >= count) {
      return pickedUnseen;
    }
    const shortfall = count - pickedUnseen.length;
    const pickedSeen = shuffleItems(seen, seed !== undefined ? seed + 97 : undefined).slice(0, shortfall);
    return [...pickedUnseen, ...pickedSeen];
  }

  /**
   * Retrieve all eligible official CAT exam questions from the active question bank.
   * Excludes any non-kisi / additional spatial questions (`is_official_kisi === false`)
   * and excludes technical fixture IDs (`SKD-FIXTURE-*`) when not in Technical Test Mode.
   */
  function getEligibleExamPool() {
    const rawExamQuestions = questionBank.getExamBankQuestions();
    const filtered = rawExamQuestions.filter((q) => {
      if (q.is_official_kisi !== true) return false;
      if (!Array.isArray(q.bank) || !q.bank.includes('exam')) return false;
      if (q.bank.includes('additional')) return false;
      const officialSubcats = OFFICIAL_SUBCATEGORIES[q.category];
      if (officialSubcats && !officialSubcats.has(q.subcategory)) return false;
      if (!isTechnicalTestMode && q.is_Select_Fixture === true) return false;
      if (!isTechnicalTestMode && String(q.id).startsWith('SKD-FIXTURE-')) return false;
      return true;
    });

    const byCategory = {
      TWK: filtered.filter((q) => q.category === 'TWK'),
      TIU: filtered.filter((q) => q.category === 'TIU'),
      TKP: filtered.filter((q) => q.category === 'TKP')
    };

    return {
      all: filtered,
      byCategory
    };
  }

  /**
   * Preview CAT exam availability in the current mode (Personal Learning Mode vs Technical Test Mode),
   * including Fixed CAT (10 non-overlapping packages) and Random CAT (110-question) readiness.
   */
  function previewExamAvailability() {
    const { all, byCategory } = getEligibleExamPool();
    const twkAvailable = byCategory.TWK.length;
    const tiuAvailable = byCategory.TIU.length;
    const tkpAvailable = byCategory.TKP.length;

    const full110Ready =
      twkAvailable >= OFFICIAL_SUBTEST_TARGETS.TWK.count &&
      tiuAvailable >= OFFICIAL_SUBTEST_TARGETS.TIU.count &&
      tkpAvailable >= OFFICIAL_SUBTEST_TARGETS.TKP.count;

    const proportionalReady =
      twkAvailable >= 1 &&
      tiuAvailable >= 1 &&
      tkpAvailable >= 1;

    const fixedPackages = buildFixedCatPackages(byCategory, MAX_FIXED_CAT_PACKAGES);
    const unlockedFixedCount = fixedPackages.filter((p) => p.unlocked).length;

    const selectedCounts = full110Ready
      ? {
          TWK: OFFICIAL_SUBTEST_TARGETS.TWK.count,
          TIU: OFFICIAL_SUBTEST_TARGETS.TIU.count,
          TKP: OFFICIAL_SUBTEST_TARGETS.TKP.count
        }
      : {
          TWK: Math.min(twkAvailable, OFFICIAL_SUBTEST_TARGETS.TWK.count),
          TIU: Math.min(tiuAvailable, OFFICIAL_SUBTEST_TARGETS.TIU.count),
          TKP: Math.min(tkpAvailable, OFFICIAL_SUBTEST_TARGETS.TKP.count)
        };

    const totalSelected = selectedCounts.TWK + selectedCounts.TIU + selectedCounts.TKP;

    return {
      can_start: full110Ready || proportionalReady,
      full_110_ready: full110Ready,
      random_cat_ready: full110Ready,
      unlocked_fixed_cat_count: unlockedFixedCount,
      fixed_cat_packages: fixedPackages.map((p) => ({
        package_number: p.package_number,
        pack_id: p.pack_id,
        label: p.label,
        unlocked: p.unlocked,
        available_counts: p.available_counts,
        required_counts: p.required_counts
      })),
      proportional_ready: proportionalReady,
      is_technical_test_mode: isTechnicalTestMode,
      verification_status: DEFAULT_EXAM_CONFIG.verification_status,
      regulatory_reference: DEFAULT_EXAM_CONFIG.regulatory_reference,
      available_counts: {
        TWK: twkAvailable,
        TIU: tiuAvailable,
        TKP: tkpAvailable,
        total: all.length
      },
      official_targets: {
        TWK: OFFICIAL_SUBTEST_TARGETS.TWK.count,
        TIU: OFFICIAL_SUBTEST_TARGETS.TIU.count,
        TKP: OFFICIAL_SUBTEST_TARGETS.TKP.count,
        total: 110,
        duration_minutes: 100
      },
      recommended_simulation: {
        profile: full110Ready ? 'full-skd-110' : 'proportional-cat',
        counts: selectedCounts,
        total_questions: totalSelected,
        default_duration_minutes: full110Ready ? 100 : Math.max(10, totalSelected * 2)
      }
    };
  }

  /**
   * Recover an active in-progress CAT exam session on application startup or refresh.
   * If the deadline has already passed while the browser was closed, atomically auto-finalizes it.
   */
  async function recoverExamSessionOnStartup({ nowMs = Date.now() } = {}) {
    const recovery = await recoverActiveExamSession({ nowMs }, { dbName });

    if (recovery.status === 'none') {
      activeExam = null;
      return { status: 'none', session: null };
    }

    if (recovery.status === 'auto_finalized' || recovery.status === 'expired_auto_finalized') {
      activeExam = null;
      return {
        status: 'expired_auto_finalized',
        session: recovery.session,
        final_score: buildNormalizedFinalScore(recovery.session)
      };
    }

    const session = recovery.session;
    const answersByQuestionId = new Map();
    const attempts = Array.isArray(recovery.attempts)
      ? recovery.attempts
      : (await getAllAttempts({ dbName })).filter((a) => a.session_id === session.session_id);

    for (const ans of attempts) {
      if (ans && ans.question_id) {
        if (ans.option_id === null || ans.option_id === undefined) {
          answersByQuestionId.delete(ans.question_id);
        } else {
          answersByQuestionId.set(ans.question_id, ans.option_id);
        }
      }
    }

    const storedFlags = await getSetting(getFlagsSettingKey(session.session_id), { dbName });
    const storedIndex = await getSetting(getIndexSettingKey(session.session_id), { dbName });
    const storedMeta = await getSetting(getMetaSettingKey(session.session_id), { dbName });

    const flaggedSet = new Set(Array.isArray(storedFlags) ? storedFlags : []);
    const maxIdx = Math.max(0, (session.question_snapshot?.length || 1) - 1);
    const currentIndex = Number.isInteger(storedIndex)
      ? Math.min(Math.max(0, storedIndex), maxIdx)
      : 0;

    activeExam = {
      session,
      currentIndex,
      answersByQuestionId,
      flaggedQuestionIds: flaggedSet,
      catMetadata: storedMeta && typeof storedMeta === 'object' ? storedMeta : null
    };

    return {
      status: 'active',
      session,
      remaining_ms: recovery.remaining_ms,
      remaining_formatted: formatExamCountdown(recovery.remaining_ms)
    };
  }

  /**
   * Start a new M4 CAT exam simulation session.
   * Supports:
   * - `fixed-cat` (with `packageNumber: 1..10` — 10 non-overlapping 110-question packages)
   * - `random-cat` / `full-skd-110` (110-question random sampling with `preferUnseen: true` & disclosure)
   * - `proportional-cat` (proportional preview when bank < 110)
   * - `auto` (selects `random-cat` if >= 110 ready, else `proportional-cat`)
   */
  async function startExamSession({
    durationMinutes,
    simulationProfile = 'auto',
    packageNumber = 1,
    preferUnseen = true,
    startedAtMs = Date.now(),
    sessionId,
    seed
  } = {}) {
    const availability = previewExamAvailability();
    if (!availability.can_start) {
      throw new Error(
        'Simulasi CAT belum dapat dimulai karena bank soal resmi yang berstatus released belum memiliki minimal 1 soal pada masing-masing subtes (TWK, TIU, TKP).'
      );
    }

    const { byCategory } = getEligibleExamPool();
    const previouslyAttemptedIds = await loadPreviouslyAttemptedQuestionIds();

    let selectedTwk = [];
    let selectedTiu = [];
    let selectedTkp = [];
    let resolvedProfile = 'proportional-cat';
    let packId = 'skd-cat-proportional';
    let fixedPackageNumber = null;

    if (simulationProfile === 'fixed-cat') {
      const pkgNum = Number(packageNumber);
      if (!Number.isInteger(pkgNum) || pkgNum < 1 || pkgNum > MAX_FIXED_CAT_PACKAGES) {
        throw new Error(
          `Nomor paket Fixed CAT tidak valid: ${packageNumber}. Harus berupa bilangan bulat 1 sampai ${MAX_FIXED_CAT_PACKAGES}.`
        );
      }
      const fixedPackages = buildFixedCatPackages(byCategory, MAX_FIXED_CAT_PACKAGES);
      const targetPkg = fixedPackages[pkgNum - 1];
      if (!targetPkg || !targetPkg.unlocked) {
        throw new Error(
          `Paket Fixed CAT ${pkgNum} belum terbuka karena membutuhkan 30 TWK, 35 TIU, dan 45 TKP resmi berstatus released pada slot paket ini (tersedia: TWK=${targetPkg?.available_counts?.TWK || 0}, TIU=${targetPkg?.available_counts?.TIU || 0}, TKP=${targetPkg?.available_counts?.TKP || 0}).`
        );
      }
      selectedTwk = targetPkg.twk;
      selectedTiu = targetPkg.tiu;
      selectedTkp = targetPkg.tkp;
      resolvedProfile = 'fixed-cat';
      packId = targetPkg.pack_id;
      fixedPackageNumber = pkgNum;
    } else {
      const isFull110Request =
        simulationProfile === 'full-skd-110' || simulationProfile === 'random-cat';
      if (isFull110Request && !availability.full_110_ready) {
        throw new Error(
          `Simulasi CAT Penuh 110 Soal membutuhkan minimal 30 TWK, 35 TIU, dan 45 TKP berstatus released (tersedia: TWK=${availability.available_counts.TWK}, TIU=${availability.available_counts.TIU}, TKP=${availability.available_counts.TKP}).`
        );
      }

      const useFull110 =
        isFull110Request || (simulationProfile === 'auto' && availability.full_110_ready);

      const mini = simulationProfile === 'mini-cat';
      if (mini) {
        if (byCategory.TWK.length < 3 || byCategory.TIU.length < 3 || byCategory.TKP.length < 5)
          throw new Error('Mini CAT membutuhkan 3 TWK, 3 TIU dan 5 TKP.');
        durationMinutes = 10;
      }
      const targetCounts = mini ? {TWK:3, TIU:3, TKP:5} : useFull110
        ? {
            TWK: OFFICIAL_SUBTEST_TARGETS.TWK.count,
            TIU: OFFICIAL_SUBTEST_TARGETS.TIU.count,
            TKP: OFFICIAL_SUBTEST_TARGETS.TKP.count
          }
        : availability.recommended_simulation.counts;

      const useUnseenPref = Boolean(preferUnseen);
      selectedTwk = sampleWithUnseenPreference(
        byCategory.TWK,
        targetCounts.TWK,
        previouslyAttemptedIds,
        useUnseenPref,
        seed !== undefined ? seed + 1 : undefined
      );
      selectedTiu = sampleWithUnseenPreference(
        byCategory.TIU,
        targetCounts.TIU,
        previouslyAttemptedIds,
        useUnseenPref,
        seed !== undefined ? seed + 2 : undefined
      );
      selectedTkp = sampleWithUnseenPreference(
        byCategory.TKP,
        targetCounts.TKP,
        previouslyAttemptedIds,
        useUnseenPref,
        seed !== undefined ? seed + 3 : undefined
      );

      resolvedProfile = mini ? "mini-cat" :
        simulationProfile === 'random-cat'
          ? 'random-cat'
          : useFull110
            ? 'full-skd-110'
            : 'proportional-cat';
      packId = mini ? "skd-mini-11" :
        resolvedProfile === 'random-cat'
          ? 'skd-cat-random-110'
          : useFull110
            ? 'skd-cat-110'
            : 'skd-cat-proportional';
    }

    // Order in canonical SKD CAT subtest sequence: TWK -> TIU -> TKP
    const questionSnapshot = [...selectedTwk, ...selectedTiu, ...selectedTkp].map((q) =>
      structuredClone(q)
    );

    // Guarantee zero duplicate IDs within the session
    const seenSessionIds = new Set();
    for (const q of questionSnapshot) {
      if (seenSessionIds.has(q.id)) {
        throw new Error(`Duplikasi soal terdeteksi pada sesi CAT: ${q.id}`);
      }
      seenSessionIds.add(q.id);
    }

    const previouslyAttemptedInSession = questionSnapshot
      .filter((q) => previouslyAttemptedIds.has(q.id))
      .map((q) => q.id);
    const unseenCount = questionSnapshot.length - previouslyAttemptedInSession.length;
    const previouslyAttemptedCount = previouslyAttemptedInSession.length;

    const previouslyAttemptedDisclosure =
      previouslyAttemptedCount > 0
        ? `Sesi ${resolvedProfile === 'fixed-cat' ? `Fixed CAT Paket ${fixedPackageNumber}` : resolvedProfile === 'mini-cat' ? 'Mini CAT' : 'Random CAT'} ini menyertakan ${previouslyAttemptedCount} soal yang pernah Anda kerjakan sebelumnya (${unseenCount} soal belum pernah dikerjakan + ${previouslyAttemptedCount} soal pernah dikerjakan).`
        : null;

    const catMetadata = {
      cat_mode: resolvedProfile,
      fixed_package_number: fixedPackageNumber,
      prefer_unseen: resolvedProfile === 'fixed-cat' ? false : Boolean(preferUnseen),
      unseen_count: unseenCount,
      previously_attempted_count: previouslyAttemptedCount,
      previously_attempted_question_ids: previouslyAttemptedInSession,
      previously_attempted_disclosure: previouslyAttemptedDisclosure
    };

    const configSnapshot = buildExamConfigSnapshot({
      twkCount: selectedTwk.length,
      tiuCount: selectedTiu.length,
      tkpCount: selectedTkp.length,
      durationMinutes,
      simulationProfile: resolvedProfile
    });

    const newSessionId =
      sessionId || `cat-exam-${startedAtMs}-${Math.random().toString(36).slice(2, 8)}`;

    const sessionRecord = await createSession(
      {
        session_id: newSessionId,
        mode: 'exam',
        pack_id: packId,
        pack_version: 1,
        config_snapshot: configSnapshot,
        question_snapshot: questionSnapshot,
        started_at: startedAtMs
      },
      { dbName }
    );

    await setSetting(getFlagsSettingKey(newSessionId), [], { dbName, nowMs: startedAtMs });
    await setSetting(getIndexSettingKey(newSessionId), 0, { dbName, nowMs: startedAtMs });
    await setSetting(getMetaSettingKey(newSessionId), catMetadata, { dbName, nowMs: startedAtMs });

    activeExam = {
      session: sessionRecord,
      currentIndex: 0,
      answersByQuestionId: new Map(),
      flaggedQuestionIds: new Set(),
      catMetadata
    };

    return getExamViewState(startedAtMs);
  }

  /**
   * Check whether the active exam timer has expired, and auto-submit if so.
   */
  async function checkAndAutoSubmitIfExpired(nowMs = Date.now()) {
    if (!activeExam || !activeExam.session) {
      return { expired: false };
    }
    const deadline = activeExam.session.deadline_timestamp;
    if (isExpired(deadline, nowMs)) {
      const finalized = await submitExamSession({ nowMs, isAutoSubmit: true });
      return {
        expired: true,
        result: finalized
      };
    }
    return { expired: false };
  }

  /**
   * Save, update, or clear an answer for a question during an active CAT exam.
   */
  async function saveExamAnswer(
    questionId,
    selectedOption,
    { nowMs = Date.now(), timeSpentSeconds = 0 } = {}
  ) {
    if (!activeExam || !activeExam.session) {
      throw new Error('Tidak ada sesi ujian CAT aktif.');
    }

    const expiryCheck = await checkAndAutoSubmitIfExpired(nowMs);
    if (expiryCheck.expired) {
      return {
        auto_submitted: true,
        result: expiryCheck.result
      };
    }

    const sessionId = activeExam.session.session_id;
    const normalizedOption =
      selectedOption === null || selectedOption === undefined || selectedOption === ''
        ? null
        : String(selectedOption);

    await saveAnswer(
      {
        session_id: sessionId,
        question_id: questionId,
        option_id: normalizedOption,
        time_spent_ms: Math.max(0, Math.round(Number(timeSpentSeconds) * 1000)),
        nowMs
      },
      { dbName }
    );

    if (normalizedOption === null) {
      activeExam.answersByQuestionId.delete(questionId);
    } else {
      activeExam.answersByQuestionId.set(questionId, normalizedOption);
    }

    return {
      auto_submitted: false,
      state: getExamViewState(nowMs)
    };
  }

  /**
   * Toggle flagged / ragu-ragu status on a question during an active CAT exam.
   */
  async function toggleExamFlag(questionId, { nowMs = Date.now() } = {}) {
    if (!activeExam || !activeExam.session) {
      throw new Error('Tidak ada sesi ujian CAT aktif.');
    }

    const questions = activeExam.session.question_snapshot || [];
    const targetId = questionId || questions[activeExam.currentIndex]?.id;
    if (!targetId) {
      throw new Error('ID soal tidak ditemukan dalam sesi ujian.');
    }

    if (activeExam.flaggedQuestionIds.has(targetId)) {
      activeExam.flaggedQuestionIds.delete(targetId);
    } else {
      activeExam.flaggedQuestionIds.add(targetId);
    }

    await setSetting(
      getFlagsSettingKey(activeExam.session.session_id),
      Array.from(activeExam.flaggedQuestionIds),
      { dbName, nowMs }
    );

    return getExamViewState(nowMs);
  }

  /**
   * Navigate to a specific question index (0-based) in the active CAT exam.
   */
  async function navigateExamQuestion(targetIndex, nowMs = Date.now()) {
    if (!activeExam || !activeExam.session) {
      throw new Error('Tidak ada sesi ujian CAT aktif.');
    }
    const total = activeExam.session.question_snapshot?.length || 0;
    if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= total) {
      throw new Error(`Indeks soal tidak valid: ${targetIndex}.`);
    }
    activeExam.currentIndex = targetIndex;
    await setSetting(getIndexSettingKey(activeExam.session.session_id), targetIndex, {
      dbName,
      nowMs
    });
    return getExamViewState(nowMs);
  }

  /**
   * Build the full palette summary and current question view state for the active CAT exam.
   */
  function getExamViewState(nowMs = Date.now()) {
    if (!activeExam || !activeExam.session) {
      return null;
    }

    const { session, currentIndex, answersByQuestionId, flaggedQuestionIds } = activeExam;
    const questions = session.question_snapshot || [];
    const totalQuestions = questions.length;
    const remainingMs = getRemainingMs(session.deadline_timestamp, nowMs);
    const expired = isExpired(session.deadline_timestamp, nowMs);

    let answeredCount = 0;
    let flaggedCount = 0;

    const palette = questions.map((q, idx) => {
      const selectedOption = answersByQuestionId.get(q.id) || null;
      const isAnswered = selectedOption !== null;
      const isFlagged = flaggedQuestionIds.has(q.id);
      if (isAnswered) answeredCount += 1;
      if (isFlagged) flaggedCount += 1;

      let status = 'unanswered';
      if (isFlagged) {
        status = isAnswered ? 'answered_flagged' : 'flagged';
      } else if (isAnswered) {
        status = 'answered';
      }

      return {
        index: idx,
        number: idx + 1,
        question_id: q.id,
        category: q.category,
        selected_option: selectedOption,
        is_answered: isAnswered,
        is_flagged: isFlagged,
        is_current: idx === currentIndex,
        status
      };
    });

    const unansweredCount = totalQuestions - answeredCount;
    const currentQ = questions[currentIndex];
    const currentView = currentQ
      ? formatActiveExamQuestionView(
          currentQ,
          currentIndex,
          answersByQuestionId.get(currentQ.id) || null,
          flaggedQuestionIds.has(currentQ.id)
        )
      : null;

    return {
      session_id: session.session_id,
      status: session.status,
      started_at: session.started_at,
      deadline_timestamp: session.deadline_timestamp,
      remaining_ms: remainingMs,
      remaining_formatted: formatExamCountdown(remainingMs),
      is_expired: expired,
      config_snapshot: session.config_snapshot,
      cat_metadata: activeExam.catMetadata || null,
      total_questions: totalQuestions,
      answered_count: answeredCount,
      unanswered_count: unansweredCount,
      flagged_count: flaggedCount,
      current_index: currentIndex,
      current_question: currentView,
      palette
    };
  }

  /**
   * Finalize/submit the active CAT exam session (manual submit or automatic timeout submit).
   */
  async function submitExamSession({ nowMs = Date.now(), isAutoSubmit = false } = {}) {
    if (!activeExam || !activeExam.session) {
      throw new Error('Tidak ada sesi ujian CAT aktif untuk dikumpulkan.');
    }

    const sessionId = activeExam.session.session_id;
    const deadline = activeExam.session.deadline_timestamp;
    const autoFlag = Boolean(isAutoSubmit || isExpired(deadline, nowMs));

    const outcome = await finalizeSession(
      {
        session_id: sessionId,
        nowMs,
        is_auto_submit: autoFlag
      },
      { dbName }
    );

    activeExam = null;
    return getPostExamReview(sessionId, outcome.session);
  }

  /**
   * Generate a complete post-exam review package for a finalized exam session.
   */
  async function getPostExamReview(sessionId, preloadedSession = null) {
    let session = preloadedSession;
    if (!session) {
      const found = await getSession(sessionId, { dbName });
      session = found?.session || null;
    }
    if (!session) {
      throw new Error(`Sesi ujian ${sessionId} tidak ditemukan.`);
    }
    if (session.status === 'in_progress') {
      throw new Error('Pembahasan ujian CAT hanya dapat diakses setelah sesi ujian selesai.');
    }

    const answersByQuestionId = await loadSessionAnswersMap(sessionId);
    const storedFlags = await getSetting(getFlagsSettingKey(sessionId), { dbName });
    const storedMeta = await getSetting(getMetaSettingKey(sessionId), { dbName });
    const flaggedSet = new Set(Array.isArray(storedFlags) ? storedFlags : []);

    const questions = session.question_snapshot || [];
    const reviewItems = questions.map((q, idx) => {
      const selectedOption = answersByQuestionId.get(q.id) || null;
      const isTkp = q.category === 'TKP';
      const correctOption = isTkp ? null : (q.key || q.scoring?.correct_option || null);
      const weights = isTkp ? (q.tkp_weights || q.scoring?.weights || {}) : null;

      let highestWeightOption = null;
      if (isTkp && weights) {
        let bestW = -1;
        for (const [optKey, wVal] of Object.entries(weights)) {
          if (Number(wVal) > bestW) {
            bestW = Number(wVal);
            highestWeightOption = optKey;
          }
        }
      }

      let pointsEarned = 0;
      let outcomeStatus = 'unanswered';
      if (selectedOption !== null) {
        if (isTkp) {
          pointsEarned = Number(weights?.[selectedOption] || 0);
          outcomeStatus = pointsEarned === 5 ? 'optimal_tkp' : 'partial_tkp';
        } else if (selectedOption === correctOption) {
          pointsEarned = 5;
          outcomeStatus = 'correct';
        } else {
          pointsEarned = 0;
          outcomeStatus = 'incorrect';
        }
      }

      let figuralSvg = null;
      let figuralAlt = null;
      const rawSpec = q.figure?.spec || q.content?.figure?.spec || q.content?.figure || null;
      if (rawSpec) {
        try {
          figuralAlt = describeFiguralSpecKeyFree(rawSpec, { prefix: `Gambar soal nomor ${idx + 1}` });
          figuralSvg = renderFiguralSpecToSvgString(rawSpec, { ariaLabel: figuralAlt });
        } catch {
          figuralSvg = null;
          figuralAlt = null;
        }
      }

      let figureExplanationSvg = null;
      if (q.figure_explanation_spec && typeof q.figure_explanation_spec === 'object') {
        try {
          figureExplanationSvg = renderFiguralSpecToSvgString(q.figure_explanation_spec, {
            ariaLabel: `Diagram pembahasan visual ${q.id}: ${describeFiguralSpecKeyFree(q.figure_explanation_spec)}`
          });
        } catch {
          figureExplanationSvg = null;
        }
      }

      return {
        index: idx,
        number: idx + 1,
        question_id: q.id,
        category: q.category,
        subcategory: q.subcategory,
        difficulty: q.difficulty,
        stem: q.question || q.content?.stem || '',
        question_math: q.question_math || null,
        table: q.table ? structuredClone(q.table) : null,
        figural_svg: figuralSvg,
        figural_alt: figuralAlt,
        options: (q.options || []).map((opt) => {
          const optId = opt.option_id || opt.id;
          let optSvg = null;
          try {
            optSvg = renderOptionVisualSvg(opt);
          } catch {
            optSvg = null;
          }
          return {
            id: optId,
            option_id: optId,
            text: opt.text || '',
            figural_svg: optSvg,
            tkp_weight: isTkp ? Number(weights?.[optId] || 0) : null,
            tkp_reason: isTkp ? (q.tkp_weight_reasons?.[optId] || '') : null,
            is_correct_option: isTkp ? optId === highestWeightOption : optId === correctOption,
            is_selected_option: optId === selectedOption
          };
        }),
        selected_option: selectedOption,
        correct_option: isTkp ? highestWeightOption : correctOption,
        tkp_weights: weights,
        tkp_weight_reasons: q.tkp_weight_reasons || null,
        points_earned: pointsEarned,
        max_points: 5,
        outcome_status: outcomeStatus,
        is_flagged: flaggedSet.has(q.id),
        explanation: q.explanation || null,
        explanation_steps: Array.isArray(q.explanation_steps) ? [...q.explanation_steps] : [],
        fast_method: q.fast_method || null,
        figure_explanation: q.figure_explanation || null,
        figure_explanation_svg: figureExplanationSvg,
        source_reference: q.reference || q.source_reference || null
      };
    });

    const completedAt = session.submitted_at || session.completed_at || null;

    return {
      session_id: session.session_id,
      status: session.status,
      started_at: session.started_at,
      completed_at: completedAt,
      duration_seconds_used: completedAt
        ? Math.max(0, Math.round((completedAt - session.started_at) / 1000))
        : 0,
      config_snapshot: session.config_snapshot,
      cat_metadata: storedMeta && typeof storedMeta === 'object' ? storedMeta : null,
      final_score: buildNormalizedFinalScore(session),
      review_items: reviewItems
    };
  }

  /**
   * Retrieve historical completed CAT exam sessions in reverse chronological order.
   */
  async function getExamHistory() {
    const allSessions = await getAllSessions({ dbName });
    const completedExams = allSessions
      .filter((s) => s && s.mode === 'exam' && (s.status === 'submitted' || s.status === 'auto_submitted'))
      .sort((a, b) => (b.submitted_at || b.started_at || 0) - (a.submitted_at || a.started_at || 0));

    return completedExams.map((s) => ({
      session_id: s.session_id,
      status: s.status,
      started_at: s.started_at,
      completed_at: s.submitted_at || s.completed_at || null,
      total_questions: s.question_snapshot?.length || s.config_snapshot?.exam?.total_questions || 0,
      simulation_profile: s.config_snapshot?.simulation_profile || 'proportional-cat',
      is_full_official_110: Boolean(s.config_snapshot?.is_full_official_110),
      verification_status: s.config_snapshot?.verification_status || DEFAULT_EXAM_CONFIG.verification_status,
      final_score: buildNormalizedFinalScore(s)
    }));
  }

  function hasActiveExam() {
    return Boolean(activeExam && activeExam.session && activeExam.session.status === 'in_progress');
  }

  return {
    previewExamAvailability,
    recoverExamSessionOnStartup,
    startExamSession,
    checkAndAutoSubmitIfExpired,
    saveExamAnswer,
    toggleExamFlag,
    navigateExamQuestion,
    getExamViewState,
    submitExamSession,
    getPostExamReview,
    getExamHistory,
    hasActiveExam
  };
}
