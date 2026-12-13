/**
 * Question Bank Manager — KisiLatih (M2)
 *
 * Implements GATE2_PRD.md §4.5 (Q1–Q11), GATE3_TECH_SPEC.md §5, §6.1, §17,
 * and GATE3_ADDENDUM.md §E:
 *
 * Key responsibilities:
 * - Single storage model with metadata/status/filter classification:
 *   * `status: "draft" | "in_review" | "quarantined" | "released" | "retired"`
 *   * `bank: ["learning" | "exam" | "additional"]`
 * - Strict runtime guard: ONLY `status === "released"` questions are returned to runtime
 *   Learning Mode (`getLearningBankQuestions`) or Exam Mode (`getExamBankQuestions` / `buildExamPack`).
 *   `draft`, `in_review`, `quarantined`, and `retired` questions NEVER enter runtime modes.
 * - Official Exam Pack isolation (GATE3_ADDENDUM.md §E):
 *   * Additional Practice (`bank` includes `"additional"` or `is_official_kisi === false`)
 *     NEVER enters an official exam simulation (`getExamBankQuestions` / `buildExamPack`).
 * - Honest drill question count (`selectDrillQuestions`, GATE3_ADDENDUM.md §E):
 *   * Never forces a requested drill count by padding with duplicates or pulling from unrelated
 *     subcategories when fewer questions exist; returns the available questions along with
 *     `is_partial: true` and the exact Indonesian message `"${actual} soal tersedia untuk filter ini"`.
 * - Atomic Import & Rollback (`importQuestionsJson`):
 *   * Parses JSON, validates every question against schema & domain rules, checks for duplicate IDs
 *     and duplicate normalized content (both within the import batch and against the existing bank).
 *   * If ANY error or duplicate is detected (and `allowVersionUpgrade` does not apply), rejects the
 *     entire import atomically with zero partial mutations (complete rollback).
 *   * Requires explicit `{ confirmOverwrite: true }` when `mode === 'replace'`.
 * - Question Versioning & Quarantine Workflow (`quarantineQuestion`, `applyQuestionCorrection`):
 *   * Quarantining a question sets `status: "quarantined"`, records `quarantine_reason`, and appends
 *     a `history` entry, immediately removing it from runtime views.
 *   * Applying a correction increments `version` (`version + 1`), appends a `history` record, runs
 *     full programmatic validation (`validateQuestionRecord`), and transitions status to `"in_review"`
 *     (or `"released"` only when explicitly authorized after audit + human review).
 */

import {
  validateQuestionRecord,
  detectDuplicateQuestions,
  computeQuestionContentHash,
  OFFICIAL_SUBCATEGORIES
} from './question-validator.js';

export const QUESTION_BANK_SCHEMA_VERSION = 1;

/**
 * Creates a QuestionBank instance managing an in-memory collection of question records
 * and a quarantine registry.
 *
 * @param {Array<object>} [initialQuestions=[]]
 * @param {{ allowDraftInStore?: boolean }} [options]
 */
