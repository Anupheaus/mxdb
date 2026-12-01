import type { AnyObject, DataFilters, Record } from '@anupheaus/common';
import { is } from '@anupheaus/common';
import type { MXDBCollection, QueryProps } from '../../../common';
import type { ExtensionsType, RecordTypeOfCollection, RemoveDasherized } from '../../../common/models';
import { useCollection } from '../../collections/useCollection';

export type ServerUseRecords<Name extends string, T extends Record, Helpers extends AnyObject = {}> =
  & { [key in Name as `query${Capitalize<RemoveDasherized<Name>>}`]: (props?: QueryProps<T>) => Promise<ServerUseRecordsQuery<Name, T>>; }
  & { [key in Name as `getAll${Capitalize<RemoveDasherized<Name>>}`]: () => Promise<T[]>; }
  & { [key in Name as `upsert${Capitalize<RemoveDasherized<Name>>}`]: (records: T | T[]) => Promise<void>; }
  & { [key in Name as `remove${Capitalize<RemoveDasherized<Name>>}`]: (records: T | T[] | string | string[]) => Promise<void>; }
  & { [key in Name as `get${Capitalize<RemoveDasherized<Name>>}`]: {
    (id: string): Promise<T | undefined>;
    (ids: string[]): Promise<T[]>;
  }; }
  & { [key in Name as `find${Capitalize<RemoveDasherized<Name>>}`]: (filters: DataFilters<T>) => Promise<T | undefined>; }
  & { [key in Name as `distinct${Capitalize<RemoveDasherized<Name>>}`]: <K extends keyof T>(field: K, props?: { filters?: DataFilters<T> }) => Promise<T[K][]>; }
  & Helpers;

export type ServerUseRecordsQuery<Name extends string, T extends Record> =
  & { [key in Name as RemoveDasherized<Name>]: T[]; }
  & { [key in Name as `total${Capitalize<RemoveDasherized<Name>>}`]: number; };

type HelpersFunction<Name extends string, T extends Record, HelperResults extends AnyObject> =
  (context: ServerUseRecords<Name, T>) => HelperResults;

export interface CreateUseRecordsOptions<
  Name extends string,
  T extends Record,
  HelperResults extends AnyObject,
  Extensions extends ExtensionsType,
> {
  additionalQueryProps?: Omit<QueryProps<T>, 'disable'>;
  helpers?: HelpersFunction<Name, T, HelperResults>;
  extensions?: Extensions;
}

type UseRecordsHook<
  Name extends string,
  T extends Record,
  HelperResults extends AnyObject,
  Extensions extends ExtensionsType,
> = ((() => ServerUseRecords<Name, T, HelperResults>) & {
  query(): Promise<ServerUseRecordsQuery<Name, T>>;
  query(ids: (T | string)[]): Promise<ServerUseRecordsQuery<Name, T>>;
  query(props: QueryProps<T>): Promise<ServerUseRecordsQuery<Name, T>>;
  get(id: string): Promise<T | undefined>;
  get(ids: string[]): Promise<T[]>;
  getAll(): Promise<T[]>;
  find(filters: DataFilters<T>): Promise<T | undefined>;
  distinct<K extends keyof T>(field: K, props?: { filters?: DataFilters<T> }): Promise<T[K][]>;
}) & Extensions;

const isQueryProps = (arg: unknown): arg is QueryProps<Record> =>
  is.plainObject(arg) && ('filters' in arg || 'disable' in arg || 'sorts' in arg || 'pagination' in arg);

export function createUseRecords<
  Name extends string,
  Collection extends MXDBCollection,
  HelperResults extends AnyObject = {},
  Extensions extends ExtensionsType = {},
