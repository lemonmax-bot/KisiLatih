import {changePage, dashboard, bindDesign} from './design.js';
/**
 * KisiLatih — Browser Application Controller (Revision 7: UAT Remediation)
 *
 * Plain ES Module controller connecting:
 * - Isolated Learning Environment (`createIsolatedLearningEnvironment` in `learning-engine.js`)
 *   with automatic active-mode persistence across page reloads and browser restarts (`localStorage`)
 *   and 100% non-destructive IndexedDB initialization (`kisilatih_db` vs `kisilatih-test`).
 * - Official vs. Additional Practice (`non-kisi`) subcategory separation.
 * - Safe Figural SVG rendering (`renderSafeSvgInto` — zero `innerHTML` for SVG strings).
 * - Immediate feedback after explicit answer confirmation (`selectDraftOption` -> `confirmAnswer`).
 * - Empty Bank user guidance, transparent question availability summary, and clean study UI.
 */

import {
  createIsolatedLearningEnvironment,
  readPersistedActiveMode,
  classifyMasteryBand,
  DEFAULT_SUBCATEGORY_MIN_SAMPLE_SIZE,
  DEFAULT_CATEGORY_MIN_SAMPLE_SIZE,
  REAL_DB_NAME,
  TECHNICAL_TEST_DB_NAME
} from './learning-engine.js';

import {
  OFFICIAL_SUBCATEGORIES,
  ADDITIONAL_PRACTICE_SUBCATEGORIES
} from './question-validator.js';

import { validateQuestionPackWithSchema } from './browser-schema-validator.js';
import { runBrowserPersistenceDiagnostics } from './storage-diagnostics.js';
import { evaluateExpansionReadiness } from './expansion-workflow.js';
import { loadApprovedReleasePacksFromManifest } from './release-workflow.js';

const TECHNICAL_FIXTURE_URL = new URL('../data/fixtures/m3-ui-test-fixture.json', import.meta.url).href;
const RELEASE_MANIFEST_URL = new URL('../data/questions/release-manifest.json', import.meta.url).href;

/**
 * Global isolated learning environment instance
 */
const isolatedEnv = createIsolatedLearningEnvironment({
  realDbName: REAL_DB_NAME,
  testDbName: TECHNICAL_TEST_DB_NAME,
  initialRealQuestions: [],
  fixtureQuestions: []
});

let cachedFixtureQuestions = null;
let currentViewName = 'home';
let pendingInterruptedSessionId = null;
let catTimerIntervalId = null;
let eventsAlreadyBound = false;

// ============================================================================
// SAFE SVG DOM RENDERER (Zero innerHTML injection for untrusted/figural SVG)
// ============================================================================

const ALLOWED_SVG_TAGS = new Set([
  'svg',
  'g',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'path',
  'text',
  'tspan',
  'defs',
  'marker'
]);

const ALLOWED_SVG_ATTRS = new Set([
  'viewBox',
  'width',
  'height',
  'xmlns',
  'x',
  'y',
  'x1',
  'y1',
  'x2',
  'y2',
  'cx',
  'cy',
  'r',
  'rx',
  'ry',
  'd',
  'points',
  'fill',
  'stroke',
  'stroke-width',
  'stroke-dasharray',
  'stroke-linecap',
  'stroke-linejoin',
  'transform',
  'opacity',
  'font-size',
  'font-family',
  'font-weight',
  'text-anchor',
  'dominant-baseline',
  'id',
  'markerWidth',
  'markerHeight',
  'refX',
  'refY',
  'orient',
  'marker-end',
  'marker-start',
  'role',
  'aria-label'
]);

/**
 * Safely parses an SVG string with DOMParser and clones only whitelisted SVG
 * elements and attributes into `targetContainer`.
 *
 * @param {HTMLElement} targetContainer
 * @param {string} svgString
 * @param {string} [altText]
 */
export function renderSafeSvgInto(targetContainer, svgString, altText = '') {
  if (!targetContainer) return false;
  targetContainer.replaceChildren();

  if (typeof svgString !== 'string' || !svgString.trim()) {
    return false;
  }

  const parser = new DOMParser();
  const parsedDoc = parser.parseFromString(svgString, 'image/svg+xml');
  const parserError = parsedDoc.querySelector('parsererror');
  const rootSvg = parsedDoc.documentElement;

  if (parserError || !rootSvg || rootSvg.tagName.toLowerCase() !== 'svg') {
    const fallback = document.createElement('div');
    fallback.className = 'text-xs text-rose-700 font-mono p-2';
    fallback.textContent = altText || 'Gambar figural tidak dapat ditampilkan.';
    targetContainer.appendChild(fallback);
    return false;
  }

  const SVG_NS = 'http://www.w3.org/2000/svg';

  function cloneSanitizedSvgNode(sourceNode) {
    if (sourceNode.nodeType === Node.TEXT_NODE) {
      return document.createTextNode(sourceNode.nodeValue || '');
    }
    if (sourceNode.nodeType !== Node.ELEMENT_NODE) {
      return null;
    }

    const tagName = sourceNode.tagName.toLowerCase();
    if (!ALLOWED_SVG_TAGS.has(tagName)) {
      return null;
    }

    const cleanEl = document.createElementNS(SVG_NS, tagName);
    for (const attr of Array.from(sourceNode.attributes)) {
      const attrName = attr.name;
      const attrVal = attr.value || '';
      if (attrName.toLowerCase().startsWith('on')) continue;
      if (!ALLOWED_SVG_ATTRS.has(attrName)) continue;
      if (/javascript:|data:text\/html/i.test(attrVal)) continue;
      cleanEl.setAttribute(attrName, attrVal);
    }

    for (const child of Array.from(sourceNode.childNodes)) {
      const sanitizedChild = cloneSanitizedSvgNode(child);
      if (sanitizedChild) {
        cleanEl.appendChild(sanitizedChild);
      }
    }
    return cleanEl;
  }

  const safeSvgRoot = cloneSanitizedSvgNode(rootSvg);
  if (!safeSvgRoot) return false;

  if (!safeSvgRoot.getAttribute('viewBox')) {
    safeSvgRoot.setAttribute('viewBox', '0 0 120 120');
  }
  safeSvgRoot.setAttribute('class', 'w-full h-auto max-w-full max-h-60 mx-auto select-none block');
  const resolvedLabel = (altText || rootSvg.getAttribute('aria-label') || '').trim();
  if (resolvedLabel) {
    safeSvgRoot.setAttribute('role', 'img');
    safeSvgRoot.setAttribute('aria-label', resolvedLabel);
  }

  targetContainer.appendChild(safeSvgRoot);
  return true;
}

// ============================================================================
// UI NOTIFICATION & VIEW ROUTING HELPERS
// ============================================================================

function showStatusBanner(message, tone = 'info') {
  const banner = document.getElementById('global-status-banner');
  const msgEl = document.getElementById('global-status-message');
  if (!banner || !msgEl) return;

  banner.className = 'rounded-lg border px-4 py-3 text-sm font-medium flex items-center justify-between gap-3';
  if (tone === 'error') {
    banner.classList.add('bg-rose-50', 'border-rose-300', 'text-rose-900');
  } else if (tone === 'success') {
    banner.classList.add('bg-emerald-50', 'border-emerald-300', 'text-emerald-900');
  } else if (tone === 'warning') {
    banner.classList.add('bg-amber-50', 'border-amber-300', 'text-amber-950');
  } else {
    banner.classList.add('bg-slate-100', 'border-slate-300', 'text-slate-900');
  }

  msgEl.textContent = message;
  banner.classList.remove('hidden');
}

function hideStatusBanner() {
  const banner = document.getElementById('global-status-banner');
  if (banner) banner.classList.add('hidden');
}

function switchView(viewName) {
  currentViewName = viewName;
  changePage(viewName);
  if (viewName !== 'drill-active') document.getElementById('clock-strip').hidden = true;
  const sections = document.querySelectorAll('.view-section');
  for (const sec of sections) {
    if (sec.id === `view-${viewName}`) {
      sec.classList.remove('hidden');
    } else {
      sec.classList.add('hidden');
    }
  }

  const navButtons = document.querySelectorAll('.nav-tab');
  for (const btn of navButtons) {
    const target = btn.getAttribute('data-nav');
    if (target === viewName) {
      btn.className =
        'nav-tab px-3.5 py-2 rounded-lg text-sm font-semibold bg-slate-900 text-white transition-colors cursor-pointer inline-flex items-center gap-1.5';
    } else {
      btn.className =
        'nav-tab px-3.5 py-2 rounded-lg text-sm font-medium text-slate-700 hover:bg-slate-100 transition-colors cursor-pointer inline-flex items-center gap-1.5';
    }
  }
}

function formatMasteryBadgeStyle(bandKey) {
  switch (bandKey) {
    case 'sangat_baik':
    case 'kuat':
      return 'px-2.5 py-1 rounded text-xs font-bold bg-emerald-100 text-emerald-900 border border-emerald-300';
    case 'baik':
    case 'cukup_baik':
      return 'px-2.5 py-1 rounded text-xs font-bold bg-blue-100 text-blue-900 border border-blue-300';
    case 'cukup':
    case 'dasar_terbentuk':
      return 'px-2.5 py-1 rounded text-xs font-bold bg-amber-100 text-amber-900 border border-amber-300';
    case 'belum_dikuasai':
      return 'px-2.5 py-1 rounded text-xs font-bold bg-orange-100 text-orange-900 border border-orange-300';
    case 'sangat_lemah':
    case 'perlu_perhatian_khusus':
      return 'px-2.5 py-1 rounded text-xs font-bold bg-rose-100 text-rose-900 border border-rose-300';
    default:
      return 'px-2.5 py-1 rounded text-xs font-semibold bg-slate-100 text-slate-700 border border-slate-200';
  }
}

function formatDifficultyLabel(difficulty) {
  if ([1,2,'easy'].includes(difficulty)) return 'Mudah';
  if ([4,5,'hard'].includes(difficulty)) return 'Sulit';
  return 'Sedang';
}