export function createQuestionBank(initialQuestions = [], options = {}) {
  // Internal map keyed by stable question `id`
  const recordsById = new Map();

  if (Array.isArray(initialQuestions) && initialQuestions.length > 0) {
    const res = validateAndPrepareBatch(initialQuestions, new Map(), {
      allowVersionUpgrade: false,
      requireReleasedOnly: Boolean(options.requireReleasedOnly)
    });
    if (!res.valid) {
      throw new Error(`Initial QuestionBank load failed: ${res.errors.join('; ')}`);
    }
    for (const q of res.prepared) {
      recordsById.set(q.id, structuredClone(q));
    }
  }

  return {
    /**
     * Returns the total count of all stored question records (across all statuses).
     */
    size() {
      return recordsById.size;
    },

    /**
     * Retrieves a deep clone of a question by its stable ID (regardless of status, for admin/audit tools).
     *
     * @param {string} questionId
     * @returns {object | null}
     */
    getById(questionId) {
      const rec = recordsById.get(questionId);
      return rec ? structuredClone(rec) : null;
    },

    /**
     * Queries questions with flexible filters.
     * IMPORTANT RUNTIME RULE (GATE3_ADDENDUM.md §E):
     * By default, `status` defaults to `'released'` so draft, in_review, quarantined, and retired
     * questions NEVER leak into runtime application queries unless an admin/audit tool explicitly
     * passes `includeNonReleased: true` or an explicit `status` filter.
     *
     * @param {{
     *   category?: string,
     *   subcategory?: string,
     *   difficulty?: number,
     *   bank?: string,
     *   status?: string | Array<string>,
     *   is_official_kisi?: boolean,
     *   includeNonReleased?: boolean
     * }} [filters={}]
     * @returns {Array<object>}
     */
    filterQuestions(filters = {}) {
      const results = [];

      const allowedStatuses = filters.status
        ? new Set(Array.isArray(filters.status) ? filters.status : [filters.status])
        : filters.includeNonReleased
          ? null
          : new Set(['released']);

      for (const q of recordsById.values()) {
        if (allowedStatuses && !allowedStatuses.has(q.status)) {
          continue;
        }
        if (filters.category && q.category !== filters.category) {
          continue;
        }
        if (filters.subcategory && q.subcategory !== filters.subcategory) {
          continue;
        }
        if (
          filters.difficulty !== undefined &&
          filters.difficulty !== null &&
          filters.difficulty !== ''
        ) {
          const diffFilter = filters.difficulty;
          if (diffFilter === 'easy') {
            if (q.difficulty !== 1 && q.difficulty !== 2 && q.difficulty !== 'easy') continue;
          } else if (diffFilter === 'medium') {
            if (q.difficulty !== 3 && q.difficulty !== 'medium') continue;
          } else if (diffFilter === 'hard') {
            if (q.difficulty !== 4 && q.difficulty !== 5 && q.difficulty !== 'hard') continue;
          } else {
            const numDiff = Number(diffFilter);
            if (Number.isFinite(numDiff)) {
              if (Number(q.difficulty) !== numDiff) continue;
            } else if (q.difficulty !== diffFilter) {
              continue;
            }
          }
        }
        if (filters.bank && (!Array.isArray(q.bank) || !q.bank.includes(filters.bank))) {
          continue;
        }
        if (filters.includeNonKisi === false) {
          if (q.is_official_kisi === false) {
            continue;
          }
          if (Array.isArray(q.bank) && q.bank.includes('additional')) {
            continue;
          }
        }
        if (
          filters.is_official_kisi !== undefined &&
          filters.is_official_kisi !== null &&
          (q.is_official_kisi !== false) !== Boolean(filters.is_official_kisi)
        ) {
          continue;
        }
        results.push(structuredClone(q));
      }

      return results;
    },

    /**
     * Returns questions belonging to the Learning Bank (`status === 'released'` and `bank` includes `'learning'`).
     *
     * @param {{ category?: string, subcategory?: string, difficulty?: number }} [filters={}]
     * @returns {Array<object>}
     */
    getLearningBankQuestions(filters = {}) {
      return this.filterQuestions({
        ...filters,
        status: 'released',
        bank: 'learning'
      });
    },

    /**
     * Returns questions belonging to the Additional Practice Bank (`status === 'released'` and
     * (`bank` includes `'additional'` or `is_official_kisi === false`)).
     * Tracked in a separate "Latihan Tambahan" bucket so they never pollute official kisi-kisi stats.
     *
     * @param {{ category?: string, subcategory?: string, difficulty?: number }} [filters={}]
     * @returns {Array<object>}
     */
    getAdditionalPracticeBankQuestions(filters = {}) {
      const allReleased = this.filterQuestions({
        category: filters.category,
        subcategory: filters.subcategory,
        difficulty: filters.difficulty,
        status: 'released'
      });
      return allReleased
        .filter((q) => q.bank.includes('additional') || q.is_official_kisi === false)
        .map((q) => ({
          ...q,
          display_label:
            typeof q.subcategory === 'string' && q.subcategory.startsWith('verbal-')
              ? 'Latihan Tambahan — Penalaran Verbal (di luar kisi-kisi resmi KepmenPANRB No. 674/2026)'
              : 'Latihan Tambahan — Penalaran Spasial (di luar kisi-kisi resmi KepmenPANRB No. 674/2026)'
        }));
    },

    /**
     * Returns questions eligible for official Exam Mode simulations:
     * - MUST have `status === 'released'`
     * - MUST have `bank` including `'exam'`
     * - MUST have `is_official_kisi === true`
     * - MUST belong to verified `KepmenPANRB No. 674/2026` `OFFICIAL_SUBCATEGORIES[q.category]`
     * - MUST NOT have `bank` including `'additional'` (GATE3_ADDENDUM.md §E: "Additional Practice must never enter an official simulation").
     *
     * @param {{ category?: string, subcategory?: string }} [filters={}]
     * @returns {Array<object>}
     */
    getExamBankQuestions(filters = {}) {
      const candidates = this.filterQuestions({
        ...filters,
        status: 'released',
        bank: 'exam',
        is_official_kisi: true
      });
      return candidates.filter((q) => {
        if (q.bank.includes('additional')) return false;
        const allowedSubcats = OFFICIAL_SUBCATEGORIES[q.category];
        if (allowedSubcats && !allowedSubcats.has(q.subcategory)) return false;
        return true;
      });
    },

    /**
     * Returns all quarantined questions (for QA / validator inspection only; never shown in app UI).
     *
     * @returns {Array<object>}
     */
    getQuarantineBankQuestions() {
      return this.filterQuestions({
        status: 'quarantined',
        includeNonReleased: true
      });
    },

    /**
     * Selects questions for a Learning Mode drill without ever padding with duplicates
     * or pulling from outside the requested filter when insufficient questions exist
     * (GATE3_ADDENDUM.md §E).
     *
     * @param {{
     *   requestedCount: number,
     *   category?: string,
     *   subcategory?: string,
     *   difficulty?: number,
     *   includeAdditionalPractice?: boolean
     * }} params
     * @returns {{
     *   questions: Array<object>,
     *   requested_count: number,
     *   available_count: number,
     *   is_partial: boolean,
     *   notice: string | null
     * }}
     */
    selectDrillQuestions(params = {}) {
      const requestedCount =
        typeof params.requestedCount === 'number' && params.requestedCount > 0
          ? Math.floor(params.requestedCount)
          : 10;

      const targetBank = params.includeAdditionalPractice ? 'additional' : 'learning';
      let pool = this.filterQuestions({
        category: params.category,
        subcategory: params.subcategory,
        difficulty: params.difficulty,
        status: 'released',
        bank: targetBank
      });

      if (!params.includeAdditionalPractice) {
        pool = pool.filter((q) => q.is_official_kisi === true && !q.bank.includes('additional'));
      }

      const availableCount = pool.length;
      const selected = pool.slice(0, requestedCount);
      const isPartial = availableCount < requestedCount;

      return {
        questions: selected,
        requested_count: requestedCount,
        available_count: availableCount,
        is_partial: isPartial,
        notice: isPartial ? `${availableCount} soal tersedia untuk filter ini` : null
      };
    },

    /**
     * Builds an Exam Mode pack from `getExamBankQuestions()`, prioritizing unseen questions first
     * and setting `contains_known_questions: true` if previously attempted questions had to be used
     * (GATE2_PRD §0A.2 & GATE3_TECH_SPEC §6.3).
     *
     * @param {{
     *   counts?: { TWK: number, TIU: number, TKP: number },
     *   attemptedQuestionIds?: Iterable<string>
     * }} [params={}]
     * @returns {{
     *   questions: Array<object>,
     *   contains_known_questions: boolean,
     *   known_question_ids: Array<string>,
     *   known_questions_notice: string | null
     * }}
     */
    buildExamPack(params = {}) {
      const counts = params.counts || { TWK: 30, TIU: 35, TKP: 45 };
      const attemptedSet = new Set(params.attemptedQuestionIds || []);

      const selectedQuestions = [];
      const knownIdsUsed = [];

      for (const [category, requiredCount] of Object.entries(counts)) {
        if (!requiredCount || requiredCount <= 0) continue;
        const eligible = this.getExamBankQuestions({ category });
        if (eligible.length < requiredCount) {
          throw new Error(
            `Insufficient released official exam questions for ${category}: required ${requiredCount}, available ${eligible.length}.`
          );
        }

        const unseen = eligible.filter((q) => !attemptedSet.has(q.id));
        const seen = eligible.filter((q) => attemptedSet.has(q.id));

        const chosenForCat = [];
        for (const q of unseen) {
          if (chosenForCat.length < requiredCount) {
            chosenForCat.push(q);
          }
        }
        for (const q of seen) {
          if (chosenForCat.length < requiredCount) {
            chosenForCat.push(q);
            knownIdsUsed.push(q.id);
          }
        }

        selectedQuestions.push(...chosenForCat);
      }

      const containsKnown = knownIdsUsed.length > 0;
      return {
        questions: selectedQuestions,
        contains_known_questions: containsKnown,
        known_question_ids: knownIdsUsed,
        known_questions_notice: containsKnown
          ? `Paket ini mengandung ${knownIdsUsed.length} soal yang sudah pernah kamu kerjakan — skor simulasi ini lebih mencerminkan hafalan daripada kemampuan aktual.`
          : null
      };
    },

    /**
     * Moves a question into quarantine (`status: "quarantined"`), recording the reason and history.
     *
     * @param {string} questionId
     * @param {string} reason
     * @param {string} [by='auditor']
     * @returns {object} Updated question record
     */
    quarantineQuestion(questionId, reason, by = 'auditor') {
      const existing = recordsById.get(questionId);
      if (!existing) {
        throw new Error(`quarantineQuestion error: question "${questionId}" not found.`);
      }
      if (typeof reason !== 'string' || !reason.trim()) {
        throw new Error('quarantineQuestion error: a non-empty quarantine reason is required.');
      }

      const updated = structuredClone(existing);
      updated.status = 'quarantined';
      updated.quarantine_reason = reason.trim();
      updated.history.push({
        version: updated.version,
        date: new Date().toISOString().slice(0, 10),
        change: `quarantined: ${reason.trim()}`,
        by
      });

      recordsById.set(questionId, updated);
      return structuredClone(updated);
    },

    /**
     * Applies a correction to an existing question (e.g., from quarantine or review),
     * automatically incrementing `version` (`version + 1`), appending a `history` record,
     * and running full programmatic validation before saving (GATE2_PRD Q8, Q9).
     *
     * @param {string} questionId
     * @param {object} changes - Updated fields (e.g. key, explanation, options, tkp_weights)
     * @param {{ changeNote: string, by: string, nextStatus?: 'draft' | 'in_review' | 'released', date?: string }} meta
     * @returns {object} Updated question record with incremented version
     */
    applyQuestionCorrection(questionId, changes, meta = {}) {
      const existing = recordsById.get(questionId);
      if (!existing) {
        throw new Error(`applyQuestionCorrection error: question "${questionId}" not found.`);
      }
      if (!meta || typeof meta.changeNote !== 'string' || !meta.changeNote.trim()) {
        throw new Error('applyQuestionCorrection error: meta.changeNote is required.');
      }

      const nextVersion = existing.version + 1;
      const nextStatus = meta.nextStatus || 'in_review';
      const changeDate = meta.date || new Date().toISOString().slice(0, 10);

      const candidate = {
        ...structuredClone(existing),
        ...structuredClone(changes),
        id: existing.id, // Stable ID cannot change
        version: nextVersion,
        status: nextStatus,
        history: [
          ...structuredClone(existing.history),
          {
            version: nextVersion,
            date: changeDate,
            change: meta.changeNote.trim(),
            by: meta.by || 'human-review'
          }
        ]
      };

      if (nextStatus !== 'quarantined') {
        delete candidate.quarantine_reason;
      }

      const validation = validateQuestionRecord(candidate);
      if (!validation.valid) {
        throw new Error(
          `Correction for question "${questionId}" failed full re-validation: ${validation.errors.join('; ')}`
        );
      }

      recordsById.set(questionId, candidate);
      return structuredClone(candidate);
    },

    /**
     * Atomically imports questions from a JSON string or parsed object/array.
     * - Validates every question before mutating the store.
     * - Rejects duplicate IDs and duplicate normalized content (unless `allowVersionUpgrade: true`
     *   and the incoming question has the same `id` with `incoming.version > existing.version`).
     * - Requires explicit `confirmOverwrite: true` when `mode === 'replace'`.
     * - Rolls back completely (zero changes to existing bank) if any single question fails validation.
     *
     * @param {string|object|Array<object>} jsonInput
     * @param {{
     *   mode?: 'append' | 'replace',
     *   confirmOverwrite?: boolean,
     *   allowVersionUpgrade?: boolean
     * }} [importOptions={}]
     * @returns {{
     *   imported_count: number,
     *   upgraded_count: number,
     *   total_in_bank: number
     * }}
     */
    importQuestionsJson(jsonInput, importOptions = {}) {
      const mode = importOptions.mode || 'append';
      if (mode !== 'append' && mode !== 'replace') {
        throw new Error(`Invalid import mode "${mode}" (must be "append" or "replace").`);
      }

      if (mode === 'replace' && importOptions.confirmOverwrite !== true) {
        throw new Error(
          'Import refused: replacing existing question bank requires explicit confirmOverwrite: true.'
        );
      }

      let parsed;
      if (typeof jsonInput === 'string') {
        try {
          parsed = JSON.parse(jsonInput);
        } catch (err) {
          throw new Error(`Import failed: invalid JSON syntax (${err.message}).`);
        }
      } else {
        parsed = jsonInput;
      }

      let candidateList = [];
      if (Array.isArray(parsed)) {
        candidateList = parsed;
      } else if (parsed && typeof parsed === 'object') {
        if (
          parsed.schema_version !== undefined &&
          parsed.schema_version !== 1 &&
          parsed.schema_version !== 2
        ) {
          throw new Error(
            `Import failed: unsupported schema_version "${parsed.schema_version}" (expected 1 or 2).`
          );
        }
        if (Array.isArray(parsed.questions)) {
          candidateList = parsed.questions;
        } else {
          throw new Error('Import failed: JSON object must contain a "questions" array.');
        }
      } else {
        throw new Error('Import failed: input must be a JSON array or pack object.');
      }

      const existingMap = mode === 'replace' ? new Map() : recordsById;
      const checkResult = validateAndPrepareBatch(candidateList, existingMap, {
        allowVersionUpgrade: Boolean(importOptions.allowVersionUpgrade),
        requireReleasedOnly: false
      });

      if (!checkResult.valid) {
        // Atomic rollback: do not touch recordsById
        throw new Error(
          `Import rejected (${checkResult.errors.length} error(s)):\n- ${checkResult.errors.join('\n- ')}`
        );
      }

      if (mode === 'replace') {
        recordsById.clear();
      }

      for (const q of checkResult.prepared) {
        recordsById.set(q.id, structuredClone(q));
      }

      return {
        imported_count: checkResult.importedCount,
        upgraded_count: checkResult.upgradedCount,
        total_in_bank: recordsById.size
      };
    },

    /**
     * Exports questions from the bank as a versioned JSON string (or object).
     * By default exports `status: "released"` questions (`GATE3_TECH_SPEC.md §17`),
     * or all statuses when `includeNonReleased: true` is passed for authoring/backup.
     *
     * @param {{
     *   includeNonReleased?: boolean,
     *   pack_id?: string,
     *   pack_version?: number,
     *   title?: string,
     *   config_version?: string,
     *   asObject?: boolean
     * }} [exportOptions={}]
     * @returns {string|object}
     */
    exportQuestionsJson(exportOptions = {}) {
      const exportedQuestions = this.filterQuestions({
        includeNonReleased: Boolean(exportOptions.includeNonReleased)
      });

      const payload = {
        schema_version: QUESTION_BANK_SCHEMA_VERSION,
        pack_id: exportOptions.pack_id || 'kisilatih-export',
        pack_version: exportOptions.pack_version || 1,
        title: exportOptions.title || 'KisiLatih Exported Question Bank',
        config_version: exportOptions.config_version || 'skd-2026-v1',
        exported_at: new Date().toISOString(),
        questions: exportedQuestions
      };

      return exportOptions.asObject ? payload : JSON.stringify(payload, null, 2);
    }
  };
}

