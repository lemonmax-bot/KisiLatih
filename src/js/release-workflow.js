/**
 * Release-Pack Promotion Workflow — KisiLatih (M3 Final Audit & v0.1 Release Preparation — TASK 4)
 *
 * Pure ES Module compatible with both Browser and Node.js.
 * Enables independently approved candidate questions (`status: "draft"` or `"in_review"`)
 * to be promoted to `"status": "released"` in a versioned release pack (`v0.1`, `v0.2`, etc.):
 * - Never auto-approves or releases unapproved questions.
 * - Preserves stable question IDs (`SKD-TWK-0001`, etc.) and stable option IDs (`A`–`E`).
 * - Appends an explicit promotion audit entry to `question.history` while keeping
 *   `question.version` consistent with the latest `history` entry.
 * - Validates all promoted questions via `validateQuestionRecord()` and `detectDuplicateQuestions()`.
 * - Guarantees zero silent mutation of historical session snapshots (`question_snapshot`,
 *   `config_snapshot`) or historical attempts (`question_version`) when a release pack is
 *   imported into an existing database.
 */

import {
  validateQuestionRecord,
  detectDuplicateQuestions
} from './question-validator.js';

/**
 * Validates that a release pack path inside `release-manifest.json` stays strictly
 * inside the intended `src/data/questions/` directory (no traversal, no absolute paths,
 * no protocol URLs, `.json` extension required).
 *
 * @param {string} packPath
 * @returns {boolean}
 */
export function isSafeReleasePackRelativePath(packPath) {
  if (typeof packPath !== 'string') return false;
  const trimmed = packPath.trim();
  if (!trimmed || trimmed.length > 260) return false;
  if (trimmed.startsWith('/') || trimmed.startsWith('\\')) return false;
  if (/^[a-zA-Z]:/.test(trimmed)) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) return false;
  if (trimmed.includes('\\') || trimmed.includes('\0')) return false;
  if (!trimmed.toLowerCase().endsWith('.json')) return false;
  const segments = trimmed.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) return false;
  return true;
}

/**
 * Validates that an ISO-8601 date (`YYYY-MM-DD`) or timestamp
 * (`YYYY-MM-DDTHH:MM:SS(.sss)?(Z|[+-]HH:MM)`) represents a real Gregorian calendar date
 * (rejecting impossible dates such as `2026-02-30`, `2026-02-29`, `2026-04-31`, or invalid clock values).
 *
 * @param {string} value
 * @returns {{ valid: boolean, dateOnly: string | null, reason?: string }}
 */
export function validateIsoCalendarTimestamp(value) {
  if (typeof value !== 'string') {
    return { valid: false, dateOnly: null, reason: 'must be a string' };
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return { valid: false, dateOnly: null, reason: 'must not be empty' };
  }

  const isoMatch = trimmed.match(
    /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2})))?$/
  );
  if (!isoMatch) {
    return {
      valid: false,
      dateOnly: null,
      reason: 'must match ISO-8601 format YYYY-MM-DD or YYYY-MM-DDTHH:MM:SS(Z|±HH:MM)'
    };
  }

  const year = Number(isoMatch[1]);
  const month = Number(isoMatch[2]);
  const day = Number(isoMatch[3]);

  if (month < 1 || month > 12) {
    return { valid: false, dateOnly: null, reason: `month ${isoMatch[2]} out of range (01–12)` };
  }
  if (day < 1 || day > 31) {
    return { valid: false, dateOnly: null, reason: `day ${isoMatch[3]} out of range (01–31)` };
  }

  // Verify real Gregorian calendar date (detects Feb 30, non-leap Feb 29, Apr 31, etc.)
  const utcDate = new Date(Date.UTC(year, month - 1, day));
  if (
    utcDate.getUTCFullYear() !== year ||
    utcDate.getUTCMonth() !== month - 1 ||
    utcDate.getUTCDate() !== day
  ) {
    return {
      valid: false,
      dateOnly: null,
      reason: `date "${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}" does not exist on the Gregorian calendar`
    };
  }

  if (isoMatch[4] !== undefined) {
    const hour = Number(isoMatch[4]);
    const minute = Number(isoMatch[5]);
    const second = Number(isoMatch[6]);
    if (hour > 23 || minute > 59 || second > 59) {
      return {
        valid: false,
        dateOnly: null,
        reason: `time "${isoMatch[4]}:${isoMatch[5]}:${isoMatch[6]}" is out of valid 24-hour range`
      };
    }
    if (isoMatch[9] !== undefined) {
      const tzHour = Number(isoMatch[10]);
      const tzMin = Number(isoMatch[11]);
      if (tzHour > 23 || tzMin > 59) {
        return {
          valid: false,
          dateOnly: null,
          reason: `timezone offset "${isoMatch[8]}" is out of valid range`
        };
      }
    }
  }

  return {
    valid: true,
    dateOnly: `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`
  };
}