function formatSubcategoryLabel(subcat) {
  if (!subcat) return 'Umum';
  return subcat
    .split('-')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

// ============================================================================
// ENVIRONMENT & TECHNICAL TEST MODE MANAGEMENT
// ============================================================================

async function loadTechnicalFixtureQuestions() {
  if (Array.isArray(cachedFixtureQuestions) && cachedFixtureQuestions.length > 0) {
    return cachedFixtureQuestions;
  }
  const resp = await fetch(TECHNICAL_FIXTURE_URL);
  if (!resp.ok) {
    throw new Error(`Gagal memuat berkas soal contoh: HTTP ${resp.status}`);
  }
  const pack = await resp.json();
  cachedFixtureQuestions = Array.isArray(pack.questions) ? pack.questions : [];
  return cachedFixtureQuestions;
}

function updateEnvironmentIndicators() {
  const isTestMode = isolatedEnv.isTechnicalTestModeActive();
  const topBanner = document.getElementById('technical-test-mode-banner');
  const topActiveBadge = document.getElementById('top-active-mode-badge');
  const headerToggleBtn = document.getElementById('btn-header-toggle-test-mode');
  const homeModePill = document.getElementById('home-active-mode-pill');
  const bankBadge = document.getElementById('bank-active-env-badge');
  const bankToggleBtn = document.getElementById('btn-bank-toggle-test-mode');
  const footerIndicator = document.getElementById('footer-env-indicator');
  const sysinfoModeLabel = document.getElementById('sysinfo-active-mode-label');

  if (topBanner) {
    topBanner.classList.toggle('hidden', !isTestMode);
  }

  if (topActiveBadge) {
    if (isTestMode) {
      topActiveBadge.className =
        'inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-xs font-semibold bg-indigo-900 text-indigo-100 border border-indigo-600';
      topActiveBadge.textContent = '● Mode Uji Teknis (6 Soal Contoh)';
    } else {
      topActiveBadge.className =
        'inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-xs font-semibold bg-emerald-950/90 text-emerald-300 border border-emerald-700/70';
      topActiveBadge.textContent = '● Mode Belajar Pribadi';
    }
  }

  if (headerToggleBtn) {
    if (isTestMode) {
      headerToggleBtn.textContent = 'Kembali ke Mode Belajar Pribadi';
      headerToggleBtn.className =
        'px-2.5 py-1 rounded text-xs font-semibold bg-indigo-700 hover:bg-indigo-600 text-white border border-indigo-500 transition-colors cursor-pointer';
    } else {
      headerToggleBtn.textContent = 'Buka Mode Uji Teknis (6 Soal Contoh)';
      headerToggleBtn.className =
        'px-2.5 py-1 rounded text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition-colors cursor-pointer';
    }
  }

  if (homeModePill) {
    if (isTestMode) {
      homeModePill.className = 'px-2.5 py-1 rounded bg-indigo-100 text-indigo-900 font-bold';
      homeModePill.textContent = 'Mode Uji Teknis (6 Soal Contoh)';
    } else {
      homeModePill.className = 'px-2.5 py-1 rounded bg-emerald-100 text-emerald-900 font-bold';
      homeModePill.textContent = 'Mode Belajar Pribadi';
    }
  }

  if (bankBadge) {
    if (isTestMode) {
      bankBadge.className = 'px-3 py-1.5 rounded-lg text-xs font-semibold bg-indigo-100 text-indigo-900 border border-indigo-300';
      bankBadge.textContent = 'Mode Aktif: Mode Uji Teknis (6 Soal Contoh)';
    } else {
      bankBadge.className = 'px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-100 text-emerald-900 border border-emerald-300';
      bankBadge.textContent = 'Mode Aktif: Mode Belajar Pribadi';
    }
  }

  if (bankToggleBtn) {
    if (isTestMode) {
      bankToggleBtn.textContent = 'Kembali ke Mode Belajar Pribadi';
      bankToggleBtn.className =
        'px-4 py-2.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-sm font-semibold cursor-pointer';
    } else {
      bankToggleBtn.textContent = 'Aktifkan Mode Uji Teknis (6 Soal Contoh)';
      bankToggleBtn.className =
        'px-4 py-2.5 rounded-lg bg-indigo-700 hover:bg-indigo-600 text-white text-sm font-semibold cursor-pointer';
    }
  }

  if (footerIndicator) {
    footerIndicator.textContent = isTestMode
      ? 'Mode Aktif: Mode Uji Teknis (6 Soal Contoh Terisolasi)'
      : 'Mode Aktif: Mode Belajar Pribadi';
  }

  if (sysinfoModeLabel) {
    sysinfoModeLabel.textContent = isTestMode
      ? 'Mode Uji Teknis (kisilatih-test — 6 Soal Contoh)'
      : 'Mode Belajar Pribadi (kisilatih_db)';
  }
}

async function enterTechnicalTestModeUI() {
  try {
    const fixtures = await loadTechnicalFixtureQuestions();
    await isolatedEnv.enterTechnicalTestMode(fixtures);
    updateEnvironmentIndicators();
    await refreshAllViews();
    showStatusBanner(
      'Mode Uji Teknis aktif: 6 soal contoh siap digunakan. Seluruh riwayat latihan, Error Bank, dan bookmark pada mode ini tersimpan secara permanen dan tetap utuh saat peramban dimuat ulang.',
      'info'
    );
  } catch (err) {
    showStatusBanner(`Gagal mengaktifkan Mode Uji Teknis: ${err.message}`, 'error');
  }
}

async function exitTechnicalTestModeUI() {
  isolatedEnv.exitTechnicalTestMode();
  updateEnvironmentIndicators();
  await refreshAllViews();
  showStatusBanner(
    'Kembali ke Mode Belajar Pribadi. Seluruh data pada Mode Uji Teknis tetap tersimpan dengan aman di penyimpanan terpisah.',
    'success'
  );
}

// ============================================================================
// INTERRUPTED SESSION RECOVERY CHECK
// ============================================================================

async function checkInterruptedSessionRecovery() {
  const controller = isolatedEnv.getActiveController();
  const recoveryBanner = document.getElementById('recovery-banner');
  const detailEl = document.getElementById('recovery-banner-detail');
  if (!recoveryBanner || !detailEl) return;

  try {
    const activeSessions = await controller.findInterruptedLearningSessions();
    if (Array.isArray(activeSessions) && activeSessions.length > 0) {
      const latest = activeSessions[0];
      pendingInterruptedSessionId = latest.session_id;
      const persistedDetail = await controller.getSession(latest.session_id);
      const snapshotList = Array.isArray(latest.question_snapshot)
        ? latest.question_snapshot
        : Array.isArray(latest.question_ids)
          ? latest.question_ids
          : [];
      const totalQ = snapshotList.length;
      const confirmedCount = Array.isArray(persistedDetail?.attempts)
        ? new Set(persistedDetail.attempts.map((a) => a.question_id)).size
        : latest.answers
          ? Object.values(latest.answers).filter((a) => a && a.confirmed).length
          : 0;
      detailEl.textContent = `Sesi latihan (${confirmedCount} dari ${totalQ} soal telah dikonfirmasi) belum diselesaikan. Anda dapat melanjutkan tepat dari posisi terakhir.`;
      recoveryBanner.classList.remove('hidden');
    } else {
      pendingInterruptedSessionId = null;
      recoveryBanner.classList.add('hidden');
    }
  } catch (_err) {
    pendingInterruptedSessionId = null;
    recoveryBanner.classList.add('hidden');
  }
}

// ============================================================================
// VIEW 1: HOME & DASHBOARD RENDERING
// ============================================================================

async function renderHomeAndGlobalBadges() {
  const controller = isolatedEnv.getActiveController();
  const bank = isolatedEnv.getActiveQuestionBank();
  const isTestMode = isolatedEnv.isTechnicalTestModeActive();

  const analytics = await controller.getLearningAnalytics();
  const errorBankItems = await controller.getErrorBankItems({ status: 'active' });
  const bookmarks = await controller.getBookmarkedQuestions();

  dashboard(analytics, bank, isTestMode);
  // Update Top Nav Badges
  const ebBadge = document.getElementById('nav-badge-error-bank');
  const bmBadge = document.getElementById('nav-badge-bookmarks');
  if (ebBadge) ebBadge.textContent = String(errorBankItems.length);
  if (bmBadge) bmBadge.textContent = String(bookmarks.length);

  // Empty Bank Guidance Panels (shown when 0 released questions exist in active bank)
  const releasedCount = analytics.released_questions_count || 0;
  const homeEmptyGuidance = document.getElementById('home-empty-bank-guidance');
  const setupEmptyGuidance = document.getElementById('setup-empty-bank-guidance');
  if (homeEmptyGuidance) {
    homeEmptyGuidance.classList.toggle('hidden', releasedCount > 0 || isTestMode);
  }
  if (setupEmptyGuidance) {
    setupEmptyGuidance.classList.toggle('hidden', releasedCount > 0 || isTestMode);
  }

  // Update Home Stat Strip
  const statReleased = document.getElementById('stat-home-released-count');
  const statBankNote = document.getElementById('stat-home-bank-note');
  const statAttempts = document.getElementById('stat-home-attempts-count');
  const statFirstAttempts = document.getElementById('stat-home-first-attempts');
  const statCompletedSessions = document.getElementById('stat-home-completed-sessions');
  const statEb = document.getElementById('stat-home-error-bank-count');
  const statBm = document.getElementById('stat-home-bookmark-count');

  if (statReleased) statReleased.textContent = String(releasedCount);
  if (statBankNote) {
    statBankNote.textContent = isTestMode
      ? '6 soal contoh latihan aktif'
      : releasedCount === 0
        ? 'Belum ada paket soal rilis diimpor'
        : `${releasedCount} soal rilis siap digunakan`;
  }
  if (statAttempts) statAttempts.textContent = String(analytics.total_attempts);
  if (statFirstAttempts) {
    statFirstAttempts.textContent = `${analytics.unique_first_attempts_count} soal unik pertama kali`;
  }
  if (statCompletedSessions) {
    statCompletedSessions.textContent = String(analytics.completed_learning_sessions_count || 0);
  }
  if (statEb) statEb.textContent = String(errorBankItems.length);
  if (statBm) statBm.textContent = String(bookmarks.length);

  // Update TWK / TIU / TKP Cards & Quick Drill Button States
  const categories = ['TWK', 'TIU', 'TKP'];
  for (const cat of categories) {
    const lower = cat.toLowerCase();
    const catStat = analytics.categories[cat];
    const catAvail = bank.filterQuestions({
      category: cat,
      includeNonReleased: false,
      includeNonKisi: false
    }).length;

    const badgeEl = document.getElementById(`badge-mastery-${lower}`);
    const availEl = document.getElementById(`count-available-${lower}`);
    const sampleEl = document.getElementById(`sample-progress-${lower}`);
    const accEl = document.getElementById(`accuracy-${lower}`);

    if (badgeEl && catStat) {
      badgeEl.className = formatMasteryBadgeStyle(catStat.mastery.band_key);
      badgeEl.textContent = catStat.mastery.label;
    }
    if (availEl) {
      availEl.textContent = `${catAvail} soal`;
    }
    if (sampleEl && catStat) {
      sampleEl.textContent = `${catStat.sample_size} / ${catStat.required_sample_size} soal unik`;
    }
    if (accEl && catStat) {
      if (catStat.sample_size === 0) {
        accEl.textContent = 'Belum ada data';
      } else {
        accEl.textContent = `${catStat.mastery.percentage}%`;
      }
    }

    // Enable or disable quick practice button based on actual available question count
    const quickBtns = document.querySelectorAll(`.btn-quick-drill[data-quick-category="${cat}"]`);
    for (const btn of quickBtns) {
      if (catAvail === 0) {
        btn.disabled = true;
        btn.textContent = `Latihan Cepat ${cat} (0 Soal Tersedia)`;
      } else {
        btn.disabled = false;
        btn.textContent = `Latihan Cepat ${cat} (${catAvail} Soal Tersedia)`;
      }
    }
  }
}

// ============================================================================
// VIEW 2: DRILL SETUP & SUBCATEGORY FILTERING
// ============================================================================

function populateSubcategoryDropdown() {
  const sourceEl = document.getElementById('select-drill-source');
  const categoryEl = document.getElementById('select-drill-category');
  const subcatEl = document.getElementById('select-drill-subcategory');
  if (!sourceEl || !categoryEl || !subcatEl) return;

  const source = sourceEl.value;
  const category = categoryEl.value;
  const previousValue = subcatEl.value;

  subcatEl.replaceChildren();

  const defaultOpt = document.createElement('option');
  defaultOpt.value = '';
  defaultOpt.textContent =
    source === 'additional_practice'
      ? 'Semua Subkategori Spasial Non-Kisi'
      : 'Semua Subkategori Resmi';
  subcatEl.appendChild(defaultOpt);

  if (source === 'additional_practice') {
    for (const sub of ADDITIONAL_PRACTICE_SUBCATEGORIES) {
      const opt = document.createElement('option');
      opt.value = sub;
      opt.textContent = `${formatSubcategoryLabel(sub)} (Latihan Tambahan — Non-Kisi)`;
      subcatEl.appendChild(opt);
    }
  } else {
    const targetCategories = category ? [category] : ['TWK', 'TIU', 'TKP'];
    for (const cat of targetCategories) {
      const officialSet = OFFICIAL_SUBCATEGORIES[cat];
      if (!officialSet) continue;
      for (const sub of officialSet) {
        const opt = document.createElement('option');
        opt.value = sub;
        opt.textContent = `${cat} — ${formatSubcategoryLabel(sub)}`;
        subcatEl.appendChild(opt);
      }
    }
  }

  if (Array.from(subcatEl.options).some((o) => o.value === previousValue)) {
    subcatEl.value = previousValue;
  }
}

async function updateDrillSetupAvailability() {
  const sourceEl = document.getElementById('select-drill-source');
  const categoryEl = document.getElementById('select-drill-category');
  const subcatEl = document.getElementById('select-drill-subcategory');
  const diffEl = document.getElementById('select-drill-difficulty');
  const countEl = document.getElementById('select-drill-count');
  const matchCountEl = document.getElementById('setup-Filter-match-count');
  const breakdownEl = document.getElementById('setup-category-breakdown');
  const requestedBadgeEl = document.getElementById('setup-requested-badge');
  const availableBadgeEl = document.getElementById('setup-available-badge');
  const actualRunBadgeEl = document.getElementById('setup-actual-run-badge');
  const partialNoteEl = document.getElementById('setup-partial-availability-note');
  const startBtn = document.getElementById('btn-start-drill');

  if (!sourceEl || !matchCountEl || !startBtn) return;

  const source = sourceEl.value;
  const category = categoryEl ? categoryEl.value : '';
  const subcategory = subcatEl ? subcatEl.value : '';
  const difficulty = diffEl ? diffEl.value : '';
  const requestedCount = Number(countEl ? countEl.value : 10) || 10;

  const bank = isolatedEnv.getActiveQuestionBank();
  const controller = isolatedEnv.getActiveController();
  const isTestMode = isolatedEnv.isTechnicalTestModeActive();

  // Compute active bank breakdown across categories
  const twkTotal = bank.filterQuestions({ category: 'TWK', includeNonReleased: false, includeNonKisi: false }).length;
  const tiuOfficialTotal = bank.filterQuestions({ category: 'TIU', includeNonReleased: false, includeNonKisi: false }).length;
  const tkpTotal = bank.filterQuestions({ category: 'TKP', includeNonReleased: false, includeNonKisi: false }).length;
  const additionalTotal = bank
    .filterQuestions({ includeNonReleased: false, includeNonKisi: true })
    .filter((q) => q.is_official_kisi === false || ADDITIONAL_PRACTICE_SUBCATEGORIES.has(q.subcategory)).length;

  if (breakdownEl) {
    breakdownEl.textContent = `Komposisi Bank Soal Aktif: TWK ${twkTotal} soal · TIU Kisi-Kisi ${tiuOfficialTotal} soal · TKP ${tkpTotal} soal · Latihan Tambahan ${additionalTotal} soal`;
  }

  let availableCount = 0;

  if (source === 'error_bank') {
    const ebItems = await controller.getErrorBankItems({
      status: 'active',
      category: category || null,
      subcategory: subcategory || null
    });
    availableCount = ebItems.filter((item) => {
      if (!item.question) return false;
      if (difficulty && formatDifficultyLabel(item.question.difficulty) !== formatDifficultyLabel(difficulty)) return false;
      return true;
    }).length;
  } else if (source === 'bookmark') {
    const bmItems = await controller.getBookmarkedQuestions();
    availableCount = bmItems.filter((item) => {
      if (!item.question) return false;
      if (category && item.question.category !== category) return false;
      if (subcategory && item.question.subcategory !== subcategory) return false;
      if (difficulty && formatDifficultyLabel(item.question.difficulty) !== formatDifficultyLabel(difficulty)) return false;
      return true;
    }).length;
  } else if (source === 'additional_practice') {
    const nonKisi = bank
      .filterQuestions({
        category: category || null,
        subcategory: subcategory || null,
        difficulty: difficulty || null,
        includeNonReleased: false,
        includeNonKisi: true
      })
      .filter(
        (q) =>
          q.is_official_kisi === false ||
          ADDITIONAL_PRACTICE_SUBCATEGORIES.has(q.subcategory)
      );
    availableCount = nonKisi.length;
  } else {
    const standardPool = bank.filterQuestions({
      category: category || null,
      subcategory: subcategory || null,
      difficulty: difficulty || null,
      includeNonReleased: false,
      includeNonKisi: false
    });
    availableCount = standardPool.length;
  }

  const actualRunCount = Math.min(requestedCount, availableCount);
  previewClock(actualRunCount);

  if (requestedBadgeEl) requestedBadgeEl.textContent = `${requestedCount} soal`;
  if (availableBadgeEl) availableBadgeEl.textContent = `${availableCount} soal`;
  if (actualRunBadgeEl) actualRunBadgeEl.textContent = `${actualRunCount} soal`;

  if (availableCount === 0) {
    matchCountEl.className = 'text-sm font-semibold text-rose-700 leading-relaxed';
    matchCountEl.textContent = isTestMode
      ? '0 soal cocok dengan filter ini pada Mode Uji Teknis. Coba pilih "Semua Subkategori" atau ganti sumber soal.'
      : '0 soal tersedia untuk filter ini. Impor paket soal berstatus rilis (.json) atau aktifkan Mode Uji Teknis (6 soal contoh).';
    startBtn.disabled = true;
    if (partialNoteEl) partialNoteEl.classList.add('hidden');
  } else {
    matchCountEl.className = 'text-sm font-semibold text-emerald-800 leading-relaxed';
    matchCountEl.textContent = `Tersedia ${availableCount} soal unik untuk filter yang dipilih — sesi latihan akan menyajikan ${actualRunCount} soal.`;
    startBtn.disabled = false;

    if (partialNoteEl) {
      if (availableCount < requestedCount) {
        partialNoteEl.classList.remove('hidden');
        partialNoteEl.textContent = isTestMode
          ? `Mengapa hanya ${actualRunCount} soal yang dijalankan dari ${requestedCount} soal yang diminta? KisiLatih tidak pernah menduplikasi soal yang sama dalam satu sesi latihan. Pada Mode Uji Teknis, total soal contoh adalah 6 soal (2 TWK, 1 TIU resmi + 1 TIU spasial tambahan, dan 2 TKP), sehingga jumlah soal per kategori dibatasi sesuai jumlah soal unik yang tersedia.`
          : `Mengapa hanya ${actualRunCount} soal yang dijalankan dari ${requestedCount} soal yang diminta? KisiLatih menjaga keaslian latihan dengan tidak pernah mengulang/menduplikasi soal yang sama dalam satu sesi. Karena hanya ada ${availableCount} soal unik yang cocok dengan filter ini, sesi akan menjalankan seluruh ${actualRunCount} soal unik tersebut.`;
      } else {
        partialNoteEl.classList.add('hidden');
      }
    }
  }
}

// ============================================================================
// VIEW 3: ACTIVE DRILL SESSION RUNNER
// ============================================================================

async function startDrillFromFilter(filterOverride = null) {
  const controller = isolatedEnv.getActiveController();

  let source = 'standard';
  let category = null;
  let subcategory = null;
  let difficulty = null;
  let requestedCount = 10;
  let order = 'sequential';

  if (filterOverride) {
    source = filterOverride.source || 'standard';
    category = filterOverride.category || null;
    subcategory = filterOverride.subcategory || null;
    difficulty = filterOverride.difficulty || null;
    requestedCount = filterOverride.requestedCount || 10;
    order = filterOverride.order || 'sequential';
  } else {
    source = document.getElementById('select-drill-source')?.value || 'standard';
    category = document.getElementById('select-drill-category')?.value || null;
    subcategory = document.getElementById('select-drill-subcategory')?.value || null;
    difficulty = document.getElementById('select-drill-difficulty')?.value || null;
    requestedCount = Number(document.getElementById('select-drill-count')?.value || 10);
    order = document.getElementById('select-drill-order')?.value || 'sequential';
  }

  try {
    await controller.startLearningDrill({
      source,
      category,
      subcategory,
      difficulty,
      requestedCount, order,
      timerMode: filterOverride ? 'untimed' : ({custom:'timed',pace:'pace'}[document.getElementById('pace').value] || 'untimed'),
      durationMinutes: Number(document.getElementById('minutes').value)
    });
    hideStatusBanner();
    switchView('drill-active');
    await renderActiveDrillQuestion();
  } catch (err) {
    showStatusBanner(err.message, 'warning');
  }
}

async function renderActiveDrillQuestion() {
  const controller = isolatedEnv.getActiveController();
  const state = controller.getQuestionViewState();
  if (!state) return;

  const { question, answer_state: answerState, immediate_feedback: feedback } = state;

  // Top progress header
  const sourceBadge = document.getElementById('drill-source-badge');
  const progressLabel = document.getElementById('drill-progress-label');
  const summaryState = controller.getDrillSummaryState();

  armClock(controller, summaryState);
  if (summaryState?.is_expired) return;
  if (sourceBadge && summaryState) {
    const src = summaryState.drill_filter?.source;
    sourceBadge.textContent =
      src === 'error_bank'
        ? 'Latihan Error Bank'
        : src === 'bookmark'
          ? 'Latihan Bookmark'
          : src === 'additional_practice'
            ? 'Latihan Tambahan (Non-Kisi)'
            : 'Bank Soal Utama';
  }
  if (progressLabel) {
    progressLabel.textContent = `Soal ${state.current_index + 1} dari ${state.total_questions} (${state.confirmed_count} Terkonfirmasi)`;
  }

  // Question badges
  const catBadge = document.getElementById('q-badge-category');
  const subcatBadge = document.getElementById('q-badge-subcategory');
  const diffBadge = document.getElementById('q-badge-difficulty');
  const nonKisiBadge = document.getElementById('q-badge-non-kisi');
  const idBadge = document.getElementById('q-badge-id');

  if (catBadge) {
    catBadge.textContent = question.category;
    catBadge.className =
      question.category === 'TWK'
        ? 'px-2.5 py-1 rounded text-xs font-bold uppercase tracking-wider bg-red-100 text-red-900'
        : question.category === 'TIU'
          ? 'px-2.5 py-1 rounded text-xs font-bold uppercase tracking-wider bg-blue-100 text-blue-900'
          : 'px-2.5 py-1 rounded text-xs font-bold uppercase tracking-wider bg-emerald-100 text-emerald-900';
  }
  if (subcatBadge) subcatBadge.textContent = formatSubcategoryLabel(question.subcategory);
  if (diffBadge) diffBadge.textContent = `Kesulitan: ${formatDifficultyLabel(question.difficulty)}`;
  if (nonKisiBadge) {
    const isNonKisi =
      question.is_official_kisi === false ||
      ADDITIONAL_PRACTICE_SUBCATEGORIES.has(question.subcategory);
    nonKisiBadge.classList.toggle('hidden', !isNonKisi);
  }
  if (idBadge) idBadge.textContent = `${question.id} (v${question.version || 1})`;

  // Bookmark state for current question
  const bookmarks = await controller.getBookmarkedQuestions();
  const isBookmarked = bookmarks.some((b) => b.question_id === question.id);
  const bmIcon = document.getElementById('bookmark-icon');
  const bmLabel = document.getElementById('bookmark-label');
  const bmBtn = document.getElementById('btn-toggle-bookmark');
  if (bmIcon) bmIcon.textContent = isBookmarked ? '★' : '☆';
  if (bmLabel) bmLabel.textContent = isBookmarked ? 'Tersimpan di Bookmark' : 'Simpan Bookmark';
  if (bmBtn) {
    bmBtn.className = isBookmarked
      ? 'inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg border border-amber-400 bg-amber-50 text-xs sm:text-sm font-semibold text-amber-900 transition-colors cursor-pointer'
      : 'inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs sm:text-sm font-semibold text-slate-700 transition-colors cursor-pointer';
  }

  // Stem text
  const stemTextEl = document.getElementById('q-stem-text');
  if (stemTextEl) {
    stemTextEl.textContent = question.question;
    if (question.table || question.id === 'SKD-FIXTURE-TIU-01') {
      const math = document.createElement('div');
      math.className = 'mt-3 rounded-lg bg-slate-50 px-4 py-3 text-sm text-slate-800';
      const table = document.createElement('div');
      table.className = 'mt-3 overflow-x-auto text-sm font-normal';
      renderQuantitativeData(question, math, table);
      stemTextEl.append(math, table);
    }
  }

  // Stem Figural SVG media (if present) — strictly key-free pre-answer visual description (G-005)
  const stemMediaContainer = document.getElementById('q-stem-media-container');
  const stemSvgWrapper = document.getElementById('q-stem-svg-wrapper');
  const stemMediaAlt = document.getElementById('q-stem-media-alt');
  const stemDescDetails = document.getElementById('q-stem-visual-desc-details');
  if (stemMediaContainer && stemSvgWrapper && stemMediaAlt) {
    if (question.media && typeof question.media.svg === 'string' && question.media.svg.trim()) {
      const keyFreeAlt = question.media.alt || question.stem_figure_alt || 'Diagram figural soal.';
      renderSafeSvgInto(stemSvgWrapper, question.media.svg, keyFreeAlt);
      stemMediaAlt.textContent = keyFreeAlt;
      if (stemDescDetails) {
        stemDescDetails.open = false;
      }
      stemMediaContainer.classList.remove('hidden');
    } else {
      stemSvgWrapper.replaceChildren();
      stemMediaAlt.textContent = '';
      if (stemDescDetails) {
        stemDescDetails.open = false;
      }
      stemMediaContainer.classList.add('hidden');
    }
  }

  // Render Options A-E
  const optionsListEl = document.getElementById('q-options-list');
  if (optionsListEl) {
    optionsListEl.replaceChildren();

    const selectedOptId = answerState.confirmed
      ? answerState.confirmed_option_id
      : answerState.draft_option_id;

    for (const opt of question.options) {
      const isSelected = selectedOptId === opt.option_id;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.disabled = Boolean(answerState.confirmed);
      btn.setAttribute('data-option-id', opt.option_id);
      btn.setAttribute('role', 'radio');
      btn.setAttribute('aria-checked', isSelected ? 'true' : 'false');

      let cardStyle =
        'w-full text-left rounded-xl border p-4 transition-all flex items-start gap-3.5 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 ';

      if (!answerState.confirmed) {
        if (isSelected) {
          cardStyle += 'border-slate-900 bg-slate-900/5 ring-2 ring-slate-900';
        } else {
          cardStyle += 'border-slate-200 bg-white hover:border-slate-400 hover:bg-slate-50/70';
        }
      } else {
        cardStyle += 'cursor-default ';
        if (question.scoring_type === 'binary') {
          const isCorrectKey = feedback && feedback.correct_answer === opt.option_id;
          if (isCorrectKey) {
            cardStyle += 'border-emerald-600 bg-emerald-50/90 ring-1 ring-emerald-600';
          } else if (isSelected && !isCorrectKey) {
            cardStyle += 'border-rose-600 bg-rose-50/90 ring-1 ring-rose-600';
          } else {
            cardStyle += 'border-slate-200 bg-slate-50/50 opacity-75';
          }
        } else {
          const weightEntry = feedback?.tkp_weight_breakdown?.find(
            (w) => w.option_id === opt.option_id
          );
          const weightVal = weightEntry ? weightEntry.score : 0;
          if (weightVal === 5) {
            cardStyle += 'border-emerald-600 bg-emerald-50/90 ring-1 ring-emerald-600';
          } else if (isSelected) {
            cardStyle += 'border-amber-600 bg-amber-50/90 ring-1 ring-amber-600';
          } else {
            cardStyle += 'border-slate-200 bg-white';
          }
        }
      }

      btn.className = cardStyle;

      const badgeSpan = document.createElement('span');
      badgeSpan.className = isSelected
        ? 'w-8 h-8 rounded-lg bg-slate-900 text-white font-mono text-sm font-bold flex items-center justify-center shrink-0'
        : 'w-8 h-8 rounded-lg bg-slate-100 text-slate-800 border border-slate-300 font-mono text-sm font-bold flex items-center justify-center shrink-0';
      badgeSpan.textContent = opt.option_id;

      const contentCol = document.createElement('div');
      contentCol.className = 'flex-1 space-y-2.5';

      const textRow = document.createElement('div');
      textRow.className = 'flex flex-wrap items-center justify-between gap-2';

      const optTextSpan = document.createElement('span');
      optTextSpan.className = 'text-sm sm:text-base text-slate-900 leading-relaxed';
      optTextSpan.textContent = opt.text || `Pilihan ${opt.option_id}`;
      textRow.appendChild(optTextSpan);

      if (answerState.confirmed && feedback) {
        const tagSpan = document.createElement('span');
        if (question.scoring_type === 'binary') {
          if (feedback.correct_answer === opt.option_id) {
            tagSpan.className =
              'px-2.5 py-0.5 rounded text-xs font-bold bg-emerald-200 text-emerald-950';
            tagSpan.textContent = isSelected ? 'Jawaban Anda · Kunci Benar (+5)' : 'Kunci Jawaban (+5)';
            textRow.appendChild(tagSpan);
          } else if (isSelected) {
            tagSpan.className = 'px-2.5 py-0.5 rounded text-xs font-bold bg-rose-200 text-rose-950';
            tagSpan.textContent = 'Jawaban Anda · Kurang Tepat (0)';
            textRow.appendChild(tagSpan);
          }
        } else {
          const wEntry = feedback.tkp_weight_breakdown?.find((w) => w.option_id === opt.option_id);
          const wScore = wEntry ? wEntry.score : 0;
          tagSpan.className =
            wScore === 5
              ? 'px-2.5 py-0.5 rounded text-xs font-mono font-bold bg-emerald-200 text-emerald-950'
              : isSelected
                ? 'px-2.5 py-0.5 rounded text-xs font-mono font-bold bg-amber-200 text-amber-950'
                : 'px-2.5 py-0.5 rounded text-xs font-mono font-semibold bg-slate-200 text-slate-800';
          tagSpan.textContent = isSelected
            ? `Pilihan Anda · Bobot ${wScore} Poin`
            : `Bobot ${wScore} Poin`;
          textRow.appendChild(tagSpan);
        }
      }

      contentCol.appendChild(textRow);

      // Figural SVG option media (if present) with key-free visual description (G-005)
      if (opt.media && typeof opt.media.svg === 'string' && opt.media.svg.trim()) {
        const optionVisualAlt = opt.media.alt || opt.visual_alt || `Visual Opsi ${opt.option_id}`;
        const svgBox = document.createElement('div');
        svgBox.className =
          'w-28 h-28 sm:w-32 sm:h-32 max-w-full rounded-lg border border-slate-200 bg-white p-2 flex items-center justify-center shadow-2xs overflow-hidden';
        renderSafeSvgInto(svgBox, opt.media.svg, optionVisualAlt);
        contentCol.appendChild(svgBox);

        const srDesc = document.createElement('span');
        srDesc.className = 'sr-only';
        srDesc.textContent = optionVisualAlt;
        contentCol.appendChild(srDesc);
      }

      btn.appendChild(badgeSpan);
      btn.appendChild(contentCol);

      btn.addEventListener('click', () => {
        if (answerState.confirmed) return;
        controller.selectDraftOption(question.id, opt.option_id);
        renderActiveDrillQuestion();
      });

      optionsListEl.appendChild(btn);
    }
  }

  // Prev / Next / Confirm Button States
  const prevBtn = document.getElementById('btn-prev-question');
  const nextBtn = document.getElementById('btn-next-question');
  const confirmBtn = document.getElementById('btn-confirm-answer');
  const draftHint = document.getElementById('draft-selection-hint');

  if (prevBtn) prevBtn.disabled = state.current_index <= 0;
  if (nextBtn) nextBtn.disabled = state.current_index >= state.total_questions - 1;

  if (confirmBtn && draftHint) {
    if (answerState.confirmed) {
      confirmBtn.disabled = true;
      confirmBtn.textContent = 'Jawaban Telah Dikonfirmasi';
      draftHint.textContent = 'Pembahasan lengkap telah dibuka di bawah soal ini.';
    } else if (answerState.draft_option_id) {
      confirmBtn.disabled = false;
      confirmBtn.textContent = `Konfirmasi Pilihan ${answerState.draft_option_id} (Enter)`;
      draftHint.textContent = `Draf terpilih: Opsi ${answerState.draft_option_id} — klik Konfirmasi untuk melihat pembahasan.`;
    } else {
      confirmBtn.disabled = true;
      confirmBtn.textContent = 'Konfirmasi Jawaban (Enter)';
      draftHint.textContent = 'Pilih salah satu opsi A–E terlebih dahulu.';
    }
  }

  // Immediate Feedback & Explanation Panel (G-001: revealed strictly AFTER confirmation)
  const feedbackPanel = document.getElementById('q-feedback-panel');
  const stepsPanel = document.getElementById('q-explanation-steps-panel');
  const stepsList = document.getElementById('q-explanation-steps-list');
  const fastMethodPanel = document.getElementById('q-fast-method-panel');
  const fastMethodText = document.getElementById('q-fast-method-text');
  const figExpPanel = document.getElementById('q-figure-explanation-panel');
  const figExpSvgWrapper = document.getElementById('q-figure-explanation-svg-wrapper');
  const figExpText = document.getElementById('q-figure-explanation-text');
  const tkpDisclaimerEl = document.getElementById('q-tkp-disclaimer');

  if (feedbackPanel) {
    if (!answerState.confirmed || !feedback) {
      feedbackPanel.classList.add('hidden');
      if (stepsPanel) stepsPanel.classList.add('hidden');
      if (stepsList) stepsList.replaceChildren();
      if (fastMethodPanel) fastMethodPanel.classList.add('hidden');
      if (fastMethodText) fastMethodText.textContent = '';
      if (figExpPanel) figExpPanel.classList.add('hidden');
      if (figExpSvgWrapper) figExpSvgWrapper.replaceChildren();
      if (figExpText) {
        figExpText.textContent = '';
        figExpText.classList.add('hidden');
      }
      if (tkpDisclaimerEl) {
        tkpDisclaimerEl.textContent = '';
        tkpDisclaimerEl.classList.add('hidden');
      }
    } else {
      feedbackPanel.classList.remove('hidden');

      const fbBadge = document.getElementById('q-feedback-badge');
      const fbTitle = document.getElementById('q-feedback-title');
      const fbScorePill = document.getElementById('q-feedback-score-pill');
      const tkpPanel = document.getElementById('q-tkp-weights-panel');
      const tkpGrid = document.getElementById('q-tkp-weights-grid');
      const expText = document.getElementById('q-explanation-text');
      const srcList = document.getElementById('q-sources-list');

      if (feedback.is_optimal) {
        feedbackPanel.className =
          'rounded-xl border-2 border-emerald-500 bg-emerald-50/70 p-5 sm:p-7 shadow-xs space-y-5 min-w-0 overflow-hidden';
        if (fbBadge) {
          fbBadge.className =
            'px-3 py-1 rounded-md text-xs font-bold uppercase tracking-wider bg-emerald-700 text-white shrink-0';
          fbBadge.textContent =
            question.scoring_type === 'weighted' ? 'Pilihan Optimal (Bobot 5)' : 'Jawaban Tepat';
        }
        if (fbTitle) {
          fbTitle.className = 'text-base sm:text-lg font-bold text-emerald-950 break-words';
          fbTitle.textContent =
            question.scoring_type === 'weighted'
              ? `Anda memilih Opsi ${feedback.selected_option_id} dengan bobot tertinggi (5 poin).`
              : `Tepat! Kunci jawaban yang benar adalah Opsi ${feedback.correct_answer}.`;
        }
      } else {
        feedbackPanel.className =
          'rounded-xl border-2 border-rose-400 bg-rose-50/70 p-5 sm:p-7 shadow-xs space-y-5 min-w-0 overflow-hidden';
        if (fbBadge) {
          fbBadge.className =
            'px-3 py-1 rounded-md text-xs font-bold uppercase tracking-wider bg-rose-700 text-white shrink-0';
          fbBadge.textContent =
            question.scoring_type === 'weighted'
              ? `Belum Optimal (Bobot ${feedback.score_awarded}/5)`
              : 'Kurang Tepat · Masuk Error Bank';
        }
        if (fbTitle) {
          fbTitle.className = 'text-base sm:text-lg font-bold text-rose-950 break-words';
          fbTitle.textContent =
            question.scoring_type === 'weighted'
              ? `Pilihan Anda (Opsi ${feedback.selected_option_id}) bernilai ${feedback.score_awarded} poin. Opsi bobot 5 adalah Opsi ${feedback.optimal_option_id}. Soal ditambahkan ke Error Bank.`
              : `Pilihan Anda (Opsi ${feedback.selected_option_id}) belum tepat. Kunci jawaban adalah Opsi ${feedback.correct_answer}. Soal ditambahkan ke Error Bank.`;
        }
      }

      if (fbScorePill) {
        fbScorePill.textContent = `Skor: +${feedback.score_awarded} / ${feedback.max_score} Poin`;
      }

      // TKP 1-5 Weight Distribution Grid + Disclaimer
      if (tkpPanel && tkpGrid) {
        if (
          question.scoring_type === 'weighted' &&
          Array.isArray(feedback.tkp_weight_breakdown)
        ) {
          tkpGrid.replaceChildren();
          tkpPanel.querySelector('[data-reasons]')?.remove();
          const reasons = document.createElement('details');
          reasons.dataset.reasons = 'true';
          const title = document.createElement('summary');
          title.className = 'cursor-pointer text-sm font-semibold text-indigo-700';
          title.textContent = 'Mengapa bobot setiap pilihan berbeda?';
          reasons.append(title);
          for (const opt of question.options) {
            const reason = question.tkp_weight_reasons?.[opt.option_id];
            if (!reason) continue;
            const line = document.createElement('p');
            line.className = 'mt-2 text-sm leading-relaxed text-slate-700';
            line.textContent = opt.option_id + '. ' + reason;
            reasons.append(line);
          }
          if (reasons.children.length > 1) tkpPanel.append(reasons);
          for (const item of feedback.tkp_weight_breakdown) {
            const box = document.createElement('div');
            const isChosen = item.option_id === feedback.selected_option_id;
            box.className =
              item.score === 5
                ? 'p-3 rounded-lg border border-emerald-500 bg-emerald-100/90 text-center'
                : isChosen
                  ? 'p-3 rounded-lg border border-amber-500 bg-amber-100/90 text-center'
                  : 'p-3 rounded-lg border border-slate-200 bg-white text-center';
            const topLine = document.createElement('div');
            topLine.className = 'text-xs font-bold text-slate-700';
            topLine.textContent = `Opsi ${item.option_id}`;
            const scoreLine = document.createElement('div');
            scoreLine.className = 'text-base font-mono font-bold text-slate-900 mt-0.5';
            scoreLine.textContent = `${item.score} Poin`;
            box.appendChild(topLine);
            box.appendChild(scoreLine);
            tkpGrid.appendChild(box);
          }
          if (tkpDisclaimerEl) {
            if (typeof feedback.tkp_disclaimer === 'string' && feedback.tkp_disclaimer.trim()) {
              tkpDisclaimerEl.textContent = feedback.tkp_disclaimer;
              tkpDisclaimerEl.classList.remove('hidden');
            } else {
              tkpDisclaimerEl.textContent = '';
              tkpDisclaimerEl.classList.add('hidden');
            }
          }
          tkpPanel.classList.remove('hidden');
        } else {
          tkpPanel.classList.add('hidden');
          if (tkpDisclaimerEl) {
            tkpDisclaimerEl.textContent = '';
            tkpDisclaimerEl.classList.add('hidden');
          }
        }
      }

      if (expText) {
        expText.textContent = feedback.explanation || 'Tidak ada pembahasan tambahan.';
      }

      // G-001: Step-by-step explanation (rendered strictly post-confirmation)
      if (stepsPanel && stepsList) {
        stepsList.replaceChildren();
        const steps = Array.isArray(feedback.explanation_steps)
          ? feedback.explanation_steps.filter((s) => typeof s === 'string' && s.trim())
          : [];
        if (steps.length > 0) {
          for (const stepText of steps) {
            const li = document.createElement('li');
            li.className = 'break-words';
            li.textContent = stepText;
            stepsList.appendChild(li);
          }
          stepsPanel.classList.remove('hidden');
        } else {
          stepsPanel.classList.add('hidden');
        }
      }

      // G-001: Fast method / strategy (rendered strictly post-confirmation)
      if (fastMethodPanel && fastMethodText) {
        if (typeof feedback.fast_method === 'string' && feedback.fast_method.trim()) {
          fastMethodText.textContent = feedback.fast_method.trim();
          fastMethodPanel.classList.remove('hidden');
        } else {
          fastMethodText.textContent = '';
          fastMethodPanel.classList.add('hidden');
        }
      }

      // G-001 + G-005: Post-confirmation Figural Explanation SVG & Text (strictly separated from pre-answer alt)
      if (figExpPanel && figExpSvgWrapper && figExpText) {
        const hasFigExpSvg =
          typeof feedback.figure_explanation_svg === 'string' &&
          feedback.figure_explanation_svg.trim().length > 0;
        const hasFigExpText =
          typeof feedback.figure_explanation === 'string' &&
          feedback.figure_explanation.trim().length > 0;

        figExpSvgWrapper.replaceChildren();
        if (hasFigExpSvg || hasFigExpText) {
          if (hasFigExpSvg) {
            renderSafeSvgInto(
              figExpSvgWrapper,
              feedback.figure_explanation_svg,
              hasFigExpText
                ? `Visual pembahasan figural: ${feedback.figure_explanation.trim()}`
                : 'Visual pembahasan figural pasca-konfirmasi'
            );
            figExpSvgWrapper.classList.remove('hidden');
          } else {
            figExpSvgWrapper.classList.add('hidden');
          }

          if (hasFigExpText) {
            figExpText.textContent = feedback.figure_explanation.trim();
            figExpText.classList.remove('hidden');
          } else {
            figExpText.textContent = '';
            figExpText.classList.add('hidden');
          }
          figExpPanel.classList.remove('hidden');
        } else {
          figExpText.textContent = '';
          figExpText.classList.add('hidden');
          figExpPanel.classList.add('hidden');
        }
      }

      if (srcList) {
        srcList.replaceChildren();
        const refs = Array.isArray(feedback.source_references) ? feedback.source_references : [];
        for (const ref of refs) {
          const li = document.createElement('li');
          li.textContent = ref;
          srcList.appendChild(li);
        }
      }
    }
  }

  // Render Right Navigation Palette
  renderQuestionPalette();
}

function renderQuestionPalette() {
  const controller = isolatedEnv.getActiveController();
  const summaryState = controller.getDrillSummaryState();
  const state = controller.getQuestionViewState();
  const paletteEl = document.getElementById('drill-question-palette');
  const ratioEl = document.getElementById('palette-confirmed-ratio');
  if (!paletteEl || !summaryState || !state) return;

  if (ratioEl) {
    ratioEl.textContent = `${summaryState.confirmed_count}/${summaryState.total_questions}`;
  }

  paletteEl.replaceChildren();
  summaryState.items.forEach((item, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    const isCurrent = idx === state.current_index;

    let style =
      'h-10 rounded-lg font-mono text-xs font-bold transition-all cursor-pointer flex items-center justify-center ';
    if (item.confirmed) {
      if (item.is_optimal) {
        style += 'bg-emerald-600 text-white ';
      } else {
        style += 'bg-rose-600 text-white ';
      }
    } else if (item.draft_option_id) {
      style += 'bg-amber-300 text-amber-950 ';
    } else {
      style += 'bg-slate-100 text-slate-700 hover:bg-slate-200 ';
    }

    if (isCurrent) {
      style += 'ring-2 ring-slate-900 ring-offset-2';
    }

    btn.className = style;
    btn.textContent = String(idx + 1);
    btn.addEventListener('click', () => {
      controller.navigateToQuestionIndex(idx);
      renderActiveDrillQuestion();
    });
    paletteEl.appendChild(btn);
  });
}

async function handleConfirmCurrentAnswer() {
  const controller = isolatedEnv.getActiveController();
  const state = controller.getQuestionViewState();
  if (!state || state.answer_state.confirmed || !state.answer_state.draft_option_id) {
    return;
  }

  try {
    await controller.confirmAnswer(state.question.id);
    await renderActiveDrillQuestion();
    await renderHomeAndGlobalBadges();
  } catch (err) {
    showStatusBanner(err.message, 'error');
  }
}

const finishing = new WeakSet();
async function handleFinishDrillSession(controllerArg) {
  const controller = controllerArg?.getDrillSummaryState ? controllerArg : isolatedEnv.getActiveController();
  if (finishing.has(controller)) return;
  finishing.add(controller);
  try {
    const views = new Map();
    for (const id of controller.getDrillSummaryState()?.question_ids || []) {
      try { views.set(id, controller.getQuestionViewState(id)); }
      catch (err) { console.warn('Pratinjau soal tidak tersedia', id, err); }
    }
    const finalSummary = await controller.finishLearningDrill();
    clearInterval(drillClocks.get(controller));
    if (controller !== isolatedEnv.getActiveController() || currentViewName !== 'drill-active') {
      await refreshAllViews();
      return;
    }
    renderDrillSummaryView(finalSummary, views);
    switchView('drill-summary');
    await refreshAllViews();
  } catch (err) {
    showStatusBanner(err.message, 'error');
  } finally { finishing.delete(controller); }
}

// ============================================================================
// VIEW 4: DRILL SUMMARY VIEW
// ============================================================================

function renderDrillSummaryView(summary, views = new Map()) {
  if (!summary) return;

  const metaEl = document.getElementById('summary-session-meta');
  const confirmedEl = document.getElementById('summary-stat-confirmed');
  const optimalEl = document.getElementById('summary-stat-optimal');
  const wrongEl = document.getElementById('summary-stat-wrong');
  const scoreEl = document.getElementById('summary-stat-score');
  const listEl = document.getElementById('summary-items-list');

  if (metaEl) {
    metaEl.textContent = (summary.status === 'auto_submitted' ? 'Waktu habis · ' : '') + `ID Sesi: ${summary.session_id} · Diselesaikan pada ${new Date(summary.completed_at || Date.now()).toLocaleString('id-ID')}`;
  }
  if (confirmedEl) {
    confirmedEl.textContent = `${summary.confirmed_count} / ${summary.total_questions}`;
  }
  if (optimalEl) {
    optimalEl.textContent = String(summary.optimal_count);
  }
  if (wrongEl) {
    wrongEl.textContent = String(Math.max(0, summary.confirmed_count - summary.optimal_count));
  }
  if (scoreEl) {
    scoreEl.textContent = `${summary.total_score} / ${summary.max_possible_score}`;
  }

  if (listEl) {
    listEl.replaceChildren();
    summary.items.forEach((item, index) => {
      const card = document.createElement('div');
      card.className = 'rounded-xl border border-slate-200 p-5 bg-slate-50/70 space-y-2.5';

      const topRow = document.createElement('div');
      topRow.className = 'flex flex-wrap items-center justify-between gap-2';

      const leftMeta = document.createElement('div');
      leftMeta.className = 'flex flex-wrap items-center gap-2';

      const numBadge = document.createElement('span');
      numBadge.className = 'px-2.5 py-0.5 rounded bg-slate-900 text-white font-mono text-xs font-bold';
      numBadge.textContent = `#${index + 1} · ${item.question_id}`;

      const catBadge = document.createElement('span');
      catBadge.className = 'px-2 py-0.5 rounded bg-slate-200 text-slate-800 text-xs font-semibold';
      catBadge.textContent = `${item.category} (${formatSubcategoryLabel(item.subcategory)})`;

      leftMeta.appendChild(numBadge);
      leftMeta.appendChild(catBadge);

      const statusBadge = document.createElement('span');
      if (!item.confirmed) {
        statusBadge.className = 'px-2.5 py-1 rounded text-xs font-semibold bg-slate-200 text-slate-700';
        statusBadge.textContent = 'Tidak Dikonfirmasi';
      } else if (item.is_optimal) {
        statusBadge.className =
          'px-2.5 py-1 rounded text-xs font-bold bg-emerald-100 text-emerald-900';
        statusBadge.textContent = `Optimal (+${item.score_awarded}/${item.max_score})`;
      } else {
        statusBadge.className = 'px-2.5 py-1 rounded text-xs font-bold bg-rose-100 text-rose-900';
        statusBadge.textContent = `Perlu Diperbaiki (+${item.score_awarded}/${item.max_score})`;
      }

      topRow.appendChild(leftMeta);
      topRow.appendChild(statusBadge);

      const qText = document.createElement('p');
      qText.className = 'text-sm sm:text-base font-medium text-slate-900 leading-relaxed';
      qText.textContent = item.question_text;

      const expText = document.createElement('p');
      expText.className = 'text-xs sm:text-sm text-slate-600 bg-white p-3.5 rounded-lg border border-slate-200 leading-relaxed';
      expText.textContent = `Pembahasan: ${item.explanation}`;

      card.appendChild(topRow);
      card.appendChild(qText);
      const view = views.get(item.question_id);
      const q = view?.question;
      if (q?.table) {
        const math = document.createElement('div');
        math.className = 'text-sm font-medium';
        const table = document.createElement('div');
        table.className = 'overflow-x-auto bg-white';
        renderQuantitativeData(q, math, table);
        card.append(math, table);
      }
      if (q?.media?.svg) mediaBlock(card, q.media.svg, q.media.alt);
      if (q) appendReviewChoices(card, q, item.confirmed ? item.selected_option_id : null);
      card.appendChild(expText);
      if(q?.fast_method || q?.explanation_steps?.length){
        const details=document.createElement('details'), label=document.createElement('summary')
        label.textContent='Cara cepat dan langkah pembahasan'
        label.className='v-review'
        details.append(label)
        for(const line of [q.fast_method,...(q.explanation_steps||[])].filter(Boolean)){
          const part=document.createElement('p')
          part.className='text-sm mt-2'
          part.textContent=line
          details.append(part)
        }
        card.append(details)
      }
      const fb = view?.immediate_feedback;
      if (item.confirmed && fb?.figure_explanation_svg) {
        mediaBlock(card, fb.figure_explanation_svg, fb.figure_explanation || 'Visual pembahasan');
      }
      listEl.appendChild(card);
    });
  }
}

// ============================================================================
// VIEW 5: ERROR BANK RENDERING
// ============================================================================

async function renderErrorBankView() {
  const controller = isolatedEnv.getActiveController();
  const filterCat = document.getElementById('filter-error-bank-category')?.value || null;
  const listEl = document.getElementById('error-bank-list');
  const emptyEl = document.getElementById('error-bank-empty-state');
  const drillBtn = document.getElementById('btn-drill-from-error-bank');

  if (!listEl || !emptyEl) return;

  const activeItems = await controller.getErrorBankItems({
    status: 'active',
    category: filterCat || null
  });

  if (drillBtn) {
    drillBtn.disabled = activeItems.length === 0;
  }

  listEl.replaceChildren();
  if (activeItems.length === 0) {
    emptyEl.classList.remove('hidden');
    return;
  }
  emptyEl.classList.add('hidden');

  for (const record of activeItems) {
    const q = record.question;
    const card = document.createElement('div');
    card.className =
      'rounded-xl border border-rose-200 bg-rose-50/40 p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4';

    const leftCol = document.createElement('div');
    leftCol.className = 'space-y-1.5 max-w-3xl';

    const metaRow = document.createElement('div');
    metaRow.className = 'flex flex-wrap items-center gap-2';

    const catSpan = document.createElement('span');
    catSpan.className = 'px-2 py-0.5 rounded text-xs font-bold bg-rose-900 text-white';
    catSpan.textContent = record.category;

    const subSpan = document.createElement('span');
    subSpan.className = 'px-2 py-0.5 rounded text-xs font-semibold bg-white border border-rose-200 text-rose-900';
    subSpan.textContent = formatSubcategoryLabel(record.subcategory);

    const idSpan = document.createElement('span');
    idSpan.className = 'text-xs font-mono text-slate-500';
    idSpan.textContent = record.question_id;

    metaRow.appendChild(catSpan);
    metaRow.appendChild(subSpan);
    metaRow.appendChild(idSpan);

    const stemP = document.createElement('p');
    stemP.className = 'text-sm sm:text-base font-medium text-slate-900 leading-relaxed';
    stemP.textContent = q ? q.question : `Soal ${record.question_id}`;

    const statsP = document.createElement('p');
    statsP.className = 'text-xs text-rose-900 font-mono';
    statsP.textContent = `Frekuensi salah/belum optimal: ${record.wrong_count}x · Progres kelulusan beruntun: ${record.consecutive_optimal_streak} / 2 kali optimal berturut-turut`;

    leftCol.appendChild(metaRow);
    leftCol.appendChild(stemP);
    leftCol.appendChild(statsP);

    card.appendChild(leftCol);
    listEl.appendChild(card);
  }
}

// ============================================================================
// VIEW 6: BOOKMARKS RENDERING
// ============================================================================

async function renderBookmarksView() {
  const controller = isolatedEnv.getActiveController();
  const listEl = document.getElementById('bookmarks-list');
  const emptyEl = document.getElementById('bookmarks-empty-state');
  const drillBtn = document.getElementById('btn-drill-from-bookmarks');

  if (!listEl || !emptyEl) return;

  const items = await controller.getBookmarkedQuestions();
  if (drillBtn) {
    drillBtn.disabled = items.length === 0;
  }

  listEl.replaceChildren();
  if (items.length === 0) {
    emptyEl.classList.remove('hidden');
    return;
  }
  emptyEl.classList.add('hidden');

  for (const bm of items) {
    const q = bm.question;
    const card = document.createElement('div');
    card.className =
      'rounded-xl border border-amber-200 bg-amber-50/40 p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4';

    const leftCol = document.createElement('div');
    leftCol.className = 'space-y-1.5 max-w-3xl';

    const metaRow = document.createElement('div');
    metaRow.className = 'flex flex-wrap items-center gap-2';

    const catSpan = document.createElement('span');
    catSpan.className = 'px-2 py-0.5 rounded text-xs font-bold bg-amber-900 text-white';
    catSpan.textContent = bm.category;

    const subSpan = document.createElement('span');
    subSpan.className =
      'px-2 py-0.5 rounded text-xs font-semibold bg-white border border-amber-200 text-amber-900';
    subSpan.textContent = formatSubcategoryLabel(bm.subcategory);

    const idSpan = document.createElement('span');
    idSpan.className = 'text-xs font-mono text-slate-500';
    idSpan.textContent = bm.question_id;

    metaRow.appendChild(catSpan);
    metaRow.appendChild(subSpan);
    metaRow.appendChild(idSpan);

    const stemP = document.createElement('p');
    stemP.className = 'text-sm sm:text-base font-medium text-slate-900 leading-relaxed';
    stemP.textContent = q ? q.question : `Soal ${bm.question_id}`;

    leftCol.appendChild(metaRow);
    leftCol.appendChild(stemP);

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className =
      'px-3.5 py-2 rounded-lg border border-slate-300 bg-white hover:bg-rose-50 hover:text-rose-800 text-xs font-semibold text-slate-700 shrink-0 cursor-pointer';
    removeBtn.textContent = 'Hapus Bookmark';
    removeBtn.addEventListener('click', async () => {
      await controller.toggleQuestionBookmark(bm.question_id);
      await renderBookmarksView();
      await renderHomeAndGlobalBadges();
    });

    card.appendChild(leftCol);
    card.appendChild(removeBtn);
    listEl.appendChild(card);
  }
}

// ============================================================================
// VIEW 7: ANALYTICS & LEARNING HISTORY RENDERING
// ============================================================================

async function renderAnalyticsView() {
  const controller = isolatedEnv.getActiveController();
  const analytics = await controller.getLearningAnalytics();

  const masteryContainer = document.getElementById('analytics-mastery-container');
  const historyListEl = document.getElementById('analytics-history-list');
  const historyEmptyEl = document.getElementById('analytics-history-empty');

  if (masteryContainer) {
    masteryContainer.replaceChildren();
    const categories = ['TWK', 'TIU', 'TKP'];

    for (const cat of categories) {
      const catStat = analytics.categories[cat];
      if (!catStat) continue;

      const card = document.createElement('div');
      card.className = 'rounded-xl border border-slate-200 bg-slate-50/60 p-5 space-y-4';

      const headerRow = document.createElement('div');
      headerRow.className = 'flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-3';

      const titleCol = document.createElement('div');
      titleCol.className = 'flex items-center gap-2.5';

      const catPill = document.createElement('span');
      catPill.className = 'px-2.5 py-1 rounded text-xs font-bold bg-slate-900 text-white';
      catPill.textContent = cat;

      const sampleMeta = document.createElement('span');
      sampleMeta.className = 'text-xs sm:text-sm font-mono text-slate-600';
      sampleMeta.textContent = `Sampel unik pertama: ${catStat.sample_size} / ${catStat.required_sample_size} soal (Total percobaan termasuk ulang: ${catStat.total_attempts})`;

      titleCol.appendChild(catPill);
      titleCol.appendChild(sampleMeta);

      const bandPill = document.createElement('span');
      bandPill.className = formatMasteryBadgeStyle(catStat.mastery.band_key);
      bandPill.textContent =
        catStat.sample_size >= catStat.required_sample_size
          ? `${catStat.mastery.label} (${catStat.mastery.percentage}%)`
          : `${catStat.mastery.label} (${catStat.sample_size}/${catStat.required_sample_size})`;

      headerRow.appendChild(titleCol);
      headerRow.appendChild(bandPill);
      card.appendChild(headerRow);

      // Subcategories under this category
      const subcats = Object.values(analytics.subcategories).filter((s) => s.category === cat);
      if (subcats.length === 0) {
        const emptySub = document.createElement('p');
        emptySub.className = 'text-xs sm:text-sm text-slate-500 italic';
        emptySub.textContent = `Belum ada soal ${cat} yang dikerjakan pada mode ini. (Syarat evaluasi subkategori: minimum ${DEFAULT_SUBCATEGORY_MIN_SAMPLE_SIZE} soal unik percobaan pertama).`;
        card.appendChild(emptySub);
      } else {
        const grid = document.createElement('div');
        grid.className = 'grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3';
        for (const sub of subcats) {
          const subBox = document.createElement('div');
          subBox.className = 'p-3.5 rounded-lg bg-white border border-slate-200 space-y-2';

          const topLine = document.createElement('div');
          topLine.className = 'flex items-center justify-between gap-2';

          const subName = document.createElement('span');
          subName.className = 'text-xs sm:text-sm font-bold text-slate-900';
          subName.textContent = formatSubcategoryLabel(sub.subcategory);

          const subBand = document.createElement('span');
          subBand.className = formatMasteryBadgeStyle(sub.mastery.band_key);
          subBand.textContent = sub.mastery.label;

          topLine.appendChild(subName);
          topLine.appendChild(subBand);

          const bottomLine = document.createElement('div');
          bottomLine.className = 'text-xs font-mono text-slate-500 flex justify-between';
          bottomLine.textContent = `Sampel unik: ${sub.sample_size}/${sub.required_sample_size} · Skor: ${sub.mastery.percentage}%`;

          subBox.appendChild(topLine);
          subBox.appendChild(bottomLine);
          grid.appendChild(subBox);
        }
        card.appendChild(grid);
      }

      masteryContainer.appendChild(card);
    }
  }

  // Render Learning History List
  if (historyListEl && historyEmptyEl) {
    historyListEl.replaceChildren();
    const history = Array.isArray(analytics.learning_session_history)
      ? analytics.learning_session_history
      : [];

    if (history.length === 0) {
      historyEmptyEl.classList.remove('hidden');
    } else {
      historyEmptyEl.classList.add('hidden');
      for (const sess of history) {
        const row = document.createElement('div');
        row.className =
          'rounded-lg border border-slate-200 bg-slate-50 px-4 py-3.5 flex flex-wrap items-center justify-between gap-3 text-xs sm:text-sm';

        const leftInfo = document.createElement('div');
        leftInfo.className = 'space-y-0.5';

        const titleSpan = document.createElement('div');
        titleSpan.className = 'font-bold text-slate-900';
        const filterCat = sess.drill_filter?.category || 'Semua Kategori';
        titleSpan.textContent = `Sesi Latihan (${filterCat}) — ${sess.total_questions} Soal`;

        const dateSpan = document.createElement('div');
        dateSpan.className = 'text-slate-500 font-mono text-xs';
        dateSpan.textContent = `${new Date(sess.started_at || Date.now()).toLocaleString('id-ID')} · Status: ${sess.status === 'completed' ? 'Selesai' : 'Belum Selesai'}`;

        leftInfo.appendChild(titleSpan);
        leftInfo.appendChild(dateSpan);

        const rightPill = document.createElement('span');
        rightPill.className =
          sess.status === 'completed'
            ? 'px-2.5 py-1 rounded bg-emerald-100 text-emerald-900 font-semibold text-xs'
            : 'px-2.5 py-1 rounded bg-amber-100 text-amber-900 font-semibold text-xs';
        rightPill.textContent = sess.status === 'completed' ? 'Tuntas' : 'Aktif / Tertunda';

        row.appendChild(leftInfo);
        row.appendChild(rightPill);
        if(sess.status==='completed'){
          const review=document.createElement('button')
          review.textContent='Lihat pembahasan →'
          review.className='v-review'
          review.onclick=async()=>{
            try{
              const {summary,views}=await controller.reviewFinishedDrill(sess.session_id)
              if(controller!==isolatedEnv.getActiveController()||currentViewName!=='analytics')return
              renderDrillSummaryView(summary,views)
              switchView('drill-summary')
            }catch(e){showStatusBanner(e.message,'error')}
          }
          row.append(review)
        }
        historyListEl.appendChild(row);
      }
    }
  }
}

// ============================================================================
// VIEW 8: QUESTION BANK & PROGRESS BACKUP IMPORT / EXPORT
// ============================================================================

function downloadJsonObject(dataObj, filename) {
  const jsonStr = typeof dataObj === 'string' ? dataObj : JSON.stringify(dataObj, null, 2);
  const blob = new Blob([jsonStr], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

async function handleImportQuestionBank() {
  const fileInput = document.getElementById('input-import-questions-file');
  const modeRadio = document.querySelector('input[name="import-mode"]:checked');
  const confirmReplaceCheckbox = document.getElementById('checkbox-confirm-replace-bank');

  if (!fileInput || !fileInput.files || fileInput.files.length === 0) {
    showStatusBanner('Pilih berkas JSON paket soal terlebih dahulu.', 'warning');
    return;
  }

  const mode = modeRadio ? modeRadio.value : 'append';
  const confirmOverwrite = Boolean(confirmReplaceCheckbox && confirmReplaceCheckbox.checked);

  if (mode === 'replace' && !confirmOverwrite) {
    showStatusBanner(
      'Centang kotak konfirmasi terlebih dahulu sebelum mengganti seluruh bank soal.',
      'warning'
    );
    return;
  }

  try {
    const file = fileInput.files[0];
    const rawText = await file.text();
    const parsed = JSON.parse(rawText);

    // 1. Validate formal schema constraints in browser
    const schemaCheck = validateQuestionPackWithSchema(parsed);
    if (!schemaCheck.valid) {
      showStatusBanner(
        `Validasi skema paket soal gagal: ${schemaCheck.errors.slice(0, 3).join('; ')}`,
        'error'
      );
      return;
    }

    // 2. Import and persist into active IndexedDB
    const controller = isolatedEnv.getActiveController();
    const res = await controller.importAndPersistQuestionBank(parsed, {
      mode,
      confirmOverwrite
    });

    await refreshAllViews();
    showStatusBanner(
      `Berhasil mengimpor ${res.imported_count} soal ke bank soal lokal (Total di bank aktif: ${res.total_in_bank} soal).`,
      'success'
    );
  } catch (err) {
    showStatusBanner(`Gagal mengimpor paket soal: ${err.message}`, 'error');
  }
}

async function handleExportQuestionBank() {
  try {
    const controller = isolatedEnv.getActiveController();
    const exported = await controller.exportQuestionBankJson();
    const isTest = isolatedEnv.isTechnicalTestModeActive();
    const filename = isTest
      ? 'kisilatih-test-question-bank.json'
      : 'kisilatih-question-bank-export.json';
    downloadJsonObject(exported, filename);
    showStatusBanner(
      `Berhasil mengekspor ${exported.question_count} soal ke berkas ${filename}.`,
      'success'
    );
  } catch (err) {
    showStatusBanner(`Gagal mengekspor bank soal: ${err.message}`, 'error');
  }
}

async function handleExportProgressBackup() {
  try {
    const controller = isolatedEnv.getActiveController();
    const backup = await controller.exportLearningProgressJson();
    const isTest = isolatedEnv.isTechnicalTestModeActive();
    const filename = isTest
      ? 'kisilatih-test-progress-backup.json'
      : 'kisilatih-learning-progress-backup.json';
    downloadJsonObject(backup, filename);
    showStatusBanner(`Cadangan progres belajar berhasil diunduh (${filename}).`, 'success');
  } catch (err) {
    showStatusBanner(`Gagal mengekspor cadangan progres: ${err.message}`, 'error');
  }
}

async function handleRestoreProgressBackup() {
  const fileInput = document.getElementById('input-restore-progress-file');
  const overwriteCheckbox = document.getElementById('checkbox-confirm-restore-overwrite');

  if (!fileInput || !fileInput.files || fileInput.files.length === 0) {
    showStatusBanner('Pilih berkas JSON cadangan progres terlebih dahulu.', 'warning');
    return;
  }

  try {
    const rawText = await fileInput.files[0].text();
    const payload = JSON.parse(rawText);
    const confirmOverwrite = Boolean(overwriteCheckbox && overwriteCheckbox.checked);

    const controller = isolatedEnv.getActiveController();
    const result = await controller.importLearningProgressJson(payload, {
      confirmOverwrite
    });

    const restoredSessions = Number(result.restored_sessions ?? 0);
    const restoredAttempts = Number(result.restored_attempts ?? 0);
    const restoredErrorBank = Number(result.restored_error_bank ?? 0);
    const restoredBookmarks = Number(result.restored_bookmarks ?? 0);
    await refreshAllViews();
    showStatusBanner(
      `Pemulihan progres berhasil: ${restoredSessions} sesi, ${restoredAttempts} rekaman jawaban, ${restoredErrorBank} Error Bank, dan ${restoredBookmarks} bookmark.`,
      'success'
    );
  } catch (err) {
    showStatusBanner(`Gagal memulihkan progres: ${err.message}`, 'error');
  }
}

function navigateToImportQuestionPack() {
  switchView('bank-manager');
  const fileInput = document.getElementById('input-import-questions-file');
  if (fileInput) {
    fileInput.focus();
    try {
      fileInput.click();
    } catch (_err) {
      // Ignore if browser blocks programmatic file picker outside direct click
    }
  }
}

// ============================================================================
// VIEW 8B: M4 CAT EXAM SIMULATION MODE CONTROLLER
// ============================================================================

function stopCatTimerInterval() {
  if (catTimerIntervalId !== null) {
    clearInterval(catTimerIntervalId);
    catTimerIntervalId = null;
  }
}

function showCatSubview(subviewName) {
  const setupEl = document.getElementById('cat-subview-setup');
  const runnerEl = document.getElementById('cat-subview-runner');
  const reviewEl = document.getElementById('cat-subview-review');
  if (setupEl) setupEl.classList.toggle('hidden', subviewName !== 'setup');
  if (runnerEl) runnerEl.classList.toggle('hidden', subviewName !== 'runner');
  if (reviewEl) reviewEl.classList.toggle('hidden', subviewName !== 'review');
}

function startCatTimerInterval() {
  stopCatTimerInterval();
  catTimerIntervalId = setInterval(async () => {
    const examCtrl = isolatedEnv.getActiveExamController();
    if (!examCtrl.hasActiveExam()) {
      stopCatTimerInterval();
      return;
    }

    const nowMs = Date.now();
    const state = examCtrl.getExamViewState(nowMs);
    const timerEl = document.getElementById('cat-runner-timer');
    if (timerEl && state) {
      timerEl.textContent = state.remaining_formatted;
      if (state.remaining_ms <= 5 * 60 * 1000) {
        timerEl.className = 'text-xl sm:text-2xl font-mono font-bold text-rose-400 tracking-wider';
      } else {
        timerEl.className = 'text-xl sm:text-2xl font-mono font-bold text-amber-300 tracking-wider';
      }
    }

    if (state && state.is_expired) {
      stopCatTimerInterval();
      try {
        const expiryRes = await examCtrl.checkAndAutoSubmitIfExpired(nowMs);
        if (expiryRes.expired && expiryRes.result) {
          renderCatPostExamReview(expiryRes.result);
          showCatSubview('review');
          showStatusBanner(
            'Waktu Simulasi CAT telah habis. Jawaban Anda dikumpulkan secara otomatis dan hasil telah dihitung.',
            'warning'
          );
          await renderCatExamHistoryList();
        }
      } catch (err) {
        showStatusBanner(`Gagal mengumpulkan ujian otomatis: ${err.message}`, 'error');
      }
    }
  }, 1000);
}

async function checkActiveCatExamRecovery() {
  const examCtrl = isolatedEnv.getActiveExamController();
  const recoveryBanner = document.getElementById('cat-recovery-banner');
  const recoveryDetail = document.getElementById('cat-recovery-detail');
  if (!recoveryBanner) return;

  try {
    const rec = await examCtrl.recoverExamSessionOnStartup({ nowMs: Date.now() });
    if (rec.status === 'active') {
      recoveryBanner.classList.remove('hidden');
      if (recoveryDetail) {
        recoveryDetail.textContent = `Sesi CAT (${rec.session.session_id}) masih aktif dengan sisa waktu ${rec.remaining_formatted}. Klik "Lanjutkan Ujian CAT" untuk kembali mengerjakan.`;
      }
    } else if (rec.status === 'expired_auto_finalized') {
      recoveryBanner.classList.add('hidden');
      showStatusBanner(
        `Sesi Simulasi CAT sebelumnya (${rec.session?.session_id || ''}) telah melewati batas waktu dan dikumpulkan secara otomatis. Hasil tersimpan di Riwayat Simulasi CAT.`,
        'info'
      );
    } else {
      recoveryBanner.classList.add('hidden');
    }
  } catch (_err) {
    recoveryBanner.classList.add('hidden');
  }
}

async function renderCatExamHistoryList() {
  const examCtrl = isolatedEnv.getActiveExamController();
  const listEl = document.getElementById('cat-history-list');
  const emptyEl = document.getElementById('cat-history-empty');
  const countEl = document.getElementById('cat-history-count');
  if (!listEl) return;

  const history = await examCtrl.getExamHistory();
  if (countEl) countEl.textContent = `${history.length} Sesi`;

  if (history.length === 0) {
    if (emptyEl) emptyEl.classList.remove('hidden');
    listEl.replaceChildren();
    return;
  }

  if (emptyEl) emptyEl.classList.add('hidden');
  listEl.replaceChildren();

  for (const item of history) {
    const card = document.createElement('div');
    card.className =
      'rounded-xl border border-slate-200 bg-slate-50/70 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4';

    const left = document.createElement('div');
    left.className = 'space-y-1';

    const titleRow = document.createElement('div');
    titleRow.className = 'flex flex-wrap items-center gap-2';

    const passBadge = document.createElement('span');
    const overallPass = Boolean(item.final_score?.overall_passed);
    passBadge.className = overallPass
      ? 'px-2 py-0.5 rounded text-xs font-bold bg-emerald-100 text-emerald-900'
      : 'px-2 py-0.5 rounded text-xs font-bold bg-rose-100 text-rose-900';
    passBadge.textContent = overallPass ? 'LULUS AMBANG BATAS' : 'BELUM MEMENUHI AMBANG BATAS';
    titleRow.appendChild(passBadge);

    const profileTag = document.createElement('span');
    profileTag.className = 'px-2 py-0.5 rounded text-xs font-mono bg-white border border-slate-200 text-slate-700';
    profileTag.textContent = `${item.total_questions} Soal · ${item.status === 'auto_submitted' ? 'Auto-Submit' : 'Manual'}`;
    titleRow.appendChild(profileTag);

    left.appendChild(titleRow);

    const scoreLine = document.createElement('div');
    scoreLine.className = 'text-sm font-mono font-semibold text-slate-900';
    const sub = item.final_score?.subtests || {};
    scoreLine.textContent = `Total: ${item.final_score?.total_score ?? 0} | TWK: ${sub.TWK?.score ?? 0} | TIU: ${sub.TIU?.score ?? 0} | TKP: ${sub.TKP?.score ?? 0}`;
    left.appendChild(scoreLine);

    const dateLine = document.createElement('div');
    dateLine.className = 'text-xs text-slate-500';
    dateLine.textContent = `${item.session_id} · ${new Date(item.completed_at || item.started_at).toLocaleString('id-ID')}`;
    left.appendChild(dateLine);

    const reviewBtn = document.createElement('button');
    reviewBtn.type = 'button';
    reviewBtn.className =
      'px-3.5 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold cursor-pointer shrink-0';
    reviewBtn.textContent = 'Lihat Pembahasan';
    reviewBtn.addEventListener('click', async () => {
      try {
        const reviewData = await examCtrl.getPostExamReview(item.session_id);
        renderCatPostExamReview(reviewData);
        showCatSubview('review');
      } catch (err) {
        showStatusBanner(`Gagal membuka pembahasan CAT: ${err.message}`, 'error');
      }
    });

    card.appendChild(left);
    card.appendChild(reviewBtn);
    listEl.appendChild(card);
  }
}

async function renderExamModeView() {
  const examCtrl = isolatedEnv.getActiveExamController();
  const avail = examCtrl.previewExamAvailability();

  const twkEl = document.getElementById('cat-avail-twk');
  const tiuEl = document.getElementById('cat-avail-tiu');
  const tkpEl = document.getElementById('cat-avail-tkp');
  const profileLabelEl = document.getElementById('cat-avail-profile-label');
  const profileNoteEl = document.getElementById('cat-avail-profile-note');
  const emptyNoticeEl = document.getElementById('cat-empty-notice');
  const fullReadinessNoticeEl = document.getElementById('cat-full-readiness-notice');
  const profileSelectEl = document.getElementById('select-cat-profile');
  const startBtn = document.getElementById('btn-start-cat-exam');
  const durationInput = document.getElementById('input-cat-duration');

  if (twkEl) twkEl.textContent = String(avail.available_counts.TWK);
  if (tiuEl) tiuEl.textContent = String(avail.available_counts.TIU);
  if (tkpEl) tkpEl.textContent = String(avail.available_counts.TKP);

  if (profileLabelEl && profileNoteEl) {
    if (avail.full_110_ready) {
      profileLabelEl.textContent = 'SKD Penuh 110 Soal Siap';
      profileNoteEl.textContent = '30 TWK · 35 TIU · 45 TKP · 100 Menit';
    } else if (avail.proportional_ready) {
      const c = avail.recommended_simulation.counts;
      profileLabelEl.textContent = `Simulasi Proporsional (${avail.recommended_simulation.total_questions} Soal)`;
      profileNoteEl.textContent = `${c.TWK} TWK · ${c.TIU} TIU · ${c.TKP} TKP (latihan tambahan dikecualikan)`;
    } else {
      profileLabelEl.textContent = 'Belum Tersedia';
      profileNoteEl.textContent = 'Butuh minimal 1 TWK, 1 TIU, 1 TKP rilis sesuai kisi-kisi';
    }
  }

  // Explicitly disable Fixed CAT & Random CAT 110 options when official-scope released pool is insufficient
  const fixedPkgWrapper = document.getElementById('cat-fixed-package-wrapper');
  const fixedPkgSelect = document.getElementById('select-cat-fixed-package');

  if (profileSelectEl) {
    const fixedOpt = profileSelectEl.querySelector('option[value="fixed-cat"]');
    const randomOpt = profileSelectEl.querySelector('option[value="random-cat"]');
    if (fixedOpt) {
      const unlockedFixed = avail.unlocked_fixed_cat_count || 0;
      fixedOpt.disabled = unlockedFixed === 0;
      fixedOpt.textContent =
        unlockedFixed > 0
          ? `Fixed CAT — ${unlockedFixed} paket tersedia · 110 soal per paket`
          : 'Fixed CAT — Paket Tetap 1–10 (Terkunci · butuh minimal 30 TWK / 35 TIU / 45 TKP rilis)';
    }
    if (randomOpt) {
      randomOpt.disabled = !avail.full_110_ready;
      randomOpt.textContent = avail.full_110_ready
        ? 'Random CAT — Acak 110 Soal (30 TWK / 35 TIU / 45 TKP)'
        : 'Random CAT — Acak 110 Soal (Terkunci · butuh minimal 30 TWK / 35 TIU / 45 TKP rilis)';
    }
    if (
      (!avail.full_110_ready &&
        (profileSelectEl.value === 'fixed-cat' ||
          profileSelectEl.value === 'random-cat' ||
          profileSelectEl.value === 'full-skd-110'))
    ) {
      profileSelectEl.value = 'auto';
    }
    if (fixedPkgWrapper) {
      fixedPkgWrapper.classList.toggle('hidden', profileSelectEl.value !== 'fixed-cat');
    }
    if (!profileSelectEl.dataset.catProfileBound) {
      profileSelectEl.addEventListener('change', () => {
        if (fixedPkgWrapper) {
          fixedPkgWrapper.classList.toggle('hidden', profileSelectEl.value !== 'fixed-cat');
        }
      });
      profileSelectEl.dataset.catProfileBound = '1';
    }
  }

  if (fixedPkgSelect && Array.isArray(avail.fixed_cat_packages)) {
    const prevVal = fixedPkgSelect.value;
    fixedPkgSelect.innerHTML = '';
    for (const pkg of avail.fixed_cat_packages) {
      const opt = document.createElement('option');
      opt.value = String(pkg.package_number);
      opt.disabled = !pkg.unlocked;
      opt.textContent = pkg.unlocked
        ? `${pkg.label} (Terbuka · 30 TWK / 35 TIU / 45 TKP)`
        : `${pkg.label} (Terkunci · TWK ${pkg.available_counts.TWK}/30, TIU ${pkg.available_counts.TIU}/35, TKP ${pkg.available_counts.TKP}/45)`;
      fixedPkgSelect.appendChild(opt);
    }
    const firstUnlocked = avail.fixed_cat_packages.find((p) => p.unlocked);
    if (prevVal && avail.fixed_cat_packages.some((p) => String(p.package_number) === prevVal && p.unlocked)) {
      fixedPkgSelect.value = prevVal;
    } else if (firstUnlocked) {
      fixedPkgSelect.value = String(firstUnlocked.package_number);
    }
  }

  if (fullReadinessNoticeEl) {
    if (!avail.full_110_ready) {
      const needTwk = Math.max(0, 30 - avail.available_counts.TWK);
      const needTiu = Math.max(0, 35 - avail.available_counts.TIU);
      const needTkp = Math.max(0, 45 - avail.available_counts.TKP);
      fullReadinessNoticeEl.classList.remove('hidden');
      fullReadinessNoticeEl.textContent = `Simulasi SKD Penuh (Fixed CAT 1–10 & Random CAT 110 soal) dinonaktifkan sementara karena bank soal rilis sesuai kisi-kisi masih membutuhkan tambahan ${needTwk} TWK, ${needTiu} TIU, dan ${needTkp} TKP. Soal contoh Mode Uji Teknis tidak pernah disubstitusikan ke Mode Belajar Pribadi dan Latihan Tambahan tidak pernah dihitung ke kuota CAT 110 soal.`;
    } else {
      fullReadinessNoticeEl.classList.add('hidden');
    }
  }

  if (emptyNoticeEl) {
    emptyNoticeEl.classList.toggle('hidden', avail.can_start);
  }
  if (startBtn) {
    startBtn.disabled = !avail.can_start;
  }
  if (durationInput && !examCtrl.hasActiveExam()) {
    durationInput.value = String(avail.recommended_simulation.default_duration_minutes || 10);
    durationInput.hidden = avail.full_110_ready;
    durationInput.disabled = avail.full_110_ready;
    document.getElementById('cat-standard').hidden = !avail.full_110_ready;
    document.getElementById('duration-label').htmlFor = avail.full_110_ready ? 'cat-standard' : 'input-cat-duration';
  }

  if (profileSelectEl && !examCtrl.hasActiveExam()) {
    const miniOption = profileSelectEl.querySelector('[value="mini-cat"]');
    miniOption.disabled = avail.available_counts.TWK < 3 || avail.available_counts.TIU < 3 || avail.available_counts.TKP < 5;
    if (miniOption.disabled && profileSelectEl.value === 'mini-cat') profileSelectEl.value='auto';
    profileSelectEl.onchange = () => {
      const mini = profileSelectEl.value === 'mini-cat';
      durationInput.hidden = durationInput.disabled = mini || avail.full_110_ready;
      document.getElementById('cat-standard').hidden = mini || !avail.full_110_ready;
      document.getElementById('mini-note').hidden = !mini;
    };
    profileSelectEl.onchange();
  }
  await renderCatExamHistoryList();

  if (examCtrl.hasActiveExam()) {
    renderActiveCatExam();
    showCatSubview('runner');
    startCatTimerInterval();
  } else {
    showCatSubview('setup');
  }
}

function renderActiveCatExam() {
  const examCtrl = isolatedEnv.getActiveExamController();
  const state = examCtrl.getExamViewState(Date.now());
  if (!state || !state.current_question) return;

  const q = state.current_question;
  const disclosureEl = document.getElementById('cat-disclosure-banner');
  if (disclosureEl) {
    const disclosure = state.cat_metadata?.previously_attempted_disclosure;
    if (disclosure) {
      disclosureEl.textContent = disclosure;
      disclosureEl.classList.remove('hidden');
    } else {
      disclosureEl.textContent = '';
      disclosureEl.classList.add('hidden');
    }
  }
  const progressEl = document.getElementById('cat-runner-progress');
  const timerEl = document.getElementById('cat-runner-timer');
  const numEl = document.getElementById('cat-q-number');
  const catEl = document.getElementById('cat-q-category');
  const subEl = document.getElementById('cat-q-subcategory');
  const flagBtn = document.getElementById('btn-cat-toggle-flag');
  const flagLabel = document.getElementById('cat-flag-label');
  const stemEl = document.getElementById('cat-q-stem');
  const mathEl = document.getElementById('cat-q-math');
  const tableEl = document.getElementById('cat-q-table');
  const mediaBox = document.getElementById('cat-q-media-container');
  const svgWrap = document.getElementById('cat-q-svg-wrapper');
  const optListEl = document.getElementById('cat-options-list');
  const prevBtn = document.getElementById('btn-cat-prev');
  const nextBtn = document.getElementById('btn-cat-next');
  const clearBtn = document.getElementById('btn-cat-clear-answer');
  const ratioEl = document.getElementById('cat-palette-ratio');
  const paletteEl = document.getElementById('cat-question-palette');

  if (progressEl) {
    progressEl.textContent = `Soal ${q.number} / ${state.total_questions} · Dijawab: ${state.answered_count} · Belum: ${state.unanswered_count} · Ragu-Ragu: ${state.flagged_count}`;
  }
  if (timerEl) timerEl.textContent = state.remaining_formatted;
  if (numEl) numEl.textContent = `No. ${q.number}`;
  if (catEl) catEl.textContent = q.category;
  if (subEl) subEl.textContent = formatSubcategoryLabel(q.subcategory);

  if (flagBtn && flagLabel) {
    if (q.is_flagged) {
      flagBtn.className =
        'inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg border-2 border-amber-500 bg-amber-400 text-amber-950 text-xs sm:text-sm font-bold cursor-pointer';
      flagLabel.textContent = 'Ditandai Ragu-Ragu (Aktif)';
    } else {
      flagBtn.className =
        'inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-900 text-xs sm:text-sm font-semibold cursor-pointer';
      flagLabel.textContent = 'Tandai Ragu-Ragu';
    }
  }

  if (stemEl) stemEl.textContent = q.stem;

  renderQuantitativeData(q, mathEl, tableEl);

  const catMediaAlt = document.getElementById('cat-q-media-alt');
  const catDescDetails = document.getElementById('cat-q-visual-desc-details');
  if (mediaBox && svgWrap) {
    if (q.figural_svg) {
      const catKeyFreeAlt = q.figural_alt || `Diagram figural soal CAT nomor ${q.number}`;
      mediaBox.classList.remove('hidden');
      renderSafeSvgInto(svgWrap, q.figural_svg, catKeyFreeAlt);
      if (catMediaAlt) catMediaAlt.textContent = catKeyFreeAlt;
      if (catDescDetails) catDescDetails.open = false;
    } else {
      mediaBox.classList.add('hidden');
      svgWrap.replaceChildren();
      if (catMediaAlt) catMediaAlt.textContent = '';
      if (catDescDetails) catDescDetails.open = false;
    }
  }

  if (optListEl) {
    optListEl.replaceChildren();
    for (const opt of q.options) {
      const isSelected = q.selected_option === opt.id;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('role', 'radio');
      btn.setAttribute('aria-checked', isSelected ? 'true' : 'false');
      btn.className = isSelected
        ? 'w-full text-left rounded-xl border-2 border-slate-900 bg-slate-900/5 p-4 flex items-start gap-3.5 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900'
        : 'w-full text-left rounded-xl border border-slate-200 bg-white hover:border-slate-400 hover:bg-slate-50 p-4 flex items-start gap-3.5 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900';

      const badge = document.createElement('span');
      badge.className = isSelected
        ? 'w-8 h-8 rounded-lg bg-slate-900 text-white font-mono text-sm font-bold flex items-center justify-center shrink-0'
        : 'w-8 h-8 rounded-lg bg-slate-100 text-slate-800 border border-slate-300 font-mono text-sm font-bold flex items-center justify-center shrink-0';
      badge.textContent = opt.id;

      const body = document.createElement('div');
      body.className = 'flex-1 space-y-2 min-w-0';
      const txt = document.createElement('div');
      txt.className = 'text-sm sm:text-base text-slate-900 leading-relaxed break-words';
      txt.textContent = opt.text || `Opsi ${opt.id}`;
      body.appendChild(txt);

      if (opt.figural_svg) {
        const optKeyFreeAlt = opt.figural_alt || `Visual Opsi ${opt.id}`;
        const svgBox = document.createElement('div');
        svgBox.className = 'w-28 h-28 max-w-full rounded-lg border border-slate-200 bg-white p-2 flex items-center justify-center overflow-hidden';
        renderSafeSvgInto(svgBox, opt.figural_svg, optKeyFreeAlt);
        body.appendChild(svgBox);

        const srDesc = document.createElement('span');
        srDesc.className = 'sr-only';
        srDesc.textContent = optKeyFreeAlt;
        body.appendChild(srDesc);
      }

      btn.appendChild(badge);
      btn.appendChild(body);
      btn.addEventListener('click', async () => {
        try {
          const res = await examCtrl.saveExamAnswer(q.id, opt.id, { nowMs: Date.now() });
          if (res.auto_submitted && res.result) {
            stopCatTimerInterval();
            renderCatPostExamReview(res.result);
            showCatSubview('review');
            showStatusBanner('Waktu ujian telah habis; jawaban dikumpulkan otomatis.', 'warning');
          } else {
            renderActiveCatExam();
          }
        } catch (err) {
          showStatusBanner(`Gagal menyimpan jawaban CAT: ${err.message}`, 'error');
        }
      });

      optListEl.appendChild(btn);
    }
  }

  if (prevBtn) prevBtn.disabled = state.current_index <= 0;
  if (nextBtn) nextBtn.disabled = state.current_index >= state.total_questions - 1;
  if (clearBtn) clearBtn.disabled = !q.selected_option;
  if (ratioEl) ratioEl.textContent = `${state.answered_count}/${state.total_questions} Dijawab`;

  if (paletteEl) {
    paletteEl.replaceChildren();
    for (const item of state.palette) {
      const btn = document.createElement('button');
      btn.type = 'button';
      let cls =
        'h-10 rounded-lg font-mono text-xs font-bold flex items-center justify-center cursor-pointer transition-all ';
      if (item.is_flagged) {
        cls += 'bg-amber-400 text-amber-950 ';
      } else if (item.is_answered) {
        cls += 'bg-emerald-600 text-white ';
      } else {
        cls += 'bg-slate-100 text-slate-700 border border-slate-300 hover:bg-slate-200 ';
      }
      if (item.is_current) {
        cls += 'ring-2 ring-slate-900 ring-offset-2';
      }
      btn.className = cls;
      btn.textContent = String(item.number);
      btn.title = `No. ${item.number} (${item.category}) — ${item.is_flagged ? 'Ragu-Ragu' : item.is_answered ? `Dijawab: ${item.selected_option}` : 'Belum Dijawab'}`;
      btn.addEventListener('click', async () => {
        await examCtrl.navigateExamQuestion(item.index, Date.now());
        renderActiveCatExam();
      });
      paletteEl.appendChild(btn);
    }
  }
}

function renderCatPostExamReview(review) {
  if (!review) return;
  const passBadge = document.getElementById('cat-review-pass-badge');
  const submitType = document.getElementById('cat-review-submit-type');
  const metaEl = document.getElementById('cat-review-meta');
  const scoreGrid = document.getElementById('cat-review-score-grid');
  const itemsList = document.getElementById('cat-review-items-list');

  const finalScore = review.final_score || {};
  const overallPassed = Boolean(finalScore.overall_passed);

  if (passBadge) {
    passBadge.className = overallPassed
      ? 'px-3 py-1 rounded text-xs font-bold uppercase tracking-wider bg-emerald-100 text-emerald-900'
      : 'px-3 py-1 rounded text-xs font-bold uppercase tracking-wider bg-rose-100 text-rose-900';
    passBadge.textContent = overallPassed
      ? 'LULUS AMBANG BATAS SKD'
      : 'BELUM MEMENUHI AMBANG BATAS';
  }
  if (submitType) {
    submitType.textContent =
      review.status === 'auto_submitted' ? 'Dikumpulkan Otomatis (Waktu Habis)' : 'Dikumpulkan Manual';
  }
  if (metaEl) {
    metaEl.textContent = `Sesi: ${review.session_id} · Durasi terpakai: ${review.duration_seconds_used} detik · Selesai: ${new Date(review.completed_at || Date.now()).toLocaleString('id-ID')}`;
  }

  if (scoreGrid) {
    scoreGrid.replaceChildren();
    const subtests = finalScore.subtests || {};
    const cardsData = [
      {
        title: 'Total Skor SKD',
        score: finalScore.total_score ?? 0,
        subtitle: overallPassed ? 'Semua subtes lulus' : 'Ada subtes di bawah ambang batas',
        passed: overallPassed
      },
      ...['TWK', 'TIU', 'TKP'].map((code) => {
        const s = subtests[code] || { score: 0, passing_grade: 0, passed: false, max_score: 0 };
        return {
          title: `Subtes ${code}`,
          score: `${s.score} / ${s.max_score}`,
          subtitle: `Ambang batas: ${s.passing_grade} (${s.passed ? 'Lulus' : 'Belum Lulus'})`,
          passed: Boolean(s.passed)
        };
      })
    ];

    for (const c of cardsData) {
      const box = document.createElement('div');
      box.className = c.passed
        ? 'p-4 rounded-xl border border-emerald-300 bg-emerald-50/70'
        : 'p-4 rounded-xl border border-rose-300 bg-rose-50/70';
      const t = document.createElement('div');
      t.className = 'text-xs font-semibold uppercase tracking-wider text-slate-600';
      t.textContent = c.title;
      const v = document.createElement('div');
      v.className = 'text-2xl font-bold font-mono text-slate-900 mt-1';
      v.textContent = String(c.score);
      const sub = document.createElement('div');
      sub.className = c.passed ? 'text-xs font-medium text-emerald-800 mt-1' : 'text-xs font-medium text-rose-800 mt-1';
      sub.textContent = c.subtitle;
      box.appendChild(t);
      box.appendChild(v);
      box.appendChild(sub);
      scoreGrid.appendChild(box);
    }
  }

  if (itemsList) {
    itemsList.replaceChildren();
    for (const item of review.review_items || []) {
      const card = document.createElement('div');
      card.className = 'rounded-xl border border-slate-200 bg-slate-50/60 p-5 space-y-3';

      const head = document.createElement('div');
      head.className = 'flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-3';

      const leftTags = document.createElement('div');
      leftTags.className = 'flex flex-wrap items-center gap-2';

      const numBadge = document.createElement('span');
      numBadge.className = 'px-2 py-0.5 rounded bg-slate-900 text-white font-mono text-xs font-bold';
      numBadge.textContent = `No. ${item.number} · ${item.category}`;
      leftTags.appendChild(numBadge);

      const subBadge = document.createElement('span');
      subBadge.className = 'px-2 py-0.5 rounded bg-white border border-slate-200 text-slate-700 text-xs';
      subBadge.textContent = formatSubcategoryLabel(item.subcategory);
      leftTags.appendChild(subBadge);

      const scoreBadge = document.createElement('span');
      const isGood = item.outcome_status === 'correct' || item.outcome_status === 'optimal_tkp';
      scoreBadge.className = isGood
        ? 'px-2.5 py-0.5 rounded text-xs font-mono font-bold bg-emerald-100 text-emerald-900'
        : 'px-2.5 py-0.5 rounded text-xs font-mono font-bold bg-rose-100 text-rose-900';
      scoreBadge.textContent = `Jawaban Anda: ${item.selected_option || 'Kosong'} | Kunci Optimal: ${item.correct_option || '-'} | +${item.points_earned} Poin`;

      head.appendChild(leftTags);
      head.appendChild(scoreBadge);
      card.appendChild(head);

      const stem = document.createElement('div');
      stem.className = 'text-sm sm:text-base font-medium text-slate-900 whitespace-pre-line';
      stem.textContent = item.stem;
      card.appendChild(stem);
      if (item.table) {
        const math = document.createElement('div');
        math.className = 'text-sm font-medium';
        const table = document.createElement('div');
        table.className = 'overflow-x-auto bg-white';
        renderQuantitativeData(item, math, table);
        card.append(math, table);
      }

      if (item.figural_svg) {
        const svgBox = document.createElement('div');
        svgBox.className = 'max-w-full sm:max-w-md bg-white rounded-lg border border-slate-200 p-3 overflow-hidden';
        renderSafeSvgInto(
          svgBox,
          item.figural_svg,
          item.figural_alt || `Gambar soal review ${item.number}`
        );
        card.appendChild(svgBox);
      }

      appendReviewChoices(card, item, item.selected_option);
      const expBox = document.createElement('div');
      expBox.className = 'rounded-lg bg-white border border-slate-200 p-4 text-sm text-slate-700 space-y-3';
      const expTitle = document.createElement('div');
      expTitle.className = 'text-xs font-bold uppercase tracking-wider text-slate-500';
      expTitle.textContent = 'Pembahasan';
      const expBody = document.createElement('div');
      expBody.className = 'leading-relaxed whitespace-pre-line break-words';
      expBody.textContent = item.explanation || 'Pembahasan tidak tersedia.';
      expBox.appendChild(expTitle);
      expBox.appendChild(expBody);

      if (Array.isArray(item.explanation_steps) && item.explanation_steps.length > 0) {
        const stepsHead = document.createElement('div');
        stepsHead.className = 'text-xs font-bold uppercase tracking-wider text-slate-500 pt-2 border-t border-slate-100';
        stepsHead.textContent = 'Langkah Pembahasan';
        const ol = document.createElement('ol');
        ol.className = 'list-decimal list-inside space-y-1 text-sm text-slate-700';
        for (const stepText of item.explanation_steps) {
          const li = document.createElement('li');
          li.textContent = stepText;
          ol.appendChild(li);
        }
        expBox.appendChild(stepsHead);
        expBox.appendChild(ol);
      }

      if (typeof item.fast_method === 'string' && item.fast_method.trim()) {
        const fastBox = document.createElement('div');
        fastBox.className = 'rounded-lg bg-indigo-50 border border-indigo-200 p-3 text-xs sm:text-sm text-indigo-950';
        fastBox.textContent = `Cara Cepat: ${item.fast_method.trim()}`;
        expBox.appendChild(fastBox);
      }

      if (item.figure_explanation_svg || item.figure_explanation) {
        const figExpWrap = document.createElement('div');
        figExpWrap.className = 'space-y-2 pt-2 border-t border-slate-100';
        const figExpHead = document.createElement('div');
        figExpHead.className = 'text-xs font-bold uppercase tracking-wider text-slate-500';
        figExpHead.textContent = 'Visual Pembahasan Figural';
        figExpWrap.appendChild(figExpHead);
        if (item.figure_explanation_svg) {
          const figSvgBox = document.createElement('div');
          figSvgBox.className = 'w-full max-w-full bg-slate-50 rounded-lg border border-slate-200 p-3 overflow-hidden';
          renderSafeSvgInto(
            figSvgBox,
            item.figure_explanation_svg,
            item.figure_explanation || `Visual pembahasan nomor ${item.number}`
          );
          figExpWrap.appendChild(figSvgBox);
        }
        if (item.figure_explanation) {
          const figP = document.createElement('p');
          figP.className = 'text-xs text-slate-600 leading-relaxed';
          figP.textContent = item.figure_explanation;
          figExpWrap.appendChild(figP);
        }
        expBox.appendChild(figExpWrap);
      }

      if (item.source_reference) {
        const refLine = document.createElement('div');
        refLine.className = 'text-xs text-slate-500 pt-1 border-t border-slate-100';
        refLine.textContent = `Referensi: ${item.source_reference}`;
        expBox.appendChild(refLine);
      }
      card.appendChild(expBox);
      itemsList.appendChild(card);
    }
  }
}

async function handleStartCatExam(e) {
  e.preventDefault();
  const examCtrl = isolatedEnv.getActiveExamController();
  const profileEl = document.getElementById('select-cat-profile');
  const durationEl = document.getElementById('input-cat-duration');
  const fixedPkgEl = document.getElementById('select-cat-fixed-package');
  const preferUnseenEl = document.getElementById('checkbox-cat-prefer-unseen');
  const profile = profileEl ? profileEl.value : 'auto';
  const durationMinutes = durationEl?.disabled ? Number(document.getElementById('cat-standard').value) : Math.max(1, parseInt(durationEl?.value || '10', 10) || 10);
  const packageNumber = parseInt(fixedPkgEl?.value || '1', 10) || 1;
  const preferUnseen = preferUnseenEl ? Boolean(preferUnseenEl.checked) : true;

  try {
    await examCtrl.startExamSession({
      simulationProfile: profile,
      packageNumber,
      preferUnseen,
      durationMinutes,
      startedAtMs: Date.now()
    });
    document.getElementById('cat-recovery-banner')?.classList.add('hidden');
    renderActiveCatExam();
    showCatSubview('runner');
    startCatTimerInterval();
    showStatusBanner('Simulasi CAT dimulai. Jawaban Anda tersimpan otomatis ke IndexedDB setiap kali dipilih.', 'info');
  } catch (err) {
    showStatusBanner(`Gagal memulai Simulasi CAT: ${err.message}`, 'error');
  }
}

async function handleSubmitCatExam() {
  const examCtrl = isolatedEnv.getActiveExamController();
  if (!examCtrl.hasActiveExam()) return;
  try {
    stopCatTimerInterval();
    const reviewData = await examCtrl.submitExamSession({ nowMs: Date.now(), isAutoSubmit: false });
    renderCatPostExamReview(reviewData);
    showCatSubview('review');
    await renderCatExamHistoryList();
    showStatusBanner('Simulasi CAT selesai! Skor, status ambang batas, dan pembahasan lengkap kini terbuka.', 'success');
  } catch (err) {
    showStatusBanner(`Gagal mengumpulkan ujian CAT: ${err.message}`, 'error');
  }
}

// ============================================================================
// VIEW 9: EXPANSION READINESS & BROWSER STORAGE DIAGNOSTICS
// ============================================================================

function renderExpansionReadinessPanel() {
  const container = document.getElementById('sysinfo-expansion-list');
  if (!container) return;
  const activeBank = isolatedEnv.getActiveQuestionBank();
  const allQuestions = activeBank.filterQuestions({ includeNonReleased: true });
  const readiness = evaluateExpansionReadiness(allQuestions);

  container.replaceChildren();
  for (const m of readiness.milestones) {
    const row = document.createElement('div');
    row.className = 'flex items-center justify-between gap-2 p-2 rounded bg-white border border-slate-200';
    const label = document.createElement('span');
    label.className = 'font-medium text-slate-800';
    label.textContent = m.label;
    const stat = document.createElement('span');
    stat.className = 'font-mono font-semibold text-slate-600 shrink-0';
    stat.textContent = `${m.released_count} / ${m.target_total} rilis (${m.progress_percent}%)`;
    row.appendChild(label);
    row.appendChild(stat);
    container.appendChild(row);
  }
}

async function handleRunStorageDiagnostics() {
  const outputEl = document.getElementById('storage-diagnostics-output');
  if (!outputEl) return;
  outputEl.textContent = 'Menjalankan pengujian baca-tulis localStorage & IndexedDB...';
  try {
    const report = await runBrowserPersistenceDiagnostics({
      realDbName: REAL_DB_NAME,
      testDbName: TECHNICAL_TEST_DB_NAME
    });
    outputEl.textContent = JSON.stringify(report, null, 2);
    if (report.overall_ok) {
      showStatusBanner(
        'Diagnostik penyimpanan peramban: localStorage & IndexedDB (kisilatih_db, kisilatih-test) berhasil melakukan transaksi baca-tulis.',
        'success'
      );
    } else {
      showStatusBanner(
        `Diagnostik penyimpanan mendeteksi kendala: ${report.errors.join('; ') || 'Periksa rincian diagnostik.'}`,
        'error'
      );
    }
  } catch (err) {
    outputEl.textContent = `Gagal menjalankan diagnostik: ${err.message}`;
    showStatusBanner(`Diagnostik penyimpanan gagal: ${err.message}`, 'error');
  }
}

// ============================================================================
// GLOBAL REFRESH & EVENT BINDING
// ============================================================================

async function refreshAllViews() {
  updateEnvironmentIndicators();
  await checkInterruptedSessionRecovery();
  await checkActiveCatExamRecovery();
  await renderHomeAndGlobalBadges();
  populateSubcategoryDropdown();
  await updateDrillSetupAvailability();
  await renderErrorBankView();
  await renderBookmarksView();
  await renderAnalyticsView();
  await renderExamModeView();
  renderExpansionReadinessPanel();
}

function bindGlobalEvents() {
  if (eventsAlreadyBound) return;
  eventsAlreadyBound = true;
  bindDesign();

  // Navigation Tabs
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const target = btn.getAttribute('data-nav');
      if (!target) return;
      switchView(target);
      await refreshAllViews();
    });
  });

  // Close Status Banner
  document
    .getElementById('btn-close-status-banner')
    ?.addEventListener('click', hideStatusBanner);

  // Header & Banner Technical Test Mode Toggles
  document
    .getElementById('btn-header-toggle-test-mode')
    ?.addEventListener('click', async () => {
      if (isolatedEnv.isTechnicalTestModeActive()) {
        await exitTechnicalTestModeUI();
      } else {
        await enterTechnicalTestModeUI();
      }
    });

  document
    .getElementById('btn-exit-technical-test-mode')
    ?.addEventListener('click', exitTechnicalTestModeUI);

  document
    .getElementById('btn-bank-toggle-test-mode')
    ?.addEventListener('click', async () => {
      if (isolatedEnv.isTechnicalTestModeActive()) {
        await exitTechnicalTestModeUI();
      } else {
        await enterTechnicalTestModeUI();
      }
    });

  // Empty Bank Guidance Direct Actions (Home & Drill Setup)
  document
    .getElementById('btn-empty-import-pack')
    ?.addEventListener('click', navigateToImportQuestionPack);
  document
    .getElementById('btn-setup-empty-import-pack')
    ?.addEventListener('click', navigateToImportQuestionPack);
  document
    .getElementById('btn-empty-enter-test-mode')
    ?.addEventListener('click', enterTechnicalTestModeUI);
  document
    .getElementById('btn-setup-empty-enter-test-mode')
    ?.addEventListener('click', enterTechnicalTestModeUI);

  // Hero Buttons
  document.getElementById('btn-hero-start-drill')?.addEventListener('click', async () => {
    switchView('drill-setup');
    await updateDrillSetupAvailability();
  });
  document.getElementById('btn-hero-open-bank')?.addEventListener('click', () => {
    switchView('bank-manager');
  });

  // Quick Category Drill Buttons on Home
  document.querySelectorAll('.btn-quick-drill').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (btn.disabled) return;
      const cat = btn.getAttribute('data-quick-category');
      await startDrillFromFilter({
        source: 'standard',
        category: cat,
        requestedCount: 10
      });
    });
  });

  // Interrupted Session Recovery Buttons
  document
    .getElementById('btn-resume-active-session')
    ?.addEventListener('click', async () => {
      if (!pendingInterruptedSessionId) return;
      try {
        const controller = isolatedEnv.getActiveController();
        await controller.resumeLearningDrill(pendingInterruptedSessionId);
        document.getElementById('recovery-banner')?.classList.add('hidden');
        switchView('drill-active');
        await renderActiveDrillQuestion();
      } catch (err) {
        showStatusBanner(`Gagal melanjutkan sesi: ${err.message}`, 'error');
      }
    });

  document
    .getElementById('btn-discard-active-session')
    ?.addEventListener('click', async () => {
      if (!pendingInterruptedSessionId) return;
      try {
        const controller = isolatedEnv.getActiveController();
        await controller.resumeLearningDrill(pendingInterruptedSessionId);
        await controller.finishLearningDrill();
        pendingInterruptedSessionId = null;
        await refreshAllViews();
        showStatusBanner('Sesi sebelumnya telah diselesaikan dan disimpan di riwayat.', 'info');
      } catch (err) {
        showStatusBanner(err.message, 'error');
      }
    });

  // Drill Setup Form Changes
  ['select-drill-source', 'select-drill-category'].forEach((id) => {
    document.getElementById(id)?.addEventListener('change', async () => {
      populateSubcategoryDropdown();
      await updateDrillSetupAvailability();
    });
  });
  ['select-drill-subcategory', 'select-drill-difficulty', 'select-drill-count'].forEach(
    (id) => {
      document
        .getElementById(id)
        ?.addEventListener('change', updateDrillSetupAvailability);
    }
  );

  for (const name of ['pace','minutes']) document.getElementById(name).addEventListener('input', updateDrillSetupAvailability);
  document.getElementById('form-drill-setup')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    await startDrillFromFilter();
  });

  // Active Drill Controls
  document.getElementById('btn-prev-question')?.addEventListener('click', () => {
    const controller = isolatedEnv.getActiveController();
    const state = controller.getQuestionViewState();
    if (state && state.current_index > 0) {
      controller.navigateToQuestionIndex(state.current_index - 1);
      renderActiveDrillQuestion();
    }
  });

  document.getElementById('btn-next-question')?.addEventListener('click', () => {
    const controller = isolatedEnv.getActiveController();
    const state = controller.getQuestionViewState();
    if (state && state.current_index < state.total_questions - 1) {
      controller.navigateToQuestionIndex(state.current_index + 1);
      renderActiveDrillQuestion();
    }
  });

  document
    .getElementById('btn-confirm-answer')
    ?.addEventListener('click', handleConfirmCurrentAnswer);

  document
    .getElementById('btn-toggle-bookmark')
    ?.addEventListener('click', async () => {
      const controller = isolatedEnv.getActiveController();
      const state = controller.getQuestionViewState();
      if (!state) return;
      await controller.toggleQuestionBookmark(state.question.id);
      await renderActiveDrillQuestion();
      await renderHomeAndGlobalBadges();
    });

  document
    .getElementById('btn-finish-drill-early')
    ?.addEventListener('click', handleFinishDrillSession);

  // Drill Summary Actions
  document.getElementById('btn-summary-new-drill')?.addEventListener('click', () => {
    switchView('drill-setup');
  });
  document
    .getElementById('btn-summary-open-error-bank')
    ?.addEventListener('click', async () => {
      switchView('error-bank');
      await renderErrorBankView();
    });

  // Error Bank & Bookmark Practice Triggers
  document
    .getElementById('filter-error-bank-category')
    ?.addEventListener('change', renderErrorBankView);

  document
    .getElementById('btn-drill-from-error-bank')
    ?.addEventListener('click', async () => {
      const filterCat =
        document.getElementById('filter-error-bank-category')?.value || null;
      await startDrillFromFilter({
        source: 'error_bank',
        category: filterCat,
        requestedCount: 10
      });
    });

  document
    .getElementById('btn-drill-from-bookmarks')
    ?.addEventListener('click', async () => {
      await startDrillFromFilter({
        source: 'bookmark',
        requestedCount: 10
      });
    });

  // Bank Manager Import/Export Radio & Buttons
  document.querySelectorAll('input[name="import-mode"]').forEach((radio) => {
    radio.addEventListener('change', () => {
      const wrapper = document.getElementById('replace-confirm-wrapper');
      if (wrapper) {
        if (radio.value === 'replace' && radio.checked) {
          wrapper.classList.remove('hidden');
          wrapper.classList.add('flex');
        } else {
          wrapper.classList.add('hidden');
          wrapper.classList.remove('flex');
        }
      }
    });
  });

  document
    .getElementById('btn-import-questions')
    ?.addEventListener('click', handleImportQuestionBank);
  document
    .getElementById('btn-export-questions')
    ?.addEventListener('click', handleExportQuestionBank);
  document
    .getElementById('btn-export-progress-backup')
    ?.addEventListener('click', handleExportProgressBackup);
  document
    .getElementById('btn-restore-progress-backup')
    ?.addEventListener('click', handleRestoreProgressBackup);

  // M4 CAT Exam Mode Controls
  document.getElementById('form-cat-setup')?.addEventListener('submit', handleStartCatExam);
  document.getElementById('btn-cat-enter-test-mode')?.addEventListener('click', enterTechnicalTestModeUI);
  document.getElementById('btn-cat-import-pack')?.addEventListener('click', navigateToImportQuestionPack);
  document.getElementById('btn-cat-resume-active')?.addEventListener('click', () => {
    renderActiveCatExam();
    showCatSubview('runner');
    startCatTimerInterval();
  });
  document.getElementById('btn-cat-submit-exam')?.addEventListener('click', handleSubmitCatExam);
  document.getElementById('btn-cat-back-to-setup')?.addEventListener('click', async () => {
    showCatSubview('setup');
    await renderExamModeView();
  });
  document.getElementById('btn-cat-prev')?.addEventListener('click', async () => {
    const examCtrl = isolatedEnv.getActiveExamController();
    const state = examCtrl.getExamViewState(Date.now());
    if (state && state.current_index > 0) {
      await examCtrl.navigateExamQuestion(state.current_index - 1, Date.now());
      renderActiveCatExam();
    }
  });
  document.getElementById('btn-cat-next')?.addEventListener('click', async () => {
    const examCtrl = isolatedEnv.getActiveExamController();
    const state = examCtrl.getExamViewState(Date.now());
    if (state && state.current_index < state.total_questions - 1) {
      await examCtrl.navigateExamQuestion(state.current_index + 1, Date.now());
      renderActiveCatExam();
    }
  });
  document.getElementById('btn-cat-clear-answer')?.addEventListener('click', async () => {
    const examCtrl = isolatedEnv.getActiveExamController();
    const state = examCtrl.getExamViewState(Date.now());
    if (!state || !state.current_question) return;
    await examCtrl.saveExamAnswer(state.current_question.id, null, { nowMs: Date.now() });
    renderActiveCatExam();
  });
  document.getElementById('btn-cat-toggle-flag')?.addEventListener('click', async () => {
    const examCtrl = isolatedEnv.getActiveExamController();
    const state = examCtrl.getExamViewState(Date.now());
    if (!state || !state.current_question) return;
    await examCtrl.toggleExamFlag(state.current_question.id, { nowMs: Date.now() });
    renderActiveCatExam();
  });

  // Priority D Browser Storage Diagnostics & Open Defect D-01 Warning Quick Actions
  document
    .getElementById('btn-run-storage-diagnostics')
    ?.addEventListener('click', handleRunStorageDiagnostics);
  document
    .getElementById('btn-d01-backup-now')
    ?.addEventListener('click', handleExportProgressBackup);
  document
    .getElementById('btn-d01-open-diagnostics')
    ?.addEventListener('click', async () => {
      switchView('system-info');
      renderExpansionReadinessPanel();
      await handleRunStorageDiagnostics();
    });

  // Keyboard Navigation inside Active Drill View
  window.addEventListener('keydown', async (e) => {
    if (currentViewName !== 'drill-active') return;
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName || '')) {
      return;
    }

    const controller = isolatedEnv.getActiveController();
    const state = controller.getQuestionViewState();
    if (!state) return;

    const keyUpper = e.key.toUpperCase();
    const keyMap = { '1': 'A', '2': 'B', '3': 'C', '4': 'D', '5': 'E' };
    const optionKey = ['A', 'B', 'C', 'D', 'E'].includes(keyUpper)
      ? keyUpper
      : keyMap[e.key] || null;

    if (optionKey && !state.answer_state.confirmed) {
      e.preventDefault();
      controller.selectDraftOption(state.question.id, optionKey);
      await renderActiveDrillQuestion();
    } else if (e.key === 'Enter' && !state.answer_state.confirmed) {
      if (state.answer_state.draft_option_id) {
        e.preventDefault();
        await handleConfirmCurrentAnswer();
      }
    } else if (e.key === 'ArrowRight') {
      if (state.current_index < state.total_questions - 1) {
        e.preventDefault();
        controller.navigateToQuestionIndex(state.current_index + 1);
        await renderActiveDrillQuestion();
      }
    } else if (e.key === 'ArrowLeft') {
      if (state.current_index > 0) {
        e.preventDefault();
        controller.navigateToQuestionIndex(state.current_index - 1);
        await renderActiveDrillQuestion();
      }
    } else if (keyUpper === 'B') {
      e.preventDefault();
      await controller.toggleQuestionBookmark(state.question.id);
      await renderActiveDrillQuestion();
      await renderHomeAndGlobalBadges();
    }
  });
}

