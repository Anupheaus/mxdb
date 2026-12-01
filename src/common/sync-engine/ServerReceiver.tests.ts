import { describe, it, expect, vi, beforeEach } from 'vitest';
import '@anupheaus/common'; // ensure Object.clone and other extensions are installed
import type { Logger, Record as MXDBRecord } from '@anupheaus/common';
import { auditor, AuditEntryType, type AuditEntry } from '../auditor';
import {
  ServerReceiver,
  ServerDispatcher,
  type MXDBRecordStates,
  type MXDBRecordCursors,
  type MXDBRecordCursorsByCollection,
  type ClientDispatcherRequest,
} from '.';

vi.mock('../auditor/hash', () => ({
  hashRecord: (record: MXDBRecord) => Promise.resolve(`mock-hash-${record.id}`),
  deterministicJson: (v: unknown) => JSON.stringify(v),
  contentHash: (v: unknown) => `content-${JSON.stringify(v)}`,
}));

const mockLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  silly: vi.fn(),
} as unknown as Logger;

function makeRecord(id: string, name: string) {
  return { id, name };
}

describe('ServerReceiver', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function makeSD() {
    // onDispatch returns success for all records in the payload to prevent infinite retry loops
    const onDispatch = vi.fn().mockImplementation(async (payload: MXDBRecordCursors) => {
      return payload.map((col: MXDBRecordCursorsByCollection) => ({
        collectionName: col.collectionName,
        successfulRecordIds: col.records.map(r => ('record' in r ? r.record.id : r.recordId)),
      }));
    });
    const sd = new ServerDispatcher(mockLogger, { onDispatch });
    return { sd, onDispatch };
  }

  it('SD is operational after process completes (not left paused)', async () => {
    const { sd, onDispatch } = makeSD();

    const onRetrieve = vi.fn().mockResolvedValue([]);
    const onUpdate = vi.fn().mockResolvedValue([]);
    const sr = new ServerReceiver(mockLogger, { onRetrieve, onUpdate, serverDispatcher: sd });

    await sr.process([]);

    // After process() resolves the SD must be resumed. Push an active cursor and
    // verify that onDispatch fires — proving the SD is not stuck in a paused state.
    const record = makeRecord('probe-1', 'Probe');
    const probeAudit = auditor.createAuditFrom(record);
    const lastAuditEntryId = probeAudit.entries[0]!.id;
    sd.push([{
      collectionName: 'items',
      records: [{ record, lastAuditEntryId, hash: 'mock-hash-probe-1' } as never],
    }]);

    // Drain the microtask queue so the async dispatch can run.
    for (let i = 0; i < 10; i++) await Promise.resolve();

    expect(onDispatch).toHaveBeenCalled();
  });

  it('skips the full retrieve for a branched-only record whose stored hash matches (meta fast-path)', async () => {
    const { sd } = makeSD();
    const pushSpy = vi.spyOn(sd, 'push');

    // Branched-only record (no entries to merge) that the client already holds at mock-hash-r1.
    const request: ClientDispatcherRequest = [{
      collectionName: 'items',
      records: [{ id: 'r1', hash: 'mock-hash-r1', entries: [{ type: AuditEntryType.Branched, id: 'branch-1' } as AuditEntry] }],
    }];

    const onRetrieveMeta = vi.fn().mockResolvedValue([{
      collectionName: 'items',
      records: [{ id: 'r1', hash: 'mock-hash-r1', lastAuditEntryId: 'branch-1' }],
    }]);
    const onRetrieve = vi.fn().mockResolvedValue([]);
    const onUpdate = vi.fn().mockResolvedValue([]);
    const sr = new ServerReceiver(mockLogger, { onRetrieve, onRetrieveMeta, onUpdate, serverDispatcher: sd });

    const result = await sr.process(request);

    // The whole point: the stored hash matched, so we never fetched/deserialized the full record...
    expect(onRetrieve).not.toHaveBeenCalled();
    // ...nothing to merge or push...
    expect(onUpdate).not.toHaveBeenCalled();
    expect(pushSpy).not.toHaveBeenCalled();
    // ...and the record is still acknowledged as consistent.
    const successIds = result.find(r => r.collectionName === 'items')?.successfulRecordIds ?? [];
    expect(successIds).toContain('r1');
  });

  it('still retrieves and pushes a disparity when the stored hash differs from the client hash', async () => {
    const { sd } = makeSD();
    const pushSpy = vi.spyOn(sd, 'push');

    const record = makeRecord('r1', 'Alice');
    const serverAudit = auditor.createAuditFrom(record);
    // Client holds a STALE hash (≠ the server's current mock-hash-r1).
    const request: ClientDispatcherRequest = [{
      collectionName: 'items',
      records: [{ id: 'r1', hash: 'stale-hash', entries: [{ type: AuditEntryType.Branched, id: 'branch-1' } as AuditEntry] }],
    }];

    const onRetrieveMeta = vi.fn().mockResolvedValue([{
      collectionName: 'items',
      records: [{ id: 'r1', hash: 'mock-hash-r1', lastAuditEntryId: serverAudit.entries[0]!.id }],
    }]);
    const onRetrieve = vi.fn().mockResolvedValue([{ collectionName: 'items', records: [{ record, audit: serverAudit.entries }] }]);
    const onUpdate = vi.fn().mockResolvedValue([]);
    const sr = new ServerReceiver(mockLogger, { onRetrieve, onRetrieveMeta, onUpdate, serverDispatcher: sd });

    const result = await sr.process(request);

    // Meta said "different", so we DID fetch the full record and DID push the server's version back.
    expect(onRetrieveMeta).toHaveBeenCalled();
    expect(onRetrieve).toHaveBeenCalled();
    expect(pushSpy).toHaveBeenCalledOnce();
    const successIds = result.find(r => r.collectionName === 'items')?.successfulRecordIds ?? [];
    expect(successIds).toContain('r1');
  });

  it('resumes SD even if onUpdate throws', async () => {
    const { sd } = makeSD();
    const resumeSpy = vi.spyOn(sd, 'resume');

    const onRetrieve = vi.fn().mockResolvedValue([]);
    const onUpdate = vi.fn().mockRejectedValue(new Error('DB error'));
    const sr = new ServerReceiver(mockLogger, { onRetrieve, onUpdate, serverDispatcher: sd });

    const record = makeRecord('r1', 'Alice');
    const audit = auditor.createAuditFrom(record);
    const request: ClientDispatcherRequest = [{
      collectionName: 'items',
      records: [{ id: 'r1', hash: 'mock-hash-r1', entries: audit.entries }],
    }];

    await expect(sr.process(request)).rejects.toThrow('DB error');
    expect(resumeSpy).toHaveBeenCalledOnce();
  });

  it('processes new record with Created entry', async () => {
    const { sd } = makeSD();

    const record = makeRecord('r1', 'Alice');
    const audit = auditor.createAuditFrom(record);

    const onRetrieve = vi.fn().mockResolvedValue([]); // no server state
    const onUpdate = vi.fn().mockResolvedValue([{
      collectionName: 'items',
      successfulRecordIds: ['r1'],
    }]);
    const sr = new ServerReceiver(mockLogger, { onRetrieve, onUpdate, serverDispatcher: sd });

    const request: ClientDispatcherRequest = [{
      collectionName: 'items',
      records: [{ id: 'r1', hash: 'mock-hash-r1', entries: audit.entries }],
    }];

    const result = await sr.process(request);
    expect(onUpdate).toHaveBeenCalledOnce();
    const successIds = result.find(r => r.collectionName === 'items')?.successfulRecordIds ?? [];
    expect(successIds).toContain('r1');
  });

  it('skips orphan Updated record without hash when server has no state', async () => {
    const { sd } = makeSD();

    const onRetrieve = vi.fn().mockResolvedValue([]);
    const onUpdate = vi.fn().mockResolvedValue([]);
    const pushSpy = vi.spyOn(sd, 'push');
    const sr = new ServerReceiver(mockLogger, { onRetrieve, onUpdate, serverDispatcher: sd });

    // Entry that is Updated, not Created, and no active hash — client is not claiming a live row.
    const fakeUpdateEntry = { type: AuditEntryType.Updated, id: 'ulid-1', ops: [] };
    const request: ClientDispatcherRequest = [{
      collectionName: 'items',
      records: [{ id: 'r1', entries: [fakeUpdateEntry as AuditEntry] }],
    }];

    const result = await sr.process(request);
    expect(mockLogger.error).toHaveBeenCalled();
    expect(pushSpy).not.toHaveBeenCalled();
    const successIds = result.find(r => r.collectionName === 'items')?.successfulRecordIds ?? [];
    expect(successIds).not.toContain('r1');
  });

  it('pushes delete for branched-only ghost when server has no record', async () => {
    const { sd } = makeSD();
    const pushSpy = vi.spyOn(sd, 'push');

    const onRetrieve = vi.fn().mockResolvedValue([]);
    const onUpdate = vi.fn().mockResolvedValue([]);
    const sr = new ServerReceiver(mockLogger, { onRetrieve, onUpdate, serverDispatcher: sd });

    const branchId = auditor.generateUlid();
    const request: ClientDispatcherRequest = [{
      collectionName: 'items',
      records: [{ id: 'ghost-1', hash: 'mock-hash-ghost-1', entries: [{ type: AuditEntryType.Branched, id: branchId }] }],
    }];

    const result = await sr.process(request);

    expect(onUpdate).not.toHaveBeenCalled();
    expect(pushSpy).toHaveBeenCalledOnce();
    const pushPayload = pushSpy.mock.calls[0]![0] as MXDBRecordCursors;
    const pushedCursor = pushPayload[0]?.records[0];
    expect('record' in pushedCursor!).toBe(false);
    expect((pushedCursor as { recordId: string }).recordId).toBe('ghost-1');
    expect((pushedCursor as { lastAuditEntryId: string }).lastAuditEntryId).toBe(branchId);

    const successIds = result.find(r => r.collectionName === 'items')?.successfulRecordIds ?? [];
    expect(successIds).toContain('ghost-1');
  });

  it('pushes delete for Updated ghost when server has no record', async () => {
    const { sd } = makeSD();
    const pushSpy = vi.spyOn(sd, 'push');

    const onRetrieve = vi.fn().mockResolvedValue([]);
    const onUpdate = vi.fn().mockResolvedValue([]);
    const sr = new ServerReceiver(mockLogger, { onRetrieve, onUpdate, serverDispatcher: sd });

    const fakeUpdateEntry = { type: AuditEntryType.Updated, id: 'ulid-update-1', ops: [] };
    const request: ClientDispatcherRequest = [{
      collectionName: 'items',
      records: [{ id: 'ghost-2', hash: 'mock-hash-ghost-2', entries: [fakeUpdateEntry as AuditEntry] }],
    }];

    const result = await sr.process(request);

    expect(onUpdate).not.toHaveBeenCalled();
    expect(mockLogger.error).not.toHaveBeenCalled();
    expect(pushSpy).toHaveBeenCalledOnce();
    const pushPayload = pushSpy.mock.calls[0]![0] as MXDBRecordCursors;
    expect((pushPayload[0]?.records[0] as { recordId: string }).recordId).toBe('ghost-2');

    const successIds = result.find(r => r.collectionName === 'items')?.successfulRecordIds ?? [];
    expect(successIds).toContain('ghost-2');
  });

  it('does not push delete for client Created record when server has no state', async () => {
    const { sd } = makeSD();
    const pushSpy = vi.spyOn(sd, 'push');

    const record = makeRecord('new-1', 'Alice');
    const audit = auditor.createAuditFrom(record);

    const onRetrieve = vi.fn().mockResolvedValue([]);
    const onUpdate = vi.fn().mockResolvedValue([{
      collectionName: 'items',
      successfulRecordIds: ['new-1'],
    }]);
    const sr = new ServerReceiver(mockLogger, { onRetrieve, onUpdate, serverDispatcher: sd });

    const request: ClientDispatcherRequest = [{
      collectionName: 'items',
      records: [{ id: 'new-1', hash: 'mock-hash-new-1', entries: audit.entries }],
    }];

    await sr.process(request);

    expect(onUpdate).toHaveBeenCalledOnce();
    expect(pushSpy).not.toHaveBeenCalled();
  });

  it('merges existing record audit', async () => {
    const { sd } = makeSD();

    const record = makeRecord('r1', 'Alice');
    const serverAudit = auditor.createAuditFrom(record);

    const serverStates: MXDBRecordStates = [{
      collectionName: 'items',
      records: [{ record, audit: serverAudit.entries }],
    }];

    const onRetrieve = vi.fn().mockResolvedValue(serverStates);
    const onUpdate = vi.fn().mockResolvedValue([{
      collectionName: 'items',
      successfulRecordIds: ['r1'],
    }]);
    const sr = new ServerReceiver(mockLogger, { onRetrieve, onUpdate, serverDispatcher: sd });

    // Client sends an update
    const updatedRecord = makeRecord('r1', 'Bob');
    const clientAudit = auditor.updateAuditWith(updatedRecord, serverAudit);

    const request: ClientDispatcherRequest = [{
      collectionName: 'items',
      records: [{ id: 'r1', hash: 'mock-hash-r1', entries: clientAudit.entries }],
    }];

    const result = await sr.process(request);
    expect(onUpdate).toHaveBeenCalledOnce();
    const successIds = result.find(r => r.collectionName === 'items')?.successfulRecordIds ?? [];
    expect(successIds).toContain('r1');

    // Verify the merged state was passed to onUpdate
    const updateArg = onUpdate.mock.calls[0]![0] as MXDBRecordStates;
    const updatedState = updateArg[0]?.records[0];
    expect('record' in updatedState!).toBe(true);
  });

  // A record written to the database without going through mxdb (a migration, a seed script, a test harness) has no audit
  // at all. An edit to it used to replay with nothing to start from, so the Updated entry was skipped, the replay ended with no
  // live record and the edit was persisted as a deletion. The stored record is the anchor.
  it('keeps an edit to a record that has no audit, anchoring it on the stored record', async () => {
    const { sd } = makeSD();
    const record = { id: 'r1', name: 'Alice', company: 'Acme' };
    const onRetrieve = vi.fn().mockResolvedValue([{ collectionName: 'items', records: [{ record, audit: [] }] }] satisfies MXDBRecordStates);
    const onUpdate = vi.fn().mockResolvedValue([{ collectionName: 'items', successfulRecordIds: ['r1'] }]);
    const sr = new ServerReceiver(mockLogger, { onRetrieve, onUpdate, serverDispatcher: sd });

    // The client held the record and edited one field: it sends one Updated entry and no Created.
    const clientAudit = auditor.updateAuditWith({ ...record, name: 'Bob' }, auditor.createAuditFrom(record));
    const updatedOnly = clientAudit.entries.filter(entry => entry.type === AuditEntryType.Updated);
    expect(updatedOnly).toHaveLength(1);

    const result = await sr.process([{ collectionName: 'items', records: [{ id: 'r1', hash: 'mock-hash-r1', entries: updatedOnly }] }]);

    expect(result.find(({ collectionName }) => collectionName === 'items')?.successfulRecordIds).toContain('r1');
    const [persisted] = (onUpdate.mock.calls[0]![0] as MXDBRecordStates)[0]!.records;
    expect(persisted && 'record' in persisted ? persisted.record : undefined, 'the edit is kept, not turned into a deletion').toEqual({ id: 'r1', name: 'Bob', company: 'Acme' });
    // The stored record is written into the audit as its first entry, so every later replay has the same anchor.
    expect(persisted!.audit.map(({ type }) => type)).toEqual([AuditEntryType.Created, AuditEntryType.Updated]);
    expect(mockLogger.error).not.toHaveBeenCalled();
  });

  it('drops a client\'s entries from before a reset audit, so an offline device\'s older edit never returns the old values', async () => {
    const { sd } = makeSD();
    const original = { id: 'r1', name: 'Casey Customer' };
    // The device created the record and edited it offline, before the server rewrote it with `resetAudit`. It sends its whole
    // audit, its own `Created` included, as the real client does (sc-4321 QA 1).
    const deviceEdit = auditor.updateAuditWith({ ...original, name: 'Casey C. Customer' }, auditor.createAuditFrom(original)).entries;
    expect(deviceEdit.map(({ type }) => type)).toEqual([AuditEntryType.Created, AuditEntryType.Updated]);
    const reset = { id: 'r1', name: 'Anonymised customer #1' };
    const resetAudit = auditor.createResetAuditFrom(reset);
    const onRetrieve = vi.fn().mockResolvedValue([{ collectionName: 'items', records: [{ record: reset, audit: resetAudit.entries }] }] satisfies MXDBRecordStates);
    const onUpdate = vi.fn().mockResolvedValue([]);
    const sr = new ServerReceiver(mockLogger, { onRetrieve, onUpdate, serverDispatcher: sd });

    const result = await sr.process([{ collectionName: 'items', records: [{ id: 'r1', hash: 'mock-hash-r1', entries: deviceEdit }] }]);

    expect(onUpdate, 'nothing is merged into the reset audit').not.toHaveBeenCalled();
    expect(result.find(({ collectionName }) => collectionName === 'items')?.successfulRecordIds, 'the device settles its edit').toContain('r1');
  });

  it('still merges a client\'s entries made after a reset audit', async () => {
    const { sd } = makeSD();
    const reset = { id: 'r1', name: 'Anonymised customer #1' };
    const resetAudit = auditor.createResetAuditFrom(reset);
    const laterEdit = auditor.updateAuditWith({ ...reset, name: 'Renamed' }, resetAudit).entries.filter(entry => entry.type === AuditEntryType.Updated);
    const onRetrieve = vi.fn().mockResolvedValue([{ collectionName: 'items', records: [{ record: reset, audit: resetAudit.entries }] }] satisfies MXDBRecordStates);
    const onUpdate = vi.fn().mockResolvedValue([{ collectionName: 'items', successfulRecordIds: ['r1'] }]);
    const sr = new ServerReceiver(mockLogger, { onRetrieve, onUpdate, serverDispatcher: sd });

    await sr.process([{ collectionName: 'items', records: [{ id: 'r1', hash: 'mock-hash-r1', entries: laterEdit }] }]);

    const [persisted] = (onUpdate.mock.calls[0]![0] as MXDBRecordStates)[0]!.records;
    expect(persisted && 'record' in persisted ? persisted.record : undefined).toEqual({ id: 'r1', name: 'Renamed' });
  });

  // sc-4409: the server folds a record's oldest entries into one snapshot; a device's older offline edit is still merged.
  it('merges a device\'s offline edit made before a compacted history into its snapshot', async () => {
    const { sd } = makeSD();
    const [historyStart, deviceEditId, snapshotId] = [auditor.generateUlid(), auditor.generateUlid(), auditor.generateUlid()];
    const stored = { id: 'r1', name: 'Fitted', notes: 'none' };
    const compactedAudit = [{ type: AuditEntryType.Created, id: snapshotId, record: stored, compaction: { historyStart, clocks: [{ path: 'name', id: snapshotId }] } }];
    const onRetrieve = vi.fn().mockResolvedValue([{ collectionName: 'items', records: [{ record: stored, audit: compactedAudit as never }] }] satisfies MXDBRecordStates);
    const onUpdate = vi.fn().mockResolvedValue([{ collectionName: 'items', successfulRecordIds: ['r1'] }]);
    const sr = new ServerReceiver(mockLogger, { onRetrieve, onUpdate, serverDispatcher: sd });

    // The device changed both fields offline; the name was changed again on the server after it.
    const deviceEdit = { type: AuditEntryType.Updated, id: deviceEditId, ops: [{ type: 1, path: 'notes', value: 'gap at top' }, { type: 1, path: 'name', value: 'Problem' }] };
    await sr.process([{ collectionName: 'items', records: [{ id: 'r1', hash: 'mock-hash-r1', entries: [deviceEdit as never] }] }]);

    const [persisted] = (onUpdate.mock.calls[0]![0] as MXDBRecordStates)[0]!.records;
    expect(persisted && 'record' in persisted ? persisted.record : undefined).toEqual({ id: 'r1', name: 'Fitted', notes: 'gap at top' });
  });

  describe('a client claiming an entry the server never stored (sc-4409)', () => {
    /** Lets the SD dispatch, then reports which record ids reached the client. */
    const dispatchedIds = async (onDispatch: ReturnType<typeof vi.fn>): Promise<string[]> => {
      for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
      return onDispatch.mock.calls.flatMap(([payload]) => (payload as MXDBRecordCursors).flatMap(({ records }) => records.map(cursor => ('record' in cursor ? cursor.record.id : cursor.recordId))));
    };
    // Ids in time order: the server's last entry, another device's later change (its clock behind), the client's own entry.
    const ids = () => { const [serverLast, otherDevice, clientEntry] = [auditor.generateUlid(), auditor.generateUlid(), auditor.generateUlid()]; return { serverLast, otherDevice, clientEntry }; };
    /** The server holding the record as created at `serverLast`. */
    const storedAt = (serverLast: string): MXDBRecordStates => {
      const stored = makeRecord('r1', 'Fitted');
      return [{ collectionName: 'items', records: [{ record: stored, audit: [{ type: AuditEntryType.Created, id: serverLast, record: stored }] }] }];
    };

    it('still receives a later change after a write the server stored nothing for', async () => {
      const { sd, onDispatch } = makeSD();
      const { serverLast, otherDevice, clientEntry } = ids();
      const onRetrieve = vi.fn().mockResolvedValue(storedAt(serverLast));
      const onUpdate = vi.fn().mockResolvedValue([{ collectionName: 'items', successfulRecordIds: ['r1'], unchangedRecordIds: ['r1'] }]);
      const sr = new ServerReceiver(mockLogger, { onRetrieve, onUpdate, serverDispatcher: sd });
      const entries: AuditEntry[] = [{ type: AuditEntryType.Branched, id: serverLast }, { type: AuditEntryType.Updated, id: clientEntry, ops: [] }];
      await sr.process([{ collectionName: 'items', records: [{ id: 'r1', hash: 'mock-hash-r1', entries }] }]);
      onDispatch.mockClear();

      sd.push([{ collectionName: 'items', records: [{ record: makeRecord('r1', 'Problem'), lastAuditEntryId: otherDevice, hash: 'other-hash' } as never] }], false);

      expect(await dispatchedIds(onDispatch)).toEqual(['r1']);
    });

    it('still receives a later change after claiming an anchor the server never stored', async () => {
      const { sd, onDispatch } = makeSD();
      const { serverLast, otherDevice, clientEntry } = ids();
      const onRetrieve = vi.fn().mockResolvedValue(storedAt(serverLast));
      const onRetrieveMeta = vi.fn().mockResolvedValue([{ collectionName: 'items', records: [{ id: 'r1', hash: 'mock-hash-r1', lastAuditEntryId: serverLast }] }]);
      const sr = new ServerReceiver(mockLogger, { onRetrieve, onRetrieveMeta, onUpdate: vi.fn().mockResolvedValue([]), serverDispatcher: sd });
      await sr.process([{ collectionName: 'items', records: [{ id: 'r1', hash: 'mock-hash-r1', entries: [{ type: AuditEntryType.Branched, id: clientEntry }] }] }]);
      onDispatch.mockClear();

      sd.push([{ collectionName: 'items', records: [{ record: makeRecord('r1', 'Problem'), lastAuditEntryId: otherDevice, hash: 'other-hash' } as never] }], false);

      expect(await dispatchedIds(onDispatch)).toEqual(['r1']);
    });
  });

  it('handles branched-only active record — seeds filter, no onUpdate', async () => {
    const { sd } = makeSD();
    const updateFilterSpy = vi.spyOn(sd, 'updateFilter');

    const record = makeRecord('r1', 'Alice');
    const serverAudit = auditor.createAuditFrom(record);
    const branchId = auditor.generateUlid();
    const branchedAudit = auditor.collapseToAnchor(serverAudit, branchId);

    const serverStates: MXDBRecordStates = [{
      collectionName: 'items',
      records: [{ record, audit: serverAudit.entries }],
    }];

    const onRetrieve = vi.fn().mockResolvedValue(serverStates);
    const onUpdate = vi.fn().mockResolvedValue([]);
    const sr = new ServerReceiver(mockLogger, { onRetrieve, onUpdate, serverDispatcher: sd });

    // Branched-only request (only Branched entry, stripped = empty)
    const request: ClientDispatcherRequest = [{
      collectionName: 'items',
      records: [{ id: 'r1', hash: 'mock-hash-r1', entries: branchedAudit.entries }],
    }];

    const result = await sr.process(request);

    // onUpdate should not be called since there are no pending changes
    expect(onUpdate).not.toHaveBeenCalled();

    // r1 should still be in successfulRecordIds
    const successIds = result.find(r => r.collectionName === 'items')?.successfulRecordIds ?? [];
    expect(successIds).toContain('r1');

    // updateFilter should have been called with the seed
    expect(updateFilterSpy).toHaveBeenCalled();
  });

  it('pushes cursor to SD when server hash differs from client hash', async () => {
    const { sd } = makeSD();
    const pushSpy = vi.spyOn(sd, 'push');

    const record = makeRecord('r1', 'Alice');
    const serverAudit = auditor.createAuditFrom(record);
    const branchId = auditor.generateUlid();
    const branchedAudit = auditor.collapseToAnchor(serverAudit, branchId);

    const serverStates: MXDBRecordStates = [{
      collectionName: 'items',
      records: [{ record, audit: serverAudit.entries }],
    }];

    const onRetrieve = vi.fn().mockResolvedValue(serverStates);
    const onUpdate = vi.fn().mockResolvedValue([]);
    const sr = new ServerReceiver(mockLogger, { onRetrieve, onUpdate, serverDispatcher: sd });

    // Client sends branched-only with a DIFFERENT hash
    const request: ClientDispatcherRequest = [{
      collectionName: 'items',
      records: [{ id: 'r1', hash: 'different-hash', entries: branchedAudit.entries }],
    }];

    await sr.process(request);
    // Server hash is mock-hash-r1, client hash is different-hash — should push
    expect(pushSpy).toHaveBeenCalledOnce();
  });

  it('does not push when hashes match (client already up to date)', async () => {
    const { sd } = makeSD();
    const pushSpy = vi.spyOn(sd, 'push');

    const record = makeRecord('r1', 'Alice');
    const serverAudit = auditor.createAuditFrom(record);
    const branchId = auditor.generateUlid();
    const branchedAudit = auditor.collapseToAnchor(serverAudit, branchId);

    const serverStates: MXDBRecordStates = [{
      collectionName: 'items',
      records: [{ record, audit: serverAudit.entries }],
    }];

    const onRetrieve = vi.fn().mockResolvedValue(serverStates);
    const onUpdate = vi.fn().mockResolvedValue([]);
    const sr = new ServerReceiver(mockLogger, { onRetrieve, onUpdate, serverDispatcher: sd });

    // Client hash matches server hash (mock-hash-r1)
    const request: ClientDispatcherRequest = [{
      collectionName: 'items',
      records: [{ id: 'r1', hash: 'mock-hash-r1', entries: branchedAudit.entries }],
    }];

    await sr.process(request);
    expect(pushSpy).not.toHaveBeenCalled();
  });

  it('server-deleted record: client update is persisted as tombstone, delete cursor pushed', async () => {
    const { sd, onDispatch } = makeSD();
    const pushSpy = vi.spyOn(sd, 'push');

    // Build server state: Created then Deleted — the record is tombstoned on the server.
    const record = makeRecord('r1', 'Alice');
    const serverAudit = auditor.createAuditFrom(record);
    const deletedAudit = auditor.delete(serverAudit);

    const serverStates: MXDBRecordStates = [{
      collectionName: 'items',
      // MXDBDeletedRecordState: recordId + audit, no record field
      records: [{ recordId: 'r1', audit: deletedAudit.entries }],
    }];

    const onRetrieve = vi.fn().mockResolvedValue(serverStates);
    // onUpdate must ACK r1 so the SR treats the persist as successful
    const onUpdate = vi.fn().mockResolvedValue([{
      collectionName: 'items',
      successfulRecordIds: ['r1'],
    }]);
    const sr = new ServerReceiver(mockLogger, { onRetrieve, onUpdate, serverDispatcher: sd });

    // Client doesn't know about the deletion — it sends an Updated entry and includes a hash.
    const clientAudit = auditor.updateAuditWith({ id: 'r1', name: 'Bob' }, serverAudit);
    const strippedEntries = clientAudit.entries.filter(e => e.type !== AuditEntryType.Branched);

    const request: ClientDispatcherRequest = [{
      collectionName: 'items',
      records: [{ id: 'r1', hash: 'mock-hash-r1', entries: strippedEntries }],
    }];

    const result = await sr.process(request);

    // onUpdate must be called — the merged audit (server deleted + client updated) is persisted.
    expect(onUpdate).toHaveBeenCalledOnce();

    // The state passed to onUpdate must be a tombstone (MXDBDeletedRecordState: no record field).
    const updateArg = onUpdate.mock.calls[0]![0] as MXDBRecordStates;
    const persistedState = updateArg[0]?.records[0];
    expect(persistedState).toBeDefined();
    expect('record' in persistedState!).toBe(false);
    expect((persistedState as { recordId: string }).recordId).toBe('r1');

    // r1 must be ACKed to the client so it can collapse its local audit.
    const successIds = result.find(r => r.collectionName === 'items')?.successfulRecordIds ?? [];
    expect(successIds).toContain('r1');

    // The SD must receive a delete cursor (recordId + lastAuditEntryId, no record field)
    // so the client learns the record is tombstoned.
    expect(pushSpy).toHaveBeenCalledOnce();
    const pushPayload = pushSpy.mock.calls[0]![0] as unknown as MXDBRecordCursors;
    const pushedCursor = pushPayload[0]?.records[0];
    expect(pushedCursor).toBeDefined();
    expect('record' in pushedCursor!).toBe(false);
    expect((pushedCursor as { recordId: string }).recordId).toBe('r1');

    // Drain the microtask queue so the SD can confirm dispatch — not stuck paused.
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(onDispatch).toHaveBeenCalled();
  });
});
