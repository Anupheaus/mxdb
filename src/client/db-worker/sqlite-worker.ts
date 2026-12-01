/**
 * SQLite WASM Web Worker
 *
 * Owns the sqlite-wasm instance and OPFS file handle. All DB operations
 * run here; the main thread communicates via postMessage with correlation IDs.
 *
 * Environment detection:
 *  - Worker + OPFS available + encryptionKey provided → in-memory DB, persisted
 *    as an AES-GCM encrypted blob in OPFS (`${dbName}.enc`) by a coalesced flush
 *    (sc-680); every write is first logged to an encrypted write-ahead log
 *    (`encryptedWriteAheadLog`) before it is answered, so a reload cannot lose it.
 *  - Worker + OPFS available, no encryptionKey → OpfsDb (persistent, plain)
 *  - Otherwise (no OPFS, or Node.js/test) → in-memory DB (no persistence)
 */

import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import type { BindableValue } from '@sqlite.org/sqlite-wasm';
import type { WorkerRequestWithCorrelationId, WorkerResponse } from './worker-messages';
import {
  isOpfsAvailable, flushEncrypted, openEncrypted, registerRegexp, databaseSizeBytes,
  acquireDbLock, releaseDbLock,
} from './sqlite-worker-shared';
import { createEncryptedFlushScheduler } from './encryptedFlushScheduler';
import { getWriteAheadLogDirectory, openWriteAheadLog } from './encryptedWriteAheadLog';
import type { EncryptedWriteAheadLog } from './encryptedWriteAheadLog';
import type { Sqlite3, OO1Db, LockRef } from './sqlite-worker-shared';

// ─── State ────────────────────────────────────────────────────────────────────

let db: OO1Db | null = null;
let sqlite3: Sqlite3 | null = null;

// Per-database encryption state
let cryptoKey: CryptoKey | null = null;
let encryptedFileName = '';
// Logs each write of the encrypted database before it is answered, so the debounced snapshot cannot lose it on a reload.
let wal: EncryptedWriteAheadLog | null = null;
// Name of the database currently open — makes `open` idempotent so a repeat open of the same
// database doesn't close+reopen it (which would briefly null `db` → "Database not open").
let openDbName = '';

// Exclusive Web Lock held for the lifetime of this open database.
// Prevents a second dedicated-worker tab from opening the same OPFS file.
const lockRef: LockRef = { release: null };

// Persisting the encrypted DB exports and encrypts all of it, so writes only mark it dirty and ONE coalesced flush runs
// at a time (sc-680). It reads the state current when it runs, so call flushNow() BEFORE switching or closing the DB.
const flushScheduler = createEncryptedFlushScheduler({
  flush: async () => {
    if (db == null || sqlite3 == null || cryptoKey == null) return;
    const [s3, database, key, fileName] = [sqlite3, db, cryptoKey, encryptedFileName];
    const writeSnapshot = () => flushEncrypted(s3, database, key, fileName);
    if (wal == null) { await writeSnapshot(); return; }
    await wal.snapshot(writeSnapshot);
  },
  onFlushFailed: error => {
    // The in-memory DB is intact and the flush is retried; only the OPFS copy is behind.
    // eslint-disable-next-line no-console -- the worker has no Logger (it cannot reach the app's); the worker console is its log
    console.error('[mxdb-worker] Encrypted flush failed — will retry', {
      encryptedFileName, dbSizeBytes: db == null ? 0 : databaseSizeBytes(db), error: error instanceof Error ? error.message : String(error),
    });
  },
});

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** The Emscripten module options init accepts at runtime, which its published type leaves out. */
type InitWithOptions = (options: { print(): void; printErr(): void }) => Promise<Sqlite3>;

/** A request whose type no case handles — only a malformed message at runtime. */
type UnknownRequest = { correlationId?: string; type?: unknown };

/** Request parameters arrive untyped; SQLite binds them as given. */
const toBinding = (params: unknown[] | undefined) => (params ?? []) as BindableValue[];

