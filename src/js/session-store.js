/**
 * Session Store (IndexedDB) — KisiLatih (M1)
 *
 * Implements IndexedDB persistence for `sessions`, `attempts`, `bookmarks`, and `settings`
 * as specified in GATE3_ADDENDUM.md §A and §C, plus M1 audit remediations
 * (FIX-04, FIX-05, FIX-06, FIX-R02, FIX-R03).
 *
 * Key guarantees:
 * - Stores `pack_version`, `config_snapshot`, and `question_snapshot` (plus order/seed) inside
 *   the session record so historical exams are 100% reproducible without reading the live bank.
 * - Uses `store.add(sessionRecord)` in `createSession()` so duplicate session IDs (whether
 *   active or completed) are atomically rejected with `ConstraintError`, never overwriting
 *   existing session data (FIX-R02).
 * - Enforces the one-active-exam-session rule (`mode: 'exam'` and `status: 'in_progress'`)
 *   and serializes concurrent `readwrite` transactions in the Node.js test adapter just like
 *   browser-native IndexedDB so concurrent `createSession()` calls cannot create two active
 *   exam sessions (FIX-06, FIX-R02).
 * - Provides `recoverActiveExamSession({ nowMs }, options)` to recover an in-progress exam
 *   session on reload/reopen: returns the active session if not expired (`nowMs < deadline`),
 *   or atomically finalizes an expired session (`nowMs >= deadline`) using stored answers
 *   and snapshots, marking `reopened_after_deadline: true` and `finalized_during_recovery: true`
 *   without creating duplicate results or duplicate attempts (FIX-R03).
 * - Uses a W3C IndexedDB-compliant index key for `is_first_attempt` (`is_first_attempt_key`:
 *   integer `1` for first attempt, `0` for retry) because native browser IndexedDB does not
 *   permit raw Boolean values as index keys (FIX-06).
 * - `saveAnswer` is immediate write-through (no debounce), deduplicates by `(session_id, question_id)`
 *   for exam sessions, validates `question_id` and `option_id` before persisting, and refuses
 *   answer changes when `isExpired(session.deadline_timestamp, nowMs)` is true
 *   (`nowMs >= session.deadline_timestamp`, matching Timer Engine semantics — FIX-04 & FIX-05).
 * - `finalizeSession` executes inside a single atomic readwrite transaction over `sessions` and
 *   `attempts`: checks status and `submit_token`, computes scores from the session's stored
 *   `question_snapshot` and `config_snapshot`, and updates status + scores atomically.
 */

import { scoreExam } from './scoring-engine.js';
import { isExpired, getRemainingMs } from './timer-engine.js';

export const DB_NAME = 'kisilatih_db';
export const DB_SCHEMA_VERSION = 2;

/**
 * Validates whether a key value is a valid W3C IndexedDB key (number, string, Date, or array of valid keys).
 * Explicitly rejects booleans (`true`/`false`), `null`, `undefined`, and `NaN`.
 *
 * @param {any} key
 * @returns {boolean}
 */
function isValidIDBKey(key) {
  if (typeof key === 'number') return Number.isFinite(key);
  if (typeof key === 'string') return true;
  if (key instanceof Date) return Number.isFinite(key.getTime());
  if (Array.isArray(key)) return key.every(isValidIDBKey);
  return false;
}

/**
 * Minimal specification-compliant IndexedDB fallback for Node.js native test environment
 * where `window.indexedDB` is not natively present.
 * - Supports atomic transaction rollback on `abort()`.
 * - Enforces W3C IDB key validity (rejecting Boolean index queries).
 * - Enforces W3C `readwrite` transaction serialization per database backing so concurrent
 *   readwrite transactions execute sequentially rather than interleaving mid-transaction
 *   (matching browser-native IndexedDB locking semantics — FIX-R02).
 */
const nodeMemoryDatabases = new Map();

function createNodeIndexedDBAdapter() {
  return {
    open(dbName, version = 1) {
      const request = {
        result: null,
        error: null,
        onsuccess: null,
        onerror: null,
        onupgradeneeded: null
      };

      queueMicrotask(() => {
        try {
          let backing = nodeMemoryDatabases.get(dbName);
          const oldVersion = backing ? backing.version : 0;
          const isUpgrade = !backing || backing.version < version;

          if (!backing) {
            backing = {
              name: dbName,
              version,
              stores: new Map(),
              txQueue: [],
              activeTx: null
            };
            nodeMemoryDatabases.set(dbName, backing);
          } else if (isUpgrade) {
            backing.version = version;
          }

          const db = createNodeIDBDatabase(backing);
          request.result = db;

          if (isUpgrade && typeof request.onupgradeneeded === 'function') {
            request.onupgradeneeded({
              target: request,
              oldVersion,
              newVersion: version
            });
          }
          if (typeof request.onsuccess === 'function') {
            request.onsuccess({ target: request });
          }
        } catch (err) {
          request.error = err;
          if (typeof request.onerror === 'function') {
            request.onerror({ target: request });
          }
        }
      });

      return request;
    },
    _resetForTests(dbName) {
      if (dbName) {
        nodeMemoryDatabases.delete(dbName);
      } else {
        nodeMemoryDatabases.clear();
      }
    }
  };
}

function pumpTransactionQueue(backing) {
  if (backing.activeTx || backing.txQueue.length === 0) {
    return;
  }
  const nextTx = backing.txQueue.shift();
  backing.activeTx = nextTx;
  nextTx._beginExecution();
}

function createNodeIDBDatabase(backing) {
  const objectStoreNames = {
    contains(name) {
      return backing.stores.has(name);
    }
  };

  return {
    name: backing.name,
    version: backing.version,
    objectStoreNames,
    createObjectStore(name, options = { keyPath: 'id' }) {
      const storeMeta = {
        name,
        keyPath: options.keyPath,
        indexes: new Map(),
        records: new Map()
      };
      backing.stores.set(name, storeMeta);
      return {
        indexNames: {
          contains(idxName) {
            return storeMeta.indexes.has(idxName);
          }
        },
        createIndex(indexName, keyPath, indexOptions = {}) {
          storeMeta.indexes.set(indexName, {
            name: indexName,
            keyPath,
            unique: Boolean(indexOptions.unique)
          });
        }
      };
    },
    transaction(storeNames, mode = 'readonly') {
      const names = Array.isArray(storeNames) ? storeNames : [storeNames];
      const rollbackSnapshots = new Map();

      const tx = {
        mode,
        error: null,
        oncomplete: null,
        onerror: null,
        onabort: null,
        _aborted: false,
        _pendingCount: 0,
        _completed: false,
        _started: false,
        _queuedOps: [],
        _beginExecution() {
          tx._started = true;
          if (mode === 'readwrite') {
            for (const sName of names) {
              const storeMeta = backing.stores.get(sName);
              if (storeMeta) {
                const clonedMap = new Map();
                for (const [k, v] of storeMeta.records.entries()) {
                  clonedMap.set(k, structuredClone(v));
                }
                rollbackSnapshots.set(sName, clonedMap);
              }
            }
          }
          while (tx._queuedOps.length > 0) {
            const op = tx._queuedOps.shift();
            op();
          }
          tx._scheduleCheck();
        },
        _finishTx() {
          if (backing.activeTx === tx) {
            backing.activeTx = null;
            pumpTransactionQueue(backing);
          }
        },
        abort() {
          if (tx._aborted || tx._completed) return;
          tx._aborted = true;
          if (mode === 'readwrite' && tx._started) {
            for (const [sName, snapMap] of rollbackSnapshots.entries()) {
              const storeMeta = backing.stores.get(sName);
              if (storeMeta) {
                storeMeta.records = snapMap;
              }
            }
          }
          tx._finishTx();
          if (typeof tx.onabort === 'function') {
            tx.onabort({ target: tx });
          }
        },
        objectStore(name) {
          if (!names.includes(name)) {
            throw new Error(`Object store "${name}" is not in this transaction's scope.`);
          }
          const storeMeta = backing.stores.get(name);
          if (!storeMeta) {
            throw new Error(`Object store "${name}" not found.`);
          }
          return createNodeObjectStoreHandle(storeMeta, tx);
        }
      };

      const checkComplete = () => {
        queueMicrotask(() => {
          if (!tx._started) return;
          if (!tx._aborted && !tx._completed && tx._pendingCount === 0 && tx._queuedOps.length === 0) {
            tx._completed = true;
            tx._finishTx();
            if (typeof tx.oncomplete === 'function') {
              tx.oncomplete({ target: tx });
            }
          }
        });
      };

      tx._scheduleCheck = checkComplete;
      backing.txQueue.push(tx);
      pumpTransactionQueue(backing);
      return tx;
    },
    close() {
      // No-op for memory backing; backing state remains in nodeMemoryDatabases
    }
  };
}