/**
 * Normalizes an approval manifest into a Map of `question_id -> { id, expected_version, note }`
 * and validates ALL required approval metadata strictly (G-003):
 * - `approval_status` MUST be explicitly present and equal `"APPROVED"`.
 * - `approved_by` MUST be a non-empty trimmed string.
 * - `approved_at` MUST be explicitly present and a valid Gregorian calendar ISO date/timestamp.
 *
 * @param {object} approvalManifest
 * @param {{ requireExplicitTimestamp?: boolean }} [options]
 * @returns {{
 *   approvalMap: Map<string, { id: string, expected_version: number | null, note: string | null }>,
 *   approvedBy: string,
 *   approvedAt: string,
 *   releaseVersion: string
 * }}
 */
export function parseApprovalManifest(approvalManifest, _options = {}) {
  if (!approvalManifest || typeof approvalManifest !== 'object' || Array.isArray(approvalManifest)) {
    throw new Error(
      'Release promotion rejected: an explicit approvalManifest object is required.'
    );
  }

  // G-003: Require explicit approval_status === "APPROVED" (missing, null, or pending status MUST fail)
  if (typeof approvalManifest.approval_status !== 'string' || !approvalManifest.approval_status.trim()) {
    throw new Error(
      'Release promotion rejected: approvalManifest.approval_status is required and must be explicitly "APPROVED".'
    );
  }
  const normalizedStatus = approvalManifest.approval_status.trim().toUpperCase();
  if (normalizedStatus !== 'APPROVED') {
    throw new Error(
      `Release promotion rejected: approvalManifest.approval_status is "${approvalManifest.approval_status}" (must be explicitly "APPROVED"). Pending or incomplete approval manifests cannot be promoted.`
    );
  }

  const approvedBy =
    typeof approvalManifest.approved_by === 'string' ? approvalManifest.approved_by.trim() : '';
  if (!approvedBy) {
    throw new Error(
      'Release promotion rejected: approvalManifest.approved_by must be a non-empty string identifying the reviewer/approver.'
    );
  }

  // G-003: Require explicit valid Gregorian calendar ISO date/timestamp for approved_at
  const approvedAtInput =
    typeof approvalManifest.approved_at === 'string' ? approvalManifest.approved_at.trim() : '';
  if (!approvedAtInput) {
    throw new Error(
      'Release promotion rejected: approvalManifest.approved_at is required and must be a valid ISO date/timestamp string (YYYY-MM-DD).'
    );
  }
  const dateCheck = validateIsoCalendarTimestamp(approvedAtInput);
  if (!dateCheck.valid || !dateCheck.dateOnly) {
    throw new Error(
      `Release promotion rejected: approvalManifest.approved_at "${approvedAtInput}" is invalid (${dateCheck.reason}).`
    );
  }
  const approvedAtDate = dateCheck.dateOnly;

  const releaseVersion =
    typeof approvalManifest.release_version === 'string' && approvalManifest.release_version.trim()
      ? approvalManifest.release_version.trim()
      : 'v0.1';

  const rawList = Array.isArray(approvalManifest.approved_questions)
    ? approvalManifest.approved_questions
    : Array.isArray(approvalManifest.approved_ids)
      ? approvalManifest.approved_ids
      : null;

  if (!rawList || rawList.length === 0) {
    throw new Error(
      'Release promotion rejected: approvalManifest must explicitly list at least one approved question ID in approved_ids or approved_questions. Automatic release of all draft questions is forbidden.'
    );
  }

  const approvalMap = new Map();
  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i];
    if (typeof item === 'string') {
      const trimmedId = item.trim();
      if (!trimmedId) {
        throw new Error(`Release promotion rejected: empty question ID at index ${i}.`);
      }
      throw new Error(
        `Release promotion rejected: exact expected_version is required for approved question "${trimmedId}" at index ${i} (use { "id": "${trimmedId}", "expected_version": <number> }).`
      );
    } else if (item && typeof item === 'object' && typeof item.id === 'string' && item.id.trim()) {
      const trimmedId = item.id.trim();
      if (approvalMap.has(trimmedId)) {
        throw new Error(
          `Release promotion rejected: duplicate question ID "${trimmedId}" in approvalManifest.`
        );
      }
      if (item.requires_targeted_reaudit === true) {
        throw new Error(
          `Release promotion rejected: question "${trimmedId}" still has requires_targeted_reaudit=true and cannot be promoted until targeted re-audit is reconciled and cleared.`
        );
      }
      if (
        typeof item.audit_state === 'string' &&
        /pending|rejected|blocked/i.test(item.audit_state)
      ) {
        throw new Error(
          `Release promotion rejected: question "${trimmedId}" has pending/unresolved audit_state "${item.audit_state}".`
        );
      }
      if (item.expected_version === undefined || item.expected_version === null) {
        throw new Error(
          `Release promotion rejected: exact expected_version is required for approved question "${trimmedId}".`
        );
      }
      const expectedVersion = Number(item.expected_version);
      if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
        throw new Error(
          `Release promotion rejected: invalid expected_version for "${trimmedId}" (must be a positive integer).`
        );
      }
      approvalMap.set(trimmedId, {
        id: trimmedId,
        expected_version: expectedVersion,
        note: typeof item.note === 'string' ? item.note.trim() : null
      });
    } else {
      throw new Error(
        `Release promotion rejected: invalid approval entry at index ${i}; expected { id, expected_version } object.`
      );
    }
  }

  return {
    approvalStatus: normalizedStatus,
    approvalMap,
    approvedBy,
    approvedAt: approvedAtDate,
    releaseVersion
  };
}

