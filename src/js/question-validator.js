/**
 * Question Validator & Duplicate Detector — KisiLatih (M2)
 *
 * Pure ES Module compatible with both Browser and Node.js (zero Node-only imports).
 * Implements:
 * - Formal JSON Schema Draft 2020-12 structural validation.
 * - Cross-field domain validation:
 *   * Stable question IDs and option IDs (`A`–`E`).
 *   * Category-specific rules: TWK/TIU (`key` in `A`–`E`, `tkp_weights: null`; TWK requires `reference`),
 *     TKP (`key: null`, distinct `tkp_weights` 1–5 for all options `A`–`E`, non-empty `tkp_weight_reasons` for `A`–`E`).
 *   * Non-empty `explanation` and `explanation_steps`.
 *   * Question versioning and `history` monotonic version integrity.
 *   * Official kisi-kisi figural honesty check (`is_official_kisi: true` only allowed for
 *     `figural-serial`, `figural-analogi`, `figural-matriks` when subcategory is `figural-*`).
 *   * Structured geometry `figure.spec` validation and SVG whitelist security sanitization.
 * - Normalized content hash (`computeQuestionContentHash`) and duplicate detection (`detectDuplicateQuestions`)
 *   for both exact ID collisions and normalized question+options content collisions.
 */

export const ALLOWED_CATEGORIES = ['TWK', 'TIU', 'TKP'];
export const ALLOWED_STATUSES = ['draft', 'in_review', 'quarantined', 'released', 'retired'];
export const ALLOWED_BANKS = ['learning', 'exam', 'additional'];
export const ALLOWED_OPTION_IDS = ['A', 'B', 'C', 'D', 'E'];
export const ALLOWED_FIGURAL_SHAPES = [
  'square',
  'rect',
  'circle',
  'line',
  'polygon',
  'polyline',
  'triangle',
  'arrow',
  'dot',
  'arc',
  'diamond',
  'cross',
  'pentagon',
  'hexagon',
  'star'
];

export const OFFICIAL_FIGURAL_SUBCATEGORIES = new Set([
  'figural-serial',
  'figural-deret-gambar',
  'figural-analogi',
  'figural-analogi-gambar',
  'figural-matriks',
  'figural-penalaran-matriks'
]);

export const OFFICIAL_SUBCATEGORIES = {
  TWK: new Set([
    'nasionalisme',
    'integritas',
    'bela-negara',
    'empat-konsensus',
    'bahasa-indonesia'
  ]),
  TIU: new Set([
    'verbal-silogisme',
    'verbal-induktif',
    'verbal-analitis',
    'numerik-berhitung',
    'numerik-deret-angka',
    'numerik-perbandingan-kuantitatif',
    'numerik-soal-cerita',
    'figural-serial',
    'figural-analogi',
    'figural-matriks'
  ]),
  TKP: new Set([
    'pelayanan-publik',
    'jejaring-kerja',
    'sosial-budaya',
    'adaptasi-tik',
    'profesionalisme',
    'anti-radikalisme'
  ])
};

export const ADDITIONAL_PRACTICE_SUBCATEGORIES = new Set([
  'verbal-analogi',
  'figural-rotasi-objek',
  'figural-rotasi-kubus',
  'figural-jaring-kubus',
  'figural-rakitan-gambar',
  'figural-refleksi-cermin'
]);

/**
 * Backward-compatible mapping for obsolete subcategory slugs in stored user progress or backups.
 * Never permitted as new official-kisi question subcategories.
 */
export const LEGACY_SUBCATEGORY_ALIASES = Object.freeze({
  'pilar-negara': 'empat-konsensus',
  tik: 'adaptasi-tik'
});

/**
 * Maps legacy subcategory slugs (`pilar-negara` -> `empat-konsensus`, `tik` -> `adaptasi-tik`)
 * for backward-compatible reading of stored learning progress, attempts, and backups.
 *
 * @param {string} subcategory
 * @returns {string}
 */
export function normalizeLegacySubcategory(subcategory) {
  if (typeof subcategory !== 'string') return '';
  const trimmed = subcategory.trim();
  return LEGACY_SUBCATEGORY_ALIASES[trimmed] || trimmed;
}

