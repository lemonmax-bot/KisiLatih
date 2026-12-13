/**
 * Browser-Compatible Schema & Pack Validator — KisiLatih
 *
 * Pure ES Module (zero Node.js dependencies) that validates question packs
 * and individual question records in browser runtime before importing into IndexedDB.
 */

import {
  validateQuestionRecord,
  detectDuplicateQuestions
} from './question-validator.js';

/**
 * Validates a parsed JSON question pack or array of question records in the browser.
 *
 * @param {any} packOrQuestions
 * @returns {{ valid: boolean, errors: Array<string>, question_count: number }}
 */
export function validateQuestionPackWithSchema(packOrQuestions) {
  const errors = [];

  if (!packOrQuestions || typeof packOrQuestions !== 'object') {
    return {
      valid: false,
      errors: ['Berkas JSON harus berupa objek paket soal atau array daftar soal.'],
      question_count: 0
    };
  }

  let questions = [];
  if (Array.isArray(packOrQuestions)) {
    questions = packOrQuestions;
  } else {
    if (
      packOrQuestions.schema_version !== undefined &&
      packOrQuestions.schema_version !== 1 &&
      packOrQuestions.schema_version !== 2
    ) {
      errors.push(
        `schema_version "${String(packOrQuestions.schema_version)}" tidak didukung (gunakan versi 1 atau 2).`
      );
    }
    if (!Array.isArray(packOrQuestions.questions)) {
      return {
        valid: false,
        errors: ['Objek paket soal JSON wajib memiliki properti array "questions".'],
        question_count: 0
      };
    }
    questions = packOrQuestions.questions;
  }

  if (questions.length === 0) {
    return {
      valid: false,
      errors: ['Paket soal JSON tidak berisi satu pun rekaman soal (questions kosong).'],
      question_count: 0
    };
  }

  for (let i = 0; i < questions.length; i += 1) {
    const q = questions[i];
    const res = validateQuestionRecord(q);
    if (!res.valid) {
      const qLabel = q && typeof q.id === 'string' ? q.id : `indeks #${i}`;
      for (const err of res.errors) {
        errors.push(`Soal "${qLabel}": ${err}`);
      }
    }
  }

  if (errors.length === 0) {
    const dupeRes = detectDuplicateQuestions(questions, []);
    if (dupeRes.hasDuplicates) {
      for (const idErr of dupeRes.duplicateIds) {
        errors.push(`Duplikasi ID soal di dalam paket: "${idErr.id}".`);
      }
      for (const hashErr of dupeRes.duplicateContents) {
        errors.push(
          `Duplikasi isi naskah soal antara "${hashErr.incomingId}" dan "${hashErr.existingId}".`
        );
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    question_count: questions.length
  };
}
