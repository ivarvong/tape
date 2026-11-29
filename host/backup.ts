// host/backup.ts: a snapshot of one program's Durable Object data (its SQL tables and the host store), and
// restore of that snapshot into a fresh store. This is archival: Cloudflare's PITR API can rewind the same
// object to any point in the last 30 days (ctx.storage.getBookmarkForTime / onNextSessionRestoreBookmark), but
// it is not an export, it is not available in local development, and it is not a copy into another name.
// The snapshot is JSON, so a script can put it in R2; the service routes in service/src/name.ts call these
// functions and never send the raw SQL a program wrote.

import type { Cell, SqlParam } from './log.ts';
import type { HostStore } from './store.ts';

export const BACKUP_FORMAT = 'tape-backup-v1';

/** A cell as JSON: bytes as a number list, the same form the effect log uses (host/log.ts Packed). */
export type JsonCell = null | string | number | { bytes: number[] } | { bigint: string };

export type TableDump = {
  name: string;
  /** The CREATE statement sqlite_master holds, or null for a table that has none. */
  schema: string | null;
  columns: string[];
  rows: JsonCell[][];
};

export type Snapshot = {
  format: typeof BACKUP_FORMAT;
  at: string;
  /** Optional: the name this was taken from, for the operator's records. */
  account?: string;
  name?: string;
  /** A PITR bookmark, when getCurrentBookmark succeeded as the snapshot was taken. */
  bookmark?: string;
  /** The Durable Object alarm, milliseconds since 1970, when one is set. */
  alarm?: number;
  tables: TableDump[];
  /** Host-store keys and values (calls, wakes, migrations, the effect log). */
  host: { key: string; value: unknown }[];
};

/** The exec the restorer needs: the same as Sql, and it also binds bytes, as both node:sqlite and Durable Object SQLite do. */
export type BackupSql = {
  exec: (
    query: string,
    ...params: readonly (SqlParam | Uint8Array)[]
  ) => {
    rowsWritten: number;
    toArray: () => Record<string, Cell>[];
  };
};

const INTERNAL = /^(sqlite_|_cf_)/;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const bytesOf = (v: unknown): Uint8Array | undefined => {
  if (v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  return undefined;
};

const bytesJson = (bytes: Uint8Array): { bytes: number[] } => ({ bytes: [...bytes] });

const bytesFrom = (list: unknown): Uint8Array | undefined => {
  if (!Array.isArray(list) || list.some(n => typeof n !== 'number' || n < 0 || n > 255 || !Number.isInteger(n)))
    return undefined;
  return Uint8Array.from(list);
};

/** A cell the snapshot can write and read back. */
export function encodeCell(c: Cell): JsonCell {
  if (c === null) return null;
  if (typeof c === 'string' || typeof c === 'number') return c;
  if (typeof c === 'bigint') return { bigint: c.toString() };
  const bytes = bytesOf(c);
  if (bytes) return bytesJson(bytes);
  throw new Error(`a snapshot cannot hold this cell: ${typeof c}`);
}

export function decodeCell(c: JsonCell): SqlParam | Uint8Array {
  if (c === null || typeof c === 'string' || typeof c === 'number') return c;
  if ('bytes' in c) {
    const bytes = bytesFrom(c.bytes);
    if (bytes) return bytes;
  } else {
    const n = Number(c.bigint);
    if (Number.isSafeInteger(n)) return n;
    throw new Error(`a bigint cell is outside what SQLite parameters take: ${c.bigint}`);
  }
  throw new Error('a snapshot cell is not a value this can restore');
}

const encodeValue = (v: unknown): unknown => {
  if (v === null || v === undefined) return v ?? null;
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'bigint') return { bigint: v.toString() };
  const bytes = bytesOf(v);
  if (bytes) return bytesJson(bytes);
  if (Array.isArray(v)) return v.map(encodeValue);
  if (isRecord(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, encodeValue(x)]));
  throw new Error(`a snapshot cannot hold this host value: ${typeof v}`);
};

const decodeValue = (v: unknown): unknown => {
  if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v;
  if (Array.isArray(v)) return v.map(decodeValue);
  if (isRecord(v)) {
    if (Array.isArray(v['bytes']) && Object.keys(v).length === 1) {
      const bytes = bytesFrom(v['bytes']);
      if (bytes) return bytes;
    }
    if (typeof v['bigint'] === 'string' && Object.keys(v).length === 1) {
      const n = Number(v['bigint']);
      if (Number.isSafeInteger(n)) return n;
      throw new Error(`a bigint host value is outside a safe integer: ${v['bigint']}`);
    }
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, decodeValue(x)]));
  }
  throw new Error('a snapshot host value is not a value this can restore');
};

const rowsOf = (sql: BackupSql, query: string, ...params: SqlParam[]): Record<string, Cell>[] =>
  sql.exec(query, ...params).toArray();

const quoted = (name: string): string => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`a table or column name is not a token: ${name}`);
  return `"${name}"`;
};