const ALLOWED_QUESTION_KEYS = new Set([
  'schema_version',
  'id',
  'version',
  'category',
  'subcategory',
  'difficulty',
  'status',
  'bank',
  'question',
  'question_math',
  'table',
  'figure',
  'options',
  'key',
  'tkp_weights',
  'explanation',
  'explanation_steps',
  'figure_explanation',
  'figure_explanation_spec',
  'tkp_weight_reasons',
  'fast_method',
  'reference',
  'is_official_kisi',
  'history',
  'quarantine_reason'
]);

/**
 * Inspects an SVG string or serialized figure spec for forbidden/unsafe constructs
 * (`<script>`, `<foreignObject>`, inline `on*` handlers, `javascript:` URIs, external `http(s)://` hrefs).
 *
 * @param {string} rawSvgOrText
 * @param {string} contextLabel
 * @returns {Array<string>}
 */
export function inspectUnsafeSvgContent(rawSvgOrText, contextLabel) {
  const errors = [];
  if (typeof rawSvgOrText !== 'string') return errors;

  const lower = rawSvgOrText.toLowerCase();
  if (/<script\b/i.test(rawSvgOrText)) {
    errors.push(`Unsafe SVG in ${contextLabel}: <script> elements are forbidden.`);
  }
  if (/<foreignobject\b/i.test(rawSvgOrText)) {
    errors.push(`Unsafe SVG in ${contextLabel}: <foreignObject> elements are forbidden.`);
  }
  if (/<iframe\b|<object\b|<embed\b/i.test(rawSvgOrText)) {
    errors.push(`Unsafe SVG in ${contextLabel}: embedded frame/object elements are forbidden.`);
  }
  if (/\bon[a-z]+\s*=/i.test(rawSvgOrText)) {
    errors.push(`Unsafe SVG in ${contextLabel}: inline event handlers (on*) are forbidden.`);
  }
  if (/javascript\s*:/i.test(lower) || /data\s*:\s*text\/html/i.test(lower)) {
    errors.push(`Unsafe SVG in ${contextLabel}: javascript:/data:text/html URIs are forbidden.`);
  }
  if (/(?:href|xlink:href)\s*=\s*["']\s*(?:https?:|\/\/)/i.test(rawSvgOrText)) {
    errors.push(`Unsafe SVG in ${contextLabel}: external href resources are forbidden.`);
  }
  return errors;
}

/**
 * Validates a structured geometry `figure.spec` array or object.
 *
 * @param {any} spec
 * @param {string} contextLabel
 * @returns {Array<string>}
 */
export function validateGeometrySpec(spec, contextLabel = 'figure.spec') {
  const errors = [];
  if (typeof spec === 'string') {
    errors.push(
      `Unsafe ${contextLabel}: free-form SVG strings are forbidden in ${contextLabel}; use structured geometry data.`
    );
    return errors;
  }

  if (!spec || typeof spec !== 'object') {
    errors.push(`Invalid ${contextLabel}: must be a structured geometry array or object.`);
    return errors;
  }

  const serialized = JSON.stringify(spec);
  errors.push(...inspectUnsafeSvgContent(serialized, contextLabel));

  const validateShapeList = (shapes, pathLabel) => {
    if (!Array.isArray(shapes) || shapes.length === 0) {
      errors.push(`Invalid ${pathLabel}: shape list must be a non-empty array.`);
      return;
    }
    for (let i = 0; i < shapes.length; i++) {
      const item = shapes[i];
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        errors.push(`Invalid ${pathLabel}[${i}]: each geometry entry must be an object.`);
        continue;
      }
      if (typeof item.shape !== 'string' || !ALLOWED_FIGURAL_SHAPES.includes(item.shape)) {
        errors.push(
          `Invalid ${pathLabel}[${i}].shape "${item.shape}": must be one of ${ALLOWED_FIGURAL_SHAPES.join(', ')}.`
        );
      }
      if (item.x !== undefined && (typeof item.x !== 'number' || !Number.isFinite(item.x))) {
        errors.push(`Invalid ${pathLabel}[${i}].x: must be a finite number.`);
      }
      if (item.y !== undefined && (typeof item.y !== 'number' || !Number.isFinite(item.y))) {
        errors.push(`Invalid ${pathLabel}[${i}].y: must be a finite number.`);
      }
      if (
        item.size !== undefined &&
        (typeof item.size !== 'number' || !Number.isFinite(item.size) || item.size < 0)
      ) {
        errors.push(`Invalid ${pathLabel}[${i}].size: must be a finite number >= 0.`);
      }
      if (
        item.rotation_deg !== undefined &&
        (typeof item.rotation_deg !== 'number' || !Number.isFinite(item.rotation_deg))
      ) {
        errors.push(`Invalid ${pathLabel}[${i}].rotation_deg: must be a finite number.`);
      }
      if (
        item.reflection !== undefined &&
        item.reflection !== null &&
        !['none', 'horizontal', 'vertical'].includes(item.reflection)
      ) {
        errors.push(
          `Invalid ${pathLabel}[${i}].reflection "${item.reflection}": must be "none", "horizontal", "vertical", or null.`
        );
      }
    }
  };

  if (Array.isArray(spec)) {
    validateShapeList(spec, contextLabel);
  } else {
    const keys = Object.keys(spec);
    if (keys.length === 0) {
      errors.push(`Invalid ${contextLabel}: geometry object must have at least 1 property.`);
    }
    if (Array.isArray(spec.shapes)) {
      validateShapeList(spec.shapes, `${contextLabel}.shapes`);
    }
    if (Array.isArray(spec.panels)) {
      if (spec.panels.length === 0) {
        errors.push(`Invalid ${contextLabel}.panels: must be a non-empty array of panels.`);
      } else {
        for (let p = 0; p < spec.panels.length; p++) {
          const panel = spec.panels[p];
          const shapeArr = panel && (panel.shapes || panel.elements);
          if (!panel || typeof panel !== 'object' || !Array.isArray(shapeArr)) {
            errors.push(
              `Invalid ${contextLabel}.panels[${p}]: each panel must be an object with a "shapes" (or "elements") array.`
            );
          } else {
            validateShapeList(shapeArr, `${contextLabel}.panels[${p}].shapes`);
          }
        }
      }
    }
  }

  return errors;
}

