import type { DataFilters, DataRequest, DataSorts, Record, Unsubscribe } from '@anupheaus/common';
import type { DateTime } from 'luxon';
import type { UseSeedCollection } from '../../server/seeding';

export type MongoDocOf<RecordType extends Record> = {
  // Luxon `DateTime` fields are persisted as native BSON `Date`s (see `db-transforms.ts`).
  [K in keyof RecordType as K extends 'id' ? '_id' : K]: RecordType[K] extends DateTime<boolean> ? Date : RecordType[K];
};

export type ServerQueryHints = { [key: string]: unknown };

export interface QueryProps<
  RecordType extends Record,
  Hints extends ServerQueryHints = ServerQueryHints,
> extends DataRequest<RecordType> {
  getAccurateTotal?: boolean;
  disable?: boolean;
  /** Server-only metadata for collection `onQuery` hooks; not applied to client SQLite queries. */
  serverHints?: Hints;
}

export interface QueryResults<RecordType extends Record> {
  records: RecordType[];
  total: number;
}

export type QueryRequest<
  RecordType extends Record = Record,
  Hints extends ServerQueryHints = ServerQueryHints,
> = Omit<QueryProps<RecordType, Hints>, 'disable'> & {
  collectionName: string;
};

export type QueryResponse = number;

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- public API: the bare MXDBCollection must accept and yield any record type; `Record` breaks RecordTypeOfCollection inference
export interface MXDBCollection<RecordType extends Record = any> {
  name: string;
  type: RecordType;
}

export type UseCollection = UseSeedCollection;

// Recursive dot-notation key path type
type NestedKeyOf<T> =
  T extends object
    ? { [K in keyof T & string]: K | `${K}.${NestedKeyOf<T[K]>}` }[keyof T & string]
    : never;

export interface MXDBCollectionIndex<RecordType extends Record = Record> {
  name: string;
  fields: NestedKeyOf<RecordType>[];
  isUnique?: boolean;
  isSparse?: boolean;
}

/** How the collection is synchronised between client and server */
export type MXDBSyncMode = 'Synchronised' | 'ServerOnly' | 'ClientOnly';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- public API: the bare config must accept any record type's typed index fields
export interface MXDBCollectionConfig<RecordType extends Record = any> {
  name: string;
  indexes: MXDBCollectionIndex<RecordType>[];
  /**
   * Default: 'Synchronised'.
   * - 'Synchronised': exists on both client and server, kept in sync.
   * - 'ServerOnly': no client-side storage; never synced to clients.
   * - 'ClientOnly': no server-side storage; never synced to server.
   */
  syncMode?: MXDBSyncMode;
  /**
   * When true, no audit trail is maintained. Sync uses last-write-wins by timestamp.
   * Default: false.
   */
  disableAudit?: boolean;
}

// ─── Error types ────────────────────────────────────────────────────────────

export type MXDBErrorSeverity = 'warning' | 'error' | 'fatal';

export type MXDBErrorCode =
  | 'SYNC_FAILED'
  /** A local change has failed to reach the server several times in a row; it is still being retried with backoff. */
  | 'SYNC_STALLED'
  /** A local change is too large to ever reach the server: it was not sent and is not retried (sc-623). */
  | 'SYNC_TOO_LARGE'
  | 'AUTH_MISSING'
  | 'AUTH_REJECTED'
  | 'ENCRYPTION_FAILED'
  | 'COLLECTION_NOT_FOUND'
  | 'DB_NOT_OPEN'
  | 'TIMEOUT'
  | 'TOKEN_ROTATION_FAILED'
  | 'WRONG_SIDE_COLLECTION'
  | 'INVITE_EXPIRED'
  | 'INVITE_ALREADY_USED'
  | 'INVITE_DISABLED'
  | 'RATE_LIMITED'
  | 'DEVICE_DISABLED'
  | 'REPLAY_FAILED'
  | 'IO_PERMANENT'
  | 'SUBSCRIPTION_FAILED'
  | 'UNKNOWN';

export interface MXDBError {
  code: MXDBErrorCode;
  message: string;
  severity: MXDBErrorSeverity;
  collection?: string;
  recordId?: string;
  originalError?: unknown;
}

