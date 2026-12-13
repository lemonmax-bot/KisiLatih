/**
 * Scoring Engine — KisiLatih (M1)
 *
 * Pure function: scoreExam(answers, questionSnapshot, examConfig)
 * Implements official KepmenPANRB No. 674/2026 SKD scoring rules and
 * GATE3_ADDENDUM.md §B + M1 audit remediation (FIX-08).
 *
 * Key rules:
 * - Pure function: no DOM, no network, no reading from live question bank.
 * - Accepts answers, a session's stored questionSnapshot, and stored examConfig.
 * - Validates examConfig, snapshot composition, duplicate question IDs, duplicate option IDs,
 *   distinct TKP 1..5 weights, finite numeric inputs, duplicate answers, question IDs,
 *   and option IDs; throws a clear validation Error on any violation.
 * - Supports full simulation (110 questions across TWK 30, TIU 35, TKP 45)
 *   or single-subtest simulation (exactly the configured count for that 1 subtest,
 *   labelled with scope: "subtest").
 * - Pass/fail is evaluated per subtest only (TWK >= 65, TIU >= 80, TKP >= 166).
 * - Cumulative 311 is NEVER used as a gate for the general track.
 * - Never outputs a "lulus CPNS" claim.
 */

import { validateExamConfig } from './exam-config.js';

/**
 * Normalizes the question list from a questionSnapshot (accepts an Array of
 * question snapshot objects or an object containing a `questions` array).
 *
 * @param {Array|object} questionSnapshot
 * @returns {Array<object>}
 */
function extractSnapshotQuestions(questionSnapshot) {
  if (Array.isArray(questionSnapshot)) {
    return questionSnapshot;
  }
  if (questionSnapshot && typeof questionSnapshot === 'object' && Array.isArray(questionSnapshot.questions)) {
    return questionSnapshot.questions;
  }
  throw new Error('Scoring validation error: questionSnapshot must be an array of question objects.');
}

/**
 * Validates and extracts allowed option IDs for a snapshot question,
 * rejecting duplicate option IDs or malformed options (FIX-08).
 *
 * @param {object} q
 * @returns {Set<string>}
 */
function validateAndExtractAllowedOptions(q) {
  if (q.options !== undefined && q.options !== null) {
    if (!Array.isArray(q.options) || q.options.length === 0) {
      throw new Error(
        `Scoring validation error: question "${q.id}" has a malformed options array.`
      );
    }
    const seenOptionIds = new Set();
    for (const opt of q.options) {
      const optId = typeof opt === 'string' ? opt : opt && opt.option_id;
      if (typeof optId !== 'string' || !optId.trim()) {
        throw new Error(
          `Scoring validation error: question "${q.id}" contains an option without a valid string option_id.`
        );
      }
      if (seenOptionIds.has(optId)) {
        throw new Error(
          `Scoring validation error: duplicate option_id "${optId}" on question "${q.id}".`
        );
      }
      seenOptionIds.add(optId);
    }
    return seenOptionIds;
  }

  if (q.category === 'TKP' && q.tkp_weights && typeof q.tkp_weights === 'object' && !Array.isArray(q.tkp_weights)) {
    const keys = Object.keys(q.tkp_weights);
    if (keys.length === 0) {
      throw new Error(`Scoring validation error: TKP question "${q.id}" has empty tkp_weights.`);
    }
    return new Set(keys);
  }

  return new Set(['A', 'B', 'C', 'D', 'E']);
}

/**
 * Scores an exam session purely from its answers, stored questionSnapshot, and stored examConfig.
 *
 * @param {Array<{question_id: string, option_id: string|null}>} answers
 * @param {Array<object>|{questions: Array<object>}} questionSnapshot
 * @param {object} examConfig
 * @returns {{
 *   scope: "full" | "subtest",
 *   subtest_code?: string,
 *   total: number,
 *   twk: number,
 *   tiu: number,
 *   tkp: number,
 *   passed_twk: boolean | null,
 *   passed_tiu: boolean | null,
 *   passed_tkp: boolean | null,
 *   meets_all_subtest_thresholds: boolean,
 *   per_question: Array<{
 *     question_id: string,
 *     category: string,
 *     chosen_option_id: string | null,
 *     earned: number,
 *     max_earned: number
 *   }>
 * }}
 */
