/**
 * KisiLatih — Question Bank Expansion Workflow (Blueprint 1,100 + 200 + 1 = 1,301)
 *
 * Implements the consolidated 1,301-question production blueprint aligned with
 * verified KepmenPANRB No. 674 Tahun 2026:
 *
 * 1. Main Official-Scope SKD Bank (1,100 questions = 10 full CAT packages):
 *    - TWK (300): nasionalisme (70), integritas (70), bela-negara (50),
 *      empat-konsensus (60), bahasa-indonesia (50)
 *    - TIU (350):
 *      * Verbal (120): verbal-silogisme (50), verbal-induktif (40), verbal-analitis (30)
 *      * Numerical (120): numerik-berhitung (30), numerik-deret-angka (30),
 *        numerik-perbandingan-kuantitatif (30), numerik-soal-cerita (30)
 *      * Figural (110): figural-serial (40), figural-analogi (40), figural-matriks (30)
 *    - TKP (450): pelayanan-publik (80), jejaring-kerja (80), sosial-budaya (80),
 *      adaptasi-tik (70), profesionalisme (70), anti-radikalisme (70)
 *
 * 2. Additional Spatial Practice Bank (200 questions — non-kisi, excluded from CAT):
 *    - figural-rotasi-objek (50)
 *    - figural-rotasi-kubus (40)
 *    - figural-jaring-kubus (50)
 *    - figural-rakitan-gambar (40)
 *    - figural-refleksi-cermin (20)
 *    (Zero quota for figural-matriks-spasial or figural-ketidaksamaan-spasial)
 *
 * 3. Non-Spatial Additional Practice (1 existing item):
 *    - verbal-analogi (1 — SKD-TIU-0001)
 *
 * Grand Total Target = 1,301 questions (1,100 + 200 + 1).
 *
 * All newly generated or scaffolded questions strictly start with `"status": "draft"`
 * until independently audited and explicitly approved by the Product Owner.
 */

import {
  OFFICIAL_SUBCATEGORIES,
  ADDITIONAL_PRACTICE_SUBCATEGORIES
} from './question-validator.js';

export const GRAND_TOTAL_TARGET = 1301;

/**
 * Internal learning design difficulty targets for drafting batches.
 * Explicitly NOT an official BKN difficulty distribution.
 */
export const DIFFICULTY_DRAFTING_TARGETS = Object.freeze({
  easy: { ratio: 0.3, levels: [1, 2], label: 'Mudah (internal drafting target 30%)' },
  medium: { ratio: 0.45, levels: [3], label: 'Sedang (internal drafting target 45%)' },
  hard: { ratio: 0.25, levels: [4, 5], label: 'Sulit (internal drafting target 25%)' },
  is_official_bkn_distribution: false,
  note: 'Internal KisiLatih learning design target only; not an official BKN exam distribution.'
});

export const BLUEPRINT_SUBCATEGORY_QUOTAS = Object.freeze({
  main_official_kisi: Object.freeze({
    total: 1100,
    TWK: Object.freeze({
      total: 300,
      nasionalisme: 70,
      integritas: 70,
      'bela-negara': 50,
      'empat-konsensus': 60,
      'bahasa-indonesia': 50
    }),
    TIU: Object.freeze({
      total: 350,
      'verbal-silogisme': 50,
      'verbal-induktif': 40,
      'verbal-analitis': 30,
      'numerik-berhitung': 30,
      'numerik-deret-angka': 30,
      'numerik-perbandingan-kuantitatif': 30,
      'numerik-soal-cerita': 30,
      'figural-serial': 40,
      'figural-analogi': 40,
      'figural-matriks': 30
    }),
    TKP: Object.freeze({
      total: 450,
      'pelayanan-publik': 80,
      'jejaring-kerja': 80,
      'sosial-budaya': 80,
      'adaptasi-tik': 70,
      profesionalisme: 70,
      'anti-radikalisme': 70
    })
  }),
  additional_spatial: Object.freeze({
    total: 200,
    'figural-rotasi-objek': 50,
    'figural-rotasi-kubus': 40,
    'figural-jaring-kubus': 50,
    'figural-rakitan-gambar': 40,
    'figural-refleksi-cermin': 20
  }),
  additional_verbal_existing: Object.freeze({
    total: 1,
    'verbal-analogi': 1
  })
});

