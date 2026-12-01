import type { DataFilters, DataResponse, Logger } from '@anupheaus/common';
import { bind, DataSorts, Error as CommonError, InternalError, is, type Record } from '@anupheaus/common';
import type { MXDBCollectionConfig, MXDBCollectionIndex } from '../../../common';
import { configRegistry, type MongoDocOf, type MXDBCollection, type QueryProps, type DistinctProps } from '../../../common';
import type { ClientSession, Collection, Db, Document, Filter, IndexDescriptionInfo, Sort, WithId } from 'mongodb';
import { dbUtils } from './db-transforms';
import { useAuthentication } from '@anupheaus/nexus/server';
import { DateTime } from 'luxon';
import { auditor } from '../../../common';
import type { AnyAuditOf, ServerAuditOf } from '../../../common';
import { AuditEntryType } from '../../../common/auditor';
import { normaliseFilterConditions } from '../../../common/filters';
import { toServerAuditOf } from '../../audit/toServerAuditOf';
import { compactServerAudit } from '../../audit/compactServerAudit';
import { MXDB_SYSTEM_USER_ID } from '../../audit/systemUserId';
import { hashRecord } from '../../../common/auditor/hash';
import { runBeforeUpsertHook } from '../../collections/runBeforeUpsertHook';
import { runBeforeDeleteHook } from '../../collections/runBeforeDeleteHook';
import { getCollectionExtensions } from '../../collections/extendCollection';
import { runInWriteLock } from '../../collections/runInWriteLock';
import { getSlowQueryThresholdMs } from './slowQueryThreshold';
import { redactMongoErrorMessage } from './redactMongoErrorMessage';
import { directWriteEntryFor } from './directWriteEntry';
import { carriesChange } from './carriesChange';

const slowFilterParseThreshold = 1000;

/** How many times a change written without mxdb is read and recorded again when its history keeps changing meanwhile. */
const DIRECT_WRITE_RECORD_ATTEMPTS = 3;

const SORT_ASCENDING = 1;
const SORT_DESCENDING = -1;

/** MongoDB sort document; key order is significant (earlier keys sort first). */
interface MongoSortSpec {
  [field: string]: typeof SORT_ASCENDING | typeof SORT_DESCENDING;
}

/**
 * Makes a query's result order deterministic so offset/limit pages never overlap or skip records:
 * with no requested sort, natural (insertion) order is used; otherwise `_id` is appended as a final
 * tie-breaker (unless the caller already sorts on it) so records with equal sort keys keep a fixed order.
 */
function withStableOrder(sort: MongoSortSpec | undefined): Sort {
  if (sort == null) return { $natural: SORT_ASCENDING };
  if ('_id' in sort) return sort;
  return { ...sort, _id: SORT_ASCENDING };
}

/**
 * Recursively translates a filter value into its MongoDB form: `id` keys become `_id` and Luxon
 * `DateTime`s become native `Date`s. Recurses into arrays too, so values inside logical operators
 * (`$or`/`$and`/`$nor`) and array operators (`$in`/`$nin`/`$all`) are translated as well — otherwise
 * `{ $or: [{ id: 'a' }] }` would query a non-existent `id` field and silently match nothing.
 * Returns new objects/arrays; the caller's filters are never mutated.
 */
function toMongoFilterValue(value: unknown): unknown {
  if (DateTime.isDateTime(value)) return value.toJSDate();
  if (Array.isArray(value)) return value.map(toMongoFilterValue);
  if (!is.plainObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, nestedValue]) => [
    key === 'id' ? '_id' : key,
    toMongoFilterValue(nestedValue),
  ]));
}

/**
 * A filter matching the document with this id. The driver's `Filter` cannot see through `MongoDocOf`'s `id` → `_id`
 * remapping for a generic record type, so the shape is asserted here once rather than at every call.
 */
function byId<T extends Document>(id: string): Filter<T> {
  return { _id: id } as Filter<T>;
}

/** A filter matching the documents with any of these ids (see `byId`). */
function byIds<T extends Document>(ids: string[]): Filter<T> {
  return { _id: { $in: ids } } as Filter<T>;
}

/** The fields of a (usually MongoDB driver) error that are worth logging; any of them may be missing. */
interface MongoErrorFields {
  name?: unknown;
  message?: unknown;
  code?: unknown;
  codeName?: unknown;
  errorLabels?: unknown;
  stack?: unknown;
  hasErrorLabel?: (label: string) => boolean;
}

/** MongoDB error code returned by `createCollection` when the namespace already exists. */
const NAMESPACE_EXISTS_ERROR_CODE = 48;

interface MongoErrorDetails {
  name?: string;
  message: string;
  code?: unknown;
  codeName?: unknown;
}

/**
 * Extracts the useful fields of a (usually MongoDB driver) error. Native errors serialise to `{}` in
 * log meta because their fields are not enumerable, which would hide the real cause.
 */
function describeMongoError(error: unknown): MongoErrorDetails {
  if (!(error instanceof globalThis.Error)) return { message: String(error) };
  const { code, codeName } = error as { code?: unknown; codeName?: unknown };
  return { name: error.name, message: error.message, code, codeName };
}

/** Common errors are serialised (with their meta) by the logger; anything else is reduced to its details. */
function toLoggableError(error: unknown): CommonError | MongoErrorDetails {
  return error instanceof CommonError ? error : describeMongoError(error);
}

// Transient failure retry config (per-record)
const SYNC_RETRY_BASE_DELAY_MS = 100;
const SYNC_RETRY_MAX_DELAY_MS = 2_000;
const SYNC_MAX_RETRIES = 20;

export interface SyncWriteResult {
  id: string;
  /** Set when write permanently failed after all retries. */
  error?: string;
  /** Set when the record was already stored exactly as given, so nothing was written (neither the record nor its audit). */
  isUnchanged?: boolean;
  /**
   * Set (with `error`) when an upsert was merged against a history read before the record was deleted, so it does not
   * hold the stored Deleted entry and was not written (sc-5480). The client sends it again and is merged with the delete.
   */
  isMergedBeforeDelete?: boolean;
}

/** The `error` of a {@link SyncWriteResult} whose upsert was merged before a delete it does not know of. */
export const MERGED_BEFORE_DELETE_ERROR = 'The record was deleted while this change was being merged.';

export interface DbCollectionSyncProps<RecordType extends Record> {
  updated: RecordType[];
  updatedAudits: AnyAuditOf<RecordType>[];
  removedIds: string[];
}

export interface UpsertProps {
  resetAudit?: boolean;
}