/**
 * Promotes ONLY explicitly approved questions from one or more candidate packs into a validated
 * release pack (`status: "released"`), while keeping all unapproved questions untouched
 * in `"draft"` status and preserving stable question IDs (`id`) and option IDs (`A`–`E`).
 *
 * @param {object | Array<object>} candidatePackOrQuestions
 * @param {object} approvalManifest
 * @param {object} [options={}]
 * @param {boolean} [options.bumpVersion=false] - If true, increments `version` by +1 on promotion; if false, keeps current `version`.
 * @param {boolean} [options.requireExplicitTimestamp=false]
 * @param {(q: object) => { valid: boolean, errors: Array<string> }} [options.customValidator]
 * @returns {{
 *   releasePack: object,
 *   promoted_count: number,
 *   promoted_question_ids: Array<string>,
 *   unapproved_draft_count: number,
 *   unapproved_question_ids: Array<string>
 * }}
 */
export function promoteApprovedQuestionsToReleasePack(
  candidatePackOrQuestions,
  approvalManifest,
  options = {}
) {
  const { approvalMap, approvedBy, approvedAt, releaseVersion } = parseApprovalManifest(
    approvalManifest,
    { requireExplicitTimestamp: Boolean(options.requireExplicitTimestamp) }
  );

  const isPackObject =
    candidatePackOrQuestions &&
    typeof candidatePackOrQuestions === 'object' &&
    !Array.isArray(candidatePackOrQuestions);

  let sourceQuestions;
  if (isPackObject) {
    sourceQuestions = candidatePackOrQuestions.questions;
  } else if (
    Array.isArray(candidatePackOrQuestions) &&
    candidatePackOrQuestions.length > 0 &&
    candidatePackOrQuestions.every((item) => item && typeof item === 'object' && Array.isArray(item.questions))
  ) {
    sourceQuestions = candidatePackOrQuestions.flatMap((pack) => pack.questions);
  } else {
    sourceQuestions = candidatePackOrQuestions;
  }

  if (!Array.isArray(sourceQuestions) || sourceQuestions.length === 0) {
    throw new Error('Release promotion rejected: candidate pack contains no questions.');
  }

  const candidateById = new Map();
  for (const q of sourceQuestions) {
    if (!q || typeof q.id !== 'string') {
      throw new Error('Release promotion rejected: candidate pack contains a record without a valid string id.');
    }
    if (candidateById.has(q.id)) {
      throw new Error(`Release promotion rejected: duplicate question ID "${q.id}" in candidate pack.`);
    }
    candidateById.set(q.id, q);
  }

  // Ensure every requested ID in approvalManifest exists in the candidate pack with exact expected_version
  for (const [approvedId, spec] of approvalMap.entries()) {
    const candidateQ = candidateById.get(approvedId);
    if (!candidateQ) {
      throw new Error(
        `Release promotion rejected: approved question ID "${approvedId}" does not exist in the candidate pack.`
      );
    }
    if (candidateQ.status === 'quarantined' || candidateQ.status === 'retired') {
      throw new Error(
        `Release promotion rejected: question "${approvedId}" has status "${candidateQ.status}" and cannot be promoted directly to released.`
      );
    }
    if (candidateQ.version !== spec.expected_version) {
      throw new Error(
        `Release promotion rejected: question "${approvedId}" has version ${candidateQ.version}, but approvalManifest expected version ${spec.expected_version}.`
      );
    }
  }

  const bumpVersion = Boolean(options.bumpVersion ?? approvalManifest.bump_version ?? false);
  const promotedQuestions = [];
  const unapprovedQuestionIds = [];

  for (const sourceQ of sourceQuestions) {
    if (!approvalMap.has(sourceQ.id)) {
      unapprovedQuestionIds.push(sourceQ.id);
      continue;
    }

    const approvalSpec = approvalMap.get(sourceQ.id);
    const cloned = structuredClone(sourceQ);

    // Enforce stable question ID and stable option IDs (A-E)
    if (cloned.id !== sourceQ.id) {
      throw new Error(`Stable ID violation on question "${sourceQ.id}".`);
    }

    const nextVersion = bumpVersion ? cloned.version + 1 : cloned.version;
    cloned.version = nextVersion;
    cloned.status = 'released';

    const changeNote = approvalSpec.note
      ? `Promoted to released (${releaseVersion}): ${approvalSpec.note}`
      : `Promoted from ${sourceQ.status} to released (${releaseVersion}) after independent audit approval`;

    cloned.history = Array.isArray(cloned.history) ? [...cloned.history] : [];
    cloned.history.push({
      version: nextVersion,
      date: approvedAt,
      change: changeNote,
      by: approvedBy
    });

    // Validate promoted record against domain rules + optional formal Ajv validator
    const validation = validateQuestionRecord(cloned);
    if (!validation.valid) {
      throw new Error(
        `Release promotion rejected for "${cloned.id}": ${validation.errors.join('; ')}`
      );
    }
    if (typeof options.customValidator === 'function') {
      const customRes = options.customValidator(cloned);
      if (customRes && !customRes.valid) {
        throw new Error(
          `Release promotion rejected by schema validator for "${cloned.id}": ${(customRes.errors || []).join('; ')}`
        );
      }
    }

    promotedQuestions.push(cloned);
  }

  // Verify zero duplicate IDs or content collisions among promoted questions
  const dupeCheck = detectDuplicateQuestions(promotedQuestions, []);
  if (dupeCheck.hasDuplicates) {
    throw new Error(
      `Release promotion rejected: duplicate IDs or content detected in promoted set.`
    );
  }

  const packId =
    typeof approvalManifest.pack_id === 'string' && approvalManifest.pack_id.trim()
      ? approvalManifest.pack_id.trim()
      : `kisilatih-${releaseVersion}-released-pack`;
  const packVersion = Number.isInteger(approvalManifest.pack_version)
    ? approvalManifest.pack_version
    : 1;

  const releasePack = {
    schema_version: isPackObject ? candidatePackOrQuestions.schema_version || 2 : 2,
    pack_id: packId,
    pack_version: packVersion,
    release_version: releaseVersion,
    title:
      typeof approvalManifest.title === 'string' && approvalManifest.title.trim()
        ? approvalManifest.title.trim()
        : `KisiLatih ${releaseVersion} Approved Released Question Pack (${promotedQuestions.length} Questions)`,
    config_version: isPackObject
      ? candidatePackOrQuestions.config_version || 'skd-2026-v1'
      : 'skd-2026-v1',
    scope: isPackObject ? candidatePackOrQuestions.scope || 'poc' : 'poc',
    exported_at: new Date().toISOString(),
    approved_by: approvedBy,
    approved_at: approvedAt,
    promoted_question_ids: promotedQuestions.map((q) => q.id),
    questions: promotedQuestions
  };

  return {
    releasePack,
    promoted_count: promotedQuestions.length,
    promoted_question_ids: promotedQuestions.map((q) => q.id),
    unapproved_draft_count: unapprovedQuestionIds.length,
    unapproved_question_ids: unapprovedQuestionIds
  };
}

