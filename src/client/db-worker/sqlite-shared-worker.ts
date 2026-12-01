/**
 * SQLite WASM SharedWorker — Multi-Tab Coordination
 *
 * One instance shared across all tabs of the same origin. Each tab connects
 * via a MessagePort and is assigned a unique portId on the first 'connect'
 * request. After any write (exec / exec-batch) a 'change-notification' is
 * broadcast to every other port so their DbCollections can reload.
 *
 * Encryption: when `encryptionKey` is supplied in the `open` request the
 * database is kept in memory and persisted as an AES-GCM blob (`*.enc`) in
 * OPFS by a coalesced flush shortly after writes (never per write — sc-680); every write is first logged to an encrypted
 * write-ahead log (`encryptedWriteAheadLog`) before it is answered, so a reload cannot lose it. All tabs share the same in-memory instance, so the
 * key only needs to be correct on the first open; subsequent tabs that trigger
 * a re-open will pass the same key (derived from the same WebAuthn credential).
 */

import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import type { BindableValue } from '@sqlite.org/sqlite-wasm';
import { ulid } from 'ulidx';
import type {
  WorkerRequest,
  WorkerResponse,
  ConnectRequest,
  DisconnectRequest,
} from './worker-messages';
import {
  isOpfsAvailable, flushEncrypted, openEncrypted, registerRegexp, databaseSizeBytes,
  acquireDbLock, releaseDbLock,
} from './sqlite-worker-shared';
import { createEncryptedFlushScheduler } from './encryptedFlushScheduler';
import { getWriteAheadLogDirectory, openWriteAheadLog } from './encryptedWriteAheadLog';
import type { EncryptedWriteAheadLog } from './encryptedWriteAheadLog';
import type { Sqlite3, OO1Db, LockRef } from './sqlite-worker-shared';

// ─── Types ────────────────────────────────────────────────────────────────────

interface PortEntry {
  portId: string;
  port: MessagePort;
}

// ─── State ────────────────────────────────────────────────────────────────────

let db: OO1Db | null = null;
let sqlite3: Sqlite3 | null = null;
const ports = new Map<string, PortEntry>();

// [LOCK-DIAG] Unique per SharedWorker *instance*. If two distinct ids appear in the logs for the
// same dbName, two SharedWorker instances are alive at once (e.g. worker URL changed across a dev
// restart) — that would explain a cross-instance lock conflict. A single id points to an in-instance
// close→reopen race instead.
const WORKER_INSTANCE_ID = ulid(); // [LOCK-DIAG]
// eslint-disable-next-line no-console -- [LOCK-DIAG] lock diagnostics; the worker has no Logger, so the worker console is its log
console.warn('[LOCK-DIAG] SharedWorker instance booted', { t: Date.now(), workerInstance: WORKER_INSTANCE_ID }); // [LOCK-DIAG]

// Per-database encryption state
let cryptoKey: CryptoKey | null = null;
let encryptedFileName = '';
// Logs each write of the encrypted database before it is answered, so the debounced snapshot cannot lose it on a reload.
let wal: EncryptedWriteAheadLog | null = null;
// Name of the database currently open. Used to make `open` idempotent: a second context
// opening the SAME database must not close+reopen the shared instance (which would briefly
// null `db` and make in-flight queries from other tabs throw "Database not open").
let openDbName = '';

// Exclusive Web Lock. Acquired once by the SharedWorker singleton on
// first open; skipped on subsequent opens because lockRef.release is already set.
// Prevents a second dedicated-worker tab from stealing the same OPFS file.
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

function replyOn(port: MessagePort, correlationId: string, result: unknown) {
  const response: WorkerResponse = { correlationId, result };
  port.postMessage(response);
}

function replyErrorOn(port: MessagePort, correlationId: string, err: unknown) {
  const response: WorkerResponse = {
    correlationId,
    error: err instanceof Error ? err.message : String(err),
  };
  port.postMessage(response);
}