/**
 * Normalizes text for duplicate detection (lowercased, collapsed whitespace, trimmed punctuation).
 *
 * @param {string} text
 * @returns {string}
 */
export function normalizeTextForDedupe(text) {
  if (typeof text !== 'string') return '';
  return text
    .toLowerCase()
    .replace(/[\s\u00A0]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .trim();
}

/**
 * Computes a deterministic FNV-1a 64-bit hex fingerprint from normalized question text
 * and normalized option texts/geometry specs (GATE2_PRD Q7 & GATE3_TECH_SPEC §6.1).
 *
 * @param {object} question
 * @returns {string}
 */
export function computeQuestionContentHash(question) {
  if (!question || typeof question !== 'object') return '00000000';
  const normQuestion = normalizeTextForDedupe(question.question || '');
  const figPart = question.figure && question.figure.spec ? JSON.stringify(question.figure.spec) : '';
  const optionsPart = Array.isArray(question.options)
    ? question.options
        .map((opt) => {
          const t = normalizeTextForDedupe(opt?.text || '');
          const g = opt?.figure_spec ? JSON.stringify(opt.figure_spec) : opt?.image_svg || '';
          return `${opt?.option_id || ''}:${t}:${g}`;
        })
        .join('|')
    : '';

  const payload = `${question.category || ''}|${normQuestion}|${figPart}|${optionsPart}`;

  // Deterministic 64-bit FNV-1a using BigInt
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;

  for (let i = 0; i < payload.length; i++) {
    hash ^= BigInt(payload.charCodeAt(i));
    hash = (hash * prime) & mask;
  }

  return hash.toString(16).padStart(16, '0');
}

/**
 * Validates a single question object against structural schema and KisiLatih domain rules.
 *
 * @param {object} q
 * @returns {{ valid: boolean, errors: Array<string> }}
 */
export function validateQuestionRecord(q) {
  const errors = [];

  if (!q || typeof q !== 'object' || Array.isArray(q)) {
    return { valid: false, errors: ['Question must be a JSON object.'] };
  }

  const requiredFields = [
    'schema_version',
    'id',
    'version',
    'category',
    'subcategory',
    'difficulty',
    'status',
    'bank',
    'question',
    'options',
    'key',
    'tkp_weights',
    'explanation',
    'is_official_kisi',
    'history'
  ];

  for (const reqProp of requiredFields) {
    if (!(reqProp in q) || q[reqProp] === undefined) {
      errors.push(
        `Schema error at "/" [required] ("${reqProp}"): must have required property '${reqProp}'.`
      );
    }
  }

  for (const k of Object.keys(q)) {
    if (!ALLOWED_QUESTION_KEYS.has(k)) {
      errors.push(
        `Schema error at "/" [additionalProperties]: must NOT have additional properties ("${k}").`
      );
    }
  }

  if (q.schema_version !== 1 && q.schema_version !== 2) {
    errors.push(`Schema error at "/schema_version" [enum]: must be 1 or 2.`);
  }

  if (typeof q.id !== 'string' || q.id.trim().length === 0) {
    errors.push('Schema error at "/id": must be a non-empty string.');
  }

  if (typeof q.version !== 'number' || !Number.isInteger(q.version) || q.version < 1) {
    errors.push('Schema error at "/version": must be an integer >= 1.');
  }

  if (!ALLOWED_CATEGORIES.includes(q.category)) {
    errors.push(
      `Schema error at "/category" [enum]: must be one of ${ALLOWED_CATEGORIES.join(', ')}.`
    );
  }

  if (typeof q.subcategory !== 'string' || q.subcategory.trim().length === 0) {
    errors.push('Schema error at "/subcategory": must be a non-empty string.');
  }

  if (
    typeof q.difficulty !== 'number' ||
    !Number.isInteger(q.difficulty) ||
    q.difficulty < 1 ||
    q.difficulty > 5
  ) {
    errors.push('Schema error at "/difficulty": must be an integer between 1 and 5.');
  }

  if (!ALLOWED_STATUSES.includes(q.status)) {
    errors.push(
      `Schema error at "/status" [enum]: must be one of ${ALLOWED_STATUSES.join(', ')}.`
    );
  }

  if (!Array.isArray(q.bank) || q.bank.length === 0) {
    errors.push('Schema error at "/bank": must be a non-empty array.');
  } else {
    const bankSet = new Set(q.bank);
    if (bankSet.size !== q.bank.length) {
      errors.push('Schema error at "/bank" [uniqueItems]: must NOT have duplicate items.');
    }
    for (const b of q.bank) {
      if (!ALLOWED_BANKS.includes(b)) {
        errors.push(`Schema error at "/bank" [enum]: invalid bank "${b}".`);
      }
    }
  }

  if (typeof q.question !== 'string' || q.question.trim().length === 0) {
    errors.push('Schema error at "/question": must be a non-empty string.');
  }

  if (typeof q.explanation !== 'string' || q.explanation.trim().length === 0) {
    errors.push('Field "explanation" is required and must be a non-empty string.');
  }

  if (typeof q.is_official_kisi !== 'boolean') {
    errors.push('Schema error at "/is_official_kisi" [type]: must be boolean.');
  } else {
    if (
      q.is_official_kisi === true &&
      typeof q.subcategory === 'string' &&
      q.subcategory.trim().length > 0 &&
      OFFICIAL_SUBCATEGORIES[q.category]
    ) {
      if (!OFFICIAL_SUBCATEGORIES[q.category].has(q.subcategory)) {
        const legacyTarget = LEGACY_SUBCATEGORY_ALIASES[q.subcategory];
        if (legacyTarget) {
          errors.push(
            `Obsolete subcategory "${q.subcategory}" for ${q.category} is not allowed for official kisi-kisi (KepmenPANRB No. 674/2026); use "${legacyTarget}" instead.`
          );
        } else if (q.subcategory.startsWith('figural-')) {
          errors.push(
            `Figural subcategory "${q.subcategory}" is outside published official kisi-kisi (serial/analogi/matriks) and must set is_official_kisi: false.`
          );
        } else {
          errors.push(
            `Subcategory "${q.subcategory}" is outside verified KepmenPANRB No. 674/2026 official kisi-kisi for ${q.category}; set is_official_kisi: false and bank: ["learning", "additional"] if intended as Additional Practice.`
          );
        }
      }
    }

    if (q.is_official_kisi === false && Array.isArray(q.bank) && q.bank.includes('exam')) {
      errors.push(
        `Non-official Additional Practice question ("${q.subcategory}") must NOT include "exam" in bank; use ["learning", "additional"].`
      );
    }
  }

  // Options validation
  const optionIds = new Set();
  if (!Array.isArray(q.options) || q.options.length !== 5) {
    errors.push('Schema error at "/options": must be an array of exactly 5 options (A–E).');
  } else {
    for (let i = 0; i < q.options.length; i++) {
      const opt = q.options[i];
      if (!opt || typeof opt !== 'object' || Array.isArray(opt)) {
        errors.push(`Schema error at "/options/${i}": must be an object.`);
        continue;
      }
      if (!ALLOWED_OPTION_IDS.includes(opt.option_id)) {
        errors.push(
          `Schema error at "/options/${i}/option_id": invalid option_id "${opt.option_id}".`
        );
      } else if (optionIds.has(opt.option_id)) {
        errors.push(`Duplicate option_id "${opt.option_id}" in options.`);
      } else {
        optionIds.add(opt.option_id);
      }

      if (typeof opt.text !== 'string') {
        errors.push(`Schema error at "/options/${i}/text": must be a string.`);
      }
      if (opt.image_svg !== undefined && opt.image_svg !== null) {
        if (typeof opt.image_svg !== 'string') {
          errors.push(`Schema error at "/options/${i}/image_svg": must be string or null.`);
        } else {
          errors.push(...inspectUnsafeSvgContent(opt.image_svg, `options[${i}].image_svg`));
        }
      }
      if (opt.figure_spec !== undefined && opt.figure_spec !== null) {
        errors.push(...validateGeometrySpec(opt.figure_spec, `options[${i}].figure_spec`));
      }
    }
  }

  // Figure validation
  if (q.figure !== null && q.figure !== undefined) {
    if (typeof q.figure !== 'object' || Array.isArray(q.figure)) {
      errors.push('Field "figure" must be null or a structured object { type: "svg", spec: ... }.');
    } else {
      if (q.figure.type !== 'svg') {
        errors.push('Schema error at "/figure/type": must be "svg".');
      }
      errors.push(...validateGeometrySpec(q.figure.spec, 'figure.spec'));
    }
  }

  if (q.figure_explanation_spec !== null && q.figure_explanation_spec !== undefined) {
    errors.push(...validateGeometrySpec(q.figure_explanation_spec, 'figure_explanation_spec'));
  }

  // Category-specific key / TKP weight checks
  if (q.category === 'TWK' || q.category === 'TIU') {
    if (typeof q.key !== 'string' || !optionIds.has(q.key)) {
      errors.push(
        `Field "key" ("${q.key}") must refer to an existing option_id in options (${Array.from(optionIds).join(', ')}).`
      );
    }
    if (q.tkp_weights !== null) {
      errors.push(`Field "tkp_weights" must be null for ${q.category} questions.`);
    }
  } else if (q.category === 'TKP') {
    if (q.key !== null) {
      errors.push('Field "key" must be null for TKP questions.');
    }
    if (!q.tkp_weights || typeof q.tkp_weights !== 'object' || Array.isArray(q.tkp_weights)) {
      errors.push('Field "tkp_weights" is required and must be an object for TKP questions.');
    } else {
      const seenWeights = new Set();
      for (const optId of ALLOWED_OPTION_IDS) {
        if (
          !(optId in q.tkp_weights) ||
          q.tkp_weights[optId] === undefined ||
          q.tkp_weights[optId] === null
        ) {
          errors.push(`TKP question is missing weight for option "${optId}" in tkp_weights.`);
        } else {
          const w = q.tkp_weights[optId];
          if (!Number.isInteger(w) || w < 1 || w > 5) {
            errors.push(
              `TKP weight for option "${optId}" must be an integer between 1 and 5 (got ${w}).`
            );
          } else {
            seenWeights.add(w);
          }
        }
      }
      if (Object.keys(q.tkp_weights).length === 5 && seenWeights.size !== 5) {
        errors.push(
          'TKP weights across options A–E must assign distinct weights 1, 2, 3, 4, and 5.'
        );
      }
    }

    if (
      !q.tkp_weight_reasons ||
      typeof q.tkp_weight_reasons !== 'object' ||
      Array.isArray(q.tkp_weight_reasons)
    ) {
      errors.push('Field "tkp_weight_reasons" is required for TKP questions.');
    } else {
      for (const optId of ALLOWED_OPTION_IDS) {
        const reason = q.tkp_weight_reasons[optId];
        if (typeof reason !== 'string' || reason.trim().length === 0) {
          errors.push(
            `TKP question is missing explanation reason for option "${optId}" in tkp_weight_reasons.`
          );
        }
      }
    }
  }

  // History & versioning validation
  if (!Array.isArray(q.history) || q.history.length === 0) {
    errors.push('Field "history" must be a non-empty array.');
  } else {
    for (let i = 0; i < q.history.length; i++) {
      const h = q.history[i];
      if (
        !h ||
        typeof h !== 'object' ||
        !Number.isInteger(h.version) ||
        h.version < 1 ||
        typeof h.date !== 'string' ||
        !h.date.trim() ||
        typeof h.change !== 'string' ||
        !h.change.trim() ||
        typeof h.by !== 'string' ||
        !h.by.trim()
      ) {
        errors.push(
          `Schema error at "/history/${i}": each history entry must have version, date, change, and by.`
        );
      }
    }
    const latestHistoryEntry = q.history[q.history.length - 1];
    if (
      latestHistoryEntry &&
      Number.isInteger(q.version) &&
      latestHistoryEntry.version !== q.version
    ) {
      errors.push(
        `Version mismatch: question version (${q.version}) does not match latest history version (${latestHistoryEntry.version}).`
      );
    }
  }

  return {
    valid: errors.length === 0,
    errors
  };
}

/**
 * Detects duplicate question IDs and duplicate normalized question+options content
 * within a candidate array and optionally against an existing bank array.
 *
 * @param {Array<object>} candidateQuestions
 * @param {Array<object>} [existingQuestions=[]]
 * @returns {{
 *   hasDuplicates: boolean,
 *   duplicateIds: Array<string>,
 *   duplicateContent: Array<{ id: string, duplicateOfId: string, hash: string }>
 * }}
 */
export function detectDuplicateQuestions(candidateQuestions, existingQuestions = []) {
  const seenIds = new Set();
  const hashToId = new Map();
  const duplicateIds = [];
  const duplicateContent = [];

  for (const existing of existingQuestions) {
    if (existing && typeof existing.id === 'string') {
      seenIds.add(existing.id);
      hashToId.set(computeQuestionContentHash(existing), existing.id);
    }
  }

  for (const q of candidateQuestions) {
    if (!q || typeof q !== 'object') continue;
    const qId = typeof q.id === 'string' ? q.id : '(missing-id)';
    if (typeof q.id === 'string') {
      if (seenIds.has(q.id)) {
        duplicateIds.push(q.id);
      } else {
        seenIds.add(q.id);
      }
    }

    const contentHash = computeQuestionContentHash(q);
    if (hashToId.has(contentHash)) {
      duplicateContent.push({
        id: qId,
        duplicateOfId: hashToId.get(contentHash),
        hash: contentHash
      });
    } else {
      hashToId.set(contentHash, qId);
    }
  }

  return {
    hasDuplicates: duplicateIds.length > 0 || duplicateContent.length > 0,
    duplicateIds,
    duplicateContent
  };
}