/** The program's tables, indexes and triggers, not SQLite internals and not Cloudflare's. */
export function programObjects(sql: BackupSql): { name: string; type: string; schema: string | null }[] {
  return rowsOf(
    sql,
    `SELECT name, type, sql FROM sqlite_master WHERE type IN ('table', 'index', 'trigger') ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, name`,
  ).flatMap(r => {
    const name = typeof r['name'] === 'string' ? r['name'] : '';
    const type = typeof r['type'] === 'string' ? r['type'] : '';
    const schema = typeof r['sql'] === 'string' ? r['sql'] : null;
    if (name === '' || INTERNAL.test(name)) return [];
    return [{ name, type, schema }];
  });
}

const tableDump = (sql: BackupSql, name: string, schema: string | null): TableDump => {
  const rows = rowsOf(sql, `SELECT * FROM ${quoted(name)}`);
  const columns = rows[0] !== undefined ? Object.keys(rows[0]) : columnNames(sql, name);
  return {
    name,
    schema,
    columns,
    rows: rows.map(row => columns.map(c => encodeCell(row[c] ?? null))),
  };
};

const columnNames = (sql: BackupSql, name: string): string[] =>
  rowsOf(sql, `PRAGMA table_info(${quoted(name)})`).flatMap(r => (typeof r['name'] === 'string' ? [r['name']] : []));

const isTableSchema = (schema: string | null): boolean => schema !== null && /^\s*CREATE\s+TABLE\b/i.test(schema);

/** A snapshot of the program's SQL and the host store. bookmark and alarm are filled by the caller, who can see storage. */
export function snapshotOf(
  sql: BackupSql,
  store: HostStore,
  meta: { account?: string; name?: string; bookmark?: string; alarm?: number } = {},
): Snapshot {
  const objects = programObjects(sql);
  const tables = objects.filter(t => t.type === 'table').map(t => tableDump(sql, t.name, t.schema));
  const extras = objects
    .filter(t => t.type !== 'table' && t.schema !== null)
    .map(t => ({ name: t.name, schema: t.schema, columns: [] as string[], rows: [] as JsonCell[][] }));
  const host = [...store.list('')].map(([key, value]) => ({ key, value: encodeValue(value) }));
  return {
    format: BACKUP_FORMAT,
    at: new Date().toISOString(),
    ...(meta.account !== undefined ? { account: meta.account } : {}),
    ...(meta.name !== undefined ? { name: meta.name } : {}),
    ...(meta.bookmark !== undefined ? { bookmark: meta.bookmark } : {}),
    ...(meta.alarm !== undefined ? { alarm: meta.alarm } : {}),
    tables: [...tables, ...extras],
    host,
  };
}

const isSnapshot = (v: unknown): v is Snapshot => {
  if (!isRecord(v) || v['format'] !== BACKUP_FORMAT) return false;
  if (typeof v['at'] !== 'string' || !Array.isArray(v['tables']) || !Array.isArray(v['host'])) return false;
  return true;
};

export function parseSnapshot(v: unknown): Snapshot {
  if (!isSnapshot(v)) throw new Error(`not a ${BACKUP_FORMAT} snapshot`);
  return v;
}

/** Drop every program table and every host key, then load the snapshot. The caller's transaction should wrap this
 * when both must commit together. Indexes and triggers with a schema are applied after the tables and rows. */
export function restoreInto(
  sql: BackupSql,
  store: HostStore,
  raw: unknown,
): { tables: number; rows: number; host: number } {
  const snap = parseSnapshot(raw);
  for (const t of programObjects(sql)) {
    if (t.type === 'table') sql.exec(`DROP TABLE IF EXISTS ${quoted(t.name)}`);
  }
  for (const [key] of store.list('')) store.delete(key);

  const tables = snap.tables.filter(t => isTableSchema(t.schema));
  const extras = snap.tables.filter(t => t.schema !== null && !isTableSchema(t.schema));
  let rows = 0;
  for (const t of tables) {
    const schema = t.schema;
    if (schema === null) throw new Error(`table ${t.name} has no CREATE statement`);
    sql.exec(schema);
    if (t.columns.length === 0 || t.rows.length === 0) continue;
    const placeholders = t.columns.map(() => '?').join(', ');
    const insert = `INSERT INTO ${quoted(t.name)} (${t.columns.map(quoted).join(', ')}) VALUES (${placeholders})`;
    for (const row of t.rows) {
      sql.exec(insert, ...row.map(decodeCell));
      rows++;
    }
  }
  for (const t of extras) {
    const schema = t.schema;
    if (schema !== null) sql.exec(schema);
  }
  for (const e of snap.host) store.put(e.key, decodeValue(e.value));
  return { tables: tables.length, rows, host: snap.host.length };
}

/** Two snapshots hold the same program tables and host keys, ignoring at, bookmark, alarm and the name they came from. */
export function sameState(a: Snapshot, b: Snapshot): boolean {
  const tables = (s: Snapshot): string =>
    JSON.stringify(
      s.tables
        .map(t => ({ name: t.name, schema: t.schema, columns: t.columns, rows: t.rows }))
        .toSorted((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0)),
    );
  const host = (s: Snapshot): string =>
    JSON.stringify(s.host.toSorted((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0)));
  return tables(a) === tables(b) && host(a) === host(b);
}