export const EXPANSION_MILESTONE_TARGETS = Object.freeze({
  'poc-31': {
    id: 'poc-31',
    label: 'Tahap 1 — 31 Soal Kandidat Awal (29 Kisi Resmi + 2 Latihan Tambahan)',
    total: 31,
    scope: 'candidate_poc',
    by_category: { TWK: 8, TIU: 11, TKP: 12 },
    official_kisi_total: 29,
    additional_practice_total: 2,
    required_status: 'draft_or_released'
  },
  'main-110': {
    id: 'main-110',
    label: 'Tahap 2 — 110 Soal Bank Utama (1 Paket SKD CAT Penuh)',
    total: 110,
    scope: 'official_kisi',
    by_category: { TWK: 30, TIU: 35, TKP: 45 },
    required_status: 'released'
  },
  'main-330': {
    id: 'main-330',
    label: 'Tahap 3 — 330 Soal Bank Utama (3 Paket SKD CAT)',
    total: 330,
    scope: 'official_kisi',
    by_category: { TWK: 90, TIU: 105, TKP: 135 },
    required_status: 'released'
  },
  'main-550': {
    id: 'main-550',
    label: 'Tahap 4 — 550 Soal Bank Utama (5 Paket SKD CAT)',
    total: 550,
    scope: 'official_kisi',
    by_category: { TWK: 150, TIU: 175, TKP: 225 },
    required_status: 'released'
  },
  'main-1100': {
    id: 'main-1100',
    label: 'Tahap 5 — 1.100 Soal Bank Utama (10 Paket SKD CAT)',
    total: 1100,
    scope: 'official_kisi',
    by_category: { TWK: 300, TIU: 350, TKP: 450 },
    required_status: 'released'
  },
  'spatial-200': {
    id: 'spatial-200',
    label: 'Bank Latihan Tambahan — 200 Soal Spasial Non-Kisi',
    total: 200,
    scope: 'additional_spatial',
    by_subcategory: {
      'figural-rotasi-objek': 50,
      'figural-rotasi-kubus': 40,
      'figural-jaring-kubus': 50,
      'figural-rakitan-gambar': 40,
      'figural-refleksi-cermin': 20
    },
    required_status: 'released'
  }
});

export const SPATIAL_ENRICHMENT_SUBCATEGORIES = Object.freeze([
  {
    code: 'figural-rotasi-objek',
    label: 'Rotasi Objek 2D (Object Rotation)',
    target_count: 50
  },
  {
    code: 'figural-rotasi-kubus',
    label: 'Rotasi Kubus 3D (Cube Rotation)',
    target_count: 40
  },
  {
    code: 'figural-jaring-kubus',
    label: 'Jaring-Jaring Kubus (Cube Nets)',
    target_count: 50
  },
  {
    code: 'figural-rakitan-gambar',
    label: 'Rakitan & Penggabungan Gambar (Image Assembly)',
    target_count: 40
  },
  {
    code: 'figural-refleksi-cermin',
    label: 'Refleksi Cermin (Mirror Reflection)',
    target_count: 20
  }
]);

/**
 * 10-batch incremental content production plan reaching 1,100 main + 200 spatial + 1 existing verbal = 1,301 total.
 * Batch 1 accounts for the 31 reconciled PoC items (29 main + 1 spatial + 1 verbal analogy) and drafts 100 new items.
 * Batches 2–10 each draft 110 main (30 TWK, 35 TIU, 45 TKP) + 20 spatial = 130 new items per batch.
 */
export const EXPANSION_BATCH_PLAN = Object.freeze([
  Object.freeze({
    batch_number: 1,
    label: 'Batch 1 (Mencapai 1 Paket CAT Penuh + 20 Spasial + 1 Verbal Analogi)',
    existing_included: { main_total: 29, TWK: 8, TIU: 9, TKP: 12, spatial: 1, verbal_additional: 1 },
    new_draft_delta: { total: 100, main_total: 81, TWK: 22, TIU: 26, TKP: 33, spatial: 19 },
    cumulative_target: { grand_total: 131, main_total: 110, spatial: 20, verbal_additional: 1 }
  }),
  ...Array.from({ length: 9 }, (_, idx) => {
    const batchNumber = idx + 2;
    const mainCum = 110 * batchNumber;
    const spatialCum = 20 * batchNumber;
    return Object.freeze({
      batch_number: batchNumber,
      label: `Batch ${batchNumber} (+110 Bank Utama + 20 Spasial)`,
      new_draft_delta: { total: 130, main_total: 110, TWK: 30, TIU: 35, TKP: 45, spatial: 20 },
      cumulative_target: {
        grand_total: mainCum + spatialCum + 1,
        main_total: mainCum,
        spatial: spatialCum,
        verbal_additional: 1
      }
    });
  })
]);