function logWalProblem(message: string, meta: Record<string, unknown>): void {
  // eslint-disable-next-line no-console -- the worker has no Logger (it cannot reach the app's); the worker console is its log
  console.error(`[mxdb-worker] ${message}`, meta);
}

// Opens run one at a time: an open awaits OPFS and the log replay before it installs the database, and a second open
// interleaved with it would install a second copy whose log sequence numbers collide with the first's.
let openQueue: Promise<void> = Promise.resolve();

function reply(correlationId: string, result: unknown) {
  const response: WorkerResponse = { correlationId, result };
  self.postMessage(response);
}

function replyError(correlationId: string, err: unknown) {
  const response: WorkerResponse = {
    correlationId,
    error: err instanceof Error ? err.message : String(err),
  };
  self.postMessage(response);
}

// ─── Operation handlers ───────────────────────────────────────────────────────

function handleOpen(
  dbName: string,
  statements: string[],
  encryptionKey: Uint8Array | undefined,
  correlationId: string,
): Promise<void> {
  openQueue = openQueue.then(() => openDatabase(dbName, statements, encryptionKey, correlationId));
  return openQueue;
}

async function openDatabase(
  dbName: string,
  statements: string[],
  encryptionKey: Uint8Array | undefined,
  correlationId: string,
) {
  try {
    const acquired = await acquireDbLock(dbName, lockRef);
    if (!acquired) {
      replyError(correlationId, new Error(`Database "${dbName}" is already open in another tab. Only one tab can access this database when SharedWorker is unavailable.`));
      return;
    }

    if (!sqlite3) {
      sqlite3 = await (sqlite3InitModule as unknown as InitWithOptions)({
        print: () => { /* suppress */ },
        printErr: () => { /* suppress */ },
      });
    }

    // Already open with the same database — don't close+reopen (that briefly nulls `db`, so any
    // query in flight throws "Database not open"). Idempotently ensure the tables exist and reply.
    if (db && openDbName === dbName) {
      db.transaction(tx => {
        for (const sql of statements) tx.exec(sql);
      });
      reply(correlationId, null);
      return;
    }

    // A different database was open (e.g. user switched) — close it before opening the new one.
    if (db) {
      await flushScheduler.flushNow();
      flushScheduler.reset();
      db.close();
      db = null;
      cryptoKey = null;
      encryptedFileName = '';
      wal = null;
      openDbName = '';
    }

    // Built on locals and installed only once complete, so no request runs against a half-opened database.
    let nextDb: OO1Db;
    let nextKey: CryptoKey | null = null;
    let nextFileName = '';
    if (encryptionKey != null && encryptionKey.byteLength > 0) {
      const opened = await openEncrypted(sqlite3!, dbName, encryptionKey);
      nextDb = opened.db;
      nextKey = opened.cryptoKey;
      nextFileName = opened.encryptedFileName;
    } else if (isOpfsAvailable() && sqlite3!.oo1.OpfsDb != null) {
      nextDb = new sqlite3!.oo1.OpfsDb(`${dbName}.sqlite3`, 'ct');
    } else {
      nextDb = new sqlite3!.oo1.DB(':memory:', 'ct');
    }

    registerRegexp(sqlite3!, nextDb);

    nextDb.transaction(tx => {
      for (const sql of statements) {
        tx.exec(sql);
      }
    });

    // After the DDL, so a logged write to a table the snapshot never held still finds it.
    const nextWal = nextKey == null ? null : await openWriteAheadLog({
      db: nextDb, cryptoKey: nextKey, directory: await getWriteAheadLogDirectory(dbName), onProblem: logWalProblem,
    });

    db = nextDb;
    cryptoKey = nextKey;
    encryptedFileName = nextFileName;
    wal = nextWal;

    // Persist the schema (and any replayed writes) soon.
    if (cryptoKey) flushScheduler.markDirty();

    openDbName = dbName;
    reply(correlationId, null);
  } catch (err) {
    replyError(correlationId, err);
  }
}