export interface DeleteProps<RT extends Record = Record> {
  clearAudit?: boolean;
  /** When removing without clearing audit, supply live rows to persist on delete entries (see {@link ServerDbCollection.remove}). */
  deleteSnapshots?: { [recordId: string]: RT };
}

interface Props<RecordType extends Record> {
  getDb(): Promise<Db>;
  collection: MXDBCollection<RecordType>;
  collectionNames: Promise<Set<string>>;
  logger: Logger;
  /** Hook to register an active ClientSession with the owning ServerDb so it can be aborted on shutdown. */
  registerSession?(session: ClientSession): () => void;
}

/**
 * Mongo codes that mean the target is being removed, not that configuration went wrong.
 *
 * `DatabaseDropPending` (215) comes back while a drop is in progress, `NamespaceNotFound` (26) once
 * the database or collection has gone, and `IndexBuildAborted` (276) when a drop cancels an index
 * build. Configuration runs in the background, so a caller dropping the database is entitled to cut
 * across it — the schema still being built is about to cease existing.
 */
const TEARDOWN_ERROR_CODES = new Set([215, 26, 276]);

/**
 * Whether `error` is Mongo reporting that the target is going away, at any depth.
 *
 * The chain has to be walked: these surface wrapped, as an InternalError carrying the driver's error
 * under `meta.cause` ("Unable to update change stream settings for X" with a MongoServerError
 * inside), so reading only `error.code` misses nearly all of them.
 */
function isTeardownError(error: unknown, depth = 0): boolean {
  if (error == null || typeof error !== 'object' || depth > 5) return false;
  const { code, cause, meta } = error as { code?: unknown; cause?: unknown; meta?: { cause?: unknown } };
  if (typeof code === 'number' && TEARDOWN_ERROR_CODES.has(code)) return true;
  return isTeardownError(cause, depth + 1) || isTeardownError(meta?.cause, depth + 1);
}

