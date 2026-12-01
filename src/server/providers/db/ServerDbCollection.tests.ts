import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { monotonicFactory } from 'ulidx';
import type { DataFilters, DataSorts, Logger, Record } from '@anupheaus/common';
import { defineCollection } from '../../../common/defineCollection';
import { MERGED_BEFORE_DELETE_ERROR, ServerDbCollection } from './ServerDbCollection';
import { hashRecord } from '../../../common/auditor/hash';
import { auditor } from '../../../common/auditor';
import { AuditEntryType } from '../../../common/auditor/auditor-models';
import { DateTime } from 'luxon';
import { isReadableFilter, normaliseFilterConditions } from '../../../common/filters';
import { OPERAND_CASE_RECORDS, operandCasesFor, type OperandCaseRecord } from '../../../common/filters/filterOperandCases.fixture';
import { expectedCanonicalFilter, generateFuzzCases, generateGarbageCases } from '../../../common/filters/filterFuzzCases.fixture';

// The acting user comes from the nexus socket/auth context (external); stub it so audit
// attribution can be exercised both with and without an authenticated user.
const mockAuthenticatedUser = vi.fn<() => { id: string } | undefined>(() => undefined);
vi.mock('@anupheaus/nexus/server', async importOriginal => {
  const actual = await importOriginal() as object;
  return { ...actual, useAuthentication: () => ({ user: mockAuthenticatedUser() }) };
});

// ────────────────────────────────────────────────────────────────────────────
// Test record type
// ────────────────────────────────────────────────────────────────────────────

interface TestItem extends Record {
  name: string;
  value?: number;
  category?: string;
  createdAt?: DateTime;
}

/** A raw stored document, read or written straight through the driver: mxdb stores string ids, not ObjectIds. */
interface StringIdDoc {
  _id: string;
  [field: string]: unknown;
}

/** A raw stored record with the `_meta` mxdb writes alongside it. */
interface StoredDocWithMeta extends StringIdDoc {
  _meta?: { hash?: string; lastAuditEntryId?: string };
}

// ────────────────────────────────────────────────────────────────────────────
// Collection definition (registered once in the module-level config registry)
// ────────────────────────────────────────────────────────────────────────────

const testCollection = defineCollection<TestItem>({ name: 'test_items', indexes: [], disableAudit: true });

// A second collection used by tests that need an isolated namespace
const altCollection = defineCollection<TestItem>({ name: 'test_items_alt', indexes: [], disableAudit: true });

// An audited collection (the default) — writes also maintain `<name>_sync` audit documents.
const auditedCollection = defineCollection<TestItem>({ name: 'test_items_audited', indexes: [] });
const AUDIT_COLLECTION_NAME = `${auditedCollection.name}_sync`;

// A collection whose declared indexes are reconciled against the ones already in Mongo.
const indexedCollection = defineCollection<TestItem>({
  name: 'test_items_indexed',
  indexes: [
    { name: 'by_name', fields: ['name'], isUnique: true },
    { name: 'by_category', fields: ['category'], isSparse: true },
  ],
  disableAudit: true,
});

/** For checks that poll (condition-based, no fixed sleep). Upsert/remove store their audit before resolving (sc-5480). */
const AUDIT_WAIT = { timeout: 10_000, interval: 20 };

// ────────────────────────────────────────────────────────────────────────────
// Mock logger — captures calls so tests can assert on warn/error if needed
// ────────────────────────────────────────────────────────────────────────────

const mockLogger = {
  warn: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
  silly: vi.fn(),
  createSubLogger: vi.fn().mockReturnThis(),
} as unknown as Logger;

// ────────────────────────────────────────────────────────────────────────────
// Mongo in-process replica set (supports transactions + change streams)
// ────────────────────────────────────────────────────────────────────────────

let mongod: MongoMemoryReplSet;
let client: MongoClient;

beforeAll(async () => {
  mongod = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  client = new MongoClient(mongod.getUri());
  await client.connect();
}, 90_000);

afterAll(async () => {
  await client.close();
  await mongod.stop();
});

// ────────────────────────────────────────────────────────────────────────────
// Per-test cleanup: drop and re-create collections so each test starts fresh.
// We re-create them immediately so that #configure()'s createCollection call
// finds an existing collection rather than racing to create it concurrently.
// ────────────────────────────────────────────────────────────────────────────

// Track collection names that have been configured at least once during this run.
// Passing this pre-populated set to new ServerDbCollection instances prevents
// #getCollectionByName from calling db.createCollection on an already-existing
// collection (which would fail with NamespaceExists when #configure runs async).
const knownCollectionNames = new Set<string>();

beforeEach(async () => {
  const db = client.db('testdb');
  // Drop all data, but preserve the collection namespaces so #configure's
  // async createCollection calls don't race against each other.
  await db.collection(testCollection.name).deleteMany({});
  await db.collection(altCollection.name).deleteMany({});
  await db.collection(auditedCollection.name).deleteMany({});
  await db.collection(AUDIT_COLLECTION_NAME).deleteMany({});
  mockAuthenticatedUser.mockReturnValue(undefined);
});

// ────────────────────────────────────────────────────────────────────────────
// Helper: construct a ServerDbCollection wired to the in-process replica set
// ────────────────────────────────────────────────────────────────────────────

// Shared promise for the initial setup: creates collections once so that
// subsequent makeCol() calls see them in knownCollectionNames and skip
// db.createCollection(), preventing NamespaceExists errors from #configure().
let setupPromise: Promise<void> | undefined;

function ensureCollectionsSetup(): Promise<void> {
  if (setupPromise != null) return setupPromise;
  setupPromise = (async () => {
    const db = client.db('testdb');
    for (const name of [testCollection.name, altCollection.name, auditedCollection.name, AUDIT_COLLECTION_NAME]) {
      try {
        await db.createCollection(name);
      } catch {
        // Already exists — that's fine
      }
      knownCollectionNames.add(name);
    }
  })();
  return setupPromise;
}

async function makeCol(coll: typeof testCollection = testCollection) {
  await ensureCollectionsSetup();
  const db = client.db('testdb');
  // Provide the pre-populated set so #getCollectionByName uses db.collection()
  // (not db.createCollection()) on subsequent ServerDbCollection instantiations.
  return new ServerDbCollection<TestItem>({
    getDb: () => Promise.resolve(db),
    collection: coll,
    collectionNames: Promise.resolve(new Set(knownCollectionNames)),
    logger: mockLogger,
  });
}

// Convenience: build a minimal TestItem from partial data
function makeItem(overrides: Partial<TestItem> & { id: string; name: string }): TestItem {
  return { value: 0, ...overrides };
}

// ────────────────────────────────────────────────────────────────────────────
// Tests
// ────────────────────────────────────────────────────────────────────────────