/** Broadcast a change notification to every connected port except the sender. */
function broadcastChange(senderPortId: string, collectionName: string) {
  for (const entry of ports.values()) {
    if (entry.portId === senderPortId) continue;
    entry.port.postMessage({ type: 'change-notification', collectionName });
  }
}

// ─── Operation handlers ───────────────────────────────────────────────────────

function handleOpen(
  port: MessagePort,
  dbName: string,
  statements: string[],
  encryptionKey: Uint8Array | undefined,
  correlationId: string,
): Promise<void> {
  openQueue = openQueue.then(() => openDatabase(port, dbName, statements, encryptionKey, correlationId));
  return openQueue;
}

async function openDatabase(
  port: MessagePort,
  dbName: string,
  statements: string[],
  encryptionKey: Uint8Array | undefined,
  correlationId: string,
) {
  try {
    // [LOCK-DIAG] Entry snapshot: which instance, requested db, and current open state.
    // eslint-disable-next-line no-console -- [LOCK-DIAG] lock diagnostics; the worker has no Logger, so the worker console is its log
    console.warn('[LOCK-DIAG] handleOpen ENTER', {
      t: Date.now(), workerInstance: WORKER_INSTANCE_ID, dbName, currentlyOpenDbName: openDbName, dbIsNull: db == null, lockHeld: lockRef.release != null,
    }); // [LOCK-DIAG]
    const acquired = await acquireDbLock(dbName, lockRef);
    if (!acquired) {
      replyErrorOn(port, correlationId, new Error(`Database "${dbName}" is already open in another context.`));
      return;
    }

    if (!sqlite3) {
      sqlite3 = await (sqlite3InitModule as unknown as InitWithOptions)({
        print: () => { /* suppress */ },
        printErr: () => { /* suppress */ },
      });
    }

    // Already open with the same database (another tab/context opened it through this shared
    // worker). Do NOT close and reopen — that briefly sets `db` to null, so any query already
    // in flight from another tab throws "Database not open". Just idempotently ensure the
    // requested tables exist (CREATE TABLE IF NOT EXISTS) and reply success.
    if (db && openDbName === dbName) {
      db.transaction(tx => {
        for (const sql of statements) tx.exec(sql);
      });
      replyOn(port, correlationId, null);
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
    replyOn(port, correlationId, null);
  } catch (err) {
    replyErrorOn(port, correlationId, err);
  }
}

async function handleExec(
  port: MessagePort,
  senderPortId: string,
  sql: string,
  params: unknown[] | undefined,
  correlationId: string,
  collectionHint: string | undefined,
) {
  try {
    if (!db || !sqlite3) throw new Error('Database not open');
    db.exec({ sql, bind: toBinding(params) });
    // Logged in the same synchronous step as the write, and answered only once it is durable.
    const durable = wal?.append([{ sql, params }]);
    if (cryptoKey) flushScheduler.markDirty();
    await durable;
    replyOn(port, correlationId, null);
    if (collectionHint) broadcastChange(senderPortId, collectionHint);
  } catch (err) {
    replyErrorOn(port, correlationId, err);
  }
}

async function handleExecBatch(
  port: MessagePort,
  senderPortId: string,
  statements: Array<{ sql: string; params?: unknown[] }>,
  correlationId: string,
  collectionHint: string | undefined,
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
    replyOn(port, correlationId, null);
    if (collectionHint) broadcastChange(senderPortId, collectionHint);
  } catch (err) {
    replyErrorOn(port, correlationId, err);
  }
}

function handleQuery(
  port: MessagePort,
  sql: string,
  params: unknown[] | undefined,
  correlationId: string,
) {
  try {
    if (!db) throw new Error('Database not open');
    const rows: Record<string, unknown>[] = [];
    db.exec({
      sql,
      bind: toBinding(params),
      rowMode: 'object',
      callback: (row: Record<string, unknown>) => { rows.push(row); },
    });
    replyOn(port, correlationId, rows);
  } catch (err) {
    replyErrorOn(port, correlationId, err);
  }
}