async function handleExec(sql: string, params: unknown[] | undefined, correlationId: string) {
  try {
    if (!db || !sqlite3) throw new Error('Database not open');
    db.exec({ sql, bind: toBinding(params) });
    // Logged in the same synchronous step as the write, and answered only once it is durable.
    const durable = wal?.append([{ sql, params }]);
    if (cryptoKey) flushScheduler.markDirty();
    await durable;
    reply(correlationId, null);
  } catch (err) {
    replyError(correlationId, err);
  }
}

async function handleExecBatch(
  statements: Array<{ sql: string; params?: unknown[] }>,
  correlationId: string,
) {
  try {
    if (!db || !sqlite3) throw new Error('Database not open');
    db.transaction(tx => {
      for (const { sql, params } of statements) {
        tx.exec({ sql, bind: toBinding(params) });
      }
    });
    // Logged in the same synchronous step as the write, and answered only once it is durable.
    const durable = wal?.append(statements);
    if (cryptoKey) flushScheduler.markDirty();
    await durable;
    reply(correlationId, null);
  } catch (err) {
    replyError(correlationId, err);
  }
}

function handleQuery(sql: string, params: unknown[] | undefined, correlationId: string) {
  try {
    if (!db) throw new Error('Database not open');
    const rows: Record<string, unknown>[] = [];
    db.exec({
      sql,
      bind: toBinding(params),
      rowMode: 'object',
      callback: (row: Record<string, unknown>) => { rows.push(row); },
    });
    reply(correlationId, rows);
  } catch (err) {
    replyError(correlationId, err);
  }
}

function handleQueryMulti(queries: Array<{ sql: string; params?: unknown[] }>, correlationId: string) {
  try {
    if (!db) throw new Error('Database not open');
    const results = queries.map(({ sql, params }) => {
      const rows: Record<string, unknown>[] = [];
      db!.exec({
        sql,
        bind: toBinding(params),
        rowMode: 'object',
        callback: (row: Record<string, unknown>) => { rows.push(row); },
      });
      return rows;
    });
    reply(correlationId, results);
  } catch (err) {
    replyError(correlationId, err);
  }
}

async function handleFlush(correlationId: string) {
  try {
    await flushScheduler.flushNow();
    reply(correlationId, null);
  } catch (err) {
    replyError(correlationId, err);
  }
}

async function handleClose(correlationId: string) {
  try {
    await flushScheduler.flushNow();
    flushScheduler.reset();
    db?.close();
    db = null;
    cryptoKey = null;
    encryptedFileName = '';
    wal = null;
    openDbName = '';
    releaseDbLock(lockRef);
    reply(correlationId, null);
  } catch (err) {
    replyError(correlationId, err);
  }
}

// ─── Message dispatch ─────────────────────────────────────────────────────────

self.addEventListener('message', ({ data }: MessageEvent<WorkerRequestWithCorrelationId>) => {
  const { type, correlationId } = data;
  switch (type) {
    case 'open':
      void handleOpen(data.dbName, data.statements, data.encryptionKey, correlationId);
      break;
    case 'exec':
      void handleExec(data.sql, data.params, correlationId);
      break;
    case 'exec-batch':
      void handleExecBatch(data.statements, correlationId);
      break;
    case 'query':
      handleQuery(data.sql, data.params, correlationId);
      break;
    case 'query-multi':
      handleQueryMulti(data.queries, correlationId);
      break;
    case 'close':
      void handleClose(correlationId);
      break;
    case 'flush':
      void handleFlush(correlationId);
      break;
    case 'ping':
      // The script has loaded: SqliteWorkerClient's start-up timeout waits for this answer.
      reply(correlationId, null);
      break;
    default:
      // Unreachable by type (data is never here); a malformed message at runtime is still answered.
      replyError((data as UnknownRequest).correlationId ?? '', `Unknown message type: ${(data as UnknownRequest).type}`);
  }
});
