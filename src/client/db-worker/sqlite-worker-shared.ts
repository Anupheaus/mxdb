/**
 * Shared helpers used by both sqlite-worker.ts (dedicated Worker) and
 * sqlite-shared-worker.ts (SharedWorker). Contains all OPFS/encryption logic
 * and the Web Lock helpers. Neither worker entry point is referenced here.
 */

import type sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import type { SqlValue } from '@sqlite.org/sqlite-wasm';

// ─── Types ────────────────────────────────────────────────────────────────────

export type Sqlite3 = Awaited<ReturnType<typeof sqlite3InitModule>>;
export type OO1Db = InstanceType<Sqlite3['oo1']['DB']>;

/** An OPFS file handle's `move` (Chromium, in a worker), which the DOM typings leave out. */
type MovableFileHandle = FileSystemFileHandle & { move(newName: string): Promise<void> };

/**
 * Bytes backed by a plain `ArrayBuffer`, which is what Web Crypto accepts. Do not spell it `Uint8Array<ArrayBuffer>`:
 * apps compile this source with their own TypeScript, and `Uint8Array` is only generic from 5.7.
 */
export type Bytes = ReturnType<TextEncoder['encode']>;

/** Mutable ref passed to acquireDbLock / releaseDbLock in place of a module-level variable. */
export interface LockRef {
  release: (() => void) | null;
}

// ─── OPFS helpers ─────────────────────────────────────────────────────────────

export function isOpfsAvailable(): boolean {
  try {
    // `navigator` (or its storage) is absent in Node.js/test, though the DOM typings declare it.
    const nav = (globalThis as { navigator?: { storage?: { getDirectory?: unknown } } }).navigator;
    return typeof nav?.storage?.getDirectory === 'function';
  } catch {
    return false;
  }
}

/**
 * Reads, decrypts and deserialises an existing encrypted database from OPFS.
 * Returns the decrypted bytes, or `undefined` if the file doesn't exist yet.
 */
export async function readAndDecryptOpfs(key: CryptoKey, fileName: string): Promise<Uint8Array | undefined> {
  try {
    const root = await navigator.storage.getDirectory();
    const fh = await root.getFileHandle(fileName, { create: false });
    const file = await fh.getFile();
    const buf = await file.arrayBuffer();
    if (buf.byteLength <= 12) return undefined; // too small to be valid
    const iv = new Uint8Array(buf, 0, 12);
    const ciphertext = new Uint8Array(buf, 12);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
    return new Uint8Array(plain);
  } catch {
    return undefined; // file not found or decryption failed → fresh DB
  }
}

/**
 * Serialises the in-memory DB, encrypts it with AES-GCM and writes it to OPFS.
 * Format: [12-byte IV][AES-GCM ciphertext].
 *
 * It costs about twice the database's size in memory (the export and its ciphertext), so callers must not run it per
 * write or two at once — see `encryptedFlushScheduler` (sc-680). The export is encrypted as-is (no copy) and the IV and
 * ciphertext are written one after the other (no combined buffer).
 *
 * If createWritable fails with a swap-file error, attempts to rename any
 * orphaned .crswap file out of the way and retries once. On a second failure,
 * logs an error and resolves false without throwing so the caller's SQL result is
 * unaffected.
 *
 * Resolves true once the snapshot is written, false when nothing was written (no OPFS, or the swap-file give-up): the
 * write-ahead log is pruned only after a true. The database is exported before the first `await`, which the log's
 * `snapshot` relies on (it records the sequence number in the same synchronous step).
 */
export async function flushEncrypted(s3: Sqlite3, database: OO1Db, cryptoKey: CryptoKey, encryptedFileName: string): Promise<boolean> {
  if (!isOpfsAvailable()) return false;
  const dbBytes: Uint8Array = s3.capi.sqlite3_js_db_export(database.pointer!, 'main');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, cryptoKey, dbBytes as Bytes);
  const root = await navigator.storage.getDirectory();
  const fh = await root.getFileHandle(encryptedFileName, { create: true });

  let writable: FileSystemWritableFileStream;
  try {
    writable = await fh.createWritable({ keepExistingData: false });
  } catch (err) {
    if (!(err instanceof Error) || !err.message.includes('swap file')) throw err;
    // Orphaned swap file may be preventing createWritable — attempt cleanup and retry.
    const swapName = `${encryptedFileName}.crswap`;
    const backupSwapName = `${encryptedFileName}.crswap.old`;
    try {
      const swapHandle = await root.getFileHandle(swapName, { create: false });
      try { await root.removeEntry(backupSwapName); } catch { /* no prior backup, that's fine */ }
      await (swapHandle as MovableFileHandle).move(backupSwapName);
      // eslint-disable-next-line no-console -- the worker has no Logger (it cannot reach the app's); the worker console is its log
      console.warn('[mxdb-worker] Orphaned OPFS swap file — renamed and retrying flush', { encryptedFileName, backupSwapName });
    } catch (cleanupErr) {
      // eslint-disable-next-line no-console -- the worker has no Logger (it cannot reach the app's); the worker console is its log
      console.error('[mxdb-worker] OPFS flush failed; swap cleanup also failed', { encryptedFileName, error: (cleanupErr as Error)?.message ?? String(cleanupErr) });
      return false;
    }
    try {
      writable = await fh.createWritable({ keepExistingData: false });
    } catch (retryErr) {
      // eslint-disable-next-line no-console -- the worker has no Logger (it cannot reach the app's); the worker console is its log
      console.error('[mxdb-worker] OPFS flush failed again after swap cleanup — giving up', { encryptedFileName, error: (retryErr as Error)?.message ?? String(retryErr) });
      return false;
    }
  }

  try {
    await writable.write(iv);
    await writable.write(ciphertext);
  } finally {
    await writable.close();
  }
  return true;
}