/**
 * Internal helper that validates an entire batch of questions against the schema and
 * checks for ID and content duplicates before any state mutation occurs.
 */
function validateAndPrepareBatch(candidateList, existingMap, options = {}) {
  if (!Array.isArray(candidateList) || candidateList.length === 0) {
    return { valid: false, errors: ['Question batch cannot be empty.'], prepared: [] };
  }

  const errors = [];
  const prepared = [];
  const batchIds = new Set();
  const batchHashes = new Map();

  // Map existing content hashes (excluding IDs being version-upgraded)
  const existingHashes = new Map();
  for (const [id, q] of existingMap.entries()) {
    existingHashes.set(computeQuestionContentHash(q), id);
  }

  let importedCount = 0;
  let upgradedCount = 0;

  for (let i = 0; i < candidateList.length; i++) {
    const q = candidateList[i];
    const label = q && q.id ? `Question "${q.id}" (index ${i})` : `Question at index ${i}`;

    const val = validateQuestionRecord(q);
    if (!val.valid) {
      for (const e of val.errors) {
        errors.push(`${label}: ${e}`);
      }
      continue;
    }

    if (options.requireReleasedOnly && q.status !== 'released') {
      errors.push(`${label}: status is "${q.status}", but only "released" questions are allowed.`);
      continue;
    }

    if (batchIds.has(q.id)) {
      errors.push(`Duplicate question ID "${q.id}" within import batch at index ${i}.`);
      continue;
    }
    batchIds.add(q.id);

    const existing = existingMap.get(q.id);
    let isUpgrade = false;
    if (existing) {
      if (options.allowVersionUpgrade && q.version > existing.version) {
        isUpgrade = true;
      } else {
        errors.push(
          `Duplicate question ID "${q.id}" already exists in bank (existing v${existing.version}, incoming v${q.version}).`
        );
        continue;
      }
    }

    const hash = computeQuestionContentHash(q);
    if (batchHashes.has(hash)) {
      errors.push(
        `Duplicate question content detected in batch: "${q.id}" has identical normalized content to "${batchHashes.get(hash)}".`
      );
      continue;
    }
    batchHashes.set(hash, q.id);

    if (existingHashes.has(hash) && existingHashes.get(hash) !== q.id) {
      errors.push(
        `Duplicate question content detected against existing bank: "${q.id}" matches existing question "${existingHashes.get(hash)}".`
      );
      continue;
    }

    if (isUpgrade) {
      upgradedCount += 1;
    } else {
      importedCount += 1;
    }
    prepared.push(q);
  }

  return {
    valid: errors.length === 0,
    errors,
    prepared,
    importedCount,
    upgradedCount
  };
}
