import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Record } from '@anupheaus/common';
import { createUseRecords } from './createUseRecords';

const mockQuery = vi.fn();
const mockGetAll = vi.fn();
const mockUpsert = vi.fn();
const mockRemove = vi.fn();
const mockGet = vi.fn();
const mockFind = vi.fn();
const mockDistinct = vi.fn();

vi.mock('../../collections/useCollection', () => ({
  useCollection: () => ({
    query: mockQuery,
    getAll: mockGetAll,
    upsert: mockUpsert,
    remove: mockRemove,
    get: mockGet,
    find: mockFind,
    distinct: mockDistinct,
  }),
}));

/** The order record these cases use; every field but `id` is optional so each case sets only what it needs. */
interface Order extends Record {
  name?: string;
  status?: string;
  active?: boolean;
  createdAt?: string;
}

describe('createUseRecords (server)', () => {
  const collection = { name: 'orders', type: {} as Order };

  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockResolvedValue({ data: [], total: 0 });
  });

  it('returns named action functions', () => {
    const useOrders = createUseRecords('orders', collection);
    const result = useOrders();
    expect(typeof result.queryOrders).toBe('function');
    expect(typeof result.upsertOrders).toBe('function');
    expect(typeof result.removeOrders).toBe('function');
    expect(typeof result.getOrders).toBe('function');
    expect(typeof result.getAllOrders).toBe('function');
    expect(typeof result.findOrders).toBe('function');
    expect(typeof result.distinctOrders).toBe('function');
  });

  // ─── getOrders: single id ────────────────────────────────────────────────

  it('getOrders with a single id delegates to col.get', async () => {
    mockGet.mockResolvedValue({ id: '1', name: 'A' });
    const useOrders = createUseRecords('orders', collection);
    const result = await useOrders().getOrders('1');
    expect(mockGet).toHaveBeenCalledWith('1');
    expect(result).toEqual({ id: '1', name: 'A' });
  });

  it('getOrders with a single id returns undefined when not found', async () => {
    mockGet.mockResolvedValue(undefined);
    const useOrders = createUseRecords('orders', collection);
    const result = await useOrders().getOrders('missing');
    expect(result).toBeUndefined();
  });

  // ─── getOrders: array of ids ─────────────────────────────────────────────

  it('getOrders with an array of ids delegates to col.get and returns records', async () => {
    mockGet.mockResolvedValue([{ id: '1' }, { id: '2' }]);
    const useOrders = createUseRecords('orders', collection);
    const result = await useOrders().getOrders(['1', '2']);
    expect(mockGet).toHaveBeenCalledWith(['1', '2']);
    expect(result).toEqual([{ id: '1' }, { id: '2' }]);
  });

  it('getOrders with an empty array delegates to col.get and returns empty array', async () => {
    mockGet.mockResolvedValue([]);
    const useOrders = createUseRecords('orders', collection);
    const result = await useOrders().getOrders([]);
    expect(mockGet).toHaveBeenCalledWith([]);
    expect(result).toEqual([]);
  });

  it('queryOrders instance method returns named records and total', async () => {
    mockQuery.mockResolvedValue({ data: [{ id: '1', name: 'A' }], total: 2 });
    const useOrders = createUseRecords('orders', collection);
    const result = await useOrders().queryOrders();
    expect(result.orders).toEqual([{ id: '1', name: 'A' }]);
    expect(result.totalOrders).toBe(2);
  });

  it('query helper with no args calls underlying query with empty props', async () => {
    const useOrders = createUseRecords('orders', collection);
    await useOrders.query();
    expect(mockQuery).toHaveBeenCalledWith({});
  });

  it('query helper returns named records and total', async () => {
    mockQuery.mockResolvedValue({ data: [{ id: '1', name: 'A' }], total: 3 });
    const useOrders = createUseRecords('orders', collection);
    const result = await useOrders.query();
    expect(result.orders).toEqual([{ id: '1', name: 'A' }]);
    expect(result.totalOrders).toBe(3);
  });

  it('query helper with ids builds $in filter', async () => {
    const useOrders = createUseRecords('orders', collection);
    await useOrders.query([{ id: '1' }, '2']);
    expect(mockQuery).toHaveBeenCalledWith(
      expect.objectContaining({ filters: { id: { $in: ['1', '2'] } } }),
    );
  });

  it('query helper with QueryProps passes them through', async () => {
    const useOrders = createUseRecords('orders', collection);
    await useOrders.query({ filters: { status: 'active' } });
    expect(mockQuery).toHaveBeenCalledWith({ filters: { status: 'active' } });
  });

  it('merges additionalQueryProps into id-based query', async () => {
    const useOrders = createUseRecords('orders', collection, {
      additionalQueryProps: { sorts: [['name', 'asc']] },
    });
    await useOrders.query(['1']);
    expect(mockQuery).toHaveBeenCalledWith(
      expect.objectContaining({ sorts: [['name', 'asc']] }),
    );
  });

  it('handles dasherized names', async () => {
    const useOrderItems = createUseRecords('order-items', collection);
    const result = await useOrderItems.query();
    expect(result).toHaveProperty('orderItems');
    expect(result).toHaveProperty('totalOrderItems');
  });

  it('merges helper results into the returned object', () => {
    const useOrders = createUseRecords('orders', collection, {
      helpers: () => ({ isAdmin: true }),
    });
    const result = useOrders();
    expect(result.isAdmin).toBe(true);
  });

  it('passes base result context to helpers', () => {
    const helpersFn = vi.fn().mockReturnValue({});
    const useOrders = createUseRecords('orders', collection, { helpers: helpersFn });
    useOrders();
    expect(helpersFn).toHaveBeenCalledWith(
      expect.objectContaining({ queryOrders: expect.any(Function), upsertOrders: expect.any(Function) }),
    );
  });

  it('attaches extensions as static methods', () => {
    const staticFn = vi.fn().mockReturnValue('hello');
    const useOrders = createUseRecords('orders', collection, {
      extensions: { getDefault: staticFn },
    });
    expect(typeof useOrders.getDefault).toBe('function');
    useOrders.getDefault();
    expect(staticFn).toHaveBeenCalled();
  });

  it('merges additionalQueryProps into no-args query', async () => {
    const useOrders = createUseRecords('orders', collection, {
      additionalQueryProps: { sorts: [['name', 'asc']] },
    });
    await useOrders.query();
    expect(mockQuery).toHaveBeenCalledWith(
      expect.objectContaining({ sorts: [['name', 'asc']] }),
    );
  });

  it('caller QueryProps win over additionalQueryProps', async () => {
    const useOrders = createUseRecords('orders', collection, {
      additionalQueryProps: { sorts: [['name', 'asc']] },
    });
    await useOrders.query({ sorts: [['createdAt', 'desc']] });
    expect(mockQuery).toHaveBeenCalledWith({
      sorts: [['createdAt', 'desc']],
    });
  });

  it('computed $in filter is not clobbered by additionalQueryProps.filters', async () => {
    const useOrders = createUseRecords('orders', collection, {
      additionalQueryProps: { filters: { status: 'active' } },
    });
    await useOrders.query(['1', '2']);
    expect(mockQuery).toHaveBeenCalledWith(
      expect.objectContaining({ filters: { id: { $in: ['1', '2'] } } }),
    );
  });

  // ─── Static get ──────────────────────────────────────────────────────────

  it('static get with a single id delegates to col.get', async () => {
    mockGet.mockResolvedValue({ id: '1', name: 'A' });
    const useOrders = createUseRecords('orders', collection);
    const result = await useOrders.get('1');
    expect(mockGet).toHaveBeenCalledWith('1');
    expect(result).toEqual({ id: '1', name: 'A' });
  });

  it('static get returns undefined when record not found', async () => {
    mockGet.mockResolvedValue(undefined);
    const useOrders = createUseRecords('orders', collection);
    const result = await useOrders.get('missing');
    expect(result).toBeUndefined();
  });

  it('static get with an array of ids returns array of records', async () => {
    mockGet.mockResolvedValue([{ id: '1' }, { id: '2' }]);
    const useOrders = createUseRecords('orders', collection);
    const result = await useOrders.get(['1', '2']);
    expect(mockGet).toHaveBeenCalledWith(['1', '2']);
    expect(result).toEqual([{ id: '1' }, { id: '2' }]);
  });

  // ─── Static getAll ────────────────────────────────────────────────────────

  it('static getAll delegates to col.getAll', async () => {
    mockGetAll.mockResolvedValue([{ id: '1' }, { id: '2' }]);
    const useOrders = createUseRecords('orders', collection);
    const result = await useOrders.getAll();
    expect(mockGetAll).toHaveBeenCalled();
    expect(result).toEqual([{ id: '1' }, { id: '2' }]);
  });

  it('static getAll returns empty array when collection is empty', async () => {
    mockGetAll.mockResolvedValue([]);
    const useOrders = createUseRecords('orders', collection);
    const result = await useOrders.getAll();
    expect(result).toEqual([]);
  });

  // ─── Static find ─────────────────────────────────────────────────────────

  it('static find delegates to col.find with the given filters', async () => {
    mockFind.mockResolvedValue({ id: '1', status: 'active' });
    const useOrders = createUseRecords('orders', collection);
    const result = await useOrders.find({ status: 'active' });
    expect(mockFind).toHaveBeenCalledWith({ status: 'active' });
    expect(result).toEqual({ id: '1', status: 'active' });
  });

  it('static find returns undefined when no match', async () => {
    mockFind.mockResolvedValue(undefined);
    const useOrders = createUseRecords('orders', collection);
    const result = await useOrders.find({ status: 'gone' });
    expect(result).toBeUndefined();
  });

  // ─── Static distinct ──────────────────────────────────────────────────────

  it('static distinct delegates to col.distinct with field', async () => {
    mockDistinct.mockResolvedValue([{ id: '1', status: 'pending' }, { id: '2', status: 'active' }, { id: '3', status: 'closed' }]);
    const useOrders = createUseRecords('orders', collection);
    const result = await useOrders.distinct('status');
    expect(mockDistinct).toHaveBeenCalledWith({ field: 'status' });
    expect(result).toEqual(['pending', 'active', 'closed']);
  });

  it('static distinct passes filters props to col.distinct', async () => {
    mockDistinct.mockResolvedValue([{ id: '1', status: 'active' }]);
    const useOrders = createUseRecords('orders', collection);
    await useOrders.distinct('status', { filters: { active: true } });
    expect(mockDistinct).toHaveBeenCalledWith({ field: 'status', filters: { active: true } });
  });
});