>(
  name: Name,
  collection: Collection,
  options?: CreateUseRecordsOptions<Name, RecordTypeOfCollection<Collection>, HelperResults, Extensions>,
) {
  type T = RecordTypeOfCollection<Collection>;
  // `Collection` is only known to be some MXDBCollection; name its record type so useCollection returns typed records.
  const typedCollection = collection as MXDBCollection<T>;
  const pascalName = name.toVariableName('pascal') as Capitalize<RemoveDasherized<Name>>;
  const camelName = name.toVariableName() as RemoveDasherized<Name>;
  const { additionalQueryProps, helpers, extensions } = options ?? {};

  function useRecords(): ServerUseRecords<Name, T, HelperResults> {
    const col = useCollection(typedCollection);

    const baseResult = {
      [`query${pascalName}`]: async (props?: QueryProps<T>) => {
        const { data, total } = await col.query(props ?? {});
        return { [camelName]: data, [`total${pascalName}`]: total } as ServerUseRecordsQuery<Name, T>;
      },
      [`getAll${pascalName}`]: col.getAll,
      [`upsert${pascalName}`]: col.upsert,
      [`remove${pascalName}`]: col.remove,
      [`get${pascalName}`]: col.get,
      [`find${pascalName}`]: col.find,
      [`distinct${pascalName}`]: col.distinct,
    } as ServerUseRecords<Name, T>;

    const helperResults = helpers?.(baseResult);

    return { ...baseResult, ...helperResults } as ServerUseRecords<Name, T, HelperResults>;
  }

  async function useRecordsQuery(): Promise<ServerUseRecordsQuery<Name, T>>;
  async function useRecordsQuery(ids: (T | string)[]): Promise<ServerUseRecordsQuery<Name, T>>;
  async function useRecordsQuery(props: QueryProps<T>): Promise<ServerUseRecordsQuery<Name, T>>;
  async function useRecordsQuery(
    idsOrProps?: (T | string)[] | QueryProps<T>,
  ): Promise<ServerUseRecordsQuery<Name, T>> {
    const col = useCollection(typedCollection);

    let resolvedProps: QueryProps<T>;

    if (idsOrProps == null) {
      resolvedProps = { ...(additionalQueryProps ?? {}) } as QueryProps<T>;
    } else if (Array.isArray(idsOrProps)) {
      const recordIds = idsOrProps.map(item => (is.string(item) ? item : (item as T).id));
      resolvedProps = {
        ...additionalQueryProps,
        filters: { id: { $in: recordIds } } as DataFilters<T>,
      } as QueryProps<T>;
    } else if (isQueryProps(idsOrProps)) {
      resolvedProps = { ...additionalQueryProps, ...idsOrProps };
    } else {
      resolvedProps = additionalQueryProps ?? {};
    }

    const { data, total } = await col.query(resolvedProps);

    return {
      [camelName]: data,
      [`total${pascalName}`]: total,
    } as ServerUseRecordsQuery<Name, T>;
  }

  async function staticGet(id: string): Promise<T | undefined>;
  async function staticGet(ids: string[]): Promise<T[]>;
  async function staticGet(idOrIds: string | string[]): Promise<T | undefined | T[]> {
    const col = useCollection(typedCollection);
    // Branch so each call matches one of `get`'s overloads.
    return Array.isArray(idOrIds) ? col.get(idOrIds) : col.get(idOrIds);
  }

  async function staticGetAll(): Promise<T[]> {
    const col = useCollection(typedCollection);
    return col.getAll();
  }

  async function staticFind(filters: DataFilters<T>): Promise<T | undefined> {
    const col = useCollection(typedCollection);
    return col.find(filters);
  }

  async function staticDistinct<K extends keyof T>(field: K, props?: { filters?: DataFilters<T> }): Promise<T[K][]> {
    const col = useCollection(typedCollection);
    const records = await col.distinct({ field, ...props });
    return records.map(r => r[field]);
  }

  // The hook is a function carrying its static helpers and extensions as properties, attached below.
  const hook = useRecords as typeof useRecords & { [key: string]: unknown; };
  hook.query = useRecordsQuery;
  hook.get = staticGet;
  hook.getAll = staticGetAll;
  hook.find = staticFind;
  hook.distinct = staticDistinct;

  if (is.plainObject(extensions)) {
    Object.entries(extensions).forEach(([key, fn]) => {
      hook[key] = fn;
    });
  }

  return hook as UseRecordsHook<Name, T, HelperResults, Extensions>;
}

export type CreateUseRecords<
  Name extends string,
  Collection extends MXDBCollection,
  HelperResults extends AnyObject = {},
  Extensions extends ExtensionsType = {},
> = ReturnType<typeof createUseRecords<Name, Collection, HelperResults, Extensions>>;