/**
 * What kind of refusal a synced record met, so the app knows whether `reason` is written for the user:
 * - `validation` — a before-write hook threw a `ValidationError` (from `@anupheaus/common`): `reason` is the hook's
 *   message, meant to be shown to the user;
 * - `access` — the read gate refused it (the caller may not change that record, or it has been deleted);
 * - `error` — a hook threw anything else: `reason` is technical detail for the log, not for the user.
 */
export type MXDBSyncRejectionKind = 'validation' | 'access' | 'error';

/**
 * A local change the server refused to keep because one of the collection's before-write hooks
 * (`onBeforeUpsert` / `onBeforeDelete`) threw. The device has already been brought back in line: a
 * rejected create or update is reverted to the server's version; a rejected delete stays deleted on the
 * device (restoring is not supported) while the server keeps the record.
 */
export interface MXDBSyncRejection {
  collectionName: string;
  recordId: string;
  /** Why it was refused. Show it to the user only when `kind` is `validation`; otherwise it is detail for the log. */
  reason: string;
  /** What kind of refusal it was (see `MXDBSyncRejectionKind`); absent when the server predates it. */
  kind?: MXDBSyncRejectionKind;
}

// ─── Unified collection change event ────────────────────────────────────────

export type MXDBCollectionChangeEvent<RecordType extends Record = Record> =
  | { type: 'upsert'; records: RecordType[] }
  | { type: 'remove'; recordIds: string[] };

// ─── Unified collection operations interface ────────────────────────────────

/** Shared imperative API available on both client (`useCollection`) and server (`useDb`). */
export interface MXDBCollectionOperations<RecordType extends Record> {
  get(id: string): Promise<RecordType | undefined>;
  get(ids: string[]): Promise<RecordType[]>;
  getAll(): Promise<RecordType[]>;
  upsert(record: RecordType): Promise<void>;
  upsert(records: RecordType[]): Promise<void>;
  remove(id: string): Promise<void>;
  remove(ids: string[]): Promise<void>;
  remove(record: RecordType): Promise<void>;
  remove(records: RecordType[]): Promise<void>;
  query(props?: QueryProps<RecordType>): Promise<QueryResults<RecordType>>;
  find(filters: DataFilters<RecordType>): Promise<RecordType | undefined>;
  distinct<K extends keyof RecordType>(field: K, props?: { filters?: DataFilters<RecordType> }): Promise<RecordType[K][]>;
  onChange(callback: (event: MXDBCollectionChangeEvent<RecordType>) => void): Unsubscribe;
}

export interface UnauthorisedOperationDetails {
  userId: string | undefined;
  token: string | undefined;
  collectionName: string;
  operation: 'upsert' | 'remove';
}

export interface GetRequest {
  collectionName: string;
  ids: string[];
}

export interface GetAllRequest {
  collectionName: string;
}

export type GetResponse = string[];

export interface DistinctProps<RecordType extends Record = Record, Key extends keyof RecordType = keyof RecordType> {
  field: Key;
  filters?: DataFilters<RecordType>;
  sorts?: DataSorts<RecordType>;
  disable?: boolean;
}

export type DistinctResults<RecordType extends Record, Key extends keyof RecordType = keyof RecordType> = RecordType[Key][];

export interface DistinctRequest<RecordType extends Record = Record> extends DistinctProps<RecordType> {
  collectionName: string;
}

export type DistinctResponse = string;

export { UseSeedCollection };

// Legacy — kept for backward compatibility with existing change stream hooks
export interface MXDBOnUpsertChangeEvent {
  type: 'insert' | 'update';
  records: Record[];
}

export interface MXDBOnDeleteChangeEvent {
  type: 'delete';
  recordIds: string[];
}

export type MXDBOnChangeEvent = MXDBOnUpsertChangeEvent | MXDBOnDeleteChangeEvent;

/**
 * A part of a synced change the server quietly put back instead of refusing the whole change: a collection's
 * `onBeforeUpsert` hook restored some protected fields and let the rest of the change save. The device has
 * already received the amended record; this is how the app learns that it happened and why.
 */
export interface MXDBSyncAmendment {
  collectionName: string;
  recordId: string;
  /** What was put back and why, written by the hook for the user (e.g. "Only an admin can change the business name, so it was put back."). */
  note: string;
}