function handleQueryMulti(
  port: MessagePort,
  queries: Array<{ sql: string; params?: unknown[] }>,
  correlationId: string,
) {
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
    replyOn(port, correlationId, results);
  } catch (err) {
    replyErrorOn(port, correlationId, err);
  }
}

async function handleFlush(port: MessagePort, correlationId: string) {
  try {
    await flushScheduler.flushNow();
    replyOn(port, correlationId, null);
  } catch (err) {
    replyErrorOn(port, correlationId, err);
  }
}

async function handleClose(port: MessagePort, correlationId: string) {
  try {
    // eslint-disable-next-line no-console -- [LOCK-DIAG] lock diagnostics; the worker has no Logger, so the worker console is its log
    console.warn('[LOCK-DIAG] handleClose ENTER', { t: Date.now(), workerInstance: WORKER_INSTANCE_ID, openDbName, dbIsNull: db == null }); // [LOCK-DIAG]
    await flushScheduler.flushNow();
    flushScheduler.reset();
    db?.close();
    db = null;
    cryptoKey = null;
    encryptedFileName = '';
    wal = null;
    openDbName = '';
    releaseDbLock(lockRef);
    replyOn(port, correlationId, null);
  } catch (err) {
    replyErrorOn(port, correlationId, err);
  }
}

function handleConnect(port: MessagePort, req: ConnectRequest) {
  const portId = ulid();
  ports.set(portId, { portId, port });
  replyOn(port, req.correlationId, portId);
}

function handleDisconnect(req: DisconnectRequest) {
  ports.delete(req.portId);
}

// ─── Per-port message dispatch ────────────────────────────────────────────────

function dispatchMessage(port: MessagePort, senderPortId: string, data: WorkerRequest) {
  switch (data.type) {
    case 'connect':
      handleConnect(port, data);
      break;
    case 'disconnect':
      handleDisconnect(data);
      break;
    case 'open':
      void handleOpen(port, data.dbName, data.statements, data.encryptionKey, data.correlationId);
      break;
    case 'exec':
      void handleExec(port, senderPortId, data.sql, data.params, data.correlationId, data.collectionHint);
      break;
    case 'exec-batch':
      void handleExecBatch(port, senderPortId, data.statements, data.correlationId, data.collectionHint);
      break;
    case 'query':
      handleQuery(port, data.sql, data.params, data.correlationId);
      break;
    case 'query-multi':
      handleQueryMulti(port, data.queries, data.correlationId);
      break;
    case 'close':
      void handleClose(port, data.correlationId);
      break;
    case 'flush':
      void handleFlush(port, data.correlationId);
      break;
    case 'ping':
      // Answered like any request once the script has loaded (the client's start-up handshake is 'connect').
      replyOn(port, data.correlationId, null);
      break;
    default:
      // Unreachable by type (data is never here); a malformed message at runtime is still answered.
      replyErrorOn(port, (data as UnknownRequest).correlationId ?? '', `Unknown message type: ${(data as UnknownRequest).type}`);
  }
}

// ─── SharedWorker entry point ─────────────────────────────────────────────────

(self as unknown as SharedWorkerGlobalScope).onconnect = (event: MessageEvent) => {
  const port: MessagePort = event.ports[0]!;
  port.start();

  let senderPortId = '';

  port.addEventListener('message', ({ data }: MessageEvent<WorkerRequest>) => {
    if (data.type === 'connect') {
      const portId = ulid();
      senderPortId = portId;
      ports.set(portId, { portId, port });
      replyOn(port, data.correlationId, portId);
      return;
    }
    if (data.type === 'disconnect') {
      handleDisconnect(data);
      return;
    }
    dispatchMessage(port, senderPortId, data);
  });
};