function setHasValue(setOrArray, val) {
  if (!setOrArray) return false;
  if (setOrArray instanceof Set) return setOrArray.has(val);
  if (Array.isArray(setOrArray)) return setOrArray.includes(val);
  return false;
}

/**
 * Evaluate the current question bank's readiness against all expansion targets.
 *
 * @param {Array<object>} questions - list of question records (excluding technical fixtures)
 * @returns {object}
 */
export function evaluateExpansionReadiness(questions = []) {
  const nonFixtureQuestions = (Array.isArray(questions) ? questions : []).filter(
    (q) => q && !q.is_Select_Fixture && !String(q.id || '').startsWith('SKD-FIXTURE-')
  );

  const officialKisiQuestions = nonFixtureQuestions.filter(
    (q) => q.is_official_kisi === true && Array.isArray(q.bank) && q.bank.includes('exam')
  );
  const additionalPracticeQuestions = nonFixtureQuestions.filter(
    (q) => q.is_official_kisi === false || (Array.isArray(q.bank) && q.bank.includes('additional'))
  );
  const additionalSpatialQuestions = additionalPracticeQuestions.filter(
    (q) => typeof q.subcategory === 'string' && q.subcategory.startsWith('figural-')
  );
  const additionalVerbalQuestions = additionalPracticeQuestions.filter(
    (q) => typeof q.subcategory === 'string' && q.subcategory.startsWith('verbal-')
  );

  const countByCategoryAndStatus = (list) => {
    const summary = {
      total: list.length,
      draft: 0,
      in_review: 0,
      released: 0,
      by_category: {
        TWK: { total: 0, draft: 0, released: 0 },
        TIU: { total: 0, draft: 0, released: 0 },
        TKP: { total: 0, draft: 0, released: 0 }
      }
    };
    for (const q of list) {
      if (q.status === 'draft') summary.draft += 1;
      else if (q.status === 'in_review') summary.in_review += 1;
      else if (q.status === 'released') summary.released += 1;

      const cat = summary.by_category[q.category];
      if (cat) {
        cat.total += 1;
        if (q.status === 'draft') cat.draft += 1;
        if (q.status === 'released') cat.released += 1;
      }
    }
    return summary;
  };

  const officialSummary = countByCategoryAndStatus(officialKisiQuestions);
  const spatialSummary = countByCategoryAndStatus(additionalSpatialQuestions);
  const verbalAdditionalSummary = countByCategoryAndStatus(additionalVerbalQuestions);

  const milestones = Object.values(EXPANSION_MILESTONE_TARGETS).map((target) => {
    if (target.scope === 'additional_spatial') {
      const currentCount = spatialSummary.released;
      const draftCount = spatialSummary.draft;
      return {
        id: target.id,
        label: target.label,
        target_total: target.total,
        released_count: currentCount,
        draft_count: draftCount,
        remaining_to_release: Math.max(0, target.total - currentCount),
        progress_percent: Math.min(100, Math.round((currentCount / target.total) * 100)),
        is_complete: currentCount >= target.total
      };
    }

    const useAllStatuses = target.required_status === 'draft_or_released';
    const currentCount = useAllStatuses ? nonFixtureQuestions.length : officialSummary.released;
    const draftCount = officialSummary.draft;

    return {
      id: target.id,
      label: target.label,
      target_total: target.total,
      released_count: officialSummary.released,
      draft_count: draftCount,
      qualified_count: currentCount,
      remaining_to_release: Math.max(0, target.total - currentCount),
      progress_percent: Math.min(100, Math.round((currentCount / target.total) * 100)),
      is_complete: currentCount >= target.total
    };
  });

  return {
    grand_total_target: GRAND_TOTAL_TARGET,
    total_non_fixture_questions: nonFixtureQuestions.length,
    official_kisi_summary: officialSummary,
    additional_spatial_summary: spatialSummary,
    additional_verbal_summary: verbalAdditionalSummary,
    milestones
  };
}