// ============================================================================
// INITIALIZATION ON DOM LOAD (Restores last active mode & persisted records)
// ============================================================================

async function loadStaticApprovedReleasePacks() {
  if (typeof fetch !== 'function') return null;
  try {
    const resp = await fetch(RELEASE_MANIFEST_URL, { cache: 'no-store' });
    if (!resp.ok) return null;
    const manifest = await resp.json();
    const realController = isolatedEnv.realController;
    const realBank = isolatedEnv.realBank;
    return await loadApprovedReleasePacksFromManifest(
      manifest,
      async (relativePackPath) => {
        const packUrl = new URL(relativePackPath, RELEASE_MANIFEST_URL).href;
        const packResp = await fetch(packUrl, { cache: 'no-store' });
        if (!packResp.ok) {
          throw new Error(`HTTP ${packResp.status} for ${relativePackPath}`);
        }
        return await packResp.json();
      },
      realController,
      realBank
    );
  } catch (_err) {
    return null;
  }
}

export async function initKisiLatihApp() {
  // Always bind DOM event listeners first so controls stay responsive even if storage errors occur
  bindGlobalEvents();

  try {
    const persistedMode = readPersistedActiveMode();
    let fixtureQuestions = [];
    if (persistedMode === 'technical_test') {
      try {
        fixtureQuestions = await loadTechnicalFixtureQuestions();
      } catch (_err) {
        fixtureQuestions = [];
      }
    }

    await isolatedEnv.initializeEnvironment(fixtureQuestions);
    // D-01 hardening: if Technical Test Mode was restored from IndexedDB settings fallback
    // while localStorage did not pre-indicate it, ensure fixture questions are hydrated non-destructively.
    if (isolatedEnv.isTechnicalTestModeActive() && fixtureQuestions.length === 0) {
      try {
        const hydratedFixtures = await loadTechnicalFixtureQuestions();
        if (hydratedFixtures.length > 0) {
          await isolatedEnv.enterTechnicalTestMode(hydratedFixtures);
        }
      } catch (_err) {
        // Keep existing IndexedDB test bank intact if fetch fails offline
      }
    }
    // Non-destructively auto-load any approved released packs listed in src/data/questions/release-manifest.json
    const release = await loadStaticApprovedReleasePacks();
    await refreshAllViews();
    if (!release || release.errors.length || release.packs_loaded < 2) {
      showStatusBanner('Pembaruan bank V10.1 belum lengkap. Data tersimpan tetap tersedia. Periksa koneksi dan muat ulang halaman. Jangan hapus data situs.', 'warning');
    }
  } catch (err) {
    showStatusBanner(`Gagal menginisialisasi penyimpanan lokal: ${err.message}`, 'error');
  }
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initKisiLatihApp);
  } else {
    initKisiLatihApp();
  }
}

