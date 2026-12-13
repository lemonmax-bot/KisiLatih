/**
 * Exam Configuration Loader & Validator — KisiLatih (M1)
 *
 * Loads and validates exam-config.json against supported schema_version (1)
 * and config_version ("skd-2026-v1"), ensuring passing grades, question counts,
 * scoring weights, and provisional verification status are valid.
 * Unknown versions or missing/non-finite required fields throw a clear error (no silent defaults).
 */

export const SUPPORTED_SCHEMA_VERSION = 1;
export const SUPPORTED_CONFIG_VERSIONS = ['skd-2026-v1'];

/**
 * Checks whether a value is a finite integer.
 *
 * @param {any} val
 * @returns {boolean}
 */
function isFiniteInteger(val) {
  return typeof val === 'number' && Number.isFinite(val) && Number.isInteger(val);
}

/**
 * Validates an exam configuration object strictly.
 * Throws a descriptive Error if any required rule, numeric type, or version is invalid.
 *
 * @param {object} config
 * @returns {object} The validated config object
 */
export function validateExamConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('Exam config validation failed: config must be a non-null object.');
  }

  if (config.schema_version !== SUPPORTED_SCHEMA_VERSION) {
    throw new Error(
      `Exam config validation failed: unsupported schema_version "${config.schema_version}". Expected ${SUPPORTED_SCHEMA_VERSION}.`
    );
  }

  if (
    typeof config.config_version !== 'string' ||
    !SUPPORTED_CONFIG_VERSIONS.includes(config.config_version)
  ) {
    throw new Error(
      `Exam config validation failed: unsupported or unknown config_version "${config.config_version}". Supported: ${SUPPORTED_CONFIG_VERSIONS.join(', ')}.`
    );
  }

  if (
    typeof config.verification_status !== 'string' ||
    !config.verification_status.toLowerCase().startsWith('provisional')
  ) {
    throw new Error(
      'Exam config validation failed: verification_status must be present and explicitly marked provisional in M1.'
    );
  }

  if (
    !config.exam ||
    !isFiniteInteger(config.exam.total_questions) ||
    config.exam.total_questions <= 0 ||
    !isFiniteInteger(config.exam.duration_minutes) ||
    config.exam.duration_minutes <= 0
  ) {
    throw new Error(
      'Exam config validation failed: exam.total_questions and exam.duration_minutes must be finite positive integers.'
    );
  }

  if (!Array.isArray(config.subtests) || config.subtests.length !== 3) {
    throw new Error(
      'Exam config validation failed: subtests must be an array of 3 subtest definitions (TWK, TIU, TKP).'
    );
  }

  const requiredSubtestCodes = ['TWK', 'TIU', 'TKP'];
  let totalSubtestCount = 0;

  for (const code of requiredSubtestCodes) {
    const subtest = config.subtests.find((s) => s && s.code === code);
    if (!subtest) {
      throw new Error(`Exam config validation failed: missing required subtest "${code}".`);
    }
    if (!isFiniteInteger(subtest.count) || subtest.count <= 0) {
      throw new Error(
        `Exam config validation failed: subtest "${code}" must have a finite positive integer count.`
      );
    }
    if (!isFiniteInteger(subtest.passing_grade) || subtest.passing_grade < 0) {
      throw new Error(
        `Exam config validation failed: subtest "${code}" is missing a valid finite passing_grade.`
      );
    }
    if (!isFiniteInteger(subtest.max_score) || subtest.max_score <= 0) {
      throw new Error(
        `Exam config validation failed: subtest "${code}" must have a finite positive max_score.`
      );
    }
    if (
      subtest.duration_minutes !== null &&
      subtest.duration_minutes !== undefined &&
      (!isFiniteInteger(subtest.duration_minutes) || subtest.duration_minutes <= 0)
    ) {
      throw new Error(
        `Exam config validation failed: subtest "${code}" duration_minutes must be null or a positive integer.`
      );
    }
    totalSubtestCount += subtest.count;
  }

  if (totalSubtestCount !== config.exam.total_questions) {
    throw new Error(
      `Exam config validation failed: sum of subtest counts (${totalSubtestCount}) does not match exam.total_questions (${config.exam.total_questions}).`
    );
  }

  if (!config.scoring || typeof config.scoring !== 'object') {
    throw new Error('Exam config validation failed: missing scoring object.');
  }

  const { twk_tiu, tkp, max_total } = config.scoring;
  if (
    !twk_tiu ||
    !isFiniteInteger(twk_tiu.correct) ||
    twk_tiu.correct <= 0 ||
    !isFiniteInteger(twk_tiu.wrong) ||
    twk_tiu.wrong < 0 ||
    !isFiniteInteger(twk_tiu.blank) ||
    twk_tiu.blank < 0
  ) {
    throw new Error('Exam config validation failed: invalid scoring.twk_tiu values.');
  }

  if (
    !tkp ||
    !Array.isArray(tkp.weights) ||
    tkp.weights.length !== 5 ||
    tkp.weights.some((w) => !isFiniteInteger(w) || w < 1 || w > 5) ||
    new Set(tkp.weights).size !== 5 ||
    !isFiniteInteger(tkp.blank) ||
    tkp.blank < 0
  ) {
    throw new Error(
      'Exam config validation failed: invalid scoring.tkp weights (must be distinct integers 1..5).'
    );
  }

  if (!isFiniteInteger(max_total) || max_total !== 550) {
    throw new Error('Exam config validation failed: scoring.max_total must be 550.');
  }

  return config;
}

/**
 * Loads and validates exam-config.json from the given URL (browser).
 *
 * @param {string} [url='./src/data/exam-config.json']
 * @returns {Promise<object>}
 */
export async function loadExamConfig(url = './src/data/exam-config.json') {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to fetch exam configuration from ${url}: HTTP ${response.status}`);
  }
  const config = await response.json();
  return validateExamConfig(config);
}