/**
 * Create a compliant schema v2 draft candidate question scaffold enforcing:
 * - status: "draft" (NEVER "released" before independent audit)
 * - stable question ID and version: 1
 * - strict separation of official kisi (`bank: ["learning", "exam"]`) vs additional practice (`bank: ["learning", "additional"]`)
 *
 * @param {object} spec
 * @param {string} spec.id
 * @param {'TWK'|'TIU'|'TKP'} spec.category
 * @param {string} spec.subcategory
 * @param {boolean} [spec.isOfficialKisi]
 * @param {number} [spec.difficulty]
 * @returns {object}
 */
export function createDraftCandidateScaffold({
  id,
  category,
  subcategory,
  isOfficialKisi = true,
  difficulty = 3
}) {
  if (!id || typeof id !== 'string') {
    throw new Error('createDraftCandidateScaffold requires a valid question id string.');
  }
  if (!['TWK', 'TIU', 'TKP'].includes(category)) {
    throw new Error(`Invalid category "${category}". Expected TWK, TIU, or TKP.`);
  }

  const officialAllowed = OFFICIAL_SUBCATEGORIES[category];
  if (isOfficialKisi && !setHasValue(officialAllowed, subcategory)) {
    throw new Error(
      `Subcategory "${subcategory}" is not in verified KepmenPANRB No. 674/2026 official kisi-kisi for ${category}.`
    );
  }
  if (
    !isOfficialKisi &&
    !setHasValue(ADDITIONAL_PRACTICE_SUBCATEGORIES, subcategory) &&
    !setHasValue(officialAllowed, subcategory)
  ) {
    throw new Error(
      `Subcategory "${subcategory}" is not recognized for additional practice in ${category}.`
    );
  }

  const isTkp = category === 'TKP';

  return {
    schema_version: 2,
    id,
    version: 1,
    category,
    subcategory,
    difficulty: Number.isInteger(difficulty) && difficulty >= 1 && difficulty <= 5 ? difficulty : 3,
    status: 'draft', // Mandatory rule: generated/candidate questions MUST start as draft
    bank: isOfficialKisi ? ['learning', 'exam'] : ['learning', 'additional'],
    question: '[DRAFT — Isi pokok pertanyaan lengkap di sini minimal 20 karakter untuk validasi skema]',
    question_math: null,
    table: null,
    figure: null,
    options: ['A', 'B', 'C', 'D', 'E'].map((optId) => ({
      option_id: optId,
      text: `[DRAFT Pilihan Jawaban Opsi ${optId}]`,
      image_svg: null
    })),
    key: isTkp ? null : 'A',
    tkp_weights: isTkp ? { A: 5, B: 4, C: 3, D: 2, E: 1 } : null,
    explanation: '[DRAFT — Penjelasan komprehensif atas kunci jawaban dan analisis pengecoh]',
    explanation_steps: [
      'Identifikasi konsep utama dalam pokok soal.',
      'Evaluasi ketepatan masing-masing opsi A hingga E.'
    ],
    figure_explanation: null,
    figure_explanation_spec: null,
    tkp_weight_reasons: isTkp
      ? {
          A: 'Tindakan paling profesional dan solutif sesuai indikator TKP (bobot latihan 5 — buatan AI, bukan kunci resmi BKN).',
          B: 'Tindakan konstruktif namun masih kurang komprehensif (bobot latihan 4).',
          C: 'Tindakan normatif standar dengan inisiatif terbatas (bobot latihan 3).',
          D: 'Tindakan pasif yang menunda penyelesaian masalah (bobot latihan 2).',
          E: 'Tindakan kontraproduktif terhadap indikator pelayanan/kerja (bobot latihan 1).'
        }
      : null,
    fast_method: '[DRAFT — Ringkasan metode cepat penyelesaian soal]',
    reference: isOfficialKisi
      ? 'KepmenPANRB No. 674 Tahun 2026'
      : 'Latihan Tambahan Non-Kisi Resmi KepmenPANRB No. 674/2026',
    is_official_kisi: Boolean(isOfficialKisi),
    history: [
      {
        version: 1,
        date: '2026-12-11',
        change: 'initial draft candidate scaffold',
        by: 'expansion-workflow'
      }
    ]
  };
}