function createNodeObjectStoreHandle(storeMeta, tx) {
  function runAsyncOp(fn) {
    tx._pendingCount += 1;
    const req = { result: undefined, error: null, onsuccess: null, onerror: null };

    const execute = () => {
      queueMicrotask(() => {
        if (tx._aborted) {
          tx._pendingCount -= 1;
          return;
        }
        try {
          req.result = fn();
          tx._pendingCount -= 1;
          if (typeof req.onsuccess === 'function') {
            req.onsuccess({ target: req });
          }
          tx._scheduleCheck();
        } catch (err) {
          req.error = err;
          tx.error = err;
          tx._pendingCount -= 1;
          if (typeof req.onerror === 'function') {
            req.onerror({ target: req });
          }
          tx.abort();
        }
      });
    };

    if (tx._started) {
      execute();
    } else {
      tx._queuedOps.push(execute);
    }

    return req;
  }

  return {
    indexNames: {
      contains(idxName) {
        return storeMeta.indexes.has(idxName);
      }
    },
    get(key) {
      if (!isValidIDBKey(key)) {
        throw new Error(`DataError: The parameter "${String(key)}" is not a valid IndexedDB key.`);
      }
      return runAsyncOp(() => {
        const val = storeMeta.records.get(key);
        return val !== undefined ? structuredClone(val) : undefined;
      });
    },
    getAll() {
      return runAsyncOp(() => {
        return Array.from(storeMeta.records.values()).map((v) => structuredClone(v));
      });
    },
    put(value) {
      return runAsyncOp(() => {
        const cloned = structuredClone(value);
        const key = cloned[storeMeta.keyPath];
        if (!isValidIDBKey(key)) {
          throw new Error(`DataError: Primary key "${storeMeta.keyPath}" on "${storeMeta.name}" is not a valid IDB key.`);
        }
        storeMeta.records.set(key, cloned);
        return key;
      });
    },
    add(value) {
      return runAsyncOp(() => {
        const cloned = structuredClone(value);
        const key = cloned[storeMeta.keyPath];
        if (!isValidIDBKey(key)) {
          throw new Error(`DataError: Primary key "${storeMeta.keyPath}" on "${storeMeta.name}" is not a valid IDB key.`);
        }
        if (storeMeta.records.has(key)) {
          const err = new Error(
            `ConstraintError: Key "${key}" already exists in object store "${storeMeta.name}".`
          );
          err.name = 'ConstraintError';
          throw err;
        }
        storeMeta.records.set(key, cloned);
        return key;
      });
    },
    delete(key) {
      if (!isValidIDBKey(key)) {
        throw new Error(`DataError: The parameter "${String(key)}" is not a valid IndexedDB key.`);
      }
      return runAsyncOp(() => {
        storeMeta.records.delete(key);
        return undefined;
      });
    },
    clear() {
      return runAsyncOp(() => {
        storeMeta.records.clear();
        return undefined;
      });
    },
    index(indexName) {
      const idxMeta = storeMeta.indexes.get(indexName);
      if (!idxMeta) {
        throw new Error(`NotFoundError: Index "${indexName}" does not exist on store "${storeMeta.name}".`);
      }
      return {
        name: idxMeta.name,
        keyPath: idxMeta.keyPath,
        unique: idxMeta.unique,
        getAll(queryVal) {
          if (queryVal !== undefined && !isValidIDBKey(queryVal)) {
            throw new Error(
              `DataError: Failed to execute 'getAll' on 'IDBIndex': The parameter (${String(queryVal)}) is not a valid key (Booleans are not valid IndexedDB keys).`
            );
          }
          return runAsyncOp(() => {
            const results = [];
            for (const record of storeMeta.records.values()) {
              const recKey = record[idxMeta.keyPath];
              if (!isValidIDBKey(recKey)) {
                continue;
              }
              if (queryVal === undefined || recKey === queryVal) {
                results.push(structuredClone(record));
              }
            }
            return results;
          });
        }
      };
    }
  };
}

const fallbackIDB = createNodeIndexedDBAdapter();

function getIDBFactory(customIDB) {
  if (customIDB) return customIDB;
  if (typeof globalThis !== 'undefined' && globalThis.indexedDB) {
    return globalThis.indexedDB;
  }
  return fallbackIDB;
}

/**
 * Generates a unique identifier with a given prefix.
 *
 * @param {string} prefix
 * @returns {string}
 */
