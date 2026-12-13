/**
 * Browser Persistence & Storage Diagnostics — KisiLatih (Priority D)
 *
 * Pure ES Module that verifies actual browser storage behavior:
 * - Never silently reports successful persistence when browser storage fails or falls back to memory.
 * - Verifies `localStorage` read/write round-trip and reads `ACTIVE_MODE_STORAGE_KEY`.
 * - Verifies native `window.indexedDB` availability vs. Node.js in-memory test fallback.
 * - Verifies `kisilatih_db` and `kisilatih-test` schema version, presence of all 5 required
 *   object stores (`sessions`, `attempts`, `bookmarks`, `settings`, `questions`), live transaction
 *   write-readback round-trip, and exact persisted record counts per store.
 */

import {
  openSessionDatabase,
  REQUIRED_OBJECT_STORES,
  getAllSessions,
  getAllAttempts,
  getBookmarks,
  loadPersistedQuestionsFromDb,
  getSetting,
  setSetting
} from './session-store.js';

import {
  REAL_DB_NAME,
  TECHNICAL_TEST_DB_NAME,
  ACTIVE_MODE_STORAGE_KEY
} from './learning-engine.js';

const DIAG_LOCAL_PROBE_KEY = '__kisilatih_diag_local_probe_v1';
const DIAG_IDB_PROBE_KEY = '__kisilatih_diag_idb_probe_v1';

/**
 * Inspects a single IndexedDB database (`kisilatih_db` or `kisilatih-test`) and performs
 * a live transaction write-readback probe on its `settings` object store.
 *
 * @param {string} dbName
 * @param {{ idbFactory?: object, nowMs?: number }} [options]
 */
export async function inspectSingleDatabase(dbName, options = {}) {
  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const report = {
    db_name: dbName,
    open_ok: false,
    version: null,
    stores_present: [],
    missing_stores: [],
    write_readback_ok: false,
    persisted_active_mode_setting: null,
    counts: {
      questions: 0,
      sessions: 0,
      attempts: 0,
      bookmarks: 0
    },
    error: null
  };

  let db = null;
  try {
    db = await openSessionDatabase({ dbName, idbFactory: options.idbFactory });
    report.open_ok = true;
    report.version = db.version;

    const present = [];
    const missing = [];
    for (const storeName of REQUIRED_OBJECT_STORES) {
      if (db.objectStoreNames.contains(storeName)) {
        present.push(storeName);
      } else {
        missing.push(storeName);
      }
    }
    report.stores_present = present;
    report.missing_stores = missing;
  } catch (err) {
    report.error = err ? err.message : 'Gagal membuka IndexedDB.';
    return report;
  } finally {
    if (db) {
      try {
        db.close();
      } catch (_e) {
        // Ignore close error
      }
    }
  }

  try {
    const probeVal = `probe_${nowMs}`;
    await setSetting(DIAG_IDB_PROBE_KEY, probeVal, { dbName, nowMs });
    const readback = await getSetting(DIAG_IDB_PROBE_KEY, { dbName });
    report.write_readback_ok = readback === probeVal;
    report.persisted_active_mode_setting = await getSetting(ACTIVE_MODE_STORAGE_KEY, { dbName });

    const [questions, sessions, attempts, bookmarks] = await Promise.all([
      loadPersistedQuestionsFromDb({ dbName }),
      getAllSessions({ dbName }),
      getAllAttempts({ dbName }),
      getBookmarks({ dbName })
    ]);

    report.counts = {
      questions: Array.isArray(questions) ? questions.length : 0,
      sessions: Array.isArray(sessions) ? sessions.length : 0,
      attempts: Array.isArray(attempts) ? attempts.length : 0,
      bookmarks: Array.isArray(bookmarks) ? bookmarks.length : 0
    };
  } catch (err) {
    report.error = err ? err.message : 'Gagal membaca/menulis transaksi IndexedDB.';
  }

  return report;
}