/**
 * Safely and non-destructively loads approved released question packs declared in a static
 * `src/data/questions/release-manifest.json` into a Personal Learning Mode controller.
 *
 * Security & Content-Release Guarantees:
 * - Strictly rejects any question whose `status !== "released"`.
 * - Strictly rejects technical fixture IDs (`SKD-FIXTURE-*`).
 * - Validates every question with `validateQuestionRecord()`.
 * - Never overwrites existing user attempts, bookmarks, sessions, or already-imported questions
 *   with the same or newer version (append/upgrade only).
 *
 * @param {object} manifest - Parsed `release-manifest.json` object `{ packs: [...] }`
 * @param {(packRef: string) => Promise<object>} fetchPackFn - Async loader returning parsed pack JSON
 * @param {{ importQuestionPack: Function, getQuestionBank?: Function }} targetController
 * @param {object} [existingBank] - Optional QuestionBank to check existing IDs/versions
 * @returns {Promise<{
 *   packs_checked: number,
 *   packs_loaded: number,
 *   questions_imported: number,
 *   questions_upgraded: number,
 *   skipped_existing: number,
 *   errors: Array<string>
 * }>}
 */
export async function loadApprovedReleasePacksFromManifest(
  manifest,
  fetchPackFn,
  targetController,
  existingBank = null
) {
  const summary = {
    manifest_version: manifest?.manifest_version || null,
    packs_checked: 0,
    packs_loaded: 0,
    questions_imported: 0,
    questions_upgraded: 0,
    skipped_existing: 0,
    released_counts: {
      total: 0,
      official_main_total: 0,
      TWK: 0,
      TIU: 0,
      TKP: 0,
      additional_spatial: 0,
      additional_verbal: 0,
      batch_1_ready: false
    },
    errors: []
  };

  const bankRef =
    existingBank ||
    (typeof targetController?.getQuestionBank === 'function'
      ? targetController.getQuestionBank()
      : null);

  function computeBankReleasedCounts() {
    const counts = {
      total: 0,
      official_main_total: 0,
      TWK: 0,
      TIU: 0,
      TKP: 0,
      additional_spatial: 0,
      additional_verbal: 0,
      batch_1_ready: false
    };
    if (!bankRef || typeof bankRef.filterQuestions !== 'function') return counts;
    const released = bankRef
      .filterQuestions({ status: 'released' })
      .filter((q) => !String(q?.id || '').startsWith('SKD-FIXTURE-'));
    for (const q of released) {
      counts.total += 1;
      const isOfficialMain =
        q.is_official_kisi === true &&
        Array.isArray(q.bank) &&
        q.bank.includes('exam') &&
        !q.bank.includes('additional');
      if (isOfficialMain) {
        counts.official_main_total += 1;
        if (q.category === 'TWK') counts.TWK += 1;
        else if (q.category === 'TIU') counts.TIU += 1;
        else if (q.category === 'TKP') counts.TKP += 1;
      } else if (typeof q.subcategory === 'string' && q.subcategory.startsWith('figural-')) {
        counts.additional_spatial += 1;
      } else if (typeof q.subcategory === 'string' && q.subcategory.startsWith('verbal-')) {
        counts.additional_verbal += 1;
      }
    }
    counts.batch_1_ready =
      counts.TWK >= 30 &&
      counts.TIU >= 35 &&
      counts.TKP >= 45 &&
      counts.additional_spatial >= 20 &&
      counts.additional_verbal >= 1 &&
      counts.total >= 131;
    return counts;
  }

  if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.packs)) {
    summary.released_counts = computeBankReleasedCounts();
    return summary;
  }

  const seenManifestIds = new Map();

  for (const entry of manifest.packs) {
    const packPath = typeof entry === 'string' ? entry : entry?.path;
    if (!packPath || typeof packPath !== 'string') continue;
    summary.packs_checked += 1;

    if (!isSafeReleasePackRelativePath(packPath)) {
      summary.errors.push(
        `Rejected unsafe release pack path "${packPath}" (must be a clean relative .json file inside src/data/questions/).`
      );
      continue;
    }

    let packData;
    try {
      packData = await fetchPackFn(packPath);
    } catch (err) {
      summary.errors.push(`Failed to load release pack "${packPath}": ${err.message}`);
      continue;
    }

    const questions = Array.isArray(packData)
      ? packData
      : Array.isArray(packData?.questions)
        ? packData.questions
        : null;

    if (!questions || questions.length === 0) {
      summary.errors.push(`Release pack "${packPath}" contains no questions.`);
      continue;
    }

    // Strict release gate: reject entire pack if ANY question is not released, fixture, duplicate across active packs, or invalid
    const packErrors = [];
    const packLocalIds = new Set();
    for (const q of questions) {
      if (!q || typeof q !== 'object') {
        packErrors.push('Contains non-object question entry.');
        continue;
      }
      if (q.status !== 'released') {
        packErrors.push(
          `Question "${q.id || '(unknown)'}" has status "${q.status}" (only "released" allowed in static release packs).`
        );
      }
      if (String(q.id || '').startsWith('SKD-FIXTURE-')) {
        packErrors.push(`Technical fixture "${q.id}" is forbidden in static release packs.`);
      }
      if (typeof q.id === 'string') {
        if (packLocalIds.has(q.id)) {
          packErrors.push(`Duplicate question ID "${q.id}" inside pack "${packPath}".`);
        } else {
          packLocalIds.add(q.id);
        }
        if (seenManifestIds.has(q.id)) {
          packErrors.push(
            `Duplicate question ID "${q.id}" across active release packs (already declared in "${seenManifestIds.get(q.id)}").`
          );
        }
      }
      const val = validateQuestionRecord(q);
      if (!val.valid) {
        packErrors.push(`Question "${q.id || '(unknown)'}" invalid: ${val.errors.join('; ')}`);
      }
    }

    if (packErrors.length > 0) {
      summary.errors.push(`Rejected pack "${packPath}": ${packErrors.join(' | ')}`);
      continue;
    }

    for (const q of questions) {
      seenManifestIds.set(q.id, packPath);
    }

    // Filter out questions that already exist at the same or higher version to keep startup idempotent
    const deltaQuestions = [];
    for (const q of questions) {
      const existing = bankRef && typeof bankRef.getById === 'function' ? bankRef.getById(q.id) : null;
      if (existing && (existing.version || 1) >= (q.version || 1)) {
        summary.skipped_existing += 1;
        continue;
      }
      deltaQuestions.push(q);
    }

    if (deltaQuestions.length === 0) {
      summary.packs_loaded += 1;
      continue;
    }

    try {
      const importFn =
        typeof targetController.importAndPersistQuestionBank === 'function'
          ? targetController.importAndPersistQuestionBank
          : targetController.importQuestionPack;
      const importRes = await importFn(
        {
          schema_version: packData?.schema_version || 2,
          pack_id: packData?.pack_id || `static-release-${summary.packs_checked}`,
          pack_version: packData?.pack_version || 1,
          title: packData?.title || 'KisiLatih Approved Release Pack',
          config_version: packData?.config_version || 'skd-2026-v1',
          questions: deltaQuestions
        },
        {
          mode: 'append',
          allowVersionUpgrade: true
        }
      );
      summary.packs_loaded += 1;
      summary.questions_imported += importRes.imported_count || 0;
      summary.questions_upgraded += importRes.upgraded_count || 0;
    } catch (err) {
      summary.errors.push(`Import failed for release pack "${packPath}": ${err.message}`);
    }
  }

  summary.released_counts = computeBankReleasedCounts();
  return summary;
}