describe('ServerDbCollection', () => {
  // ── get ──────────────────────────────────────────────────────────────────

  describe('get', () => {
    it('returns undefined for a non-existent id', async () => {
      const col = await makeCol();
      const result = await col.get('missing-id');
      expect(result).toBeUndefined();
    });

    it('returns the record after upsert (single id)', async () => {
      const col = await makeCol();
      const item = makeItem({ id: 'item-1', name: 'Alpha' });
      await col.upsert(item);
      const result = await col.get('item-1');
      expect(result).toMatchObject({ id: 'item-1', name: 'Alpha' });
    });

    it('returns an array when called with an array of ids', async () => {
      const col = await makeCol();
      await col.upsert([
        makeItem({ id: 'a', name: 'A' }),
        makeItem({ id: 'b', name: 'B' }),
      ]);
      const results = await col.get(['a', 'b']);
      expect(results).toHaveLength(2);
      expect(results.map(r => r.id).sort()).toEqual(['a', 'b']);
    });

    it('returns only found records when some ids are missing', async () => {
      const col = await makeCol();
      await col.upsert(makeItem({ id: 'exists', name: 'Exists' }));
      const results = await col.get(['exists', 'does-not-exist']);
      expect(results).toHaveLength(1);
      expect(results[0]!.id).toBe('exists');
    });
  });

  // ── upsert ───────────────────────────────────────────────────────────────

  describe('upsert', () => {
    it('inserts a new record', async () => {
      const col = await makeCol();
      const item = makeItem({ id: 'new-1', name: 'New' });
      await col.upsert(item);
      expect(await col.get('new-1')).toMatchObject({ id: 'new-1', name: 'New' });
    });

    it('updates an existing record', async () => {
      const col = await makeCol();
      const item = makeItem({ id: 'upd-1', name: 'Original' });
      await col.upsert(item);
      await col.upsert({ ...item, name: 'Updated' });
      const result = await col.get('upd-1');
      expect(result?.name).toBe('Updated');
    });

    it('is a no-op for an empty array', async () => {
      const col = await makeCol();
      // Should not throw and nothing inserted
      await col.upsert([]);
      expect(await col.count()).toBe(0);
    });

    it('skips records that are deeply equal to existing', async () => {
      const col = await makeCol();
      const item = makeItem({ id: 'dup-1', name: 'Same' });
      await col.upsert(item);
      // Upserting the same record should leave the collection unchanged
      await col.upsert({ ...item });
      expect(await col.count()).toBe(1);
    });
  });

  // ── _meta (stored record hash, for cheap C2S comparison) ──────────────────

  describe('_meta', () => {
    it('stores _meta.hash equal to hashRecord of the read-back record', async () => {
      const col = await makeCol();
      await col.upsert(makeItem({ id: 'meta-1', name: 'Meta' }));
      const raw = await client.db('testdb').collection<StoredDocWithMeta>(testCollection.name).findOne({ _id: 'meta-1' });
      const readBack = await col.get('meta-1');
      expect(raw?._meta?.hash).toBe(await hashRecord(readBack!));
    });

    it('stores _meta.hash when written via sync', async () => {
      const col = await makeCol();
      await col.sync({ updated: [makeItem({ id: 'sync-meta-1', name: 'SyncMeta' })], updatedAudits: [], removedIds: [] });
      const raw = await client.db('testdb').collection<StoredDocWithMeta>(testCollection.name).findOne({ _id: 'sync-meta-1' });
      const readBack = await col.get('sync-meta-1');
      expect(raw?._meta?.hash).toBe(await hashRecord(readBack!));
    });

    it('stores _meta.lastAuditEntryId from the audit on sync', async () => {
      const col = await makeCol();
      const item = makeItem({ id: 'la-1', name: 'LA' });
      const audit = auditor.createAuditFrom(item);
      await col.sync({ updated: [item], updatedAudits: [audit], removedIds: [] });
      const raw = await client.db('testdb').collection<StoredDocWithMeta>(testCollection.name).findOne({ _id: 'la-1' });
      expect(raw?._meta?.lastAuditEntryId).toBe(auditor.getLastEntryId(audit));
    });

    it('getMeta returns the stored hash per id without the full record', async () => {
      const col = await makeCol();
      await col.upsert([makeItem({ id: 'gm-1', name: 'A' }), makeItem({ id: 'gm-2', name: 'B' })]);
      const metas = await col.getMeta(['gm-1', 'gm-2', 'gm-missing']);
      const byId = new Map(metas.map(m => [m.id, m]));
      expect(byId.get('gm-1')?.hash).toBe(await hashRecord((await col.get('gm-1'))!));
      expect(byId.has('gm-missing')).toBe(false);
      expect((byId.get('gm-1') as { name?: string }).name).toBeUndefined(); // projection only — no record fields
    });
  });

  // ── remove ───────────────────────────────────────────────────────────────

  describe('remove', () => {
    it('removes a record by single id', async () => {
      const col = await makeCol();
      await col.upsert(makeItem({ id: 'del-1', name: 'Delete Me' }));
      await col.remove('del-1');
      expect(await col.get('del-1')).toBeUndefined();
    });

    it('removes records by array of ids', async () => {
      const col = await makeCol();
      await col.upsert([
        makeItem({ id: 'del-2', name: 'D2' }),
        makeItem({ id: 'del-3', name: 'D3' }),
      ]);
      await col.remove(['del-2', 'del-3']);
      expect(await col.get(['del-2', 'del-3'])).toHaveLength(0);
    });

    it('is a no-op for a non-existent id', async () => {
      const col = await makeCol();
      // Should not throw
      await expect(col.remove('ghost')).resolves.toBeUndefined();
    });
  });

  // ── query ─────────────────────────────────────────────────────────────────

  describe('query', () => {
    it('returns all records with no request argument', async () => {
      const col = await makeCol();
      await col.upsert([
        makeItem({ id: 'q1', name: 'Q1' }),
        makeItem({ id: 'q2', name: 'Q2' }),
      ]);
      const { data, total } = await col.query();
      expect(total).toBe(2);
      expect(data).toHaveLength(2);
    });

    it('returns empty data when the collection is empty', async () => {
      const col = await makeCol();
      const { data, total } = await col.query();
      expect(data).toHaveLength(0);
      expect(total).toBe(0);
    });

    it('applies pagination limit', async () => {
      const col = await makeCol();
      await col.upsert([
        makeItem({ id: 'p1', name: 'P1' }),
        makeItem({ id: 'p2', name: 'P2' }),
        makeItem({ id: 'p3', name: 'P3' }),
      ]);
      const { data } = await col.query({ pagination: { limit: 2 } });
      expect(data).toHaveLength(2);
    });

    it('applies pagination offset', async () => {
      const col = await makeCol();
      await col.upsert([
        makeItem({ id: 'o1', name: 'O1' }),
        makeItem({ id: 'o2', name: 'O2' }),
        makeItem({ id: 'o3', name: 'O3' }),
      ]);
      const { data } = await col.query({ pagination: { offset: 2, limit: 10 } });
      expect(data).toHaveLength(1);
    });

    it('filters by field value', async () => {
      const col = await makeCol();
      await col.upsert([
        makeItem({ id: 'f1', name: 'Foo', category: 'x' }),
        makeItem({ id: 'f2', name: 'Bar', category: 'y' }),
      ]);
      const { data } = await col.query({ filters: { category: 'x' } as DataFilters<TestItem> });
      expect(data).toHaveLength(1);
      expect(data[0]!.id).toBe('f1');
    });
  });

  // ── getAll ────────────────────────────────────────────────────────────────

  describe('getAll', () => {
    it('returns all records', async () => {
      const col = await makeCol();
      await col.upsert([
        makeItem({ id: 'ga1', name: 'GA1' }),
        makeItem({ id: 'ga2', name: 'GA2' }),
      ]);
      const results = await col.getAll();
      expect(results).toHaveLength(2);
    });

    it('returns an empty array when no records exist', async () => {
      const col = await makeCol(altCollection);
      const results = await col.getAll();
      expect(results).toEqual([]);
    });
  });

  // ── find ──────────────────────────────────────────────────────────────────

  describe('find', () => {
    it('returns the first matching record', async () => {
      const col = await makeCol();
      await col.upsert(makeItem({ id: 'fi1', name: 'FindMe', category: 'match' }));
      const result = await col.find({ category: 'match' });
      expect(result).toBeDefined();
      expect(result?.id).toBe('fi1');
    });

    it('returns undefined when no record matches', async () => {
      const col = await makeCol();
      const result = await col.find({ category: 'no-such-category' });
      expect(result).toBeUndefined();
    });
  });

  // ── distinct ──────────────────────────────────────────────────────────────

  describe('distinct', () => {
    it('returns distinct records grouped by field', async () => {
      const col = await makeCol();
      await col.upsert([
        makeItem({ id: 'di1', name: 'Item1', category: 'cat-a' }),
        makeItem({ id: 'di2', name: 'Item2', category: 'cat-a' }),
        makeItem({ id: 'di3', name: 'Item3', category: 'cat-b' }),
      ]);
      // distinct by category returns one record per unique category value
      const results = await col.distinct({ field: 'category' });
      expect(results).toHaveLength(2);
      const categories = results.map(r => r.category).sort();
      expect(categories).toEqual(['cat-a', 'cat-b']);
    });
  });

  // ── count ─────────────────────────────────────────────────────────────────

  describe('count', () => {
    it('returns 0 for an empty collection', async () => {
      const col = await makeCol();
      expect(await col.count()).toBe(0);
    });

    it('returns the correct count after upsert', async () => {
      const col = await makeCol();
      await col.upsert([
        makeItem({ id: 'c1', name: 'C1' }),
        makeItem({ id: 'c2', name: 'C2' }),
        makeItem({ id: 'c3', name: 'C3' }),
      ]);
      expect(await col.count()).toBe(3);
    });
  });

  // ── clear ─────────────────────────────────────────────────────────────────

  describe('clear', () => {
    it('removes all records', async () => {
      const col = await makeCol();
      await col.upsert([
        makeItem({ id: 'cl1', name: 'CL1' }),
        makeItem({ id: 'cl2', name: 'CL2' }),
      ]);
      await col.clear();
      expect(await col.count()).toBe(0);
    });
  });

  // ── sync ──────────────────────────────────────────────────────────────────

  describe('sync', () => {
    it('writes updated records and returns a success result per id', async () => {
      const col = await makeCol();
      const item = makeItem({ id: 'sync-1', name: 'SyncItem' });
      const results = await col.sync({ updated: [item], updatedAudits: [], removedIds: [] });
      expect(results).toHaveLength(1);
      expect(results[0]).toEqual({ id: 'sync-1' });
      const stored = await col.get('sync-1');
      expect(stored).toMatchObject({ id: 'sync-1', name: 'SyncItem' });
    });

    it('deletes records listed in removedIds', async () => {
      const col = await makeCol();
      await col.upsert(makeItem({ id: 'sync-del-1', name: 'ToDelete' }));
      const results = await col.sync({ updated: [], updatedAudits: [], removedIds: ['sync-del-1'] });
      expect(results).toHaveLength(1);
      expect(results[0]).toEqual({ id: 'sync-del-1' });
      expect(await col.get('sync-del-1')).toBeUndefined();
    });
  });

  // ── identity ──────────────────────────────────────────────────────────────

  it('exposes the collection it was created for and its name', async () => {
    const col = await makeCol();
    expect({ name: col.name, collection: col.collection }).toEqual({ name: testCollection.name, collection: testCollection });
  });

  // ── getMeta edge cases ────────────────────────────────────────────────────

  describe('getMeta edge cases', () => {
    it('returns an empty list when asked for no ids', async () => {
      const col = await makeCol();
      expect(await col.getMeta([])).toEqual([]);
    });

    it('omits documents that were stored without a hash', async () => {
      const col = await makeCol();
      await client.db('testdb').collection<StringIdDoc>(testCollection.name).insertOne({ _id: 'legacy-1', name: 'Legacy' });
      expect(await col.getMeta(['legacy-1'])).toEqual([]);
    });
  });

  // ── query: sorting, totals, filter translation ────────────────────────────

  describe('query options', () => {
    const seed = async () => {
      const col = await makeCol();
      await col.upsert([
        makeItem({ id: 'b', name: 'Bravo', category: 'x' }),
        makeItem({ id: 'c', name: 'Charlie', category: 'y' }),
        makeItem({ id: 'a', name: 'Alpha', category: 'x' }),
      ]);
      return col;
    };

    it('reports the total number of matching records when an accurate total is requested', async () => {
      const col = await seed();
      const { data, total } = await col.query({ pagination: { limit: 1 }, getAccurateTotal: true });
      expect({ returned: data.length, total }).toEqual({ returned: 1, total: 3 });
    });

    it('reports only the returned count as the total when an accurate total is not requested', async () => {
      const col = await seed();
      const { total } = await col.query({ pagination: { limit: 1 } });
      expect(total).toBe(1);
    });

    it.each([
      ['an empty request', {}],
      ['empty filters', { filters: {} }],
      ['server hints with only undefined values', { serverHints: { scope: undefined } }],
      ['server hints with a value', { serverHints: { scope: 'all' } }],
    ])('returns every record for %s', async (_label, request) => {
      const col = await seed();
      const { data } = await col.query(request);
      expect(data.ids().sort()).toEqual(['a', 'b', 'c']);
    });

    it('filters on id', async () => {
      const col = await seed();
      const { data } = await col.query({ filters: { id: 'b' } as DataFilters<TestItem> });
      expect(data.ids()).toEqual(['b']);
    });

    it('filters on date ranges expressed as Luxon DateTimes', async () => {
      const col = await makeCol();
      const base = DateTime.fromISO('2024-01-10T00:00:00.000Z');
      await col.upsert([
        makeItem({ id: 'old', name: 'Old', createdAt: base.minus({ days: 5 }) }),
        makeItem({ id: 'new', name: 'New', createdAt: base.plus({ days: 5 }) }),
      ]);
      const { data } = await col.query({ filters: { createdAt: { $gt: base } } as DataFilters<TestItem> });
      expect(data.ids()).toEqual(['new']);
    });

    it('find translates id filters', async () => {
      const col = await seed();
      const result = await col.find({ id: 'c' });
      expect(result?.name).toBe('Charlie');
    });

    // ── sorting ──

    it.each([
      ['name descending', [['name', 'desc']], ['c', 'b', 'a']],
      ['name ascending', [['name', 'asc']], ['a', 'b', 'c']],
      ['a bare field name (ascending by default)', 'name', ['a', 'b', 'c']],
      ['a bare field name inside an array', ['name'], ['a', 'b', 'c']],
      ['id descending (id maps to the stored _id)', [['id', 'desc']], ['c', 'b', 'a']],
      ['id ascending', [['id', 'asc']], ['a', 'b', 'c']],
      ['category then name descending', [['category', 'asc'], ['name', 'desc']], ['b', 'a', 'c']],
    ])('returns records in the requested order when sorting by %s', async (_label, sorts, expectedIds) => {
      const col = await seed();
      const { data } = await col.query({ sorts: sorts as DataSorts<TestItem> });
      expect(data.ids()).toEqual(expectedIds);
    });

    it.each([
      [0, ['c', 'b']],
      [1, ['b', 'a']],
      [2, ['a']],
    ])('returns the correct page of sorted records at offset %i', async (offset, expectedIds) => {
      const col = await seed();
      const { data } = await col.query({ sorts: [['name', 'desc']], pagination: { offset, limit: 2 } });
      expect(data.ids()).toEqual(expectedIds);
    });

    it('pages through records with equal sort keys without repeating or skipping any, ordered by id', async () => {
      const col = await seed();
      const pages = await Promise.all([0, 1, 2].map(offset => col.query({ sorts: [['category', 'asc']], pagination: { offset, limit: 1 } })));
      expect(pages.flatMap(({ data }) => data.ids())).toEqual(['a', 'b', 'c']);
    });

    it('does not alter the filters passed by the caller', async () => {
      const col = await seed();
      const filters = { $or: [{ id: 'a' }, { id: { $in: ['c'] } }] };
      await col.query({ filters: filters as DataFilters<TestItem> });
      expect(filters).toEqual({ $or: [{ id: 'a' }, { id: { $in: ['c'] } }] });
    });

    it('returns records in insertion order when no sort is requested', async () => {
      const col = await seed();
      const { data } = await col.query({ filters: { category: { $in: ['x', 'y'] } } as DataFilters<TestItem> });
      expect(data.ids()).toEqual(['b', 'c', 'a']);
    });

    it('pages through records in insertion order when no sort is requested', async () => {
      const col = await seed();
      const { data } = await col.query({ pagination: { offset: 1, limit: 2 } });
      expect(data.ids()).toEqual(['c', 'a']);
    });

    // ── filter translation inside logical / array operators ──

    it.each([
      ['$or of ids', { $or: [{ id: 'a' }, { id: 'c' }] }, ['a', 'c']],
      ['$and of ids', { $and: [{ id: 'b' }, { category: 'x' }] }, ['b']],
      ['$nor of ids', { $nor: [{ id: 'a' }, { id: 'c' }] }, ['b']],
      ['$or nested inside $and', { $and: [{ category: 'x' }, { $or: [{ id: 'a' }, { id: 'c' }] }] }, ['a']],
      ['id with $in', { id: { $in: ['a', 'c'] } }, ['a', 'c']],
      ['id with $nin', { id: { $nin: ['a', 'c'] } }, ['b']],
    ])('matches the expected records for a filter using %s', async (_label, filters, expectedIds) => {
      const col = await seed();
      const { data } = await col.query({ filters: filters as DataFilters<TestItem> });
      expect(data.ids().sort()).toEqual(expectedIds);
    });

    it('counts matching records for an accurate total when the filter uses $or on id', async () => {
      const col = await seed();
      const { total } = await col.query({ filters: { $or: [{ id: 'a' }, { id: 'c' }] }, pagination: { limit: 1 }, getAccurateTotal: true });
      expect(total).toBe(2);
    });

    it('find translates id filters inside $or', async () => {
      const col = await seed();
      const result = await col.find({ $or: [{ id: 'zzz' }, { id: 'c' }] });
      expect(result?.name).toBe('Charlie');
    });

    // sc-2518: a condition with no value means "the field is missing" — the same on the server as on the device —
    // whether it arrives as `undefined` (server code) or as `null` (a client request, after JSON).
    describe('a condition with no value', () => {
      const seedWithUncategorised = async () => {
        const col = await seed();
        await col.upsert([makeItem({ id: 'd', name: 'Delta' })]);
        return col;
      };

      it.each([
        ['undefined', { category: undefined }, ['d']],
        ['null (as a client sends it)', { category: null }, ['d']],
        ['undefined on a field every record has', { name: undefined }, []],
        ['undefined inside $or', { $or: [{ category: undefined }, { id: 'a' }] }, ['a', 'd']],
        ['$in holding a missing value', { category: { $in: ['y', undefined] } }, ['c', 'd']],
      ])('matches only records missing the field for %s', async (_label, filters, expectedIds) => {
        const col = await seedWithUncategorised();
        const { data } = await col.query({ filters: filters as DataFilters<TestItem> });
        expect(data.ids().sort()).toEqual(expectedIds);
      });

      it('applies to find, distinct and an accurate total too', async () => {
        const col = await seedWithUncategorised();
        expect((await col.find({ name: undefined }))).toBeUndefined();
        expect((await col.distinct({ field: 'name', filters: { category: undefined } as DataFilters<TestItem> })).map(({ name }) => name)).toEqual(['Delta']);
        const { total } = await col.query({ filters: { category: undefined }, getAccurateTotal: true });
        expect(total).toBe(1);
      });
    });

    // sc-2518: every operator with a missing, null or wrong-type operand matches NOTHING on the server, whether server
    // code passes it directly or a client sent it (normalised by the hook, then through JSON on the socket).
    describe('a filter operand that is missing, null, empty or the wrong type', () => {
      const operandCollection = defineCollection<OperandCaseRecord>({ name: 'test_operand_cases', indexes: [], disableAudit: true });
      let operandCol: ServerDbCollection<OperandCaseRecord>;

      beforeAll(async () => {
        const db = client.db('testdb');
        try { await db.createCollection(operandCollection.name); } catch { /* already there from an earlier run */ }
        knownCollectionNames.add(operandCollection.name);
        await db.collection(operandCollection.name).deleteMany({});
        operandCol = new ServerDbCollection<OperandCaseRecord>({
          getDb: () => Promise.resolve(db),
          collection: operandCollection,
          collectionNames: Promise.resolve(new Set(knownCollectionNames)),
          logger: mockLogger,
        });
        await operandCol.upsert(OPERAND_CASE_RECORDS);
      });

      it.each(operandCasesFor('server'))('%s — server code', async (_label, { filters, expectedIds }) => {
        const { data } = await operandCol.query({ filters });
        expect(data.ids().sort()).toEqual(expectedIds);
      });

      it.each(operandCasesFor('server'))('%s — as a client sends it', async (_label, { filters, expectedIds }) => {
        const sent = JSON.parse(JSON.stringify(normaliseFilterConditions(filters)));
        const { data } = await operandCol.query({ filters: sent });
        expect(data.ids().sort()).toEqual(expectedIds);
      });

      // Arbitrary values of any shape: an unreadable one returns nothing, as server code and as a client sends it; a
      // readable one passes the whitelist unchanged, so MongoDB evaluates it exactly as before.
      it.each(generateGarbageCases())('%s', async (_label, garbage) => {
        const query = async (filters: unknown) => (await operandCol.query({ filters: filters as never, getAccurateTotal: true }));
        const direct = await query(garbage);
        if (!isReadableFilter(garbage)) {
          const sent = await query(JSON.parse(JSON.stringify(normaliseFilterConditions(garbage as never)) ?? 'null'));
          expect({ ids: direct.data.ids(), total: direct.total, sentIds: sent.data.ids() }).toEqual({ ids: [], total: 0, sentIds: [] });
          expect(await operandCol.queryIds(garbage as never)).toEqual([]);
          return;
        }
        if (garbage != null) expect(normaliseFilterConditions(garbage as never)).toEqual(expectedCanonicalFilter(garbage as never));
      });

      // Random nested queries with one broken node at every depth: never more than the same query with the node
      // replaced by match-nothing, and in fact nothing at all — as server code and as a client sends it.
      it.each(generateFuzzCases())('fuzz %s', async (_label, { broken, matchNothing }) => {
        const idsFor = async (filters: unknown) => (await operandCol.query({ filters: filters as never })).data.ids().sort();
        const matchNothingIds = await idsFor(matchNothing);
        for (const brokenIds of [await idsFor(broken), await idsFor(JSON.parse(JSON.stringify(normaliseFilterConditions(broken))))]) {
          expect(brokenIds.filter(id => !matchNothingIds.includes(id))).toEqual([]);
          expect(brokenIds).toEqual([]);
        }
      });
    });

    describe('Luxon DateTimes inside array operators', () => {
      const base = DateTime.fromISO('2024-01-10T00:00:00.000Z');
      const seedDated = async () => {
        const col = await makeCol();
        await col.upsert([
          makeItem({ id: 'old', name: 'Old', createdAt: base.minus({ days: 5 }) }),
          makeItem({ id: 'mid', name: 'Mid', createdAt: base }),
          makeItem({ id: 'new', name: 'New', createdAt: base.plus({ days: 5 }) }),
        ]);
        return col;
      };

      it.each([
        ['$in', () => ({ createdAt: { $in: [base.minus({ days: 5 }), base.plus({ days: 5 })] } }), ['new', 'old']],
        ['$nin', () => ({ createdAt: { $nin: [base.minus({ days: 5 }), base.plus({ days: 5 })] } }), ['mid']],
        ['$or', () => ({ $or: [{ createdAt: { $lt: base } }, { createdAt: { $gt: base } }] }), ['new', 'old']],
        ['$and', () => ({ $and: [{ createdAt: { $gte: base } }, { createdAt: { $lte: base } }] }), ['mid']],
      ])('matches records when DateTimes are used within %s', async (_label, makeFilters, expectedIds) => {
        const col = await seedDated();
        const { data } = await col.query({ filters: makeFilters() as DataFilters<TestItem> });
        expect(data.ids().sort()).toEqual(expectedIds);
      });
    });
  });

  describe('distinct options', () => {
    it('only considers records matching the filters', async () => {
      const col = await makeCol();
      await col.upsert([
        makeItem({ id: 'd1', name: 'One', category: 'cat-a', value: 1 }),
        makeItem({ id: 'd2', name: 'Two', category: 'cat-b', value: 1 }),
        makeItem({ id: 'd3', name: 'Three', category: 'cat-c', value: 2 }),
      ]);
      const results = await col.distinct({ field: 'category', filters: { value: 1 } as DataFilters<TestItem> });
      expect(results.map(record => record.category).sort()).toEqual(['cat-a', 'cat-b']);
    });

    it.each([
      ['desc', ['cat-c', 'cat-b', 'cat-a']],
      ['asc', ['cat-a', 'cat-b', 'cat-c']],
    ] as const)('returns distinct records sorted %s by the requested field', async (direction, expectedCategories) => {
      const col = await makeCol();
      await col.upsert([
        makeItem({ id: 'd1', name: 'One', category: 'cat-a' }),
        makeItem({ id: 'd2', name: 'Two', category: 'cat-c' }),
        makeItem({ id: 'd3', name: 'Three', category: 'cat-b' }),
        makeItem({ id: 'd4', name: 'Four', category: 'cat-a' }),
      ]);
      const results = await col.distinct({ field: 'category', sorts: [['category', direction]] });
      expect(results.map(record => record.category)).toEqual(expectedCategories);
    });

    it('translates id filters inside $or', async () => {
      const col = await makeCol();
      await col.upsert([
        makeItem({ id: 'd1', name: 'One', category: 'cat-a' }),
        makeItem({ id: 'd2', name: 'Two', category: 'cat-b' }),
        makeItem({ id: 'd3', name: 'Three', category: 'cat-c' }),
      ]);
      const results = await col.distinct({ field: 'category', filters: { $or: [{ id: 'd1' }, { id: 'd3' }] }, sorts: [['category', 'asc']] });
      expect(results.map(record => record.category)).toEqual(['cat-a', 'cat-c']);
    });
  });

  // ── index reconciliation ──────────────────────────────────────────────────

  describe('index configuration', () => {
    it('reconciles Mongo indexes with the declared ones, dropping stale and rebuilding changed indexes', async () => {
      const db = client.db('testdb');
      await db.collection(indexedCollection.name).drop().catch(() => { /* did not exist */ });
      const raw = await db.createCollection(indexedCollection.name);
      await raw.createIndex({ value: 1 }, { name: 'stale_index' });
      await raw.createIndex({ name: 1 }, { name: 'by_name', unique: false });
      await raw.createIndex({ category: 1 }, { name: 'by_category', sparse: true });

      new ServerDbCollection<TestItem>({
        getDb: () => Promise.resolve(db),
        collection: indexedCollection,
        collectionNames: Promise.resolve(new Set([indexedCollection.name])),
        logger: mockLogger,
      });

      const summarise = async () => (await raw.indexes())
        .map(index => ({ name: index.name, unique: index.unique === true, sparse: index.sparse === true }))
        .sort((left, right) => String(left.name).localeCompare(String(right.name)));
      await vi.waitFor(async () => expect(await summarise()).toEqual([
        { name: '_id_', unique: false, sparse: false },
        { name: 'by_category', unique: false, sparse: true },
        { name: 'by_name', unique: true, sparse: false },
      ]), AUDIT_WAIT);
    });
  });

  // ── audit trail (audited collections) ─────────────────────────────────────

  describe('audit trail', () => {
    const makeAudited = () => makeCol(auditedCollection);
    const auditEntryTypes = async (col: ServerDbCollection<TestItem>, id: string) => (await col.getAudit(id))?.entries.map(entry => entry.type);
    const waitForAuditTypes = (col: ServerDbCollection<TestItem>, id: string, expected: AuditEntryType[] | undefined) =>
      vi.waitFor(async () => expect(await auditEntryTypes(col, id)).toEqual(expected), AUDIT_WAIT);

    it('creates an audit with a Created entry when a record is first upserted', async () => {
      const col = await makeAudited();
      await col.upsert(makeItem({ id: 'au-1', name: 'First' }));
      await waitForAuditTypes(col, 'au-1', [AuditEntryType.Created]);
    });

    it('appends an Updated entry when an existing record changes', async () => {
      const col = await makeAudited();
      await col.upsert(makeItem({ id: 'au-2', name: 'First' }));
      await waitForAuditTypes(col, 'au-2', [AuditEntryType.Created]);

      await col.upsert(makeItem({ id: 'au-2', name: 'Second' }));

      await waitForAuditTypes(col, 'au-2', [AuditEntryType.Created, AuditEntryType.Updated]);
    });

    it('keeps the audit replayable to the latest record after an update', async () => {
      const col = await makeAudited();
      await col.upsert(makeItem({ id: 'au-3', name: 'First' }));
      await waitForAuditTypes(col, 'au-3', [AuditEntryType.Created]);

      await col.upsert(makeItem({ id: 'au-3', name: 'Second', value: 7 }));

      await vi.waitFor(async () => {
        const audit = await col.getAudit('au-3');
        expect(auditor.createRecordFrom(audit!)).toEqual(makeItem({ id: 'au-3', name: 'Second', value: 7 }));
      }, AUDIT_WAIT);
    });

    it('replaces the audit history with a single Created entry when resetAudit is requested', async () => {
      const col = await makeAudited();
      await col.upsert(makeItem({ id: 'au-4', name: 'First' }));
      await waitForAuditTypes(col, 'au-4', [AuditEntryType.Created]);
      await col.upsert(makeItem({ id: 'au-4', name: 'Second' }));
      await waitForAuditTypes(col, 'au-4', [AuditEntryType.Created, AuditEntryType.Updated]);

      await col.upsert(makeItem({ id: 'au-4', name: 'Third' }), { resetAudit: true });

      await waitForAuditTypes(col, 'au-4', [AuditEntryType.Created]);
      // Marked as a reset, so no device's entry from before it can change the record (sc-4321); an ordinary start is not.
      expect(((await col.getAudit('au-4'))!.entries[0] as { reset?: true }).reset).toBe(true);
      await col.upsert(makeItem({ id: 'au-4b', name: 'Plain' }));
      await waitForAuditTypes(col, 'au-4b', [AuditEntryType.Created]);
      expect(((await col.getAudit('au-4b'))!.entries[0] as { reset?: true }).reset).toBeUndefined();
    });

    it('starts an audit for a stored record that never had one', async () => {
      const col = await makeAudited();
      await client.db('testdb').collection<StringIdDoc>(auditedCollection.name).insertOne({ _id: 'au-5', name: 'Unaudited', value: 0 });

      await col.upsert(makeItem({ id: 'au-5', name: 'Now audited' }));

      await waitForAuditTypes(col, 'au-5', [AuditEntryType.Created]);
    });

    it('keeps the audit consistent with the new record when the stored record drifted from its audit', async () => {
      const col = await makeAudited();
      await col.upsert(makeItem({ id: 'au-6', name: 'Audited' }));
      await waitForAuditTypes(col, 'au-6', [AuditEntryType.Created]);
      // Change the stored record behind the audit's back (e.g. a manual DB edit).
      await client.db('testdb').collection<StringIdDoc>(auditedCollection.name).updateOne({ _id: 'au-6' }, { $set: { name: 'Drifted' } });

      await col.upsert(makeItem({ id: 'au-6', name: 'Latest' }));

      await vi.waitFor(async () => {
        const audit = await col.getAudit('au-6');
        expect(auditor.createRecordFrom(audit!)).toEqual(makeItem({ id: 'au-6', name: 'Latest' }));
      }, AUDIT_WAIT);
    });

    it('records a drift from the audit as its own entry, made outside the app, before the upsert\'s own change (sc-5449)', async () => {
      const col = await makeAudited();
      await col.upsert(makeItem({ id: 'au-6b', name: 'Audited' }));
      await waitForAuditTypes(col, 'au-6b', [AuditEntryType.Created]);
      await client.db('testdb').collection<StringIdDoc>(auditedCollection.name).updateOne({ _id: 'au-6b' }, { $set: { name: 'Drifted' } });
      mockAuthenticatedUser.mockReturnValue({ id: 'office-1' });

      await col.upsert(makeItem({ id: 'au-6b', name: 'Drifted', value: 5 }));

      await vi.waitFor(async () => {
        const entries = (await col.getAudit('au-6b'))!.entries;
        expect(entries.map(({ type, userId }) => [type, userId])).toEqual([
          [AuditEntryType.Created, '__mxdb_system__'],
          [AuditEntryType.Updated, '__mxdb_direct_write__'],
          [AuditEntryType.Updated, 'office-1'],
        ]);
        expect((entries[1] as { ops: unknown[] }).ops).toEqual([{ type: 1, path: 'name', value: 'Drifted' }]);
      }, AUDIT_WAIT);
    });

    describe('recordDirectWrites (sc-5449)', () => {
      const directEntriesOf = async (col: ServerDbCollection<TestItem>, id: string) =>
        (await col.getAudit(id))!.entries.filter(({ userId }) => userId === '__mxdb_direct_write__');

      async function storedWithHistory(col: ServerDbCollection<TestItem>, id: string): Promise<void> {
        await col.upsert(makeItem({ id, name: 'Booked' }));
        await waitForAuditTypes(col, id, [AuditEntryType.Created]);
        await col.upsert(makeItem({ id, name: 'Booked', value: 1 }));
        await waitForAuditTypes(col, id, [AuditEntryType.Created, AuditEntryType.Updated]);
      }

      it('records a change written without mxdb as one entry made outside the app, which replays to the stored record', async () => {
        const col = await makeAudited();
        await storedWithHistory(col, 'dw-1');
        await client.db('testdb').collection<StringIdDoc>(auditedCollection.name).updateOne({ _id: 'dw-1' }, { $set: { name: 'Cancelled' } });

        await col.recordDirectWrites(['dw-1']);

        const audit = (await col.getAudit('dw-1'))!;
        expect(audit.entries.map(({ type }) => type)).toEqual([AuditEntryType.Created, AuditEntryType.Updated, AuditEntryType.Updated]);
        expect(audit.entries[2]).toMatchObject({ userId: '__mxdb_direct_write__', ops: [{ type: 1, path: 'name', value: 'Cancelled' }] });
        expect(audit.entries[2]!.id > audit.entries[1]!.id).toBe(true);
        expect(auditor.createRecordFrom(audit)).toEqual(await col.get('dw-1'));
      });

      it('records nothing for a record mxdb wrote, nor twice for the same change', async () => {
        const col = await makeAudited();
        await storedWithHistory(col, 'dw-2');
        await col.recordDirectWrites(['dw-2']);
        expect(await directEntriesOf(col, 'dw-2')).toEqual([]);

        await client.db('testdb').collection<StringIdDoc>(auditedCollection.name).updateOne({ _id: 'dw-2' }, { $set: { name: 'Cancelled' } });
        await col.recordDirectWrites(['dw-2']);
        await col.recordDirectWrites(['dw-2']);
        expect(await directEntriesOf(col, 'dw-2')).toHaveLength(1);
      });

      it('records nothing for a record mxdb stored with undefined fields and dates (how it reads back is not a change)', async () => {
        const col = await makeAudited();
        const createdAt = DateTime.fromISO('2026-11-10T09:00:00.123Z');
        await col.upsert({ id: 'dw-u', name: 'Booked', category: undefined, createdAt } as TestItem);
        await waitForAuditTypes(col, 'dw-u', [AuditEntryType.Created]);
        await col.upsert({ id: 'dw-u', name: 'Booked', value: undefined, category: undefined, createdAt: createdAt.plus({ days: 1 }) } as TestItem);
        await waitForAuditTypes(col, 'dw-u', [AuditEntryType.Created, AuditEntryType.Updated]);

        await col.recordDirectWrites(['dw-u']);

        expect(await directEntriesOf(col, 'dw-u')).toEqual([]);
      });

      it('leaves a record with no history, a deleted history, an unknown id and an unaudited collection alone', async () => {
        const col = await makeAudited();
        const db = client.db('testdb');
        await db.collection<StringIdDoc>(auditedCollection.name).insertOne({ _id: 'dw-3', name: 'Inserted by a script', value: 0 });
        await storedWithHistory(col, 'dw-4');
        await col.remove('dw-4');
        await waitForAuditTypes(col, 'dw-4', [AuditEntryType.Created, AuditEntryType.Updated, AuditEntryType.Deleted]);
        await db.collection<StringIdDoc>(auditedCollection.name).insertOne({ _id: 'dw-4', name: 'Put back by hand', value: 0 });

        await col.recordDirectWrites(['dw-3', 'dw-4', 'dw-missing']);
        const unaudited = await makeCol();
        await unaudited.upsert(makeItem({ id: 'dw-5', name: 'Plain' }));
        await expect(unaudited.recordDirectWrites(['dw-5'])).resolves.toBeUndefined();

        expect(await col.getAudit('dw-3')).toBeUndefined();
        expect((await col.getAudit('dw-4'))!.entries.map(({ type }) => type)).toEqual([AuditEntryType.Created, AuditEntryType.Updated, AuditEntryType.Deleted]);
        expect(await db.collection<StringIdDoc>(`${testCollection.name}_sync`).countDocuments({ _id: 'dw-5' })).toBe(0);
      });

      it('never overwrites an entry written while it was recording: it reads the history again and keeps both', async () => {
        const col = await makeAudited();
        await storedWithHistory(col, 'dw-6');
        const db = client.db('testdb');
        await db.collection<StringIdDoc>(auditedCollection.name).updateOne({ _id: 'dw-6' }, { $set: { name: 'Cancelled' } });
        // Another write lands on the history between the read and the write (as a device's sync could).
        const concurrentEntry = { type: AuditEntryType.Updated, id: auditor.generateUlid(), ops: [{ type: 1, path: 'value', value: 2 }], userId: 'fitter-1' };
        const auditCollection = db.collection(AUDIT_COLLECTION_NAME);
        const realReplaceOne = auditCollection.constructor.prototype.replaceOne;
        let isFirstWrite = true;
        const spy = vi.spyOn(auditCollection.constructor.prototype, 'replaceOne').mockImplementation(async function (this: typeof auditCollection, ...args: unknown[]) {
          if (isFirstWrite && this.collectionName === AUDIT_COLLECTION_NAME) {
            isFirstWrite = false;
            await db.collection<StringIdDoc>(AUDIT_COLLECTION_NAME).updateOne({ _id: 'dw-6' }, { $push: { entries: concurrentEntry } } as never);
            await db.collection<StringIdDoc>(auditedCollection.name).updateOne({ _id: 'dw-6' }, { $set: { value: 2 } });
          }
          return realReplaceOne.apply(this, args);
        });
        try {
          await col.recordDirectWrites(['dw-6']);
        } finally {
          spy.mockRestore();
        }

        expect(isFirstWrite, 'the concurrent write landed').toBe(false);
        const audit = (await col.getAudit('dw-6'))!;
        expect(audit.entries.map(({ id }) => id)).toContain(concurrentEntry.id);
        expect(audit.entries.filter(({ userId }) => userId === '__mxdb_direct_write__')).toHaveLength(1);
        expect(auditor.createRecordFrom(audit)).toEqual(await col.get('dw-6'));
      });
    });

    it('resets a corrupt audit so it replays to the newly upserted record', async () => {
      const col = await makeAudited();
      const db = client.db('testdb');
      await db.collection<StringIdDoc>(auditedCollection.name).insertOne({ _id: 'au-7', name: 'Stored', value: 0 });
      // Created entry missing its record payload
      await db.collection<StringIdDoc>(AUDIT_COLLECTION_NAME).insertOne({ _id: 'au-7', entries: [{ id: '01HZZZZZZZZZZZZZZZZZZZZZZZ', type: AuditEntryType.Created }] });

      await col.upsert(makeItem({ id: 'au-7', name: 'Latest' }));

      await vi.waitFor(async () => {
        const audit = await col.getAudit('au-7');
        expect(auditor.createRecordFrom(audit!)).toEqual(makeItem({ id: 'au-7', name: 'Latest' }));
      }, AUDIT_WAIT);
    });

    it('returns audits for several ids at once', async () => {
      const col = await makeAudited();
      await col.upsert([makeItem({ id: 'au-8', name: 'A' }), makeItem({ id: 'au-9', name: 'B' })]);
      await vi.waitFor(async () => expect((await col.getAudit(['au-8', 'au-9', 'au-missing'])).ids().sort()).toEqual(['au-8', 'au-9']), AUDIT_WAIT);
    });

    it('attributes audit entries to the system user when there is no authenticated user', async () => {
      const col = await makeAudited();
      await col.upsert(makeItem({ id: 'au-10', name: 'System' }));
      await vi.waitFor(async () => expect((await col.getAudit('au-10'))?.entries.map(entry => entry.userId)).toEqual(['__mxdb_system__']), AUDIT_WAIT);
    });

    it('attributes audit entries to the authenticated user', async () => {
      mockAuthenticatedUser.mockReturnValue({ id: 'user-42' });
      const col = await makeAudited();
      await col.upsert(makeItem({ id: 'au-11', name: 'Mine' }));
      await vi.waitFor(async () => expect((await col.getAudit('au-11'))?.entries.map(entry => entry.userId)).toEqual(['user-42']), AUDIT_WAIT);
    });

    it('appends a Deleted entry carrying the removed record when a record is removed', async () => {
      const col = await makeAudited();
      await col.upsert(makeItem({ id: 'au-12', name: 'Doomed' }));
      await waitForAuditTypes(col, 'au-12', [AuditEntryType.Created]);

      await col.remove('au-12');

      await vi.waitFor(async () => {
        const deleted = (await col.getAudit('au-12'))?.entries.find(entry => entry.type === AuditEntryType.Deleted);
        expect(deleted).toMatchObject({ record: makeItem({ id: 'au-12', name: 'Doomed' }) });
      }, AUDIT_WAIT);
    });

    it('stores the supplied delete snapshot on the Deleted entry', async () => {
      const col = await makeAudited();
      await col.upsert(makeItem({ id: 'au-13', name: 'Doomed' }));
      await waitForAuditTypes(col, 'au-13', [AuditEntryType.Created]);
      const snapshot = makeItem({ id: 'au-13', name: 'Snapshot from caller' });

      await col.remove('au-13', { deleteSnapshots: { 'au-13': snapshot } });

      await vi.waitFor(async () => {
        const deleted = (await col.getAudit('au-13'))?.entries.find(entry => entry.type === AuditEntryType.Deleted);
        expect(deleted).toMatchObject({ record: snapshot });
      }, AUDIT_WAIT);
    });

    it('removes the audit entirely when clearAudit is requested', async () => {
      const col = await makeAudited();
      await col.upsert(makeItem({ id: 'au-14', name: 'Gone' }));
      await waitForAuditTypes(col, 'au-14', [AuditEntryType.Created]);

      await col.remove('au-14', { clearAudit: true });

      await waitForAuditTypes(col, 'au-14', undefined);
    });

    // sc-5480: the sync refuses a resent old copy of a deleted record by its Deleted entry, so the history is part of the
    // write — stored before upsert/remove resolve, and with the record change or not at all.
    describe('the history is part of the write (sc-5480)', () => {
      /** Makes every write to the audit collection fail (a validator no document passes), for the duration of `run`. */
      async function withHistoryWritesFailing(run: () => Promise<void>): Promise<void> {
        const db = client.db('testdb');
        await db.command({ collMod: AUDIT_COLLECTION_NAME, validator: { mustNeverExist: { $exists: true } }, validationAction: 'error' });
        try {
          await run();
        } finally {
          await db.command({ collMod: AUDIT_COLLECTION_NAME, validator: {} });
        }
      }

      it('has stored the Deleted entry by the time remove resolves', async () => {
        const col = await makeAudited();
        await col.upsert(makeItem({ id: 'au-h1', name: 'Doomed' }));

        await col.remove('au-h1');

        expect(await auditEntryTypes(col, 'au-h1')).toEqual([AuditEntryType.Created, AuditEntryType.Deleted]);
      });

      it('has stored the history by the time upsert resolves', async () => {
        const col = await makeAudited();

        await col.upsert(makeItem({ id: 'au-h2', name: 'First' }));
        const afterCreate = await auditEntryTypes(col, 'au-h2');
        await col.upsert(makeItem({ id: 'au-h2', name: 'Second' }));

        expect({ afterCreate, afterUpdate: await auditEntryTypes(col, 'au-h2') }).toEqual({
          afterCreate: [AuditEntryType.Created],
          afterUpdate: [AuditEntryType.Created, AuditEntryType.Updated],
        });
      });

      it('fails a remove whose Deleted entry cannot be stored, and keeps the record and its history as they were', async () => {
        const col = await makeAudited();
        const item = makeItem({ id: 'au-h3', name: 'Kept' });
        await col.upsert(item);

        await withHistoryWritesFailing(async () => {
          await expect(col.remove('au-h3')).rejects.toThrow('Document failed validation');
        });

        expect({ record: await col.get('au-h3'), history: await auditEntryTypes(col, 'au-h3') }).toEqual({ record: item, history: [AuditEntryType.Created] });
      });

      it('fails an upsert whose history cannot be stored, and stores nothing', async () => {
        const col = await makeAudited();
        const item = makeItem({ id: 'au-h4', name: 'First' });
        await col.upsert(item);

        await withHistoryWritesFailing(async () => {
          await expect(col.upsert([makeItem({ id: 'au-h4', name: 'Second' }), makeItem({ id: 'au-h5', name: 'New' })])).rejects.toThrow('Document failed validation');
        });

        expect({ records: await col.get(['au-h4', 'au-h5']), history: await auditEntryTypes(col, 'au-h4') }).toEqual({ records: [item], history: [AuditEntryType.Created] });
      });

      it('does not store a synced change merged before a delete it does not hold, and says so', async () => {
        const col = await makeAudited();
        const item = makeItem({ id: 'au-h6', name: 'Old copy' });
        await col.upsert(item);
        // What a sync merged from the history it read before the delete: the old record under a history with no Deleted entry.
        const mergedBeforeDelete = await col.getAudit('au-h6');
        await col.remove('au-h6');

        const results = await col.sync({ updated: [item], updatedAudits: [mergedBeforeDelete!], removedIds: [] });

        expect({ results, record: await col.get('au-h6'), history: await auditEntryTypes(col, 'au-h6') }).toEqual({
          results: [{ id: 'au-h6', error: MERGED_BEFORE_DELETE_ERROR, isMergedBeforeDelete: true }],
          record: undefined,
          history: [AuditEntryType.Created, AuditEntryType.Deleted],
        });
      });

      it('stores a synced change merged after the delete, such as a restore', async () => {
        const col = await makeAudited();
        const item = makeItem({ id: 'au-h7', name: 'Restored' });
        await col.upsert(item);
        await col.remove('au-h7');
        const tombstone = await col.getAudit('au-h7');
        const restored = { id: 'au-h7', entries: [...tombstone!.entries, { type: AuditEntryType.Restored, id: auditor.generateUlid() }] };

        const results = await col.sync({ updated: [item], updatedAudits: [restored as never], removedIds: [] });

        expect({ results, record: await col.get('au-h7') }).toEqual({ results: [{ id: 'au-h7' }], record: item });
      });
    });

    it('clears every audit when the collection is cleared', async () => {
      const col = await makeAudited();
      await col.upsert([makeItem({ id: 'au-15', name: 'A' }), makeItem({ id: 'au-16', name: 'B' })]);
      await vi.waitFor(async () => expect(await col.getAudit(['au-15', 'au-16'])).toHaveLength(2), AUDIT_WAIT);

      await col.clear();

      await vi.waitFor(async () => expect(await col.getAudit(['au-15', 'au-16'])).toEqual([]), AUDIT_WAIT);
    });

    it('writes the supplied audit alongside the record during sync', async () => {
      const col = await makeAudited();
      const item = makeItem({ id: 'au-17', name: 'Synced' });
      const audit = auditor.createAuditFrom(item);

      await col.sync({ updated: [item], updatedAudits: [audit], removedIds: [] });

      expect((await col.getAudit('au-17'))?.entries.map(entry => entry.id)).toEqual(audit.entries.map(entry => entry.id));
    });

    it('snapshots the live record onto the Deleted entry when a sync deletes it', async () => {
      const col = await makeAudited();
      const item = makeItem({ id: 'au-18', name: 'Live' });
      const createdAudit = auditor.createAuditFrom(item);
      await col.sync({ updated: [item], updatedAudits: [createdAudit], removedIds: [] });

      await col.sync({ updated: [], updatedAudits: [auditor.delete(createdAudit)], removedIds: ['au-18'] });

      const deleted = (await col.getAudit('au-18'))?.entries.find(entry => entry.type === AuditEntryType.Deleted);
      expect(deleted).toMatchObject({ record: item });
    });

    // sc-4409: a record written many times kept every change, so its audit grew until MongoDB refused to save it.
    describe('a record synced many times (sc-4409)', () => {
      const LONG_TEXT = 'p'.repeat(4_000);
      /** The record and audit after `count` alternating changes, each synced as the C2S path syncs it (the merged audit). */
      async function syncChanges(col: ServerDbCollection<TestItem>, id: string, count: number, from = 0): Promise<void> {
        for (let step = from + 1; step <= from + count; step += 1) {
          const stored = await col.get(id);
          const audit = (await col.getAudit(id)) ?? auditor.createAuditFrom(stored!);
          const next = makeItem({ id, name: step % 2 === 0 ? `Problem ${step} ${LONG_TEXT}` : 'Fitted', value: step });
          await col.sync({ updated: [next], updatedAudits: [auditor.updateAuditWith(next, audit, stored)], removedIds: [] });
        }
      }
      const storedAuditSize = async (col: ServerDbCollection<TestItem>, id: string): Promise<number> => JSON.stringify(await col.getAudit(id)).length;

      it('keeps the stored audit flat after the first few dozen changes', async () => {
        const col = await makeAudited();
        const item = makeItem({ id: 'au-many', name: 'Fitted' });
        await col.sync({ updated: [item], updatedAudits: [auditor.createAuditFrom(item)], removedIds: [] });

        await syncChanges(col, item.id, 48);
        const afterFewDozen = await storedAuditSize(col, item.id);
        const sizes: number[] = [];
        for (let round = 0; round < 4; round += 1) {
          await syncChanges(col, item.id, 40, 48 + round * 40);
          sizes.push(await storedAuditSize(col, item.id));
        }

        expect(Math.max(...sizes)).toBeLessThanOrEqual(afterFewDozen * 1.5);
        expect(auditor.createRecordFrom((await col.getAudit(item.id))!)).toEqual(await col.get(item.id));
      }, 120_000);

      it('stores nothing for a write that changes nothing, and says so', async () => {
        const col = await makeAudited();
        const item = makeItem({ id: 'au-same', name: 'Fitted' });
        await col.sync({ updated: [item], updatedAudits: [auditor.createAuditFrom(item)], removedIds: [] });
        await syncChanges(col, item.id, 3);
        const stored = (await col.get(item.id))!;
        const before = await col.getAudit(item.id);

        const results: unknown[] = [];
        for (let resend = 0; resend < 100; resend += 1) {
          // The device's own entry for "the same again": a change the server's copy does not need.
          const audit = { id: item.id, entries: [...before!.entries, { type: AuditEntryType.Updated, id: auditor.generateUlid(), ops: [] }] };
          results.push(...await col.sync({ updated: [{ ...stored }], updatedAudits: [audit as never], removedIds: [] }));
        }

        expect([await col.getAudit(item.id), results.every(result => (result as { isUnchanged?: boolean }).isUnchanged === true)]).toEqual([before, true]);
      }, 60_000);

      // sc-5471: a device whose clock runs behind dates its entries before the server's newest one, so every no-change
      // sync looked like a late change and was written.
      it.each([
        ['20 ms', 20],
        ['an hour', 3_600_000],
      ])('stores nothing for the same value sent again from a device whose clock runs %s behind', async (_label, behindMs) => {
        const col = await makeAudited();
        const item = makeItem({ id: `au-behind-${behindMs}`, name: 'Fitted' });
        await col.sync({ updated: [item], updatedAudits: [auditor.createAuditFrom(item)], removedIds: [] });
        await syncChanges(col, item.id, 3);
        const stored = (await col.get(item.id))!;
        const before = (await col.getAudit(item.id))!;
        const deviceUlid = monotonicFactory();

        const results: unknown[] = [];
        for (let resend = 0; resend < 120; resend += 1) {
          // The device's empty entry, stamped by its own slow clock, merged into the server's history as the receiver does.
          const deviceAudit = { id: item.id, entries: [{ type: AuditEntryType.Updated, id: deviceUlid(Date.now() - behindMs), ops: [] }] };
          const merged = auditor.merge(before, deviceAudit as never);
          results.push(...await col.sync({ updated: [{ ...stored }], updatedAudits: [merged as never], removedIds: [] }));
        }

        expect([await col.getAudit(item.id), results.every(result => (result as { isUnchanged?: boolean }).isUnchanged === true)]).toEqual([before, true]);
      }, 120_000);

      it('keeps a device\'s late change in the history even when newer changes already overwrote it', async () => {
        const col = await makeAudited();
        const item = makeItem({ id: 'au-late', name: 'Fitted' });
        await col.sync({ updated: [item], updatedAudits: [auditor.createAuditFrom(item)], removedIds: [] });
        await syncChanges(col, item.id, 1);
        // A device changes the record offline, before the two changes below reach the server...
        const seen = (await col.get(item.id))!;
        const offline = auditor.updateAuditWith(makeItem({ id: item.id, name: 'Offline edit', value: 99 }), (await col.getAudit(item.id))!, seen);
        const lateEntry = offline.entries.at(-1)!;
        await new Promise(resolve => setTimeout(resolve, 2));
        await syncChanges(col, item.id, 2, 1);
        // ...and its change arrives last. Both fields it set were overwritten since, so the record stays as it is.
        const stored = (await col.get(item.id))!;
        const before = (await col.getAudit(item.id))!;
        const merged = { id: item.id, entries: [...before.entries, lateEntry].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) };

        const [result] = await col.sync({ updated: [{ ...stored }], updatedAudits: [merged as never], removedIds: [] });

        const after = (await col.getAudit(item.id))!;
        expect([after.entries.map(entry => entry.id), (result as { isUnchanged?: boolean }).isUnchanged, await col.get(item.id)])
          .toEqual([merged.entries.map(entry => entry.id), undefined, stored]);
      }, 60_000);

      it('attributes the folded history to the last person who changed the record', async () => {
        const col = await makeAudited();
        const item = makeItem({ id: 'au-person', name: 'Fitted' });
        // Created by the server (a seed), changed twice by a fitter, then many times by the server again.
        await col.sync({ updated: [item], updatedAudits: [auditor.createAuditFrom(item)], removedIds: [] });
        mockAuthenticatedUser.mockReturnValue({ id: 'fitter-1' });
        await syncChanges(col, item.id, 2);
        mockAuthenticatedUser.mockReturnValue(undefined);
        await syncChanges(col, item.id, 60, 2);

        const [snapshot] = (await col.getAudit(item.id))!.entries;
        expect([snapshot!.type, snapshot!.userId]).toEqual([AuditEntryType.Created, 'fitter-1']);
      }, 60_000);
    });
  });

  // ── brand-new database (collections do not exist yet) ─────────────────────
  //
  // A freshly provisioned database has no collections, so the first write and the constructor's
  // background configuration (collection creation + collMod for change-stream images + indexes)
  // race to create the same namespaces. Every caller must share one creation, and the background
  // configuration must succeed rather than fail (and be logged). The race itself is pinned down
  // deterministically in ServerDbCollection.failures.tests.ts; this checks the real Mongo behaviour.

  describe('on a brand-new database', () => {
    const CONCURRENT_WRITE_COUNT = 5;
    let freshDbCounter = 0;

    const makeFreshCol = () => {
      freshDbCounter += 1;
      const db = client.db(`fresh_db_${freshDbCounter}`);
      const col = new ServerDbCollection<TestItem>({
        getDb: () => Promise.resolve(db),
        collection: auditedCollection,
        collectionNames: Promise.resolve(new Set<string>()),
        logger: mockLogger,
      });
      return { db, col };
    };

    const isChangeStreamImagesEnabled = async (db: ReturnType<typeof client.db>, name: string) => {
      const [info] = await db.listCollections({ name }).toArray();
      return (info as { options?: { changeStreamPreAndPostImages?: { enabled?: boolean } } } | undefined)
        ?.options?.changeStreamPreAndPostImages?.enabled === true;
    };

    it('completes concurrent first writes and enables change-stream images on the live and audit collections without logging a failure', async () => {
      vi.mocked(mockLogger.error).mockClear();
      const { db, col } = makeFreshCol();
      const items = Array.from({ length: CONCURRENT_WRITE_COUNT }, (_, index) => makeItem({ id: `fresh-${index}`, name: `Fresh ${index}` }));

      await Promise.all(items.map(item => col.upsert(item)));

      await vi.waitFor(async () => {
        expect(await isChangeStreamImagesEnabled(db, auditedCollection.name)).toBe(true);
        expect(await isChangeStreamImagesEnabled(db, AUDIT_COLLECTION_NAME)).toBe(true);
      }, AUDIT_WAIT);
      await vi.waitFor(async () => expect((await col.getAudit(items.ids())).length).toBe(CONCURRENT_WRITE_COUNT), AUDIT_WAIT);
      expect({ ids: (await col.getAll()).ids().sort(), errors: vi.mocked(mockLogger.error).mock.calls })
        .toEqual({ ids: items.ids().sort(), errors: [] });
    });
  });
});