/**
 * Executes a full browser persistence diagnostic check across `localStorage` and IndexedDB
 * (`kisilatih_db` and `kisilatih-test`).
 *
 * @param {{
 *   storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null,
 *   idbFactory?: object,
 *   realDbName?: string,
 *   testDbName?: string,
 *   nowMs?: number
 * }} [options]
 */
export async function runBrowserPersistenceDiagnostics(options = {}) {
  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const realDbName = options.realDbName || REAL_DB_NAME;
  const testDbName = options.testDbName || TECHNICAL_TEST_DB_NAME;

  const targetStorage =
    options.storage !== undefined
      ? options.storage
      : typeof globalThis !== 'undefined' && globalThis.localStorage
        ? globalThis.localStorage
        : null;

  const hasNativeIDB =
    typeof globalThis !== 'undefined' &&
    Boolean(globalThis.indexedDB) &&
    !options.idbFactory;

  const warnings = [];
  const errors = [];

  // 1. Check localStorage write/readback
  const localStorageReport = {
    available: Boolean(targetStorage),
    write_readback_ok: false,
    persisted_active_mode: null,
    error: null
  };

  if (!targetStorage) {
    warnings.push(
      'localStorage tidak tersedia di lingkungan ini; pemulihan mode menggunakan cadangan tabel settings di IndexedDB.'
    );
  } else {
    try {
      const probeToken = `ls_ok_${nowMs}`;
      targetStorage.setItem(DIAG_LOCAL_PROBE_KEY, probeToken);
      const readback = targetStorage.getItem(DIAG_LOCAL_PROBE_KEY);
      localStorageReport.write_readback_ok = readback === probeToken;
      if (typeof targetStorage.removeItem === 'function') {
        targetStorage.removeItem(DIAG_LOCAL_PROBE_KEY);
      }
      localStorageReport.persisted_active_mode = targetStorage.getItem(ACTIVE_MODE_STORAGE_KEY);
      if (!localStorageReport.write_readback_ok) {
        errors.push('Uji baca-tulis localStorage gagal memverifikasi nilai probe.');
      }
    } catch (err) {
      localStorageReport.error = err ? err.message : 'Akses localStorage ditolak oleh peramban.';
      errors.push(`localStorage gagal: ${localStorageReport.error}`);
    }
  }

  // 2. Check IndexedDB native availability
  if (!hasNativeIDB) {
    warnings.push(
      'Peramban/lingkungan saat ini tidak menggunakan window.indexedDB bawaan (menggunakan adaptor memori uji).'
    );
  }

  // 3. Inspect both databases
  const [realDbReport, testDbReport] = await Promise.all([
    inspectSingleDatabase(realDbName, { idbFactory: options.idbFactory, nowMs }),
    inspectSingleDatabase(testDbName, { idbFactory: options.idbFactory, nowMs })
  ]);

  for (const dbRep of [realDbReport, testDbReport]) {
    if (!dbRep.open_ok) {
      errors.push(`Basis data "${dbRep.db_name}" gagal dibuka: ${dbRep.error || 'Unknown error'}`);
    } else if (dbRep.missing_stores.length > 0) {
      errors.push(
        `Basis data "${dbRep.db_name}" kehilangan object store: ${dbRep.missing_stores.join(', ')}`
      );
    } else if (!dbRep.write_readback_ok) {
      errors.push(`Uji transaksi baca-tulis pada basis data "${dbRep.db_name}" gagal.`);
    }
  }

  const durablePersistenceOk =
    realDbReport.open_ok &&
    realDbReport.write_readback_ok &&
    realDbReport.missing_stores.length === 0 &&
    testDbReport.open_ok &&
    testDbReport.write_readback_ok &&
    testDbReport.missing_stores.length === 0;

  return {
    checked_at: new Date(nowMs).toISOString(),
    overall_ok: durablePersistenceOk && errors.length === 0,
    is_native_browser_idb: hasNativeIDB,
    origin:
      typeof globalThis !== 'undefined' && globalThis.location
        ? globalThis.location.origin
        : 'node-test-runtime',
    local_storage: localStorageReport,
    databases: {
      [realDbName]: realDbReport,
      [testDbName]: testDbReport
    },
    warnings,
    errors
  };
}