export class ServerDbCollection<RecordType extends Record = Record> {
  constructor({ getDb, collection, collectionNames, logger, registerSession }: Props<RecordType>) {
    this.#getDb = getDb;
    this.#collection = collection;
    this.#collectionNames = collectionNames;
    this.#config = configRegistry.getOrError(collection);
    this.#logger = logger.createSubLogger(collection.name);
    this.#registerSession = registerSession;
    this.#collectionCreations = new Map();
    // Configuration runs in the background: writes do not depend on it succeeding, so a failure is
    // logged rather than thrown, and the settled promise is kept so it can never surface as an
    // unhandled rejection. It is retained (rather than discarded with `void`) so a caller tearing the
    // database down can wait for it — see `whenConfigured`.
    this.#configured = this.#configure().catch(error => {
      // A drop that lands mid-configuration is normal teardown, not a fault — see isTeardownError.
      const level = isTeardownError(error) ? 'debug' : 'error';
      this.#logger[level]('Failed to configure collection', { collectionName: this.#collection.name, error: toLoggableError(error) });
    });
  }

  #getDb: () => Promise<Db>;
  /** Resolves when this collection's background configuration has settled, successfully or not. */
  #configured: Promise<void>;
  #registerSession?: (session: ClientSession) => () => void;
  #collectionNames: Promise<Set<string>>;
  /**
   * In-flight `createCollection` calls by name. On a brand-new database the background configuration and
   * the first writes all ask for the same missing collections at once; they must all await the one
   * creation, otherwise a caller can use (e.g. `collMod`) a collection that does not exist yet.
   */
  #collectionCreations: Map<string, Promise<Collection<Document>>>;
  #collection: MXDBCollection<RecordType>;
  #config: MXDBCollectionConfig;
  #logger: Logger;

  public get name() { return this.#collection.name; }

  public get collection() { return this.#collection; }

  public async get(id: string): Promise<RecordType | undefined>;
  public async get(ids: string[]): Promise<RecordType[]>;
  @bind
  public async get(ids: string | string[]): Promise<RecordType | RecordType[] | undefined> {
    const collection = await this.#getCollection();
    const isArray = Array.isArray(ids);
    const justIds = isArray ? ids : [ids];
    const docs = (await collection.find(byIds(justIds)).toArray()).mapWithoutNull(dbUtils.deserialize);
    return isArray ? docs : docs[0];
  }

  public async getAudit(id: string): Promise<ServerAuditOf<RecordType> | undefined>;
  public async getAudit(ids: string[]): Promise<ServerAuditOf<RecordType>[]>;
  @bind
  public async getAudit(ids: string | string[]): Promise<ServerAuditOf<RecordType> | ServerAuditOf<RecordType>[] | undefined> {
    // A collection that keeps no audit has none to read — not even a leftover audit collection from before it was
    // switched to `disableAudit`, whose tombstones would disagree with `getAuditIds` (sc-612).
    if (this.#config.disableAudit === true) return Array.isArray(ids) ? [] : undefined;
    const collection = await this.#getAuditCollection();
    const isArray = Array.isArray(ids);
    const justIds = isArray ? ids : [ids];
    const docs = (await collection.find(byIds(justIds)).toArray()).mapWithoutNull(dbUtils.deserialize) as ServerAuditOf<RecordType>[];
    return isArray ? docs : docs[0];
  }

  /**
   * Cheap projection of the stored `_meta` for the given ids — the content hash (and audit anchor) WITHOUT
   * deserialising the whole record. Used by the C2S sync meta fast-path to confirm a client is already
   * up to date by comparing hashes. Docs with no stored `_meta.hash` (e.g. written before this existed)
   * are omitted, so the caller falls back to a full retrieve for them.
   */
  @bind
  public async getMeta(ids: string[]): Promise<{ id: string; hash: string; lastAuditEntryId?: string }[]> {
    if (ids.length === 0) return [];
    const collection = await this.#getCollection();
    const docs = await collection.find(byIds(ids), { projection: { _meta: 1 } }).toArray();
    const result: { id: string; hash: string; lastAuditEntryId?: string }[] = [];
    for (const doc of docs) {
      const meta = (doc as { _meta?: { hash?: string; lastAuditEntryId?: string } })._meta;
      if (meta?.hash == null) continue;
      result.push({ id: String(doc._id), hash: meta.hash, lastAuditEntryId: meta.lastAuditEntryId });
    }
    return result;
  }

  @bind
  public async find(filters: DataFilters<RecordType>): Promise<RecordType | undefined> {
    const collection = await this.#getCollection();
    const mongoFilters = this.#parseFilters(filters);
    const doc = await collection.findOne(mongoFilters ?? {});
    if (doc == null) return;
    return dbUtils.deserialize(doc);
  }

  @bind
  public async query(request?: QueryProps<RecordType>): Promise<DataResponse<RecordType>> {
    const collection = await this.#getCollection();
    request = this.#formatRequest(request);
    if (request == null) {
      const startTime = performance.now();
      const rawDocs = await collection.find().sort({ $natural: 1 }).toArray();
      const endTime = performance.now();
      if (endTime - startTime >= getSlowQueryThresholdMs()) this.#logger.warn('Slow query (full scan)', {
        collectionName: collection.collectionName,
        durationMs: Math.round(endTime - startTime),
        recordCount: rawDocs.length,
      });
      const data = rawDocs.mapWithoutNull(dbUtils.deserialize);
      return { data, total: data.length };
    } else {
      // Every filter that is there is read — a non-object (`true`, `''`) too, which the whitelist turns into "nothing".
      const filters = request.filters != null ? (() => {
        const startTime = performance.now();
        const result = this.#parseFilters(request!.filters);
        const endTime = performance.now();
        if (endTime - startTime >= slowFilterParseThreshold) this.#logger.warn('Slow filter parse', {
          collectionName: collection.collectionName,
          durationMs: Math.round(endTime - startTime),
          filterKeyCount: Object.keys(request!.filters ?? {}).length,
        });
        return result;
      })() : undefined;

      const offset = request.pagination?.offset ?? undefined;
      const limit = request.pagination?.limit;
      const sort = this.#parseSorts(request.sorts);
      const startTime = performance.now();
      const rawDocs = await collection.find(filters ?? {}, { sort: withStableOrder(sort), skip: offset, limit }).toArray();
      const endTime = performance.now();
      if (endTime - startTime >= getSlowQueryThresholdMs()) this.#logger.warn('Slow query', {
        collectionName: collection.collectionName,
        durationMs: Math.round(endTime - startTime),
        recordCount: rawDocs.length,
        hasFilters: filters != null,
        hasSort: sort != null,
        limit,
        offset,
      });
      const data = rawDocs.mapWithoutNull(dbUtils.deserialize);
      let total = data.length;
      if (request.getAccurateTotal === true) total = await collection.countDocuments(filters);
      return { data, total, offset, limit };
    }
  }

  /**
   * The ids of the stored records matching `filters`, projected from `_id` alone — no record is fetched or
   * deserialised. For checks that only need to know which records match (e.g. the read gate on the sync path).
   */
  @bind
  public async queryIds(filters: DataFilters<RecordType>): Promise<string[]> {
    const collection = await this.#getCollection();
    const docs = await collection.find(this.#parseFilters(filters) ?? {}, { projection: { _id: 1 } }).toArray();
    return docs.map(({ _id }) => String(_id));
  }

  /**
   * Of `ids`, those with a stored audit — every record the server has ever held, INCLUDING deleted ones (a
   * delete keeps the audit as a tombstone). Projected from `_id` alone. Always empty for a collection with
   * `disableAudit`, which keeps no audit (and so no tombstones); its audit collection is never created here.
   */
  @bind
  public async getAuditIds(ids: string[]): Promise<string[]> {
    if (this.#config.disableAudit === true || ids.length === 0) return [];
    const collection = await this.#getAuditCollection();
    const docs = await collection.find(byIds(ids), { projection: { _id: 1 } }).toArray();
    return docs.map(({ _id }) => String(_id));
  }

  @bind
  public async getAll(): Promise<RecordType[]> {
    const collection = await this.#getCollection();
    return (await collection.find().toArray()).mapWithoutNull(dbUtils.deserialize);
  }

  /**
   * Resolves once this collection's background configuration (collection + audit twin creation,
   * `collMod` for change-stream pre/post images, index builds) has settled.
   *
   * Never rejects: a configuration failure is logged, because writes do not depend on it. Await this
   * before dropping or closing the database, or the outstanding DDL is refused mid-flight with
   * `DatabaseDropPending` / `NamespaceNotFound`.
   */
  public get whenConfigured(): Promise<void> { return this.#configured; }

  public async upsert(record: RecordType, props?: UpsertProps): Promise<void>;
  public async upsert(records: RecordType[], props?: UpsertProps): Promise<void>;
  @bind
  public async upsert(records: RecordType | RecordType[], { resetAudit = false }: UpsertProps = {}): Promise<void> {
    const collection = await this.#getCollection();
    const incoming = Array.isArray(records) ? records : [records];
    if (incoming.length === 0) return;
    // The stored records, the hook's judgement, the save and its history happen under the collection's write lock (sc-2402).
    await runInWriteLock(this.#collection, async () => {
      const existingRecords = await this.get(incoming.ids());
      const changing = resetAudit ? incoming : incoming.filter(record => {
        const existing = existingRecords.findById(record.id);
        return existing == null || !is.deepEqual(existing, record);
      });
      if (changing.length === 0) return;
      // Only records that are actually changing reach the hook; it may amend them before they are written.
      // A server-side write has no client to tell, so the hook's amendment notes are not used here.
      const { records: toWrite } = await runBeforeUpsertHook({ collection: this.#collection, records: changing, existingRecords });
      const docs = await Promise.all(toWrite.map(record => dbUtils.serializeWithMeta(record)));
      const writeRecords = async (session?: ClientSession) => {
        const result = await collection.bulkWrite(
          toWrite.map((record, index) => ({ replaceOne: { replacement: docs[index]!, filter: byId(record.id), upsert: true } })),
          session ? { session } : undefined,
        );
        if (!result.isOk()) throw new InternalError('Bulk write failed - result is not as expected');
        const upsertedCount = result.matchedCount + result.upsertedCount;
        if (upsertedCount !== toWrite.length) throw new InternalError(`Upsert failed - expected ${toWrite.length}, got ${upsertedCount}`);
      };
      if (this.#config.disableAudit === true) return writeRecords();
      // The history is part of the write (sc-5480): stored with the records in one transaction, before the lock is
      // released and before upsert resolves, so the sync never judges a record by a history that is not there yet.
      const audits = await this.#createUpsertAudits(existingRecords, toWrite, { resetAudit });
      await this.#inTransaction(async session => {
        await writeRecords(session);
        await this.#writeAuditRecords(audits, session);
      });
    });
  }

  public async remove(id: string, props?: DeleteProps<RecordType>): Promise<void>;
  public async remove(ids: string[], props?: DeleteProps<RecordType>): Promise<void>;
  @bind
  public async remove(ids: string | string[], { clearAudit = false, deleteSnapshots: passedSnapshots }: DeleteProps<RecordType> = {}): Promise<void> {
    const collection = await this.#getCollection();
    const recordIds = Array.isArray(ids) ? ids : [ids];
    // The hook's judgement, the delete and its Deleted history entry happen under the collection's write lock (sc-2402).
    await runInWriteLock(this.#collection, async () => {
      // Runs while the records are still stored, so the hook can read what is about to be deleted.
      await runBeforeDeleteHook({ collection: this.#collection, recordIds, getStoredIds: async idsToCheck => (await this.get(idsToCheck)).ids() });
      const deleteRecords = async (session?: ClientSession) => {
        const result = await collection.deleteMany(byIds(recordIds), session ? { session } : undefined);
        if (!result.acknowledged) throw new InternalError('Delete failed');
      };
      if (this.#config.disableAudit === true) return deleteRecords();
      let deleteSnapshots: { [recordId: string]: RecordType } | undefined = passedSnapshots;
      if (!clearAudit && deleteSnapshots == null) {
        const fetched = await this.get(recordIds);
        deleteSnapshots = Object.fromEntries(fetched.map(r => [r.id, r] as const));
      }
      // A remove is not finished until its Deleted entry is stored (sc-5480): the sync refuses a resent old copy by that
      // entry, so it is written with the delete in one transaction — both or neither — before the lock is released.
      const existingAuditRecords = await this.#getAuditRecords(recordIds);
      const auditCollection = await this.#getAuditCollection();
      await this.#inTransaction(async session => {
        await deleteRecords(session);
        if (clearAudit) {
          await auditCollection.deleteMany({ _id: { $in: recordIds } }, { session });
        } else {
          await this.#writeAuditRecords(existingAuditRecords.map(auditRecord => auditor.delete(auditRecord)), session, { deleteSnapshots });
        }
      });
    });
  }

  /**
   * Records in the history of each of `ids` a change written to the stored record without mxdb (a fix by hand, a
   * migration) that its history has not seen, as one entry attributed to `MXDB_DIRECT_WRITE_USER_ID` and dated now
   * (sc-5449). A later edit is laid over the record its history rebuilds, so without this the next edit made in the app or
   * on a device would undo the change. Records whose history already ends in the stored record are left alone, so calling
   * it for a record mxdb wrote changes nothing.
   *
   * Runs under the collection's write lock, and each history is written only if it is still the one read (no write
   * landed in between); one that changed is read again. A failure is logged and left: the next edit records the change
   * itself (`clientToServerSyncAction`, `upsert`).
   */
  @bind
  public async recordDirectWrites(ids: string[]): Promise<void> {
    if (this.#config.disableAudit === true || ids.length === 0) return;
    let pendingIds = ids;
    for (let attempt = 1; attempt <= DIRECT_WRITE_RECORD_ATTEMPTS && pendingIds.length > 0; attempt++) {
      pendingIds = await runInWriteLock(this.#collection, () => this.#recordDirectWritesOf(pendingIds));
    }
    if (pendingIds.length > 0) this.#logger.warn('[ServerDb] could not record a change written without mxdb: its history kept changing', { collectionName: this.name, recordIds: pendingIds });
  }

  /** One pass of {@link recordDirectWrites}; returns the ids whose history changed while it was being written. */
  async #recordDirectWritesOf(ids: string[]): Promise<string[]> {
    const [storedRecords, audits, auditCollection] = await Promise.all([this.get(ids), this.#getAuditRecords(ids), this.#getAuditCollection()]);
    const changedIds = await audits.mapAsync(async audit => {
      const storedRecord = storedRecords.findById(audit.id);
      if (storedRecord == null) return;
      const entries = auditor.entriesOf(audit);
      const directWriteEntry = directWriteEntryFor({ entries, storedRecord, generateEntryId: auditor.generateUlidAfter, logger: this.#auditLogger(audit.id, 'direct write') });
      if (directWriteEntry == null) return;
      const updatedAudit = compactServerAudit({ id: audit.id, entries: [...audit.entries, directWriteEntry] }, this.#logger);
      const lastEntryId = auditor.getLastEntryId(audit) ?? '';
      // Written only over the history that was read: same number of entries, same newest one.
      const unchanged = { $expr: { $and: [{ $eq: [{ $size: '$entries' }, entries.length] }, { $eq: [{ $max: '$entries.id' }, lastEntryId] }] } };
      const { matchedCount } = await auditCollection.replaceOne(
        { ...byId<MongoDocOf<ServerAuditOf<RecordType>>>(audit.id), ...unchanged },
        dbUtils.serialize(updatedAudit as unknown as RecordType) as MongoDocOf<ServerAuditOf<RecordType>>,
      );
      if (matchedCount === 0) return audit.id;
      this.#logger.info('[ServerDb] recorded a change written without mxdb in the record\'s history', { collectionName: this.name, recordId: audit.id, entryId: directWriteEntry.id });
    });
    return changedIds.removeNull();
  }

  @bind
  public async distinct({ field, filters, sorts }: DistinctProps<RecordType>): Promise<RecordType[]> {
    const collection = await this.#getCollection();
    const mongoFilters = this.#parseFilters(filters);
    const mongoSorts = this.#parseSorts(sorts);
    const records = await collection.aggregate<WithId<MongoDocOf<RecordType>>>([
      mongoFilters == null ? undefined : { $match: mongoFilters },
      { $group: { doc: { $first: '$$ROOT' }, _id: `$${field.toString()}` } },
      { $replaceRoot: { newRoot: '$doc' } },
      mongoSorts == null ? undefined : { $sort: mongoSorts },
    ].removeNull()).toArray();
    return records.mapWithoutNull(dbUtils.deserialize);
  }

  @bind
  public async count(): Promise<number> {
    const collection = await this.#getCollection();
    return await collection.countDocuments();
  }

  @bind
  public async clear() {
    const collection = await this.#getCollection();
    const extensions = getCollectionExtensions(this.#collection);
    // The hook's judgement and the clear happen under the collection's write lock (sc-2402).
    await runInWriteLock(this.#collection, async () => {
      await extensions?.onBeforeClear?.({ collectionName: this.name });
      await collection.deleteMany();
    });
    if (this.#config.disableAudit !== true) this.#clearAudit();
    await extensions?.onAfterClear?.({ collectionName: this.name });
  }

  /**
   * Per-record transactional writes with per-record retry.
   *
   * Each record (upsert or delete) is written in its own MongoDB transaction so a
   * permanent failure on one record does not abort the others. Transient failures
   * are retried up to SYNC_MAX_RETRIES times with exponential backoff.
   *
   * Returns a result per id — `error` is set for permanently failed records.
   */
  public async sync({ updated, updatedAudits, removedIds }: DbCollectionSyncProps<RecordType>): Promise<SyncWriteResult[]> {
    const db = await this.#getDb();

    // Per-record upserts — run in parallel. Each record owns its own session and
    // transaction; the inner try/catch MUST resolve to a SyncWriteResult rather than
    // reject so a single bad record does not fail the entire batch.
    const upsertResults = await Promise.all(updated.map(async (record): Promise<SyncWriteResult> => {
      const recordSyncT0 = performance.now();
      const audit = updatedAudits.find(a => a.id === record.id);
      const session = db.client.startSession();
      const unregister = this.#registerSession?.(session);
      let txnAttempts = 0;
      let lastWriteRecordsMs = 0;
      let lastWriteAuditMs = 0;
      let isUnchanged = false;
      let isMergedBeforeDelete = false;
      try {
        await this.#withRecordRetry(record.id, async () => {
          const wtT0 = performance.now();
          await session.withTransaction(async () => {
            txnAttempts += 1;
            // Merged with a history read before the record was deleted (sc-5480): storing it would bring the record back.
            isMergedBeforeDelete = audit != null && await this.#missesAStoredDelete(record.id, audit, session);
            if (isMergedBeforeDelete) return;
            // A write that changes nothing the server holds (the same value sent again, or a change a hook put back) is
            // not stored: its entries would only grow the record's history. A late change already overwritten is stored.
            isUnchanged = await this.#isStoredAsIs(record, audit, session);
            if (isUnchanged) return;
            const writeRecT0 = performance.now();
            await this.#writeRecords([record], session, new Map([[record.id, audit ? auditor.getLastEntryId(audit) : undefined]]));
            lastWriteRecordsMs = Math.round(performance.now() - writeRecT0);
            if (audit) {
              const writeAudT0 = performance.now();
              await this.#writeAuditRecords([audit], session);
              lastWriteAuditMs = Math.round(performance.now() - writeAudT0);
            }
          });
          const wtMs = Math.round(performance.now() - wtT0);
          if (wtMs >= 2_000 || txnAttempts > 1) {
            this.#logger.warn('[sync] slow/retried upsert txn', {
              collection: this.#collection.name, recordId: record.id, attempts: txnAttempts, wtMs, writeRecMs: lastWriteRecordsMs, writeAudMs: lastWriteAuditMs,
            });
          }
        });
        const recordSyncMs = Math.round(performance.now() - recordSyncT0);
        if (recordSyncMs >= 2_000) {
          this.#logger.warn('[sync] slow upsert', { collection: this.#collection.name, recordId: record.id, durationMs: recordSyncMs, txnAttempts });
        }
        if (isMergedBeforeDelete) {
          this.#logger.warn('[sync] upsert merged before a delete — not stored; the client sends it again and is told of the delete', { collection: this.#collection.name, recordId: record.id });
          return { id: record.id, error: MERGED_BEFORE_DELETE_ERROR, isMergedBeforeDelete };
        }
        return isUnchanged ? { id: record.id, isUnchanged } : { id: record.id };
      } catch (err) {
        this.#logger.error('Permanent write failure (upsert)', {
          collectionName: this.#collection.name,
          recordId: record.id,
          txnAttempts,
          error: redactMongoErrorMessage(err instanceof Error ? err.message : String(err)),
          stack: err instanceof Error ? redactMongoErrorMessage(err.stack ?? '') : undefined,
        });
        return { id: record.id, error: err instanceof Error ? err.message : String(err) };
      } finally {
        unregister?.();
        const endT0 = performance.now();
        await session.endSession();
        const endMs = Math.round(performance.now() - endT0);
        if (endMs >= 500) this.#logger.warn('[sync] slow session.endSession (upsert)', { recordId: record.id, ms: endMs });
      }
    }));

    // Per-record deletes — same parallel pattern. Sequential after upserts so that if
    // the same id accidentally appears in both lists (shouldn't, by contract) the
    // delete still lands last.
    const liveCollection = await this.#getCollection();
    const deleteResults = await Promise.all(removedIds.map(async (id): Promise<SyncWriteResult> => {
      const deleteSyncT0 = performance.now();
      const audit = updatedAudits.find(a => a.id === id);
      const session = db.client.startSession();
      const unregister = this.#registerSession?.(session);
      let txnAttempts = 0;
      try {
        await this.#withRecordRetry(id, async () => {
          const wtT0 = performance.now();
          await session.withTransaction(async () => {
            txnAttempts += 1;
            const doc = await liveCollection.findOne(byId(id), { session });
            const live = doc == null ? undefined : (dbUtils.deserialize(doc) as RecordType);
            await liveCollection.deleteOne(byId(id), { session });
            if (audit) {
              await this.#writeAuditRecords([audit], session, {
                deleteSnapshots: live != null ? { [id]: live } : undefined,
              });
            }
          });
          const wtMs = Math.round(performance.now() - wtT0);
          if (wtMs >= 2_000 || txnAttempts > 1) {
            this.#logger.warn('[sync] slow/retried delete txn', { collection: this.#collection.name, recordId: id, attempts: txnAttempts, wtMs });
          }
        });
        const deleteSyncMs = Math.round(performance.now() - deleteSyncT0);
        if (deleteSyncMs >= 2_000) {
          this.#logger.warn('[sync] slow delete', { collection: this.#collection.name, recordId: id, durationMs: deleteSyncMs, txnAttempts });
        }
        return { id };
      } catch (err) {
        this.#logger.error('Permanent write failure (delete)', {
          collectionName: this.#collection.name,
          recordId: id,
          txnAttempts,
          error: redactMongoErrorMessage(err instanceof Error ? err.message : String(err)),
          stack: err instanceof Error ? redactMongoErrorMessage(err.stack ?? '') : undefined,
        });
        return { id, error: err instanceof Error ? err.message : String(err) };
      } finally {
        unregister?.();
        const endT0 = performance.now();
        await session.endSession();
        const endMs = Math.round(performance.now() - endT0);
        if (endMs >= 500) this.#logger.warn('[sync] slow session.endSession (delete)', { recordId: id, ms: endMs });
      }
    }));

    return [...upsertResults, ...deleteResults];
  }

  /** Retry a per-record write for transient I/O failures with exponential backoff. */
  async #withRecordRetry(recordId: string, fn: () => Promise<void>): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      const attemptT0 = performance.now();
      try {
        await fn();
        return;
      } catch (err) {
        const attemptMs = Math.round(performance.now() - attemptT0);
        // Extract as much detail as possible — plain `err` serialises to `{}` for many
        // Mongo errors because the enumerable fields aren't the useful ones.
        const errAny = err as MongoErrorFields | null | undefined;
        const errDetails = {
          name: errAny?.name,
          message: redactMongoErrorMessage(String(errAny?.message ?? err)),
          code: errAny?.code,
          codeName: errAny?.codeName,
          errorLabels: errAny?.errorLabels,
          hasErrorLabel: typeof errAny?.hasErrorLabel === 'function'
            ? { TransientTransactionError: errAny.hasErrorLabel('TransientTransactionError'), UnknownTransactionCommitResult: errAny.hasErrorLabel('UnknownTransactionCommitResult') }
            : undefined,
          stack: redactMongoErrorMessage(String(errAny?.stack ?? '')),
        };
        // Session-ended errors are NOT retryable. They occur when graceful shutdown's
        // drain timeout fires `session.endSession()` on in-flight transactions: every
        // parallel `sync()` call wakes up to find its session dead. Because `startSession`
        // is called once outside this retry loop, retrying with the same dead session
        // would fail immediately for all 20 attempts and waste ~2s of shutdown deadline.
        // Throw immediately so the action surfaces the error to the client; the C2S
        // pipeline will resend on reconnect. (Observed in stress logs as
        // "MongoBulkWriteError: Cannot use a session that has ended" floods at the exact
        // moment the server starts force-aborting stuck sessions during restart.)
        const isSessionEnded = errAny?.name === 'MongoExpiredSessionError'
          || /Cannot use a session that has ended/i.test(String(errAny?.message ?? ''));
        if (isSessionEnded) {
          this.#logger.warn('Session ended mid-write — not retryable (server shutting down?)', {
            collectionName: this.#collection.name, recordId, ...errDetails,
          });
          throw err;
        }
        if (attempt >= SYNC_MAX_RETRIES) {
          this.#logger.error('Final transient write failure after all retries', {
            collectionName: this.#collection.name, recordId, attempts: attempt, attemptMs, ...errDetails,
          });
          throw err;
        }
        const delayMs = Math.min(SYNC_RETRY_MAX_DELAY_MS, SYNC_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1));
        this.#logger.warn('Transient write failure — retrying', {
          collectionName: this.#collection.name, recordId,
          attempt, maxAttempts: SYNC_MAX_RETRIES, attemptMs, nextRetryMs: delayMs,
          ...errDetails,
        });
        await new Promise<void>(resolve => setTimeout(resolve, delayMs));
      }
    }
  }

  #parseFilters(filters: DataFilters<RecordType> | undefined) {
    if (filters == null) return undefined;
    // A field with no value means "missing" (null) and a broken operand matches nothing, as on the device. Said here
    // rather than left to the driver's own undefined handling, which the client's requests never reach (JSON drops the
    // key) and a driver option can change.
    return toMongoFilterValue(normaliseFilterConditions(filters)) as Filter<MongoDocOf<RecordType>>;
  }

  /**
   * Converts requested sorts into a MongoDB sort document (`{ field: 1 | -1 }`). A document — rather than
   * the driver's tuple-array form — is required because the same spec feeds both `find()` and an
   * aggregation `$sort` stage, and `$sort` only accepts a document with numeric directions.
   */
  #parseSorts(sorts: DataSorts<RecordType> | undefined): MongoSortSpec | undefined {
    const strictSorts = DataSorts.toArray(sorts);
    if (strictSorts.length === 0) return;
    return Object.fromEntries(strictSorts.map(([field, direction]) => [
      field === 'id' ? '_id' : String(field),
      direction === 'desc' ? SORT_DESCENDING : SORT_ASCENDING,
    ]));
  }

  async #getCollectionByName<R extends Record = RecordType>(name: string): Promise<Collection<MongoDocOf<R>>> {
    const db = await this.#getDb();
    const names = await this.#collectionNames;
    if (names.has(name)) return db.collection<MongoDocOf<R>>(name);
    const creation = this.#collectionCreations.get(name) ?? this.#createCollection(db, names, name);
    return await creation as unknown as Collection<MongoDocOf<R>>;
  }

  /**
   * Starts the single shared creation of a collection. The name is only recorded as existing once creation
   * succeeds; on failure the in-flight entry is dropped so a later caller retries rather than reusing the failure.
   */
  #createCollection(db: Db, names: Set<string>, name: string): Promise<Collection<Document>> {
    const creation = (async () => {
      try {
        const collection = await this.#createOrGetExistingCollection(db, name);
        names.add(name);
        return collection;
      } finally {
        this.#collectionCreations.delete(name);
      }
    })();
    this.#collectionCreations.set(name, creation);
    return creation;
  }

  /** The start-up list of collection names is a snapshot, so another process may have created it since. */
  async #createOrGetExistingCollection(db: Db, name: string): Promise<Collection<Document>> {
    try {
      return await db.createCollection(name);
    } catch (error) {
      if ((error as { code?: unknown }).code !== NAMESPACE_EXISTS_ERROR_CODE) throw error;
      return db.collection(name);
    }
  }

  async #getCollection() {
    return this.#getCollectionByName(this.#collection.name);
  }

  async #getAuditCollection() {
    return this.#getCollectionByName<ServerAuditOf<RecordType>>(`${this.#collection.name}_sync`);
  }

  /** Collects auditor warnings/errors into `sink` for corruption detection. Debug/info/silly are no-ops. */
  #auditLoggerThatCaptures(sink: string[]): Logger {
    const add = (msg: string) => {
      sink.push(msg);
    };
    const noop = () => { /* debug/info/silly are not corruption signals */ };
    const nest = (): Logger =>
      ({
        warn: add,
        info: noop,
        debug: noop,
        error: add,
        silly: noop,
        createSubLogger: nest,
      }) as unknown as Logger;
    return nest();
  }

  /** Maps auditor diagnostics to structured error logs for a record. */
  /**
   * Forwards the auditor's own warn/error/debug/info to the collection logger (replay, isAudit and
   * merge diagnostics), AT THE LEVEL THE AUDITOR CHOSE. `label` says which operation it came from.
   *
   * Deliberately level-preserving. An earlier variant funnelled every level into `logger.error`
   * under a "... failed" label, so an ordinary replay emitted three errors — 72 per run of one
   * integration suite, all of them "[auditor] replay start/done" and none an actual failure. That
   * buried the log and made a real audit error indistinguishable from a trace. The auditor calls
   * `error()`/`warn()` itself when something is genuinely wrong, so those still surface.
   */
  #auditLogger(recordId: string, label = 'auditor'): Logger {
    const emit = (level: 'warn' | 'error' | 'debug' | 'info') => (msg: string) => {
      this.#logger[level](label, { recordId, msg });
    };
    const nest = (): Logger =>
      ({
        warn: emit('warn'),
        error: emit('error'),
        debug: emit('debug'),
        info: emit('info'),
        silly: () => {},
        createSubLogger: nest,
      }) as unknown as Logger;
    return nest();
  }

  /**
   * Runs `write` in one transaction, so a record change and its history are stored together or not at all. The session is
   * registered with the owning ServerDb so shutdown can abort it, like the sync's.
   */
  async #inTransaction(write: (session: ClientSession) => Promise<void>): Promise<void> {
    const db = await this.#getDb();
    const session = db.client.startSession();
    const unregister = this.#registerSession?.(session);
    try {
      await session.withTransaction(() => write(session));
    } finally {
      unregister?.();
      await session.endSession();
    }
  }

  /** The history each written record's audit becomes; records whose history does not change are left out. */
  async #createUpsertAudits(existingRecords: RecordType[], records: RecordType[], { resetAudit = false }: UpsertProps = {}): Promise<AnyAuditOf<RecordType>[]> {
    const recordIds = records.ids();
    const existingAuditRecords = await this.#getAuditRecords(recordIds);
    const newAuditRecords = records.mapWithoutNull(record => {
      if (resetAudit) return auditor.createResetAuditFrom(record);

      let existingAuditRecord: AnyAuditOf<RecordType> | undefined = existingAuditRecords.findById(record.id);
      const existingRecord = existingRecords.findById(record.id);

      if (existingRecord != null && existingAuditRecord != null) {
        const auditErrors: string[] = [];
        const existingRecordFromAudit = auditor.createRecordFrom(
          existingAuditRecord,
          existingRecord ?? undefined,
          this.#auditLoggerThatCaptures(auditErrors),
        );

        if (auditErrors.length > 0) {
          this.#logger.warn('Audit replay had issues — resetting audit from current record', {
            recordId: record.id,
            errors: auditErrors.slice(0, 3),
          });
          // Instead of skipping the audit entirely, reset to a fresh audit based
          // on the current record so subsequent updates can be tracked correctly.
          // A history started again: no client entry from before it may change the record (sc-4321).
          existingAuditRecord = auditor.createResetAuditFrom(existingRecord);
        } else if (existingRecordFromAudit == null) {
          // A history that ends deleted under a stored record: the record is brought back to life in its history.
          existingAuditRecord = auditor.updateAuditWith(existingRecord, existingAuditRecord, undefined, this.#auditLogger(record.id, 'audit reconcile'));
        } else if (!is.deepEqual(existingRecordFromAudit, existingRecord)) {
          // The stored record was changed without mxdb: that change is recorded as made outside the app (sc-5449).
          const directWriteEntry = directWriteEntryFor({
            entries: auditor.entriesOf(existingAuditRecord),
            storedRecord: existingRecord,
            generateEntryId: auditor.generateUlidAfter,
            logger: this.#auditLogger(record.id, 'audit reconcile'),
          });
          if (directWriteEntry != null) existingAuditRecord = { id: record.id, entries: [...auditor.entriesOf(existingAuditRecord), directWriteEntry] };
        }

        if (is.deepEqual(existingRecord, record)) return;
      }

      if (existingAuditRecord == null) return auditor.createAuditFrom(record);
      const currentRecord = auditor.createRecordFrom(
        existingAuditRecord,
        existingRecords.findById(record.id) ?? undefined,
        this.#auditLogger(record.id),
      );
      return auditor.updateAuditWith(
        record,
        existingAuditRecord,
        currentRecord ?? undefined,
        this.#auditLogger(record.id, 'audit update'),
      );
    });
    return newAuditRecords;
  }

  async #clearAudit() {
    const collection = await this.#getAuditCollection();
    await collection.deleteMany();
  }

  #dropIndexIfNotRequired(collection: Collection<MongoDocOf<RecordType>>, indexes: MXDBCollectionIndex<RecordType>[]) {
    const indexNames = indexes.map(index => index.name);
    return async (existingIndex: IndexDescriptionInfo) => {
      const indexName = existingIndex.name;
      if (indexName == null || indexName === '_id_') return;
      if (indexNames.includes(indexName)) return;
      await collection.dropIndex(indexName);
    };
  }

  #setupIndexOn(collection: Collection<MongoDocOf<RecordType>>, existingIndexes: IndexDescriptionInfo[]) {
    return async (index: MXDBCollectionIndex<RecordType>) => {
      const existingIndex = existingIndexes.find(info => info.name === index.name);
      if (existingIndex != null) {
        const isSame = (existingIndex.sparse === true) === (index.isSparse === true) && (existingIndex.unique === true) === (index.isUnique === true);
        if (isSame) return;
        await collection.dropIndex(index.name);
      }
      await collection.createIndex(index.fields as string[], { name: index.name, unique: index.isUnique === true, sparse: index.isSparse === true });
    };
  }

  async #enableChangeStreamPreAndPostImages(db: Db, collection: Pick<Collection, 'collectionName'>) {
    try {
      await db.command({ collMod: collection.collectionName, changeStreamPreAndPostImages: { enabled: true } });
    } catch (error) {
      throw new InternalError({
        message: `Unable to update change stream settings for "${collection.collectionName}" — ensure the user has Atlas Admin privileges.`,
        meta: { collectionName: collection.collectionName, cause: describeMongoError(error) },
      });
    }
  }

  async #configureIndexes(collection: Collection<MongoDocOf<RecordType>>) {
    const existingIndexes = await collection.indexes();
    const indexes = this.#config.indexes;
    await existingIndexes.forEachAsync(this.#dropIndexIfNotRequired(collection, indexes));
    await indexes.forEachAsync(this.#setupIndexOn(collection, existingIndexes));
  }

  async #configure() {
    const db = await this.#getDb();
    const collection = await this.#getCollection();
    await this.#enableChangeStreamPreAndPostImages(db, collection);
    if (this.#config.disableAudit !== true) {
      const auditCollection = await this.#getAuditCollection();
      await this.#enableChangeStreamPreAndPostImages(db, auditCollection);
    }
    await this.#configureIndexes(collection);
  }

  async #getAuditRecords(ids: string[]) {
    const collection = await this.#getAuditCollection();
    return (await collection.find({ _id: { $in: ids } }).toArray()).mapWithoutNull(dbUtils.deserialize) as ServerAuditOf<RecordType>[];
  }

  #getActingUserId(): string {
    try {
      const id = useAuthentication().user?.id;
      if (id != null && String(id).length > 0) return String(id);
    } catch {
      // No socket context (e.g. background job)
    }
    return MXDB_SYSTEM_USER_ID;
  }

  /**
   * Whether the write changes nothing the server holds: the live record is stored exactly as `record` already (judged by the
   * stored content hash, `_meta.hash`) and `audit` brings no change made BEFORE the server's newest entry. Such a late change
   * (a device's offline edit, already overwritten by newer ones) is real history, so it is stored even though the record
   * stays as it is; only a change sorting after everything the server holds (the same value sent again, or a change a hook
   * put back) is dropped.
   */
  async #isStoredAsIs(record: RecordType, audit: AnyAuditOf<RecordType> | undefined, session: ClientSession): Promise<boolean> {
    const collection = await this.#getCollection();
    const stored = await collection.findOne(byId(record.id), { projection: { _meta: 1 }, session });
    const storedMeta = (stored as { _meta?: { hash?: string; lastAuditEntryId?: string } } | null)?._meta;
    if (storedMeta?.hash == null) return false;
    if (storedMeta.hash !== await hashRecord(dbUtils.deserialize(dbUtils.serialize(record)) as Record)) return false;
    if (audit == null) return true;
    const auditCollection = await this.#getAuditCollection();
    const storedAudit = await auditCollection.findOne(byId(record.id), { projection: { 'entries.id': 1 }, session });
    const storedEntryIds = new Set(((storedAudit as { entries?: { id: string }[] } | null)?.entries ?? []).map(({ id }) => id));
    const storedLastId = storedMeta.lastAuditEntryId ?? [...storedEntryIds].reduce((last, id) => (id > last ? id : last), '');
    // Only an entry that changes something can be a late change: an empty one from a device whose clock runs behind also
    // sorts before the server's newest entry (sc-5471).
    return !auditor.entriesOf(audit).some(entry => !storedEntryIds.has(entry.id) && entry.id < storedLastId && carriesChange(entry));
  }

  /**
   * Whether the stored history holds a Deleted entry that `audit` lacks: the change was merged against a history read before
   * that delete was stored, so writing it would store the old record again and replace the history that says it was deleted.
   * A change merged after the delete holds the entry (and any Restored entry after it is the merge's decision, not a race).
   */
  async #missesAStoredDelete(recordId: string, audit: AnyAuditOf<RecordType>, session: ClientSession): Promise<boolean> {
    if (this.#config.disableAudit === true) return false;
    const auditCollection = await this.#getAuditCollection();
    const stored = await auditCollection.findOne(byId(recordId), { projection: { 'entries.id': 1, 'entries.type': 1 }, session });
    const storedEntries = (stored as { entries?: { id: string; type: AuditEntryType }[] } | null)?.entries ?? [];
    const storedDeleteIds = storedEntries.filter(({ type }) => type === AuditEntryType.Deleted).map(({ id }) => id);
    if (storedDeleteIds.length === 0) return false;
    const mergedIds = new Set(auditor.entriesOf(audit).map(({ id }) => id));
    return storedDeleteIds.some(id => !mergedIds.has(id));
  }

  async #writeRecords(records: RecordType[], session?: ClientSession, lastAuditEntryIds?: Map<string, string | undefined>) {
    if (records.length === 0) return;
    const getColT0 = performance.now();
    const collection = await this.#getCollection();
    const getColMs = Math.round(performance.now() - getColT0);
    const bwT0 = performance.now();
    const docs = await Promise.all(records.map(record => dbUtils.serializeWithMeta(record, lastAuditEntryIds?.get(record.id))));
    await collection.bulkWrite(
      records.map((record, index) => ({ replaceOne: { replacement: docs[index]!, filter: byId(record.id), upsert: true } })),
      session ? { session } : undefined,
    );
    const bwMs = Math.round(performance.now() - bwT0);
    if (bwMs >= 1_000 || getColMs >= 500) {
      this.#logger.warn('[sync] slow writeRecords', { collection: this.#collection.name, count: records.length, getColMs, bulkWriteMs: bwMs });
    }
  }

  async #writeAuditRecords(
    records: AnyAuditOf<RecordType>[],
    session?: ClientSession,
    writeOpts?: { deleteSnapshots?: { [recordId: string]: RecordType | undefined } },
  ) {
    if (records.length === 0) return;
    const collection = await this.#getAuditCollection();
    const actingUserId = this.#getActingUserId();
    // Every audit is written here, so here is where each record's history is kept bounded, however often it is written.
    const serverAudits = records.map(a =>
      compactServerAudit(toServerAuditOf(a, actingUserId, {
        deleteSnapshots: writeOpts?.deleteSnapshots,
        logger: this.#logger,
      }), this.#logger),
    );
    const bwT0 = performance.now();
    try {
      await collection.bulkWrite(
        serverAudits.map(serverAudit => ({
          replaceOne: {
            replacement: dbUtils.serialize(serverAudit as unknown as RecordType) as MongoDocOf<ServerAuditOf<RecordType>>,
            filter: byId(serverAudit.id),
            upsert: true,
          },
        })),
        session ? { session } : undefined,
      );
      const bwMs = Math.round(performance.now() - bwT0);
      if (bwMs >= 1_000) {
        this.#logger.warn('[sync] slow writeAuditRecords', { collection: this.#collection.name, count: records.length, bulkWriteMs: bwMs });
      }
    } catch (error) {
      const bwMs = Math.round(performance.now() - bwT0);
      const failure = error as MongoErrorFields | null | undefined;
      this.#logger.warn('[sync] writeAuditRecords failed', {
        collection: this.#collection.name, count: records.length, bulkWriteMs: bwMs,
        error: failure?.message ?? String(error),
        code: failure?.code,
        codeName: failure?.codeName,
        errorLabels: failure?.errorLabels,
      });
      // Inside a transaction the driver's own error is kept: its labels (TransientTransactionError, e.g. a collection's
      // catalog changing under a first write) are what lets `withTransaction` retry it.
      if (session != null) throw error;
      throw new InternalError({ error, message: `Failed to write audit records for "${this.#collection.name}".` });
    }
  }

  #formatRequest(request?: QueryProps<RecordType>): QueryProps<RecordType> | undefined {
    if (request == null) return;
    if (request.pagination != null && Object.keys(request.pagination).length > 0) return request;
    if (request.sorts != null && Object.keys(request.sorts).length > 0) return request;
    // Only an empty plain object is "no filter": anything else (`true`, `''`, `[]`) must reach #parseFilters, which
    // reads it as nothing, never fall through to the full scan below.
    if (request.filters != null && !(is.plainObject(request.filters) && Object.keys(request.filters).length === 0)) return request;
    if (request.getAccurateTotal === true) return request;
    if (request.serverHints != null && Object.values(request.serverHints).some(v => v !== undefined)) return request;
    return;
  }
}