function generateId(prefix) {
  const randomPart =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${randomPart}`;
}

/**
 * Wraps an IDBRequest in a Promise.
 *
 * @param {IDBRequest} request
 * @returns {Promise<any>}
 */
function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('IndexedDB request failed.'));
  });
}

/**
 * Extracts the valid option IDs for a snapshot question.
 *
 * @param {object} snapshotQuestion
 * @returns {Set<string>}
 */
function getValidOptionIdsForSnapshotQuestion(snapshotQuestion) {
  if (Array.isArray(snapshotQuestion.options) && snapshotQuestion.options.length > 0) {
    return new Set(
      snapshotQuestion.options
        .map((o) => (typeof o === 'string' ? o : o && o.option_id))
        .filter((id) => typeof id === 'string' && id.length > 0)
    );
  }
  if (
    snapshotQuestion.category === 'TKP' &&
    snapshotQuestion.tkp_weights &&
    typeof snapshotQuestion.tkp_weights === 'object'
  ) {
    return new Set(Object.keys(snapshotQuestion.tkp_weights));
  }
  return new Set(['A', 'B', 'C', 'D', 'E']);
}

/**
 * Opens and initializes the KisiLatih IndexedDB database (`DB_SCHEMA_VERSION = 2`).
 *
 * Versioned migration details:
 * - v1: `sessions`, `attempts`, `bookmarks`, `settings`
 * - v2 (M3): Non-destructively adds `questions` (`keyPath: 'id'`, indexes: `category`, `subcategory`, `status`)
 *   to persist imported question banks across browser reload/restart while keeping all v1 stores intact.
 *
 * @param {{ dbName?: string, idbFactory?: object }} [options]
 * @returns {Promise<IDBDatabase>}
 */
export const REQUIRED_OBJECT_STORES = Object.freeze([
  'sessions',
  'attempts',
  'bookmarks',
  'settings',
  'questions'
]);

function ensureRequiredObjectStores(db) {
  if (!db.objectStoreNames.contains('sessions')) {
    const sessionStore = db.createObjectStore('sessions', { keyPath: 'session_id' });
    sessionStore.createIndex('mode', 'mode', { unique: false });
    sessionStore.createIndex('status', 'status', { unique: false });
    sessionStore.createIndex('started_at', 'started_at', { unique: false });
  }

  if (!db.objectStoreNames.contains('attempts')) {
    const attemptStore = db.createObjectStore('attempts', { keyPath: 'attempt_id' });
    attemptStore.createIndex('session_id', 'session_id', { unique: false });
    attemptStore.createIndex('question_id', 'question_id', { unique: false });
    attemptStore.createIndex('is_first_attempt', 'is_first_attempt_key', { unique: false });
    attemptStore.createIndex('answered_at', 'answered_at', { unique: false });
  }

  if (!db.objectStoreNames.contains('bookmarks')) {
    db.createObjectStore('bookmarks', { keyPath: 'question_id' });
  }

  if (!db.objectStoreNames.contains('settings')) {
    db.createObjectStore('settings', { keyPath: 'key' });
  }

  // v2 migration (M3): persistent imported question bank store
  if (!db.objectStoreNames.contains('questions')) {
    const questionStore = db.createObjectStore('questions', { keyPath: 'id' });
    questionStore.createIndex('category', 'category', { unique: false });
    questionStore.createIndex('subcategory', 'subcategory', { unique: false });
    questionStore.createIndex('status', 'status', { unique: false });
  }
}

export function openSessionDatabase(options = {}) {
  const dbName = options.dbName || DB_NAME;
  const idb = getIDBFactory(options.idbFactory);
  const requestedVersion = options.version || DB_SCHEMA_VERSION;

  return new Promise((resolve, reject) => {
    const request = idb.open(dbName, requestedVersion);

    request.onupgradeneeded = (event) => {
      ensureRequiredObjectStores(event.target.result);
    };

    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        try {
          db.close();
        } catch (_err) {
          // Ignore close errors
        }
      };

      const missingStore = REQUIRED_OBJECT_STORES.some(
        (storeName) => !db.objectStoreNames.contains(storeName)
      );

      if (missingStore) {
        const nextVersion = (typeof db.version === 'number' ? db.version : requestedVersion) + 1;
        try {
          db.close();
        } catch (_err) {
          // Ignore
        }
        const upgradeReq = idb.open(dbName, nextVersion);
        upgradeReq.onupgradeneeded = (ev) => {
          ensureRequiredObjectStores(ev.target.result);
        };
        upgradeReq.onsuccess = () => {
          const upgradedDb = upgradeReq.result;
          upgradedDb.onversionchange = () => {
            try {
              upgradedDb.close();
            } catch (_err) {
              // Ignore
            }
          };
          resolve(upgradedDb);
        };
        upgradeReq.onerror = () =>
          reject(upgradeReq.error || new Error('Failed to self-heal missing IndexedDB object stores.'));
        return;
      }

      resolve(db);
    };

    request.onerror = () => {
      if (request.error && request.error.name === 'VersionError' && !options.version) {
        // Browser already has a higher DB version; open without explicit version number
        const fallbackReq = idb.open(dbName);
        fallbackReq.onsuccess = () => {
          const db = fallbackReq.result;
          db.onversionchange = () => {
            try {
              db.close();
            } catch (_err) {
              // Ignore
            }
          };
          resolve(db);
        };
        fallbackReq.onerror = () =>
          reject(fallbackReq.error || new Error('Failed to open IndexedDB after VersionError.'));
        return;
      }
      reject(request.error || new Error('Failed to open IndexedDB.'));
    };
  });
}

/**
 * Reads a persisted key-value setting from the IndexedDB `settings` object store.
 *
 * @param {string} key
 * @param {{ db?: IDBDatabase, dbName?: string }} [options]
 * @returns {Promise<any>}
 */
export async function getSetting(key, options = {}) {
  if (typeof key !== 'string' || !key.trim()) return null;
  const db = options.db || (await openSessionDatabase({ dbName: options.dbName }));
  const shouldClose = !options.db;
  try {
    const tx = db.transaction(['settings'], 'readonly');
    const store = tx.objectStore('settings');
    const record = await requestToPromise(store.get(key));
    return record ? record.value : null;
  } finally {
    if (shouldClose) db.close();
  }
}

/**
 * Persists a key-value setting into the IndexedDB `settings` object store.
 *
 * @param {string} key
 * @param {any} value
 * @param {{ db?: IDBDatabase, dbName?: string, nowMs?: number }} [options]
 * @returns {Promise<{ key: string, value: any, updated_at: number }>}
 */
export async function setSetting(key, value, options = {}) {
  if (typeof key !== 'string' || !key.trim()) {
    throw new Error('setSetting error: non-empty string key is required.');
  }
  const nowMs = typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const db = options.db || (await openSessionDatabase({ dbName: options.dbName }));
  const shouldClose = !options.db;
  try {
    const record = {
      key,
      value: structuredClone(value),
      updated_at: nowMs
    };
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['settings'], 'readwrite');
      const store = tx.objectStore('settings');
      store.put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Failed to write setting to IndexedDB.'));
      tx.onabort = () => reject(tx.error || new Error('Setting transaction aborted.'));
    });
    return record;
  } finally {
    if (shouldClose) db.close();
  }
}

/**
 * Resets the in-memory Node.js test database (used in unit/integration tests).
 *
 * @param {string} [dbName]
 */
export function resetTestDatabase(dbName) {
  fallbackIDB._resetForTests(dbName);
}

/**
 * Creates and persists a new session in the `sessions` object store with full snapshots.
 *
 * Remediations enforced (FIX-06, FIX-R02):
 * - Checks if `session_id` already exists (whether active or completed) and uses `store.add(sessionRecord)`
 *   inside a single atomic `readwrite` transaction so an existing session with the same primary key
 *   can NEVER be overwritten.
 * - Enforces the One-Active-Exam-Session Rule: if `mode === 'exam'` and any exam session has
 *   `status === 'in_progress'`, aborts and rejects.
 *
 * @param {object} params
 * @param {{ db?: IDBDatabase, dbName?: string }} [options]
 * @returns {Promise<object>} The created session record
 */
export async function createSession(params, options = {}) {
  if (!params || typeof params !== 'object') {
    throw new Error('createSession error: params object is required.');
  }
  if (!params.config_snapshot || typeof params.config_snapshot !== 'object') {
    throw new Error('createSession error: config_snapshot is required.');
  }
  if (!Array.isArray(params.question_snapshot) || params.question_snapshot.length === 0) {
    throw new Error('createSession error: question_snapshot must be a non-empty array of questions.');
  }
  if (params.pack_version === undefined || params.pack_version === null) {
    throw new Error('createSession error: pack_version is required.');
  }
  if (typeof params.started_at !== 'number' || !Number.isFinite(params.started_at)) {
    throw new Error('createSession error: started_at (epoch ms) is required.');
  }

  const mode = params.mode || 'exam';
  if (mode !== 'exam' && mode !== 'learning') {
    throw new Error(`createSession error: invalid mode "${mode}" (must be "exam" or "learning").`);
  }

  // FIX-M3-04: Support genuinely untimed learning sessions (deadline_timestamp: null, duration_ms: null)
  // while keeping deadline_timestamp strictly required for Exam Mode (100 minutes default).
  const isUntimedLearning =
    mode === 'learning' &&
    (params.timer_enabled === false ||
      params.deadline_timestamp === null ||
      params.duration_ms === null);

  let durationMs = null;
  let deadlineTimestamp = null;

  if (!isUntimedLearning) {
    durationMs =
      typeof params.duration_ms === 'number'
        ? params.duration_ms
        : (params.config_snapshot.exam?.duration_minutes ?? 100) * 60 * 1000;

    if (!Number.isFinite(durationMs) || durationMs <= 0) {
      throw new Error('createSession error: duration_ms must be a finite positive number.');
    }

    deadlineTimestamp =
      typeof params.deadline_timestamp === 'number'
        ? params.deadline_timestamp
        : params.started_at + durationMs;

    if (!Number.isFinite(deadlineTimestamp)) {
      throw new Error('createSession error: deadline_timestamp must be a finite number.');
    }
  }

  const questionOrder = Array.isArray(params.question_order)
    ? [...params.question_order]
    : params.question_snapshot.map((q) => q.id);

  const optionOrder =
    params.option_order && typeof params.option_order === 'object'
      ? structuredClone(params.option_order)
      : Object.fromEntries(
          params.question_snapshot.map((q) => [
            q.id,
            Array.isArray(q.options) ? q.options.map((o) => o.option_id) : ['A', 'B', 'C', 'D', 'E']
          ])
        );

  const sessionRecord = {
    schema_version: DB_SCHEMA_VERSION,
    session_id: params.session_id || generateId('sess'),
    mode,
    pack_id: params.pack_id || 'pack-default',
    pack_version: params.pack_version,
    config_version: params.config_version || params.config_snapshot.config_version,
    config_snapshot: structuredClone(params.config_snapshot),
    question_snapshot: structuredClone(params.question_snapshot),
    question_order: questionOrder,
    option_order: optionOrder,
    seed: params.seed ?? null,
    selection_strategy: params.selection_strategy || null,
    timer_enabled: !isUntimedLearning,
    duration_ms: durationMs,
    started_at: params.started_at,
    deadline_timestamp: deadlineTimestamp,
    submitted_at: null,
    status: 'in_progress',
    score_total: null,
    score_twk: null,
    score_tiu: null,
    score_tkp: null,
    passed_twk: null,
    passed_tiu: null,
    passed_tkp: null,
    contains_known_questions: Boolean(params.contains_known_questions),
    known_question_ids: Array.isArray(params.known_question_ids) ? [...params.known_question_ids] : [],
    submit_token: params.submit_token || generateId('subtok')
  };

  const db = options.db || (await openSessionDatabase({ dbName: options.dbName }));
  const shouldClose = !options.db;

  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['sessions'], 'readwrite');
      const store = tx.objectStore('sessions');

      // 1. Check if a session with this primary key already exists (FIX-R02)
      const existingReq = store.get(sessionRecord.session_id);
      existingReq.onerror = () => reject(existingReq.error);
      existingReq.onsuccess = () => {
        if (existingReq.result !== undefined) {
          tx.abort();
          reject(
            new Error(
              `createSession refused: duplicate session_id "${sessionRecord.session_id}" already exists with status "${existingReq.result.status}". Overwriting existing sessions is forbidden.`
            )
          );
          return;
        }

        // 2. Enforce one-active-exam-session rule inside the same readwrite transaction (FIX-06)
        const statusIndex = store.index('status');
        const activeReq = statusIndex.getAll('in_progress');
        activeReq.onerror = () => reject(activeReq.error);
        activeReq.onsuccess = () => {
          const activeSessions = activeReq.result || [];
          if (mode === 'exam') {
            const existingActiveExam = activeSessions.find((s) => s.mode === 'exam');
            if (existingActiveExam) {
              tx.abort();
              reject(
                new Error(
                  `createSession refused: an exam session ("${existingActiveExam.session_id}") is already in_progress. Only one active exam session is allowed at a time.`
                )
              );
              return;
            }
          }

          // 3. Use store.add() (never store.put()) so duplicate primary keys are rejected atomically by IndexedDB (FIX-R02)
          const addReq = store.add(sessionRecord);
          addReq.onerror = () => reject(addReq.error);
        };
      };

      tx.oncomplete = () => resolve();
      tx.onerror = () => {
        if (tx.error) reject(tx.error);
      };
      tx.onabort = () => {
        if (tx.error) reject(tx.error);
      };
    });
    return sessionRecord;
  } finally {
    if (shouldClose) db.close();
  }
}

/**
 * Immediate write-through answer persistence (`saveAnswer`).
 *
 * @param {{
 *   session_id: string,
 *   question_id: string,
 *   option_id: string | null,
 *   nowMs: number,
 *   time_spent_seconds?: number
 * }} params
 * @param {{ db?: IDBDatabase, dbName?: string }} [options]
 * @returns {Promise<object>} The stored attempt record
 */
export async function saveAnswer(params, options = {}) {
  if (!params || typeof params.session_id !== 'string' || typeof params.question_id !== 'string') {
    throw new Error('saveAnswer error: session_id and question_id are required.');
  }
  if (typeof params.nowMs !== 'number' || !Number.isFinite(params.nowMs)) {
    throw new Error('saveAnswer error: nowMs (epoch ms) is required.');
  }
  if (params.option_id === undefined) {
    throw new Error(
      'saveAnswer error: option_id must be a valid option ID string or explicit null (for unanswered).'
    );
  }
  if (params.option_id !== null && typeof params.option_id !== 'string') {
    throw new Error(
      `saveAnswer error: invalid option_id type (${typeof params.option_id}); must be a string or null.`
    );
  }

  const db = options.db || (await openSessionDatabase({ dbName: options.dbName }));
  const shouldClose = !options.db;

  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(['sessions', 'attempts'], 'readwrite');
      const sessionStore = tx.objectStore('sessions');
      const attemptStore = tx.objectStore('attempts');

      let savedRecord = null;

      const sessionReq = sessionStore.get(params.session_id);
      sessionReq.onerror = () => reject(sessionReq.error);
      sessionReq.onsuccess = () => {
        const session = sessionReq.result;
        if (!session) {
          tx.abort();
          reject(new Error(`saveAnswer error: session "${params.session_id}" not found.`));
          return;
        }

        if (session.status !== 'in_progress') {
          tx.abort();
          reject(
            new Error(
              `saveAnswer error: session "${params.session_id}" is already "${session.status}" and cannot accept answers.`
            )
          );
          return;
        }

        // FIX-M3-04: Untimed learning sessions have deadline_timestamp === null and never expire
        if (
          session.deadline_timestamp !== null &&
          session.deadline_timestamp !== undefined &&
          isExpired(session.deadline_timestamp, params.nowMs)
        ) {
          tx.abort();
          reject(
            new Error(
              `saveAnswer refused: deadline (${session.deadline_timestamp}) reached or passed at nowMs (${params.nowMs}).`
            )
          );
          return;
        }

        const snapshotQuestion = session.question_snapshot.find((q) => q.id === params.question_id);
        if (!snapshotQuestion) {
          tx.abort();
          reject(
            new Error(
              `saveAnswer error: unknown question_id "${params.question_id}" does not belong to session "${params.session_id}".`
            )
          );
          return;
        }

        const validOptionIds = getValidOptionIdsForSnapshotQuestion(snapshotQuestion);
        if (params.option_id !== null) {
          if (!validOptionIds.has(params.option_id)) {
            tx.abort();
            reject(
              new Error(
                `saveAnswer error: invalid option_id "${params.option_id}" for question "${params.question_id}" (${snapshotQuestion.category}). Allowed: ${Array.from(validOptionIds).join(', ')}.`
              )
            );
            return;
          }
          if (
            snapshotQuestion.category === 'TKP' &&
            (!snapshotQuestion.tkp_weights ||
              typeof snapshotQuestion.tkp_weights[params.option_id] !== 'number')
          ) {
            tx.abort();
            reject(
              new Error(
                `saveAnswer error: TKP question "${params.question_id}" has no valid weight defined for option_id "${params.option_id}".`
              )
            );
            return;
          }
        }

        const questionVersion = snapshotQuestion.version ?? 1;

        let isCorrect = null;
        let tkpWeightEarned = null;
        if (snapshotQuestion.category === 'TWK' || snapshotQuestion.category === 'TIU') {
          isCorrect = params.option_id !== null && params.option_id === snapshotQuestion.key;
        } else if (snapshotQuestion.category === 'TKP') {
          tkpWeightEarned =
            params.option_id !== null ? snapshotQuestion.tkp_weights[params.option_id] : 0;
          isCorrect = tkpWeightEarned === 5;
        }

        const questionAttemptsReq = attemptStore.index('question_id').getAll(params.question_id);
        questionAttemptsReq.onerror = () => reject(questionAttemptsReq.error);
        questionAttemptsReq.onsuccess = () => {
          const allForQuestion = questionAttemptsReq.result || [];
          const existingInSession = allForQuestion.find(
            (a) => a.session_id === params.session_id && a.question_id === params.question_id
          );

          if (existingInSession) {
            const isFirst = Boolean(existingInSession.is_first_attempt);
            savedRecord = {
              ...existingInSession,
              question_version: questionVersion,
              option_id: params.option_id,
              tkp_weight_earned: tkpWeightEarned,
              is_correct: isCorrect,
              is_first_attempt: isFirst,
              is_first_attempt_key: isFirst ? 1 : 0,
              time_spent_seconds:
                typeof params.time_spent_seconds === 'number'
                  ? params.time_spent_seconds
                  : existingInSession.time_spent_seconds,
              answered_at: params.nowMs
            };
          } else {
            const priorAttemptsCount = allForQuestion.length;
            const attemptNo = priorAttemptsCount + 1;
            const isFirst = attemptNo === 1;
            savedRecord = {
              attempt_id: generateId('att'),
              session_id: params.session_id,
              question_id: params.question_id,
              question_version: questionVersion,
              option_id: params.option_id,
              tkp_weight_earned: tkpWeightEarned,
              is_correct: isCorrect,
              time_spent_seconds:
                typeof params.time_spent_seconds === 'number' ? params.time_spent_seconds : 0,
              attempt_no: attemptNo,
              is_first_attempt: isFirst,
              is_first_attempt_key: isFirst ? 1 : 0,
              answered_at: params.nowMs
            };
          }

          attemptStore.put(savedRecord);
        };
      };

      tx.oncomplete = () => resolve(savedRecord);
      tx.onerror = () => {
        if (tx.error) reject(tx.error);
      };
    });
  } finally {
    if (shouldClose) db.close();
  }
}

/**
 * Retrieves a session record along with its stored attempts/answers.
 *
 * @param {string} sessionId
 * @param {{ db?: IDBDatabase, dbName?: string }} [options]
 * @returns {Promise<{ session: object, attempts: Array<object> } | null>}
 */
export async function getSession(sessionId, options = {}) {
  if (typeof sessionId !== 'string' || !sessionId) {
    throw new Error('getSession error: sessionId is required.');
  }

  const db = options.db || (await openSessionDatabase({ dbName: options.dbName }));
  const shouldClose = !options.db;

  try {
    const tx = db.transaction(['sessions', 'attempts'], 'readonly');
    const sessionStore = tx.objectStore('sessions');
    const attemptStore = tx.objectStore('attempts');

    const session = await requestToPromise(sessionStore.get(sessionId));
    if (!session) {
      return null;
    }

    const attempts = await requestToPromise(attemptStore.index('session_id').getAll(sessionId));
    return {
      session,
      attempts
    };
  } finally {
    if (shouldClose) db.close();
  }
}

/**
 * Queries attempts by first-attempt status using the W3C IndexedDB-compliant
 * numeric index key (`1` for first attempt, `0` for retry) on the `is_first_attempt` index.
 *
 * @param {boolean} isFirstAttempt
 * @param {{ db?: IDBDatabase, dbName?: string }} [options]
 * @returns {Promise<Array<object>>}
 */
export async function getAttemptsByFirstAttemptStatus(isFirstAttempt, options = {}) {
  const indexKey = isFirstAttempt ? 1 : 0;
  const db = options.db || (await openSessionDatabase({ dbName: options.dbName }));
  const shouldClose = !options.db;

  try {
    const tx = db.transaction(['attempts'], 'readonly');
    const attemptStore = tx.objectStore('attempts');
    return await requestToPromise(attemptStore.index('is_first_attempt').getAll(indexKey));
  } finally {
    if (shouldClose) db.close();
  }
}

/**
 * Atomically finalizes an exam or learning session (`in_progress -> submitted | auto_submitted`)
 * and stores its computed score result inside a single IndexedDB transaction.
 *
 * @param {{
 *   session_id: string,
 *   submit_token?: string,
 *   nowMs: number,
 *   is_auto_submit?: boolean,
 *   reopened_after_deadline?: boolean,
 *   finalized_during_recovery?: boolean
 * }} params
 * @param {{ db?: IDBDatabase, dbName?: string }} [options]
 * @returns {Promise<{
 *   already_finalized: boolean,
 *   session: object,
 *   result: object
 * }>}
 */
export async function finalizeSession(params, options = {}) {
  if (!params || typeof params.session_id !== 'string') {
    throw new Error('finalizeSession error: session_id is required.');
  }
  if (typeof params.nowMs !== 'number' || !Number.isFinite(params.nowMs)) {
    throw new Error('finalizeSession error: nowMs (epoch ms) is required.');
  }

  const db = options.db || (await openSessionDatabase({ dbName: options.dbName }));
  const shouldClose = !options.db;

  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(['sessions', 'attempts'], 'readwrite');
      const sessionStore = tx.objectStore('sessions');
      const attemptStore = tx.objectStore('attempts');

      let outcome = null;

      const sessionReq = sessionStore.get(params.session_id);
      sessionReq.onerror = () => reject(sessionReq.error);
      sessionReq.onsuccess = () => {
        const session = sessionReq.result;
        if (!session) {
          tx.abort();
          reject(new Error(`finalizeSession error: session "${params.session_id}" not found.`));
          return;
        }

        if (session.status === 'submitted' || session.status === 'auto_submitted') {
          outcome = {
            already_finalized: true,
            session,
            result: session.result_snapshot || {
              total: session.score_total,
              twk: session.score_twk,
              tiu: session.score_tiu,
              tkp: session.score_tkp,
              passed_twk: session.passed_twk,
              passed_tiu: session.passed_tiu,
              passed_tkp: session.passed_tkp
            }
          };
          return;
        }

        if (
          params.submit_token !== undefined &&
          session.submit_token &&
          params.submit_token !== session.submit_token
        ) {
          tx.abort();
          reject(new Error('finalizeSession error: invalid submit_token.'));
          return;
        }

        const attemptsReq = attemptStore.index('session_id').getAll(params.session_id);
        attemptsReq.onerror = () => reject(attemptsReq.error);
        attemptsReq.onsuccess = () => {
          const attempts = attemptsReq.result || [];
          const answers = attempts.map((a) => ({
            question_id: a.question_id,
            option_id: a.option_id
          }));

          let scoreResult;
          try {
            if (session.mode === 'learning') {
              const ansMap = new Map(answers.map((a) => [a.question_id, a.option_id]));
              let twk = 0;
              let tiu = 0;
              let tkp = 0;
              for (const q of session.question_snapshot) {
                const optId = ansMap.has(q.id) ? ansMap.get(q.id) : null;
                if (q.category === 'TWK') {
                  if (optId !== null && optId === q.key) twk += 5;
                } else if (q.category === 'TIU') {
                  if (optId !== null && optId === q.key) tiu += 5;
                } else if (q.category === 'TKP') {
                  if (optId !== null && q.tkp_weights && typeof q.tkp_weights[optId] === 'number') {
                    tkp += q.tkp_weights[optId];
                  }
                }
              }
              scoreResult = {
                total: twk + tiu + tkp,
                twk,
                tiu,
                tkp,
                passed_twk: null,
                passed_tiu: null,
                passed_tkp: null,
                passed_overall: null
              };
            } else {
              scoreResult = scoreExam(answers, session.question_snapshot, session.config_snapshot);
            }
          } catch (scoreErr) {
            tx.abort();
            reject(scoreErr);
            return;
          }

          const expired =
            session.deadline_timestamp !== null &&
            session.deadline_timestamp !== undefined &&
            isExpired(session.deadline_timestamp, params.nowMs);
          const nextStatus =
            params.is_auto_submit || expired ? 'auto_submitted' : 'submitted';

          const updatedSession = {
            ...session,
            status: nextStatus,
            submitted_at: params.nowMs,
            reopened_after_deadline: Boolean(params.reopened_after_deadline),
            finalized_during_recovery: Boolean(params.finalized_during_recovery),
            recovery_note: params.reopened_after_deadline
              ? 'Deadline passed while session was inactive/closed; auto-finalized on recovery.'
              : null,
            score_total: scoreResult.total,
            score_twk: scoreResult.twk,
            score_tiu: scoreResult.tiu,
            score_tkp: scoreResult.tkp,
            passed_twk: scoreResult.passed_twk,
            passed_tiu: scoreResult.passed_tiu,
            passed_tkp: scoreResult.passed_tkp,
            result_snapshot: scoreResult
          };

          sessionStore.put(updatedSession);
          outcome = {
            already_finalized: false,
            session: updatedSession,
            result: scoreResult
          };
        };
      };

      tx.oncomplete = () => resolve(outcome);
      tx.onerror = () => {
        if (tx.error) reject(tx.error);
      };
    });
  } finally {
    if (shouldClose) db.close();
  }
}

/**
 * Session Recovery Engine (`recoverActiveExamSession` — GATE3_ADDENDUM.md §C & FIX-R03).
 *
 * @param {{ nowMs: number }} params
 * @param {{ db?: IDBDatabase, dbName?: string }} [options]
 * @returns {Promise<{
 *   status: 'none' | 'active' | 'auto_finalized',
 *   session: object | null,
 *   attempts: Array<object>,
 *   remaining_ms: number,
 *   result: object | null
 * }>}
 */
export async function recoverActiveExamSession(params, options = {}) {
  if (!params || typeof params.nowMs !== 'number' || !Number.isFinite(params.nowMs)) {
    throw new Error('recoverActiveExamSession error: finite nowMs (epoch ms) is required.');
  }

  const db = options.db || (await openSessionDatabase({ dbName: options.dbName }));
  const shouldClose = !options.db;

  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(['sessions', 'attempts'], 'readwrite');
      const sessionStore = tx.objectStore('sessions');
      const attemptStore = tx.objectStore('attempts');

      let recoveryOutcome = null;

      const statusIndex = sessionStore.index('status');
      const activeReq = statusIndex.getAll('in_progress');
      activeReq.onerror = () => reject(activeReq.error);
      activeReq.onsuccess = () => {
        const inProgressList = activeReq.result || [];
        const activeExam = inProgressList.find((s) => s.mode === 'exam');

        if (!activeExam) {
          recoveryOutcome = {
            status: 'none',
            session: null,
            attempts: [],
            remaining_ms: 0,
            result: null
          };
          return;
        }

        const attemptsReq = attemptStore.index('session_id').getAll(activeExam.session_id);
        attemptsReq.onerror = () => reject(attemptsReq.error);
        attemptsReq.onsuccess = () => {
          const attempts = attemptsReq.result || [];

          if (!isExpired(activeExam.deadline_timestamp, params.nowMs)) {
            recoveryOutcome = {
              status: 'active',
              session: activeExam,
              attempts,
              remaining_ms: getRemainingMs(activeExam.deadline_timestamp, params.nowMs),
              result: null
            };
            return;
          }

          // Deadline has expired while closed/inactive -> auto-finalize atomically in this transaction
          const answers = attempts.map((a) => ({
            question_id: a.question_id,
            option_id: a.option_id
          }));

          let scoreResult;
          try {
            scoreResult = scoreExam(
              answers,
              activeExam.question_snapshot,
              activeExam.config_snapshot
            );
          } catch (scoreErr) {
            tx.abort();
            reject(scoreErr);
            return;
          }

          const finalizedSession = {
            ...activeExam,
            status: 'auto_submitted',
            submitted_at: params.nowMs,
            reopened_after_deadline: true,
            finalized_during_recovery: true,
            recovery_note:
              'Deadline passed while session was inactive/closed; auto-finalized on recovery.',
            score_total: scoreResult.total,
            score_twk: scoreResult.twk,
            score_tiu: scoreResult.tiu,
            score_tkp: scoreResult.tkp,
            passed_twk: scoreResult.passed_twk,
            passed_tiu: scoreResult.passed_tiu,
            passed_tkp: scoreResult.passed_tkp,
            result_snapshot: scoreResult
          };

          sessionStore.put(finalizedSession);
          recoveryOutcome = {
            status: 'auto_finalized',
            session: finalizedSession,
            attempts,
            remaining_ms: 0,
            result: scoreResult
          };
        };
      };

      tx.oncomplete = () => resolve(recoveryOutcome);
      tx.onerror = () => {
        if (tx.error) reject(tx.error);
      };
      tx.onabort = () => {
        if (tx.error) reject(tx.error);
      };
    });
  } finally {
    if (shouldClose) db.close();
  }
}

// ============================================================================
// M3 Extensions: Bookmarks, Persistent Imported Question Bank, Learning Progress,
// and P0 Backup & Restore (with Atomic Rollback & Confirmation Guards)
// ============================================================================

/**
 * Toggles or sets a bookmark for `question_id` in the `bookmarks` store.
 *
 * @param {string} questionId
 * @param {{ nowMs?: number, note?: string, forceState?: boolean }} [params]
 * @param {{ db?: IDBDatabase, dbName?: string }} [options]
 * @returns {Promise<{ question_id: string, bookmarked: boolean, created_at: number | null }>}
 */
export async function toggleBookmark(questionId, params = {}, options = {}) {
  if (typeof questionId !== 'string' || !questionId.trim()) {
    throw new Error('toggleBookmark error: non-empty questionId string is required.');
  }
  const nowMs = typeof params.nowMs === 'number' && Number.isFinite(params.nowMs) ? params.nowMs : Date.now();
  const db = options.db || (await openSessionDatabase({ dbName: options.dbName }));
  const shouldClose = !options.db;

  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(['bookmarks'], 'readwrite');
      const store = tx.objectStore('bookmarks');
      let outcome = null;

      const getReq = store.get(questionId);
      getReq.onerror = () => reject(getReq.error);
      getReq.onsuccess = () => {
        const existing = getReq.result;
        const shouldBeBookmarked =
          typeof params.forceState === 'boolean' ? params.forceState : !existing;

        if (shouldBeBookmarked) {
          const rec = {
            question_id: questionId,
            created_at: existing?.created_at ?? nowMs,
            updated_at: nowMs,
            note: typeof params.note === 'string' ? params.note : existing?.note ?? ''
          };
          store.put(rec);
          outcome = { question_id: questionId, bookmarked: true, created_at: rec.created_at };
        } else {
          store.delete(questionId);
          outcome = { question_id: questionId, bookmarked: false, created_at: null };
        }
      };

      tx.oncomplete = () => resolve(outcome);
      tx.onerror = () => {
        if (tx.error) reject(tx.error);
      };
      tx.onabort = () => {
        if (tx.error) reject(tx.error);
      };
    });
  } finally {
    if (shouldClose) db.close();
  }
}

/**
 * Retrieves all bookmarked question records sorted by `created_at` descending.
 *
 * @param {{ db?: IDBDatabase, dbName?: string }} [options]
 * @returns {Promise<Array<{ question_id: string, created_at: number, updated_at?: number, note?: string }>>}
 */
export async function getBookmarks(options = {}) {
  const db = options.db || (await openSessionDatabase({ dbName: options.dbName }));
  const shouldClose = !options.db;

  try {
    const tx = db.transaction(['bookmarks'], 'readonly');
    const store = tx.objectStore('bookmarks');
    const all = await requestToPromise(store.getAll());
    return (all || []).sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
  } finally {
    if (shouldClose) db.close();
  }
}

/**
 * Retrieves all stored attempts across all sessions (`learning` and `exam`),
 * sorted chronologically by `answered_at` ascending (then `attempt_no` ascending).
 *
 * @param {{ db?: IDBDatabase, dbName?: string }} [options]
 * @returns {Promise<Array<object>>}
 */
export async function getAllAttempts(options = {}) {
  const db = options.db || (await openSessionDatabase({ dbName: options.dbName }));
  const shouldClose = !options.db;

  try {
    const tx = db.transaction(['attempts'], 'readonly');
    const store = tx.objectStore('attempts');
    const all = await requestToPromise(store.getAll());
    return (all || []).sort((a, b) => {
      if ((a.answered_at || 0) !== (b.answered_at || 0)) {
        return (a.answered_at || 0) - (b.answered_at || 0);
      }
      return (a.attempt_no || 0) - (b.attempt_no || 0);
    });
  } finally {
    if (shouldClose) db.close();
  }
}

/**
 * Retrieves all stored sessions sorted by `started_at` descending.
 *
 * @param {{ mode?: 'learning' | 'exam', db?: IDBDatabase, dbName?: string }} [options]
 * @returns {Promise<Array<object>>}
 */
export async function getAllSessions(options = {}) {
  const db = options.db || (await openSessionDatabase({ dbName: options.dbName }));
  const shouldClose = !options.db;

  try {
    const tx = db.transaction(['sessions'], 'readonly');
    const store = tx.objectStore('sessions');
    const all = options.mode
      ? await requestToPromise(store.index('mode').getAll(options.mode))
      : await requestToPromise(store.getAll());
    return (all || []).sort((a, b) => (b.started_at || 0) - (a.started_at || 0));
  } finally {
    if (shouldClose) db.close();
  }
}

/**
 * Persists validated questions into the IndexedDB `questions` store (`DB_SCHEMA_VERSION = 2`)
 * so imported question banks survive page reloads and browser restarts (TASK B §6 & FIX-M3-03).
 *
 * - Supports `mode: 'append'` (default) or `mode: 'replace'`.
 * - `mode: 'replace'` requires explicit `confirmOverwrite: true`.
 * - Executes inside a single atomic `readwrite` transaction so any failure (or simulated
 *   mid-transaction failure via `options.failAfterWrites`) aborts the transaction and rolls
 *   back the IndexedDB `questions` store to its exact pre-transaction state.
 *
 * @param {Array<object>} questions
 * @param {{
 *   mode?: 'append' | 'replace',
 *   confirmOverwrite?: boolean,
 *   failAfterWrites?: number,
 *   simulateTransactionFailure?: boolean,
 *   db?: IDBDatabase,
 *   dbName?: string
 * }} [options]
 * @returns {Promise<{ persisted_count: number, total_in_db: number }>}
 */
export async function persistQuestionBankToDb(questions, options = {}) {
  if (!Array.isArray(questions)) {
    throw new Error('persistQuestionBankToDb error: questions must be an array.');
  }
  const mode = options.mode || 'append';
  if (mode !== 'append' && mode !== 'replace') {
    throw new Error(`persistQuestionBankToDb error: invalid mode "${mode}" (must be "append" or "replace").`);
  }
  if (mode === 'replace' && options.confirmOverwrite !== true) {
    throw new Error(
      'persistQuestionBankToDb error: mode "replace" requires explicit confirmation (confirmOverwrite: true).'
    );
  }

  for (let i = 0; i < questions.length; i += 1) {
    const q = questions[i];
    if (!q || typeof q !== 'object' || typeof q.id !== 'string' || !q.id.trim()) {
      throw new Error(`persistQuestionBankToDb error: question at index ${i} is missing a valid string id.`);
    }
  }

  const db = options.db || (await openSessionDatabase({ dbName: options.dbName }));
  const shouldClose = !options.db;

  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(['questions'], 'readwrite');
      const store = tx.objectStore('questions');
      let totalInDb = 0;

      const writeQuestions = () => {
        let written = 0;
        for (const q of questions) {
          if (
            (typeof options.failAfterWrites === 'number' &&
              written >= options.failAfterWrites) ||
            (options.failAfterWrites === true && written >= 1)
          ) {
            const abortErr = new Error(
              `Simulated mid-transaction failure after ${written} write(s).`
            );
            tx.error = abortErr;
            tx.abort();
            reject(abortErr);
            return;
          }
          store.put(structuredClone(q));
          written += 1;
        }

        if (options.failAfterWrites === true) {
          const abortErr = new Error(
            `Simulated mid-transaction failure after ${written} write(s).`
          );
          tx.error = abortErr;
          tx.abort();
          reject(abortErr);
          return;
        }

        if (options.simulateTransactionFailure === true) {
          const abortErr = new Error('Simulated replacement transaction failure before commit.');
          tx.error = abortErr;
          tx.abort();
          reject(abortErr);
          return;
        }

        const allReq = store.getAll();
        allReq.onerror = () => reject(allReq.error);
        allReq.onsuccess = () => {
          totalInDb = (allReq.result || []).length;
        };
      };

      if (mode === 'replace') {
        const clearReq = store.clear();
        clearReq.onerror = () => reject(clearReq.error);
        clearReq.onsuccess = () => writeQuestions();
      } else {
        writeQuestions();
      }

      tx.oncomplete = () =>
        resolve({
          persisted_count: questions.length,
          total_in_db: totalInDb
        });
      tx.onerror = () => {
        if (tx.error) reject(tx.error);
      };
      tx.onabort = () => {
        if (tx.error) reject(tx.error);
      };
    });
  } finally {
    if (shouldClose) db.close();
  }
}

/**
 * Loads all persisted questions from the IndexedDB `questions` store.
 *
 * @param {{ db?: IDBDatabase, dbName?: string }} [options]
 * @returns {Promise<Array<object>>}
 */
export async function loadPersistedQuestionsFromDb(options = {}) {
  const db = options.db || (await openSessionDatabase({ dbName: options.dbName }));
  const shouldClose = !options.db;

  try {
    const tx = db.transaction(['questions'], 'readonly');
    const store = tx.objectStore('questions');
    const all = await requestToPromise(store.getAll());
    return (all || []).sort((a, b) => String(a.id).localeCompare(String(b.id)));
  } finally {
    if (shouldClose) db.close();
  }
}

/**
 * Exports all local learning progress (`sessions`, `attempts`, `bookmarks`, `settings`)
 * to a versioned JSON string for P0 local backup & recovery (`GATE3_TECH_SPEC.md §21` & `TASK B §7`).
 *
 * @param {{ nowMs?: number, db?: IDBDatabase, dbName?: string }} [options]
 * @returns {Promise<string>} Formatted JSON backup string
 */
export async function exportLearningProgressJson(options = {}) {
  const nowMs = typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const db = options.db || (await openSessionDatabase({ dbName: options.dbName }));
  const shouldClose = !options.db;

  try {
    const tx = db.transaction(['sessions', 'attempts', 'bookmarks', 'settings'], 'readonly');
    const [sessions, attempts, bookmarks, settings] = await Promise.all([
      requestToPromise(tx.objectStore('sessions').getAll()),
      requestToPromise(tx.objectStore('attempts').getAll()),
      requestToPromise(tx.objectStore('bookmarks').getAll()),
      requestToPromise(tx.objectStore('settings').getAll())
    ]);

    const payload = {
      backup_type: 'kisilatih_learning_progress',
      schema_version: 1,
      db_schema_version: DB_SCHEMA_VERSION,
      exported_at: new Date(nowMs).toISOString(),
      counts: {
        sessions: (sessions || []).length,
        attempts: (attempts || []).length,
        bookmarks: (bookmarks || []).length,
        settings: (settings || []).length
      },
      data: {
        sessions: sessions || [],
        attempts: attempts || [],
        bookmarks: bookmarks || [],
        settings: settings || []
      }
    };

    return JSON.stringify(payload, null, 2);
  } finally {
    if (shouldClose) db.close();
  }
}

/**
 * Validates a parsed learning progress backup payload before any IndexedDB mutation occurs.
 *
 * @param {any} payload
 * @returns {{ valid: boolean, errors: Array<string> }}
 */
export function validateLearningProgressBackup(payload) {
  const errors = [];
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { valid: false, errors: ['Backup payload must be a JSON object.'] };
  }
  if (payload.backup_type !== 'kisilatih_learning_progress') {
    errors.push(
      `Invalid backup_type "${String(payload.backup_type)}" (expected "kisilatih_learning_progress").`
    );
  }
  if (payload.schema_version !== 1) {
    errors.push(`Unsupported backup schema_version "${String(payload.schema_version)}" (expected 1).`);
  }
  if (!payload.data || typeof payload.data !== 'object' || Array.isArray(payload.data)) {
    errors.push('Missing or invalid "data" object in backup payload.');
    return { valid: false, errors };
  }

  const { sessions, attempts, bookmarks, settings } = payload.data;
  if (!Array.isArray(sessions)) errors.push('"data.sessions" must be an array.');
  if (!Array.isArray(attempts)) errors.push('"data.attempts" must be an array.');
  if (!Array.isArray(bookmarks)) errors.push('"data.bookmarks" must be an array.');
  if (!Array.isArray(settings)) errors.push('"data.settings" must be an array.');

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  const seenSessionIds = new Set();
  for (let i = 0; i < sessions.length; i += 1) {
    const s = sessions[i];
    if (!s || typeof s !== 'object' || typeof s.session_id !== 'string' || !s.session_id.trim()) {
      errors.push(`Invalid session at index ${i}: missing string "session_id".`);
      continue;
    }
    if (seenSessionIds.has(s.session_id)) {
      errors.push(`Duplicate session_id "${s.session_id}" in backup.`);
    }
    seenSessionIds.add(s.session_id);
    if (s.mode !== 'learning' && s.mode !== 'exam') {
      errors.push(`Session "${s.session_id}" has invalid mode "${String(s.mode)}".`);
    }
  }

  const seenAttemptIds = new Set();
  for (let i = 0; i < attempts.length; i += 1) {
    const a = attempts[i];
    if (!a || typeof a !== 'object' || typeof a.attempt_id !== 'string' || !a.attempt_id.trim()) {
      errors.push(`Invalid attempt at index ${i}: missing string "attempt_id".`);
      continue;
    }
    if (seenAttemptIds.has(a.attempt_id)) {
      errors.push(`Duplicate attempt_id "${a.attempt_id}" in backup.`);
    }
    seenAttemptIds.add(a.attempt_id);
    if (typeof a.session_id !== 'string' || !a.session_id.trim()) {
      errors.push(`Attempt "${a.attempt_id}" is missing a valid string "session_id".`);
    }
    if (typeof a.question_id !== 'string' || !a.question_id.trim()) {
      errors.push(`Attempt "${a.attempt_id}" is missing a valid string "question_id".`);
    }
    if (typeof a.attempt_no !== 'number' || !Number.isInteger(a.attempt_no) || a.attempt_no < 1) {
      errors.push(`Attempt "${a.attempt_id}" has invalid "attempt_no" (${String(a.attempt_no)}).`);
    }
    if (typeof a.is_first_attempt !== 'boolean') {
      errors.push(`Attempt "${a.attempt_id}" is missing boolean "is_first_attempt".`);
    }
  }

  for (let i = 0; i < bookmarks.length; i += 1) {
    const b = bookmarks[i];
    if (!b || typeof b !== 'object' || typeof b.question_id !== 'string' || !b.question_id.trim()) {
      errors.push(`Invalid bookmark at index ${i}: missing string "question_id".`);
    }
  }

  for (let i = 0; i < settings.length; i += 1) {
    const st = settings[i];
    if (!st || typeof st !== 'object' || typeof st.key !== 'string' || !st.key.trim()) {
      errors.push(`Invalid setting at index ${i}: missing string "key".`);
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Computes the exact active unresolved Error Bank count from a list of attempts
 * using the same latest-attempt resolution rule as `computeErrorBankAndStats` (G-002).
 *
 * @param {Array<object>} attempts
 * @param {{ excludeTechnicalFixtures?: boolean }} [options]
 * @returns {number}
 */
function countActiveErrorBankFromAttempts(attempts, options = {}) {
  const excludeFixtures = Boolean(options.excludeTechnicalFixtures);
  const filtered = (attempts || []).filter((a) => {
    if (!a || typeof a.question_id !== 'string') return false;
    if (excludeFixtures && a.question_id.startsWith('SKD-FIXTURE-')) return false;
    return true;
  });

  const sorted = [...filtered].sort((a, b) => {
    if ((a.answered_at || 0) !== (b.answered_at || 0)) {
      return (a.answered_at || 0) - (b.answered_at || 0);
    }
    return (a.attempt_no || 0) - (b.attempt_no || 0);
  });

  const byQuestion = new Map();
  for (const att of sorted) {
    if (!byQuestion.has(att.question_id)) {
      byQuestion.set(att.question_id, []);
    }
    byQuestion.get(att.question_id).push(att);
  }

  const isErr = (att) => {
    if (att.category === 'TKP' || typeof att.tkp_weight_earned === 'number') {
      return (att.tkp_weight_earned ?? 0) < 5;
    }
    return att.is_correct !== true;
  };

  let activeCount = 0;
  for (const qAttempts of byQuestion.values()) {
    const hadAnyError = qAttempts.some(isErr);
    if (!hadAnyError) continue;
    const latest = qAttempts[qAttempts.length - 1];
    if (isErr(latest)) {
      activeCount += 1;
    }
  }
  return activeCount;
}

/**
 * Restores/imports local learning progress from a backup JSON string or object (`TASK B §7`).
 *
 * Key safety guarantees:
 * 1. Rejects malformed JSON or invalid backup schema before opening any write transaction,
 *    leaving existing IndexedDB progress 100% untouched.
 * 2. Requires explicit `{ confirmOverwrite: true }` before replacing existing data (never silent overwrite).
 * 3. Executes inside a single atomic `readwrite` transaction across `sessions`, `attempts`, `bookmarks`,
 *    and `settings`, normalizing `is_first_attempt_key` (`1` | `0`) for W3C IndexedDB compliance.
 * 4. Computes exact `restored_error_bank` from restored attempts (G-002).
 *
 * @param {string | object} jsonOrObject
 * @param {{ confirmOverwrite?: boolean, db?: IDBDatabase, dbName?: string, excludeTechnicalFixtures?: boolean }} [options]
 * @returns {Promise<{
 *   restored_sessions: number,
 *   restored_attempts: number,
 *   restored_error_bank: number,
 *   restored_bookmarks: number,
 *   restored_settings: number
 * }>}
 */
export async function importLearningProgressJson(jsonOrObject, options = {}) {
  if (options.confirmOverwrite !== true) {
    throw new Error(
      'importLearningProgressJson refused: restoring learning progress requires explicit user confirmation (confirmOverwrite: true).'
    );
  }

  let parsed;
  if (typeof jsonOrObject === 'string') {
    try {
      parsed = JSON.parse(jsonOrObject);
    } catch (err) {
      throw new Error(`importLearningProgressJson failed: invalid JSON syntax (${err.message}).`);
    }
  } else {
    parsed = jsonOrObject;
  }

  const validation = validateLearningProgressBackup(parsed);
  if (!validation.valid) {
    throw new Error(
      `importLearningProgressJson rejected: ${validation.errors.join(' | ')}`
    );
  }

  const { sessions, attempts, bookmarks, settings } = parsed.data;
  const db = options.db || (await openSessionDatabase({ dbName: options.dbName }));
  const shouldClose = !options.db;

  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['sessions', 'attempts', 'bookmarks', 'settings'], 'readwrite');
      const sessionStore = tx.objectStore('sessions');
      const attemptStore = tx.objectStore('attempts');
      const bookmarkStore = tx.objectStore('bookmarks');
      const settingStore = tx.objectStore('settings');

      sessionStore.clear();
      attemptStore.clear();
      bookmarkStore.clear();
      settingStore.clear();

      for (const s of sessions) {
        sessionStore.put(structuredClone(s));
      }
      for (const a of attempts) {
        const clonedAttempt = structuredClone(a);
        clonedAttempt.is_first_attempt_key = clonedAttempt.is_first_attempt ? 1 : 0;
        attemptStore.put(clonedAttempt);
      }
      for (const b of bookmarks) {
        bookmarkStore.put(structuredClone(b));
      }
      for (const st of settings) {
        settingStore.put(structuredClone(st));
      }

      tx.oncomplete = () => resolve();
      tx.onerror = () => {
        if (tx.error) reject(tx.error);
      };
      tx.onabort = () => {
        if (tx.error) reject(tx.error);
      };
    });

    const excludeFixtures =
      options.excludeTechnicalFixtures !== undefined
        ? Boolean(options.excludeTechnicalFixtures)
        : (options.dbName || DB_NAME) === DB_NAME;

    const restoredErrorBankCount = countActiveErrorBankFromAttempts(attempts, {
      excludeTechnicalFixtures: excludeFixtures
    });

    return {
      restored_sessions: sessions.length,
      restored_attempts: attempts.length,
      restored_error_bank: restoredErrorBankCount,
      restored_bookmarks: bookmarks.length,
      restored_settings: settings.length
    };
  } finally {
    if (shouldClose) db.close();
  }
}