/**
 * Opens an in-memory SQLite DB, loading and decrypting existing data from OPFS
 * when available.
 */
export async function openEncrypted(
  s3: Sqlite3,
  dbName: string,
  keyBytes: Uint8Array,
): Promise<{ db: OO1Db; cryptoKey: CryptoKey; encryptedFileName: string }> {
  const keyBuf: ArrayBuffer = keyBytes.buffer.slice(keyBytes.byteOffset, keyBytes.byteOffset + keyBytes.byteLength) as ArrayBuffer;
  const cryptoKey = await crypto.subtle.importKey('raw', keyBuf, 'AES-GCM', false, ['encrypt', 'decrypt']);
  const encryptedFileName = `${dbName}.enc`;

  const existingBytes = isOpfsAvailable()
    ? await readAndDecryptOpfs(cryptoKey, encryptedFileName)
    : undefined;

  const db = new s3.oo1.DB(':memory:', 'ct');

  if (existingBytes != null) {
    // Load the decrypted bytes into the in-memory DB via sqlite3_deserialize.
    // SQLITE_DESERIALIZE_FREEONCLOSE (1) — SQLite frees the buffer on close.
    // SQLITE_DESERIALIZE_RESIZEABLE (2) — buffer can grow for writes.
    const pData = s3.wasm.allocFromTypedArray(existingBytes);
    const rc: number = s3.capi.sqlite3_deserialize(
      db.pointer!, 'main', pData,
      existingBytes.byteLength, existingBytes.byteLength,
      1 | 2, // FREEONCLOSE | RESIZEABLE
    );
    if (rc !== 0) {
      s3.wasm.dealloc(pData);
      throw new Error(`sqlite3_deserialize failed with code ${rc}`);
    }
  }

  return { db, cryptoKey, encryptedFileName };
}

/** The database's size in bytes, for diagnostics (page count × page size — no export). */
export function databaseSizeBytes(database: OO1Db): number {
  try {
    const pageCount = Number(database.selectValue('PRAGMA page_count') ?? 0);
    const pageSize = Number(database.selectValue('PRAGMA page_size') ?? 0);
    return pageCount * pageSize;
  } catch {
    return -1; // diagnostics only: never let reading the size fail the caller
  }
}

// ─── REGEXP custom function ───────────────────────────────────────────────────

export function registerRegexp(_s3: Sqlite3, database: OO1Db) {
  database.createFunction('regexp', (_ctx: number, pattern: SqlValue, value: SqlValue) => {
    // Only text matches, as in MongoDB: RegExp.test would read a missing field as the text "null".
    if (typeof value !== 'string') return 0;
    try {
      return new RegExp(String(pattern)).test(value) ? 1 : 0;
    } catch {
      return 0;
    }
  }, { arity: 2 });
}

// ─── Web Lock helpers ─────────────────────────────────────────────────────────

/**
 * Acquires an exclusive Web Lock named `mxdb-db-${dbName}`.
 * Returns `true` if acquired (or if Locks API is unavailable / already held).
 * Returns `false` if another context already holds the lock.
 */
export function acquireDbLock(dbName: string, lockRef: LockRef): Promise<boolean> {
  if (lockRef.release != null || typeof navigator === 'undefined' || navigator.locks == null) {
    // [LOCK-DIAG] fast-true path — either this context already holds the lock, or the Locks API is unavailable.
    // eslint-disable-next-line no-console -- [LOCK-DIAG] lock diagnostics; the worker has no Logger, so the worker console is its log
    console.warn('[LOCK-DIAG] acquireDbLock fast-true', { t: Date.now(), dbName, alreadyHeldByThisContext: lockRef.release != null }); // [LOCK-DIAG]
    return Promise.resolve(true);
  }
  return new Promise(resolve => {
    navigator.locks.request(`mxdb-db-${dbName}`, { ifAvailable: true }, lock => {
      if (lock == null) {
        // eslint-disable-next-line no-console -- [LOCK-DIAG] lock diagnostics; the worker has no Logger, so the worker console is its log
        console.warn('[LOCK-DIAG] acquireDbLock UNAVAILABLE — held by another context (ifAvailable=false)', { t: Date.now(), dbName }); // [LOCK-DIAG]
        resolve(false); return Promise.resolve();
      }
      let release!: () => void;
      const held = new Promise<void>(r => { release = r; });
      lockRef.release = release;
      // eslint-disable-next-line no-console -- [LOCK-DIAG] lock diagnostics; the worker has no Logger, so the worker console is its log
      console.warn('[LOCK-DIAG] acquireDbLock ACQUIRED via navigator.locks', { t: Date.now(), dbName }); // [LOCK-DIAG]
      resolve(true);
      return held;
    });
  });
}

export function releaseDbLock(lockRef: LockRef): void {
  // eslint-disable-next-line no-console -- [LOCK-DIAG] lock diagnostics; the worker has no Logger, so the worker console is its log
  console.warn('[LOCK-DIAG] releaseDbLock', { t: Date.now(), wasHeld: lockRef.release != null }); // [LOCK-DIAG]
  lockRef.release?.();
  lockRef.release = null;
}