// Other question_math fields may contain solutions. Only this test item needs it as input.
function renderQuantitativeData(q, mathEl, tableEl) {
  if (mathEl) {
    mathEl.textContent = '';
    if ((q.id || q.question_id) === 'SKD-FIXTURE-TIU-01' && q.question_math) {
      mathEl.textContent = q.question_math;
      mathEl.classList.remove('hidden');
    } else {
      mathEl.classList.add('hidden');
    }
  }

  if (tableEl) {
    tableEl.replaceChildren();
    if (q.table && Array.isArray(q.table.headers) && Array.isArray(q.table.rows)) {
      const tbl = document.createElement('table');
      tbl.className = 'w-full text-sm border-collapse border border-slate-300';
      const thead = document.createElement('thead');
      const trHead = document.createElement('tr');
      trHead.className = 'bg-slate-100';
      for (const h of q.table.headers) {
        const th = document.createElement('th');
        th.scope = 'col';
        th.className = 'border border-slate-300 px-3 py-2 text-left font-semibold text-slate-800';
        th.textContent = String(h);
        trHead.appendChild(th);
      }
      thead.appendChild(trHead);
      tbl.appendChild(thead);

      const tbody = document.createElement('tbody');
      for (const row of q.table.rows) {
        const tr = document.createElement('tr');
        for (const cell of row) {
          const td = document.createElement('td');
          td.className = 'border border-slate-300 px-3 py-2 text-slate-700';
          td.textContent = String(cell);
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
      }
      tbl.appendChild(tbody);
      tableEl.appendChild(tbl);
      tableEl.classList.remove('hidden');
    } else {
      tableEl.classList.add('hidden');
    }
  }

}

const mediaBlock = (parent, svg, alt) => {
  const box = document.createElement('div');
  box.className = 'w-full max-w-full overflow-x-auto bg-white rounded-lg p-2';
  renderSafeSvgInto(box, svg, alt);
  parent.append(box);
};
function appendReviewChoices(card, q, selected) {
  const choices = document.createElement('details');
  choices.className = 'rounded-lg bg-white p-3 border border-slate-200';
  const label = document.createElement('summary');
  label.className = 'cursor-pointer text-sm font-semibold text-indigo-700';
  const best = q.correct_option || q.key ||
    Object.keys(q.tkp_weights || {}).find(id => q.tkp_weights[id] === 5);
  label.textContent = 'Jawaban kamu: ' + (selected || '—') +
    (best ? ' · ' + (q.category === 'TKP' ? 'Optimal' : 'Kunci') + ': ' + best : '') +
    ' · Lihat pilihan';
  choices.append(label);
  for (const opt of q.options || []) {
    const id = opt.option_id;
    const row = document.createElement('div');
    row.className = 'p-2 text-sm border-b border-slate-200 break-words';
    const title = document.createElement('strong');
    title.textContent = id + (id === selected ? ' · Pilihan kamu' : '') +
      (id === best ? ' · ' + (q.category === 'TKP' ? 'Optimal' : 'Benar') : '');
    row.append(title, document.createTextNode(opt.text ? ' — ' + opt.text : ''));
    const svg = opt.media?.svg || opt.figural_svg;
    if (svg) mediaBlock(row, svg, opt.media?.alt || 'Pilihan ' + id);
    const reason = q.tkp_weight_reasons?.[id] || opt.tkp_reason;
    const weight = q.tkp_weights?.[id] ?? opt.tkp_weight;
    if (reason || weight != null) {
      const note = document.createElement('p');
      note.className = 'text-sm text-slate-600 mt-1';
      note.textContent = reason || ('Bobot ' + weight);
      row.append(note);
    }
    choices.append(row);
  }
  card.append(choices);
}

function clockText(seconds) {
  return [Math.floor(seconds/3600), Math.floor(seconds/60)%60, seconds%60].map(n=>String(n).padStart(2,'0')).join(':');
}
function previewClock(count) {
  const mode = document.getElementById('pace').value;
  const input = document.getElementById('minutes');
  input.disabled = document.getElementById('custom-box').hidden = mode !== 'custom';
  const seconds = mode === 'pace' ? Math.round(count*6000/110) : Number(input.value)*60;
  document.getElementById('pace-preview').textContent = mode === 'off' || !count || !input.validity.valid ? '' : count+' soal · '+clockText(seconds);
  document.getElementById('pace-note').textContent = mode === 'off' ? 'Pelajari pembahasan tanpa batas waktu.' :
    'Satu timer untuk seluruh soal terpilih. Waktu tetap berjalan saat membaca pembahasan atau menutup tab. Saat habis, hanya jawaban terkonfirmasi yang dihitung.';
}
const drillClocks = new WeakMap();
function armClock(controller, state) {
  clearInterval(drillClocks.get(controller));
  const strip = document.getElementById('clock-strip');
  strip.hidden = !state?.timer_enabled;
  if (strip.hidden) return;
  const deadline = state.deadline_timestamp;
  const tick = () => {
    const left = Math.max(0,Math.ceil((deadline-Date.now())/1000));
    if (controller === isolatedEnv.getActiveController() && currentViewName === 'drill-active') {
      document.getElementById('drill-clock').textContent = clockText(left);
      strip.style.background = left<=60 ? '#9f1239' : '#10233e';
      const message = left<=60 ? ' · Menit terakhir' : '';
      const alert = document.getElementById('pace-alert');
      if (alert.textContent !== message) alert.textContent = message;
    }
    if (left === 0) {
      clearInterval(drillClocks.get(controller));
      if (controller.getDrillSummaryState()?.session_id === state.session_id) void handleFinishDrillSession(controller);
    }
  };
  drillClocks.set(controller,setInterval(tick,250));
  tick();
}