export function scoreExam(answers, questionSnapshot, examConfig) {
  // 1. Validate examConfig structure, passing grades, finite numbers, and weights
  validateExamConfig(examConfig);

  if (!Array.isArray(answers)) {
    throw new Error('Scoring validation error: answers must be an array.');
  }

  const questions = extractSnapshotQuestions(questionSnapshot);
  if (questions.length === 0) {
    throw new Error('Scoring validation error: questionSnapshot cannot be empty.');
  }

  // 2. Build subtest config lookup and validate snapshot questions
  const subtestConfigMap = new Map();
  for (const sub of examConfig.subtests) {
    subtestConfigMap.set(sub.code, sub);
  }

  const questionMap = new Map();
  const countsByCategory = { TWK: 0, TIU: 0, TKP: 0 };

  for (const q of questions) {
    if (!q || typeof q !== 'object' || typeof q.id !== 'string' || !q.id.trim()) {
      throw new Error('Scoring validation error: every snapshot question must have a valid string id.');
    }
    if (questionMap.has(q.id)) {
      throw new Error(`Scoring validation error: duplicate question id "${q.id}" in questionSnapshot.`);
    }
    if (typeof q.category !== 'string' || !subtestConfigMap.has(q.category)) {
      throw new Error(`Scoring validation error: unknown or invalid category "${q.category}" on question "${q.id}".`);
    }

    const allowedOptions = validateAndExtractAllowedOptions(q);

    if (q.category === 'TWK' || q.category === 'TIU') {
      if (typeof q.key !== 'string' || !allowedOptions.has(q.key)) {
        throw new Error(
          `Scoring validation error: question "${q.id}" (${q.category}) has an invalid or missing key "${q.key}".`
        );
      }
    } else if (q.category === 'TKP') {
      if (!q.tkp_weights || typeof q.tkp_weights !== 'object' || Array.isArray(q.tkp_weights)) {
        throw new Error(
          `Scoring validation error: TKP question "${q.id}" is missing a valid tkp_weights object.`
        );
      }
      const weightKeys = Object.keys(q.tkp_weights);
      for (const wk of weightKeys) {
        if (!allowedOptions.has(wk)) {
          throw new Error(
            `Scoring validation error: TKP question "${q.id}" has weight for unknown option "${wk}".`
          );
        }
      }
      const seenWeights = new Set();
      for (const optId of allowedOptions) {
        const w = q.tkp_weights[optId];
        if (typeof w !== 'number' || !Number.isFinite(w) || !Number.isInteger(w) || w < 1 || w > 5) {
          throw new Error(
            `Scoring validation error: TKP question "${q.id}" has invalid weight "${w}" for option "${optId}" (must be integer 1..5).`
          );
        }
        seenWeights.add(w);
      }
      if (allowedOptions.size === 5 && seenWeights.size !== 5) {
        throw new Error(
          `Scoring validation error: TKP question "${q.id}" must assign distinct weights 1, 2, 3, 4, and 5 across options.`
        );
      }
    }

    questionMap.set(q.id, { question: q, allowedOptions });
    countsByCategory[q.category] += 1;
  }

  // 3. Check composition: either full simulation (all 3 subtests matching config counts)
  //    or per-subtest simulation (exactly 1 subtest present, matching that subtest's config count)
  const presentCategories = Object.keys(countsByCategory).filter((cat) => countsByCategory[cat] > 0);
  let scope = 'full';
  let singleSubtestCode = null;

  if (presentCategories.length === 1) {
    const cat = presentCategories[0];
    const expectedCount = subtestConfigMap.get(cat).count;
    if (countsByCategory[cat] !== expectedCount) {
      throw new Error(
        `Scoring validation error: composition mismatch for subtest ${cat} (snapshot has ${countsByCategory[cat]}, config expects ${expectedCount}).`
      );
    }
    scope = 'subtest';
    singleSubtestCode = cat;
  } else {
    for (const sub of examConfig.subtests) {
      const actualCount = countsByCategory[sub.code] ?? 0;
      if (actualCount !== sub.count) {
        throw new Error(
          `Scoring validation error: composition mismatch for ${sub.code} (snapshot has ${actualCount}, config expects ${sub.count}).`
        );
      }
    }
  }

  // 4. Validate answers: no unknown question_id, no duplicates, no invalid option_id
  const answerByQuestionId = new Map();
  for (const ans of answers) {
    if (!ans || typeof ans !== 'object' || typeof ans.question_id !== 'string') {
      throw new Error('Scoring validation error: each answer must be an object with a string question_id.');
    }
    if (!questionMap.has(ans.question_id)) {
      throw new Error(
        `Scoring validation error: answer references unknown question_id "${ans.question_id}" not in snapshot.`
      );
    }
    if (answerByQuestionId.has(ans.question_id)) {
      throw new Error(
        `Scoring validation error: duplicate answers provided for question_id "${ans.question_id}".`
      );
    }

    if (ans.option_id === undefined) {
      throw new Error(
        `Scoring validation error: option_id for question_id "${ans.question_id}" must be a valid option string or explicit null.`
      );
    }

    const chosenOption = ans.option_id;
    if (chosenOption !== null) {
      const { allowedOptions } = questionMap.get(ans.question_id);
      if (typeof chosenOption !== 'string' || !allowedOptions.has(chosenOption)) {
        throw new Error(
          `Scoring validation error: invalid option_id "${chosenOption}" for question_id "${ans.question_id}".`
        );
      }
    }

    answerByQuestionId.set(ans.question_id, chosenOption);
  }

  // 5. Score each question in snapshot order
  let twk = 0;
  let tiu = 0;
  let tkp = 0;
  const per_question = [];

  const twkTiuCorrectPoints = examConfig.scoring.twk_tiu.correct;
  const twkTiuWrongPoints = examConfig.scoring.twk_tiu.wrong;
  const twkTiuBlankPoints = examConfig.scoring.twk_tiu.blank;
  const tkpBlankPoints = examConfig.scoring.tkp.blank;

  for (const q of questions) {
    const chosen_option_id = answerByQuestionId.has(q.id) ? answerByQuestionId.get(q.id) : null;
    let earned = 0;
    let max_earned = 5;

    if (q.category === 'TWK' || q.category === 'TIU') {
      max_earned = twkTiuCorrectPoints;
      if (chosen_option_id === null) {
        earned = twkTiuBlankPoints;
      } else if (chosen_option_id === q.key) {
        earned = twkTiuCorrectPoints;
      } else {
        earned = twkTiuWrongPoints;
      }

      if (q.category === 'TWK') {
        twk += earned;
      } else {
        tiu += earned;
      }
    } else if (q.category === 'TKP') {
      const weights = Object.values(q.tkp_weights);
      max_earned = Math.max(...weights);
      if (chosen_option_id === null) {
        earned = tkpBlankPoints;
      } else {
        earned = q.tkp_weights[chosen_option_id];
      }
      tkp += earned;
    }

    per_question.push({
      question_id: q.id,
      category: q.category,
      chosen_option_id,
      earned,
      max_earned
    });
  }

  const total = twk + tiu + tkp;

  const twkPassingGrade = subtestConfigMap.get('TWK').passing_grade;
  const tiuPassingGrade = subtestConfigMap.get('TIU').passing_grade;
  const tkpPassingGrade = subtestConfigMap.get('TKP').passing_grade;

  if (scope === 'subtest') {
    const passed_twk = singleSubtestCode === 'TWK' ? twk >= twkPassingGrade : false;
    const passed_tiu = singleSubtestCode === 'TIU' ? tiu >= tiuPassingGrade : false;
    const passed_tkp = singleSubtestCode === 'TKP' ? tkp >= tkpPassingGrade : false;
    const subtestPassed =
      (singleSubtestCode === 'TWK' && passed_twk) ||
      (singleSubtestCode === 'TIU' && passed_tiu) ||
      (singleSubtestCode === 'TKP' && passed_tkp);

    return {
      scope: 'subtest',
      subtest_code: singleSubtestCode,
      total,
      twk,
      tiu,
      tkp,
      passed_twk,
      passed_tiu,
      passed_tkp,
      meets_all_subtest_thresholds: subtestPassed,
      per_question
    };
  }

  const passed_twk = twk >= twkPassingGrade;
  const passed_tiu = tiu >= tiuPassingGrade;
  const passed_tkp = tkp >= tkpPassingGrade;

  // Official rule (KepmenPANRB No. 674/2026): general track requires passing EACH subtest
  // separately (TWK >= 65, TIU >= 80, TKP >= 166). Cumulative 311 is not a general gate.
  const meets_all_subtest_thresholds = passed_twk && passed_tiu && passed_tkp;

  return {
    scope: 'full',
    total,
    twk,
    tiu,
    tkp,
    passed_twk,
    passed_tiu,
    passed_tkp,
    meets_all_subtest_thresholds,
    per_question
  };
}
