// host/run.ts: a module linked to its host. Every call the module makes of the host is answered from the effect
// log when it is there, and otherwise performed and appended, so a request can be run again from its log.
//
// Calls. A handler cannot wait inside Wasm, so a call works by running the handler again: at a call whose reply is
// not in the log, the run stops, the host makes the call with its time budget, appends the outcome (ok, timeout,
// unreachable, rejected) to the log and runs the handler from the start, answering every earlier effect from the
// log. `transaction` (for example f => ctx.storage.transactionSync(f)) wraps each stretch between calls, so the
// SQL before a call is committed before the call is made. `deadlineMs` is the time left for the whole request: no
// call gets more than what remains of it, and each service is told its budget so it can pass it on. A handler that
// returns rollback(out) has that stretch's writes undone: the host throws out of `transaction`, so the storage
// rolls back, and still answers with `out`; the log's first entry says `undone`.
import { FetchPending, Pending, REAL_TIMERS, perform, performFetch } from './call.ts';
import { transientBetween } from './failure.ts';
import type { HttpClient, Service, Timers } from './call.ts';
import {
  STATUS,
  begin,
  clockUs,
  hex,
  isCall,
  isFetch,
  isHead,
  isNow,
  isRandom,
  isSecret,
  isSql,
  isWake,
  pack,
  unpack,
} from './log.ts';
import type {
  CallEffect,
  Cell,
  Effect,
  Flags,
  From,
  Head,
  SecretEffect,
  Span,
  Sql,
  Status,
  TraceEvent,
  WakeEffect,
} from './log.ts';
import { SECRET_NAME, hold, redacted, redactedText, release } from './secrets.ts';
import type { Read, SecretStore } from './secrets.ts';
import {
  answerAt,
  frameAt,
  block,
  copyIn,
  copyOut,
  readParams,
  replyBlock,
  textAt,
  floatOf,
  writeFlags,
  writeRows,
} from './memory.ts';
import type { FlagDecl, Mem, Query } from './memory.ts';
import { direct } from './schema.ts';
import type { Transaction } from './schema.ts';
import {
  deleteCall,
  deleteWake,
  dueWakes,
  getCall,
  getWake,
  nextWakeDue,
  putCall,
  putWake,
  storeFor,
} from './store.ts';
import type { HostStore } from './store.ts';
import { capsOf, entryCaps, missingWitnesses } from './caps.ts';
import { isOutcome } from './outcomes.ts';
import type { MethodOutcome } from './outcomes.ts';

const enc = new TextEncoder();
// a leading U+FEFF is kept: it is part of the bytes (host/memory.ts)
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const TRAPS: Readonly<Record<number, string>> = {
  1: 'out of memory',
  2: 'reduction budget exceeded',
  3: 'index out of bounds',
  4: 'division by zero',
  5: 'a value was read after its memory was released (a compiler bug)',
  6: 'integer overflow',
  7: 'shift amount outside 0 to 63',
  8: 'float not finite',
  9: 'recursion too deep',
};

/** A module's function names, by index (its name section): the function a trap 9 names. */
function functionNames(module: WebAssembly.Module): Map<number, string> {
  const out = new Map<number, string>();
  const [s] = WebAssembly.Module.customSections(module, 'name');
  if (!s) return out;
  const b = new Uint8Array(s);
  let i = 0;
  const u = (): number => {
    let n = 0,
      shift = 0;
    for (;;) {
      const c = b[i++];
      if (c === undefined) return n;
      n += (c & 127) * 2 ** shift;
      shift += 7;
      if (c < 128) return n;
    }
  };
  const text = (): string => {
    const n = u();
    const t = new TextDecoder().decode(b.subarray(i, i + n));
    i += n;
    return t;
  };
  while (i < b.length) {
    const sub = b[i++];
    const size = u();
    const end = i + size;
    if (sub === 1)
      for (let n = u(); n > 0; n--) {
        const index = u();
        out.set(index, text());
      }
    i = end;
  }
  return out;
}

/**
 * What a run that stopped says. A trap gives its number and reason; a trap 9 also the function whose call passed
 * the depth budget (a generic function by its own name, not its copy's) and the depth it reached, in units. The
 * engine's own stack running out first (it should not: the budget is under the smallest stack measured, compiler/
 * common.ts DEPTH_BUDGET) is a trap 9 too, said so, never the engine's "Maximum call stack size exceeded".
 */
function stopped(L: Linked, why: number, err: unknown): string {
  if (why === 9) {
    const name = (L.names().get(globalOf(L, 'deepest')) ?? 'a recursive function').replace(/\[.*$/, '');
    return `trap 9: ${TRAPS[9]} in ${name} (${globalOf(L, 'depth')} units)`;
  }
  if (why) return `trap ${why}: ${TRAPS[why]}`;
  const engine = err instanceof RangeError || (err instanceof Error && err.cause instanceof RangeError);
  if (engine) return `trap 9: ${TRAPS[9]}: the engine's stack ran out first`;
  return err instanceof Error ? err.message : String(err);
}
/** the longest a timer may be set for: 30 days */
export const MAX_WAKE_MS = 30 * 24 * 3600 * 1000;

/** A custom section of a module, as the JSON it holds; [] when the module has none of that name. */
export function section(module: WebAssembly.Module, n: string): unknown {
  const [s] = WebAssembly.Module.customSections(module, n);
  return s ? JSON.parse(new TextDecoder().decode(s)) : [];
}
/** The step accounting a module was built for, or null when the section is absent, not JSON, or not a positive safe
 * integer. A later accounting's integer still reports: the host does not import the compiler's list. A section that
 * does not parse does not throw. */
export function stepVersionOf(module: WebAssembly.Module): number | null {
  try {
    const v = section(module, 'step_version');
    return typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null;
  } catch {
    return null;
  }
}
/**
 * A custom section that is a list. The compiler wrote it (compiler/gen/assemble.ts), and the host takes its
 * word for what the entries are: this is the one place it does.
 */
export function listed<T>(module: WebAssembly.Module, n: string): T[] {
  const all = section(module, n);
  // oxlint-disable-next-line typescript/no-unsafe-return -- the compiler's own sections, see above
  return Array.isArray(all) ? all : [];
}

export type HostParam = { name: string; type: string };
export type Method = {
  name: string;
  fingerprint: string;
  params: HostParam[];
  capabilities?: string[];
  message?: string;
  reply?: string;
  error?: string;
  input?: unknown;
  output?: unknown;
  error_schema?: unknown;
};
type CallDecl = { method: string; keyed: boolean; fingerprint: string };
export type HeapRow = { fn: string; bytes: number; count: number; from: Map<string, number> };
export type Heap = { total: number; by: Map<string, HeapRow> };
export type Observed = {
  target: string;
  method: string | null;
  bytes: Uint8Array;
  effects: Effect[];
  out: Uint8Array;
  undone: boolean;
};
export type LinkOptions = {
  sql?: Sql;
  /** the host's bookkeeping; a memory store is made when this is omitted */
  store?: HostStore;
  /** false: nothing is logged (not for handlers that make calls) */
  log?: boolean;
  /** a log to answer from: nothing is performed */
  recorded?: Effect[] | null;
  trace?: TraceEvent[] | null;
  /** at most this many line events ({ site, what }) go into `trace`; each one past it is counted in traceCut.n */
  traceMost?: number | null;
  traceCut?: { n: number } | null;
  services?: Readonly<Record<string, Service>>;
  name?: string | null;
  /** receives every finished log */
  sink?: ((log: Effect[]) => void) | null;
  heap?: Heap | null;
  /** 53 random bits, when the caller has its own source (the simulator's, so a script replays) */
  random?: (() => number) | null;
  timers?: Timers | undefined;
  /** every run that reached its answer, with the log it ran against (proof/interp-effects.ts) */
  observe?: ((run: Observed) => void) | null;
  /** what `secret(from:, name:)` reads; none: every secret is None. A replay asks it for the versions its log names */
  secrets?: SecretStore | null;
  /** where std/http.tape's fetch goes; none: every fetch is Err(Unreachable) */
  http?: HttpClient | null;
};
type Target = { name: string; params: readonly HostParam[]; method?: string };
/** A rollback: the stretch's writes are undone, and the handler's answer is still given. */
class Undo extends Error {
  readonly out: Uint8Array<ArrayBuffer>;
  constructor(out: Uint8Array<ArrayBuffer>) {
    super('rollback');
    this.out = out;
  }
}

/** A module, its host, and the run in hand. */
type Linked = {
  readonly Q: Query[];
  readonly F: FlagDecl[];
  readonly E: HostParam[];
  readonly BUILD: string;
  readonly C: CallDecl[];
  readonly M: Method[];
  readonly o: Required<Omit<LinkOptions, 'sql' | 'timers' | 'store'>> & {
    sql: Sql | undefined;
    timers: Timers;
    store: HostStore;
  };
  /** the secrets this run has read, in order, for keeping their values out of what it logs */
  read: Read;
  readonly live: boolean;
  /** the module's function names by index, read when a trap 9 asks */
  readonly names: () => Map<number, string>;
  readonly mem: Mem;
  readonly raw: Record<string, WebAssembly.ExportValue>;
  /** the step accounting the module was built for; null when the module predates the tag */
  readonly stepVersion: number | null;
  readonly flagNow: Flags;
  target: Target;
  remotes: string[];
  families: string[];
  span: Span | null;
  used: number;
  undone: boolean;
  effects: Effect[];
  pos: number;
};

const sqlOf = (L: Linked): Sql => L.o.sql ?? fail('this module was linked without a database');
const storeOf = (L: Linked): HostStore => L.o.store;
function fail(message: string): never {
  throw new Error(message);
}
const globalOf = (L: Linked, name: string): number => {
  const g = L.raw[name];
  return g instanceof WebAssembly.Global ? Number(g.value) : 0;
};

/** One effect: answered from the log when it is there, otherwise performed and appended. */
function effect<T extends Effect>(
  L: Linked,
  is: (e: Effect) => e is T,
  same: (e: T) => boolean,
  asked: () => string,
  run: () => T,
): T {
  const e = L.effects[L.pos];
  if (e !== undefined) {
    if (!is(e) || !same(e))
      throw new Error(
        `replay diverged at effect ${L.pos}: the program asked for ${asked()}, the recording has ${JSON.stringify(e)}`,
      );
    L.pos++;
    return e;
  }
  if (!L.live)
    throw new Error(`replay diverged at effect ${L.pos}: the program asked for ${asked()}, the recording has nothing`);
  const made = run();
  L.effects.push(made);
  L.pos++;
  return made;
}

// env.sql. The text run is the compiler's q.run (q.sql with each Int and Bool parameter read as CAST(?n AS INTEGER),
// since the SQL API binds every JavaScript number as REAL); a module built before q.run existed runs q.sql as it did
function sqlCall(L: Linked, id: number, ptr: number, mode: number): number {
  const q = L.Q[id] ?? fail(`no query ${id}`);
  const p = readParams(L.mem, q, ptr);
  // `r` is the rows the statement changed, as SQLite counts them (changes()). Not the cursor's rowsWritten: Durable
  // Object SQLite counts every row of every b-tree it wrote there, so one row inserted into a table with a
  // UNIQUE column is 2. A statement that returns rows is logged with them, and, when it wrote (an INSERT, UPDATE
  // or DELETE with RETURNING), with `r`: RETURNING gives one row for each row changed. A read's entry has no `r`.
  const exec = (): { r: number } | { rows: Cell[][]; r?: number } => {
    const db = sqlOf(L),
      cur = db.exec(q.run ?? q.sql, ...p),
      rows = cur.raw().toArray();
    if (mode !== 0) return cur.rowsWritten > 0 ? { rows, r: rows.length } : { rows };
    // a second statement for the count costs as much as the write: crud, ledger and webhook ran 1.23, 1.62 and
    // 1.70x their JS twins with it on node:sqlite, 0.88, 1.15 and 1.04x with the count the write itself gave
    if (cur.changes !== undefined) return { r: cur.changes };
    const [[changed] = []] = db.exec('SELECT changes()').raw().toArray();
    return { r: Number(changed ?? 0) };
  };
  const answer = (e: { r?: number; rows?: Cell[][] }): number =>
    mode === 0 ? (e.r ?? 0) : writeRows(L.mem, q, e.rows ?? []);
  if (L.live && !L.o.log) return answer(exec());
  // the parameters as text only when there is a recorded entry to compare them with (a replay) or to say why not:
  // a live run appends its entry without comparing, and stringifying every statement's parameters cost it 3%
  const same = (): string => JSON.stringify(p);
  const e = effect(
    L,
    isSql,
    x => x.q === id && JSON.stringify(x.p) === same(),
    () => `query ${id} ${same()}`,
    () => ({ q: id, p, ...exec() }),
  );
  L.o.trace?.push({
    sql: id,
    p,
    ...(mode === 0 ? { r: e.r } : { rows: e.rows }),
    ...(e.undone ? { undone: true as const } : {}),
  });
  return answer(e);
}

// env.call(remote, call id, ptr, len, within, once): the reply from the log, or stop this run so the host can
// make the call.
function callOut(
  L: Linked,
  remote: number,
  id: number,
  ptr: number,
  len: number,
  within: number,
  once: string | number,
): number {
  const c = L.C[id] ?? fail(`no call ${id}`);
  const to = L.remotes[remote] ?? fail(`no remote ${remote}`);
  const send = copyOut(L.mem, ptr, len);
  const same = JSON.stringify(pack(send));
  const matches = (e: CallEffect): boolean =>
    e.call === to &&
    e.method === c.method &&
    e.within === within &&
    (!c.keyed || e.once === once) &&
    JSON.stringify(e.send) === same;
  const e = effect(
    L,
    isCall,
    matches,
    () => `a call to ${to}.${c.method} within ${within} ms`,
    () => {
      throw new Pending({
        to,
        send,
        within,
        method: c.method,
        fingerprint: c.fingerprint,
        ...(c.keyed ? { once } : {}),
      });
    },
  );
  L.o.trace?.push({ call: to, method: c.method, within, status: e.status });
  return replyBlock(L.mem, STATUS.indexOf(e.status), unpack(e.reply));
}

const lenient = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });
const NO_SECRET = 0xffffffff;

// env.secret(ptr, len): the value of the secret of that name, as a block (its length as 4 bytes, NO_SECRET for none,
// then its bytes). Logged as { secret, version }, never the value: a replay reads that version from the store, and
// when the store no longer has it, the replay stops and says so, rather than give the run a value it never saw.
function secretOf(L: Linked, ptr: number, len: number): number {
  const name = lenient.decode(copyOut(L.mem, ptr, len));
  const store = L.o.secrets;
  let value: Uint8Array | null = null;
  const read = (): SecretEffect => {
    const got = SECRET_NAME.test(name) ? (store?.read(name) ?? null) : null;
    value = got?.value ?? null;
    return { secret: name, version: got?.version ?? null };
  };
  const e = effect(
    L,
    isSecret,
    x => x.secret === name,
    () => `the secret ${name}`,
    read,
  );
  if (e.version !== null && value === null) {
    value = store?.at(name, e.version) ?? null;
    if (value === null)
      throw new Error(
        `the secret ${name} at version ${e.version}, which this run read, is no longer held (it was deleted or replaced since): the run cannot be run again from its log`,
      );
  }
  L.o.trace?.push({ secret: e.secret, version: e.version });
  if (value === null) {
    const at = L.mem.alloc(4);
    new DataView(L.mem.memory.buffer).setUint32(at, NO_SECRET, true);
    return at;
  }
  const got: Uint8Array = value;
  if (!L.read.some(r => r.name === name && r.value.length === got.length && r.value.every((b, i) => b === got[i])))
    L.read.push({ name, value: got });
  const at = L.mem.alloc(4 + got.length);
  new DataView(L.mem.memory.buffer).setUint32(at, got.length, true);
  new Uint8Array(L.mem.memory.buffer, at + 4, got.length).set(got);
  return at;
}

/** The request std/http.tape's fetch wrote: { method, url, key, headers: [[name, value], …] }. */
function fetchRequest(text: string, body: Uint8Array): FetchPending['request'] {
  const v: unknown = JSON.parse(text);
  const o = typeof v === 'object' && v !== null ? v : {};
  const str = (k: string): string => {
    const x: unknown = Reflect.get(o, k);
    return typeof x === 'string' ? x : '';
  };
  const key: unknown = Reflect.get(o, 'key');
  const list: unknown = Reflect.get(o, 'headers');
  const headers = (Array.isArray(list) ? list : []).flatMap((h: unknown): [string, string][] =>
    Array.isArray(h) && typeof h[0] === 'string' && typeof h[1] === 'string' ? [[h[0].toLowerCase(), h[1]]] : [],
  );
  return { method: str('method'), url: str('url'), headers, body, key: typeof key === 'string' ? key : null };
}

// env.http(request ptr, len, body ptr, len, within): the reply from the log, or stop this run so the host can make
// the request, as a call does. The entry holds the request with every secret value the run read written out, and
// the reply with each held (host/secrets.ts); a replay compares the request written the same way.
function httpOut(L: Linked, rp: number, rn: number, bp: number, bn: number, within: number): number {
  const request = fetchRequest(lenient.decode(copyOut(L.mem, rp, rn)), copyOut(L.mem, bp, bn));
  const read = [...L.read];
  const logged: FetchPending['logged'] = {
    fetch: redactedText(request.url, read),
    method: request.method,
    headers: request.headers.map(([name, v]) => ({ name, value: redactedText(v, read) })),
    body: pack(redacted(request.body, read)),
    within,
    ...(request.key === null ? {} : { key: redactedText(request.key, read) }),
  };
  const same = JSON.stringify([logged.fetch, logged.method, logged.headers, logged.body, logged.key ?? null]);
  const e = effect(
    L,
    isFetch,
    x => x.within === within && JSON.stringify([x.fetch, x.method, x.headers, x.body, x.key ?? null]) === same,
    () => `a ${request.method} of ${logged.fetch} within ${within} ms`,
    () => {
      throw new FetchPending(request, logged);
    },
  );
  L.o.trace?.push({ fetch: e.fetch, method: e.method, within: e.within, status: e.status });
  const reply = e.status === 'ok' ? release(unpack(e.reply), read) : unpack(e.reply);
  if (reply === null)
    throw new Error('this fetch reply holds a secret the run did not read: the log was not made by this run');
  return replyBlock(L.mem, STATUS.indexOf(e.status), reply);
}

// env.member(family, index): the Remote named <family>-<index>, added to this run's remotes. The same index gives
// the same Remote, and a replay asks in the same order, so the numbers agree.
function member(L: Linked, family: number, index: number): number {
  if (!Number.isSafeInteger(index) || index < 0) throw new Error(`member: index ${index} is not a whole number from 0`);
  const name = `${L.families[family]}-${index}`;
  const at = L.remotes.indexOf(name);
  return at >= 0 ? at : L.remotes.push(name) - 1;
}

// env.allocated(size), in a { profile: true } build: charge the bytes to the Tape function that asked, read
// from the Wasm frames of the stack. `reserve` is a Buf growing; no Tape frame means the host allocated
// (rows, decoded JSON, a call's reply).
function allocated(heap: Heap, size: number): void {
  const frames = [...(new Error().stack ?? '').matchAll(/at (.+?) \(wasm:\/\//g)]
    .map(m => m[1] ?? '')
    .map(n => n.replace(/^.*\./, n.includes('[') ? n : '$&'))
    .filter(n => n !== 'alloc');
  const own = frames.filter(n => n !== 'reserve' && !n.startsWith('&'));
  const fn = own[0] ?? '(host)';
  const k = frames[0] === 'reserve' ? `${fn} (Buf growth)` : fn;
  const row = heap.by.get(k) ?? { fn: k, bytes: 0, count: 0, from: new Map<string, number>() };
  heap.by.set(k, row);
  const bytes = (size + 7) & -8;
  row.bytes += bytes;
  row.count++;
  heap.total += bytes;
  const caller = own[1] ?? '(host)';
  row.from.set(caller, (row.from.get(caller) ?? 0) + bytes);
}

/** 53 random bits. */
function randomBits(L: Linked): number {
  if (L.o.random) return L.o.random();
  const [hi = 0, lo = 0] = crypto.getRandomValues(new Uint32Array(2));
  return (hi & 0x1fffff) * 4294967296 + lo;
}

// env.ask(kind): the time (0) or 53 random bits (1), logged so a replay sees the same values.
function ask(L: Linked, kind: number): number {
  const logged = !(L.live && !L.o.log);
  if (kind === 0) {
    const e = logged
      ? effect(
          L,
          isNow,
          () => true,
          () => 'the time',
          () => ({ now: Date.now() }),
        )
      : { now: Date.now() };
    if (logged) L.o.trace?.push(e);
    return e.now;
  }
  const fresh = (): { random: number } => ({ random: randomBits(L) });
  const e = logged
    ? effect(
        L,
        isRandom,
        () => true,
        () => 'a random number',
        fresh,
      )
    : fresh();
  if (logged) L.o.trace?.push(e);
  return e.random;
}

// env.wake(key, after): a timer. The host calls this program's `woken` with Wake(key) once `after` ms have
// passed. Logged ({ wake, after, due }) so a replay sees the same answer; when it is first set, it is written to
// the host store in the request's own transaction, so it is kept exactly when the request's writes are. Setting a key
// again moves its time. The run that set it is remembered, so the woken run joins that trace.
function wake(L: Linked, key: number, after: number): number {
  if (!Number.isSafeInteger(key)) throw new RangeError(`wake: key ${key} is not an integer within ±2^53`);
  const ms = Math.min(Math.max(0, after), MAX_WAKE_MS);
  const set = (): WakeEffect => {
    const e = { wake: key, after: ms, due: Date.now() + ms };
    if (L.live)
      putWake(storeOf(L), key, {
        due: e.due,
        trace: L.span?.trace ?? null,
        span: L.span?.span ?? hex(8),
        tries: 0,
      });
    return e;
  };
  const e =
    L.live && !L.o.log
      ? set()
      : effect(
          L,
          isWake,
          x => x.wake === key,
          () => `a timer with key ${key}`,
          set,
        );
  L.o.trace?.push(e);
  return e.after;
}

/** What the module imports of its host. */
function envOf(get: () => Linked): Record<string, (...args: never[]) => unknown> {
  // env.call_key(remote, call id, ptr, len, within, key ptr, key len): env.call with the command's key as text (a
  // record key arrives as its JSON). Modules built before keys were text import env.call, with an Int key.
  const keyed = (
    remote: number,
    id: number,
    ptr: number,
    len: number,
    within: number,
    kptr: number,
    klen: number,
  ): number => callOut(get(), remote, id, ptr, len, within, get().C[id]?.keyed ? textAt(get().mem, kptr, klen) : 0);
  return {
    sql: (id: number, ptr: number, mode: number) => sqlCall(get(), id, ptr, mode),
    call: (remote: number, id: number, ptr: number, len: number, within: number, once: number) =>
      callOut(get(), remote, id, ptr, len, within, once),
    call_key: keyed,
    member: (family: number, index: number) => member(get(), family, index),
    ask: (kind: number) => ask(get(), kind),
    wake: (key: number, after: number) => wake(get(), key, after),
    secret: (ptr: number, len: number) => secretOf(get(), ptr, len),
    http: (rp: number, rn: number, bp: number, bn: number, within: number) => httpOut(get(), rp, rn, bp, bn, within),
    // a Float's text: the shortest digits that read back as it (ECMA-262 Number::toString), as interp/float.ts
    float_text: (x: number) => block(get().mem, String(x)),
    // a decimal number's nearest Float (ECMA-262 StringToNumber, correctly rounded), for parse_float; NaN for none
    float_of: (ptr: number, len: number) => floatOf(get().mem, ptr, len),
    allocated: (size: number) => {
      const { heap } = get().o;
      if (heap) allocated(heap, size);
    },
    trace: (site: number, what: number) => {
      const { o } = get();
      if (!o.trace) return;
      if (o.traceMost === null || o.trace.length < o.traceMost) o.trace.push({ site, what });
      else if (o.traceCut) o.traceCut.n++;
    },
  };
}

// The first effect: which build ran, under which flag values; a method's log also holds the message it was sent,
// so the callee's log alone is enough to replay or trace it (pass null for the bytes).
function startOf(L: Linked, given: Uint8Array | null): Uint8Array {
  const fresh = (): Head => ({
    build: L.BUILD,
    flags: { ...L.flagNow },
    ...(L.target.method === undefined || !given ? {} : { method: L.target.method, message: pack(given) }),
    ...L.span,
  });
  const head = effect(
    L,
    isHead,
    () => true,
    () => 'the start of a request',
    fresh,
  );
  if (!L.live) {
    const m = head.method === undefined ? undefined : L.M.find(x => x.name === head.method);
    L.target = m ? { name: `serve_${m.name}`, params: m.params, method: m.name } : { name: 'handle', params: L.E };
  }
  if (!given && head.message === undefined)
    throw new Error(
      "no request bytes were given, and this log does not hold them (only a method's log records its message)",
    );
  if (head.build !== L.BUILD)
    throw new Error(
      `this log was recorded by build ${head.build}; this module is build ${L.BUILD}. Replay it through the build that made it.`,
    );
  if (!L.live) writeFlags(L.mem, L.F, head.flags, L.flagNow);
  return given ?? unpack(head.message ?? '');
}

/** The arguments the entry function takes: the request's bytes, and the number of each Remote. */
function argsOf(L: Linked, bytes: Uint8Array): number[] {
  return L.target.params.flatMap(p => {
    if (p.type === 'View') return [copyIn(L.mem, bytes), bytes.length];
    if (p.type === 'Remote') return [L.remotes.indexOf(p.name)];
    if (p.type === 'Remotes') return [L.families.indexOf(p.name)];
    if (['Sql', 'Clock', 'Entropy', 'Timer', 'Secrets', 'Http'].includes(p.type)) return [];
    throw new Error(
      `handle's parameter ${p.name} is a ${p.type}; the host can pass a View (the request), Sql, Remote, Remotes, Clock, Entropy, Timer, Secrets and Http`,
    );
  });
}

/** One run of the handler from the start of the request, against the log so far. */
function attempt(L: Linked, given: Uint8Array | null): Uint8Array<ArrayBuffer> {
  L.pos = 0;
  L.read = [];
  const logged = !(L.live && !L.o.log);
  const bytes = logged ? startOf(L, given) : (given ?? fail('no request bytes were given'));
  if (L.o.trace && L.F.length > 0) L.o.trace.push({ flags: { ...L.flagNow } });
  const call = (name: string, args: number[]): unknown => {
    const f = L.raw[name];
    return typeof f === 'function' ? f(...args) : fail(`the module exports no function ${name}`);
  };
  call('reset', []);
  const floor = globalOf(L, 'heap');
  if (!(L.target.name in L.raw))
    throw new Error(
      L.target.name === 'handle'
        ? `this program has no handle function; it serves: ${L.M.map(m => m.name).join(', ')}`
        : `no method ${L.target.name}`,
    );
  L.remotes = L.target.params.filter(p => p.type === 'Remote').map(p => p.name);
  L.families = L.target.params.filter(p => p.type === 'Remotes').map(p => p.name);
  const args = argsOf(L, bytes);
  let h = 0;
  try {
    h = Number(call(L.target.name, args));
  } catch (err) {
    if (err instanceof Pending || err instanceof FetchPending) throw err;
    // a run that stopped says how much memory it had used by then, and how many steps it had taken, as a finished
    // one does: the run to size is most often the one that ran out
    const [head] = L.effects;
    if (head && isHead(head) && L.live) noteUse(L, head, globalOf(L, 'heap') - floor);
    const why = globalOf(L, 'why');
    throw new Error(stopped(L, why, err), { cause: err });
  }
  return finished(L, bytes, h, floor);
}

// A rollback(out), or a trap, undoes the writes of the stretch it ends: those after the run's last call (the earlier
// stretches were committed before their calls). Each SQL write there, and each timer set there (its row in the host store is
// in the same transaction), is marked `undone` in the live run's log, so the log, its trace and every view of it say
// it did not stay. A read is not marked; a clock read or a random draw undoes nothing.
const WRITE = /\b(INSERT|UPDATE|DELETE|REPLACE)\b/i;
function markUndone(L: Linked, effects: readonly Effect[]): void {
  if (!L.live) return;
  let from = 0;
  effects.forEach((e, i) => {
    if (isCall(e) || isFetch(e)) from = i + 1;
  });
  for (const e of effects.slice(from)) if ((isSql(e) && WRITE.test(L.Q[e.q]?.sql ?? '')) || isWake(e)) e.undone = true;
}

/** What a live run used, written into its log: the bytes, the steps, and the step accounting the module was built for. */
function noteUse(L: Linked, head: Head, bytes: number): void {
  head.bytes = bytes;
  head.steps = globalOf(L, 'cost');
  if (L.stepVersion !== null) head.step_version = L.stepVersion;
}

/** The run's answer, with what it used written into its log. */
function finished(L: Linked, bytes: Uint8Array, h: number, floor: number): Uint8Array<ArrayBuffer> {
  // how much memory this run used: the same number on every run and every replay of the same request
  L.used = globalOf(L, 'heap') - floor;
  L.undone = globalOf(L, 'undo') !== 0;
  const [head] = L.effects;
  if (head && isHead(head) && L.live) {
    noteUse(L, head, L.used);
    if (L.undone) head.undone = true;
  }
  // handle's answer is a Response, given as its head and where its body is; a method's reply is its bytes
  const out = L.target.name === 'handle' ? frameAt(L.mem, h) : answerAt(L.mem, h);
  const { target, undone } = L;
  L.o.observe?.({
    target: target.name,
    method: target.method ?? null,
    bytes,
    effects: structuredClone(L.effects),
    out,
    undone,
  });
  if (undone) markUndone(L, L.effects);
  return out;
}

// ---- the app: what a host does with a linked module

export type RunOptions = {
  transaction?: Transaction;
  /** the time left for the whole request */
  deadlineMs?: number;
  method?: Method | null;
  /** runs in the last stretch's transaction, with the answer */
  done?: (out: Uint8Array) => void;
  trace?: From;
};
export type Ran = { out: Uint8Array<ArrayBuffer>; effects: Effect[] };
type Step = { out: Uint8Array<ArrayBuffer> } | { pending: Pending | FetchPending };

function handle(L: Linked, bytes: Uint8Array | null): Uint8Array<ArrayBuffer> {
  if (L.live) {
    L.effects = [];
    L.target = { name: 'handle', params: L.E };
    L.span = begin(null, L.o.name);
    const missing = missingWitnesses(entryCaps(L.E), L.o);
    if (missing.length > 0) fail('handle needs Sql; instantiate it with a database');
  }
  try {
    const out = attempt(L, bytes);
    if (L.live && L.effects.length > 0) L.o.sink?.(L.effects);
    if (L.undone && L.live) throw new Undo(out);
    return out;
  } catch (err) {
    const waits =
      err instanceof FetchPending ? `fetches ${err.logged.fetch}` : err instanceof Pending ? `calls ${err.to}` : null;
    throw waits === null ? err : new Error(`this handler ${waits}: use await app.run(bytes)`, { cause: err });
  }
}

/** One stretch of a run, in its transaction: up to the answer, or to a call whose reply is not in the log yet. */
function stretch(
  L: Linked,
  bytes: Uint8Array,
  mine: Effect[],
  to: Target,
  me: Span,
  o: Required<Pick<RunOptions, 'transaction' | 'done'>>,
): Step {
  try {
    return o.transaction((): Step => {
      [L.effects, L.target, L.span] = [mine, to, me];
      try {
        const out = attempt(L, bytes);
        if (L.undone) throw new Undo(out);
        o.done(out);
        return { out };
      } catch (err) {
        if (err instanceof Pending || err instanceof FetchPending) return { pending: err };
        throw err;
      }
    });
  } catch (err) {
    if (err instanceof Undo) return { out: err.out };
    // a run that failed (a trap, a storage error) rolled back; its log so far goes with the error, so the host
    // can record that it ran and what it did before the failure
    if (!(err instanceof Pending || err instanceof FetchPending)) markUndone(L, mine);
    const [head] = mine;
    if (head && isHead(head)) timeTook(head, me);
    if (
      typeof err === 'object' &&
      err !== null &&
      !('effects' in err && err.effects !== null && err.effects !== undefined)
    )
      Object.assign(err, { effects: mine });
    throw err;
  }
}

/** A run's head, told how long the run took: in ms, and in µs from the fine clock when the run began on it. */
function timeTook(head: Head, me: Span): void {
  head.took = Date.now() - me.at;
  if (me.at_us !== undefined) head.took_us = clockUs() - me.at_us;
}

// Requests to one object interleave at calls, so each run keeps its own log and installs it for each stretch.
function runLogged(L: Linked, bytes: Uint8Array, options: RunOptions = {}): Promise<Ran> {
  const { transaction = direct, deadlineMs = Infinity, method = null, done = () => {}, trace: from = null } = options;
  const mine: Effect[] = [];
  const me = begin(from, L.o.name);
  const end = Date.now() + deadlineMs;
  const to: Target = method
    ? { name: `serve_${method.name}`, params: method.params, method: method.name }
    : { name: 'handle', params: L.E };
  if (method === null) {
    const missing = missingWitnesses(entryCaps(L.E), L.o);
    if (missing.length > 0) fail('handle needs Sql; instantiate it with a database');
  }
  const caller = { services: L.o.services, name: L.o.name, timers: L.o.timers, http: L.o.http };
  const next = async (): Promise<Ran> => {
    const s = stretch(L, bytes, mine, to, me, { transaction, done });
    if ('out' in s) {
      const [head] = mine;
      if (head && isHead(head)) timeTook(head, me);
      if (mine.length > 0) L.o.sink?.(mine);
      return { out: s.out, effects: mine };
    }
    const parent = { trace: me.trace, parent: me.span },
      left = end - Date.now();
    if (s.pending instanceof FetchPending) {
      // the values this run had read when it asked: the same ones a replay will have read at this point
      const read = [...L.read];
      mine.push(await performFetch(caller, s.pending, parent, left, reply => hold(reply, read)));
    } else mine.push(await perform(caller, s.pending, parent, left));
    return next();
  };
  return next();
}

export type ServeRequest = {
  method: string;
  fingerprint: string;
  key?: string | null;
  withinMs?: number;
  trace?: From;
};
export type Served = { status: MethodOutcome; body: Uint8Array; effects?: Effect[] };
// A method's reply: "0" and the reply, "1" and its error (the value of the method's error type, as JSON), "2" and why
// the message did not decode (the two sides disagree: skew, never a refusal the caller would compensate for).
const answerOf = (out: Uint8Array): { status: MethodOutcome; body: Uint8Array } => ({
  status: out[0] === 48 ? 'ok' : out[0] === 49 ? 'rejected' : 'skew',
  body: out.subarray(1),
});

// A key names one command: sent again with the same message it is answered from the stored reply; with another
// message nothing runs, and the answer is skew, not rejected: the first message may have run, so the caller must
// not take this as a refusal it can compensate for (finding M1 of the calls model; a key reused for a different
// command is a bug in the caller, which a replay would hide). A row stored before messages were kept (message
// NULL) is replayed. A `pending` row is a claim (below), and its body names the run that holds it.
function storedReply(L: Linked, key: string, method: string, message: string): Served | { claim: string } | null {
  const seen = getCall(storeOf(L), key);
  if (!seen) return null;
  const { status, body, message: before } = seen;
  if (typeof before === 'string' && before !== message)
    return {
      status: 'skew',
      body: enc.encode(
        `the key ${key} was used before for another ${method} message (${before.length > 200 ? `${before.slice(0, 200)}…` : before}); a key names one command, so this one (${message.length > 200 ? message.slice(0, 200) + '…' : message}) did not run (the first may have)`,
      ),
    };
  if (status === PENDING) return { claim: body };
  return { status: isOutcome(status) ? status : 'skew', body: enc.encode(body) };
}

// A run of a keyed method claims its key: a `pending` row goes in the transaction of the run's first stretch, so it
// is committed with the first writes, before any call the method makes. Requests to one object interleave at calls,
// so a second send of the key can arrive while the first run waits on one; it finds the claim and waits for that
// run's reply instead of running the method again. RUNNING holds the runs alive in this isolate, by key and claim.
// A claim no run here holds was left by a run that ended without its reply (its object reset while it waited, or
// clearing the claim failed): what that run committed stands, as it did before claims, and the key is run again.
const PENDING = 'pending';
const RUNNING = new Map<string, Promise<Served>>();
type Claim = { key: string; claim: string; message: string };

// One call from another object: check the two sides agree on the method, answer a repeated key from the stored
// reply or from the run that holds its claim, otherwise run the method and store its reply in the same
// transaction as its last writes.
async function serve(
  L: Linked,
  req: ServeRequest,
  bytes: Uint8Array,
  { transaction = direct }: { transaction?: Transaction } = {},
): Promise<Served> {
  const { method, fingerprint, key = null } = req;
  const m = L.M.find(x => x.name === method);
  const skew = (text: string): Served => ({ status: 'skew', body: enc.encode(text) });
  if (!m) return skew(`no method ${method} here; this build serves: ${L.M.map(x => x.name).join(', ') || 'nothing'}`);
  if (m.fingerprint !== fingerprint)
    return skew(`${method} is defined differently on the two sides (caller ${fingerprint}, callee ${m.fingerprint})`);
  const missing = missingWitnesses(capsOf(m), L.o);
  if (missing.length > 0) fail(`this method ${method} needs ${missing.join(', ')}; instantiate it with a database`);
  if (key === null) return runServed(L, m, req, bytes, transaction, null);
  const message = utf8.decode(bytes);
  // nothing below awaits before the run's first stretch has claimed the key
  const stored = storedReply(L, key, method, message);
  if (stored && 'status' in stored) return stored;
  const held = stored ? RUNNING.get(`${key}\u0000${stored.claim}`) : undefined;
  if (held) return waitFor(L, held, req, bytes, transaction);
  const claim = hex(8),
    id = `${key}\u0000${claim}`;
  const running = runServed(L, m, req, bytes, transaction, { key, claim, message });
  running.catch(() => {}); // a waiter that sees it fail sends the key again; the failure is its own caller's
  RUNNING.set(id, running);
  try {
    return await running;
  } finally {
    RUNNING.delete(id);
  }
}

// A second send of a key while its first run waits gets that run's reply, without its log (the log is the first
// run's). When the first run fails, this send runs the key again, as a send after it would. A first run that
// outlasts this send's budget leaves the outcome unknown: unreachable, which a caller sends again with the same key
// and never compensates for, as for a storage failure.
async function waitFor(
  L: Linked,
  held: Promise<Served>,
  req: ServeRequest,
  bytes: Uint8Array,
  transaction: Transaction,
): Promise<Served> {
  const { key = null, withinMs = Infinity } = req;
  const busy: Served = {
    status: 'unreachable',
    body: enc.encode(`the key ${key} is being run by an earlier send that has not finished; send it again`),
  };
  let timer: unknown = null;
  const late = new Promise<Served>(ok => {
    if (Number.isFinite(withinMs))
      timer = L.o.timers.set(() => {
        ok(busy);
      }, withinMs);
  });
  try {
    const first = await Promise.race([held, late]);
    return first === busy ? busy : { status: first.status, body: first.body };
  } catch {
    return await serve(L, req, bytes, { transaction });
  } finally {
    L.o.timers.clear(timer);
  }
}

// The method's run. With a claim, the claim goes in the first stretch's transaction (over one no run holds) and
// the reply over it in the last. A run that ends without its reply (a failure, a rollback after a call) clears its
// claim, so the key runs again when it is sent again; a run cut short keeps it, since its object reset.
async function runServed(
  L: Linked,
  m: Method,
  req: ServeRequest,
  bytes: Uint8Array,
  transaction: Transaction,
  c: Claim | null,
): Promise<Served> {
  const { withinMs = Infinity, trace = null } = req;
  const put = (status: string, body: string): void => {
    if (c) putCall(storeOf(L), c.key, { status, body, message: c.message });
  };
  const store = (out: Uint8Array): void => {
    const a = answerOf(out);
    put(a.status, utf8.decode(a.body));
  };
  let first = true;
  const claiming: Transaction = f =>
    transaction(() => {
      if (first && c) put(PENDING, c.claim);
      const r = f();
      first = false;
      return r;
    });
  const clear = (): void => {
    try {
      if (c) {
        const row = getCall(storeOf(L), c.key);
        if (row && row.status === PENDING && row.body === c.claim)
          transaction(() => {
            deleteCall(storeOf(L), c.key);
          });
      }
    } catch {
      // the claim stays; no run holds it, so the next send of the key runs it
    }
  };
  try {
    const ran = await runLogged(L, new Uint8Array(bytes), {
      transaction: c ? claiming : transaction,
      deadlineMs: withinMs,
      method: m,
      done: store,
      trace,
    });
    clear();
    return { ...answerOf(ran.out), effects: ran.effects };
  } catch (err) {
    if (!isCut(err)) clear();
    throw err;
  }
}

type Declared = { name: string; settled: boolean; with?: string[]; sql: string };
export type Broken = { name: string; settled: boolean; rows: Record<string, Cell>[] };
const declaredIn = (module: WebAssembly.Module): Declared[] => listed<Declared>(module, 'invariants');

// The program's invariants that do not hold now (rows: up to 5 of what is wrong). settled: true also runs the ones
// that hold only once nothing is in flight and no timer is set. One that reads another program's tables is the
// simulator's to run.
function invariants(L: Linked, module: WebAssembly.Module, settled: boolean): Broken[] {
  return declaredIn(module).flatMap(v => {
    if ((v.settled && !settled) || (v.with?.length ?? 0) > 0) return [];
    const rows = sqlOf(L).exec(v.sql).toArray();
    return rows.length > 0 ? [{ name: v.name, settled: v.settled, rows: rows.slice(0, 5).map(r => ({ ...r })) }] : [];
  });
}

export type Woken = { key: number; status: Status; body: Uint8Array; effects: Effect[] };
const isCut = (err: unknown): boolean => typeof err === 'object' && err !== null && 'cut' in err && Boolean(err.cut);

// A storage failure (not the program's doing), the same classification the service uses (host/failure.ts).
const transientError = (err: unknown): boolean => transientBetween(err);
/** How long a timer whose run failed on storage waits before it is tried again: `first` ms, doubling, at most `most`. */
export const WAKE_RETRY = { first: 1000, most: 15 * 60 * 1000 };

// Run `woken` for one due key, as a child span of the run that set it. Its row goes in the same transaction as
// the run's last writes, so a run cut short (the object reset while it waited on a call) is woken again: at
// least once, and each run continues from the data, like any request. A run that fails on storage (`transient`,
// by default a storage failure) keeps its timer too, set for later: WAKE_RETRY's wait, doubling with each
// such failure in a row. A run that traps or rolls back is not retried by the timer: it would fail the same way;
// its row is removed and the failure is in its log. Null when the key is not due.
async function wakeDue(
  L: Linked,
  key: number,
  {
    transaction = direct,
    now = Date.now(),
    transient = transientError,
  }: { transaction?: Transaction; now?: number; transient?: (err: unknown) => boolean } = {},
): Promise<Woken | null> {
  const m = L.M.find(x => x.name === 'woken') ?? fail('this program exports no woken');
  const row = getWake(storeOf(L), key);
  if (!row || row.due > now) return null;
  const { due, span } = row;
  const gone = (): void => {
    const held = getWake(storeOf(L), key);
    if (held && held.span === span) deleteWake(storeOf(L), key);
  };
  try {
    const trace = typeof row.trace === 'string' ? { trace: row.trace, parent: span } : null;
    const ran = await runLogged(L, enc.encode(JSON.stringify({ key })), { transaction, method: m, done: gone, trace });
    if (L.undone) transaction(gone);
    const [head] = ran.effects;
    if (head && isHead(head)) head.woke = { key, due };
    return { key, ...answerOf(ran.out), effects: ran.effects };
  } catch (err) {
    // a run cut short keeps its timer: it is woken again
    if (isCut(err)) throw err;
    if (transient(err)) {
      const tries = row.tries,
        wait = Math.min(WAKE_RETRY.first * 2 ** Math.min(tries, 30), WAKE_RETRY.most);
      try {
        transaction(() => {
          const nowRow = getWake(storeOf(L), key);
          if (nowRow && nowRow.span === span)
            putWake(storeOf(L), key, { ...nowRow, due: now + wait, tries: nowRow.tries + 1 });
        });
      } catch {
        // storage is still failing: the timer stays as it was, due, and is tried when the host next runs due timers
      }
    } else transaction(gone);
    throw err;
  }
}

/** Timers. due: the keys whose time has come, oldest first. next: the earliest time set, or null. */
function dueKeys(L: Linked, now: number): number[] {
  if (!L.M.some(x => x.name === 'woken')) return [];
  return dueWakes(storeOf(L), now);
}
function nextDue(L: Linked): number | null {
  if (!L.M.some(x => x.name === 'woken')) return null;
  return nextWakeDue(storeOf(L));
}

function linked(module: WebAssembly.Module, options: LinkOptions): Linked {
  const F = listed<FlagDecl>(module, 'flags');
  const E = listed<HostParam>(module, 'entry');
  const {
    sql,
    log = true,
    recorded = null,
    trace = null,
    traceMost = null,
    traceCut = null,
    services = {},
    name = null,
  } = options;
  const { sink = null, heap = null, random = null, timers = REAL_TIMERS, observe = null } = options;
  const store = storeFor(options.sql, options.store);
  const { secrets = null, http = null } = options;
  const holder: { L: Linked | null } = { L: null };
  let names: Map<number, string> | null = null;
  const raw = new WebAssembly.Instance(module, {
    env: envOf(() => holder.L ?? fail('the module called its host while it was being linked')),
  }).exports;
  const memory = raw['memory'];
  const alloc = raw['alloc'];
  if (!(memory instanceof WebAssembly.Memory) || typeof alloc !== 'function')
    return fail('not a Tape module: it exports no memory or no alloc');
  const L: Linked = {
    Q: listed<Query>(module, 'queries'),
    F,
    E,
    BUILD: String(section(module, 'build')),
    C: listed<CallDecl>(module, 'calls'),
    M: listed<Method>(module, 'methods'),
    o: {
      sql,
      log,
      recorded,
      trace,
      traceMost,
      traceCut,
      services,
      name,
      sink,
      heap,
      random,
      timers,
      observe,
      secrets,
      http,
      store,
    },
    read: [],
    live: !recorded,
    mem: { memory, alloc: size => Number(alloc(size)) },
    raw,
    stepVersion: stepVersionOf(module),
    flagNow: Object.fromEntries(F.map(f => [f.name, f.default])),
    names: () => (names ??= functionNames(module)),
    target: { name: 'handle', params: E },
    remotes: [],
    families: [],
    span: null,
    used: 0,
    undone: false,
    effects: recorded ?? [],
    pos: 0,
  };
  holder.L = L;
  return L;
}

/** A module linked to its host. */
export function link(module: WebAssembly.Module, options: LinkOptions = {}) {
  const L = linked(module, options);
  return {
    get bytesUsed(): number {
      return L.used;
    },
    get undone(): boolean {
      return L.undone;
    },
    get effects(): Effect[] {
      return L.effects;
    },
    get remotes(): string[] {
      return L.remotes;
    },
    get flagValues(): Flags {
      return { ...L.flagNow };
    },
    replayed: (): number => L.pos,
    exports: L.raw,
    build: L.BUILD,
    flags: L.F,
    setFlags: (values: Flags): void => writeFlags(L.mem, L.F, values, L.flagNow),
    handle: (bytes: Uint8Array | null): Uint8Array<ArrayBuffer> => handle(L, bytes),
    /** handle inside a transaction: f => ctx.storage.transactionSync(f). rollback(out) undoes the writes and still answers. */
    handleIn(transaction: Transaction, bytes: Uint8Array): Uint8Array<ArrayBuffer> {
      const tx = storeOf(L).transact(transaction);
      try {
        return tx(() => handle(L, bytes));
      } catch (err) {
        if (err instanceof Undo) return err.out;
        // a trap: the transaction rolled back what this run wrote
        markUndone(L, L.effects);
        throw err;
      }
    },
    runLogged: (bytes: Uint8Array, o?: RunOptions): Promise<Ran> =>
      runLogged(L, bytes, { ...o, transaction: storeOf(L).transact(o?.transaction ?? direct) }),
    run: async (bytes: Uint8Array, o?: RunOptions): Promise<Uint8Array<ArrayBuffer>> =>
      (await runLogged(L, bytes, { ...o, transaction: storeOf(L).transact(o?.transaction ?? direct) })).out,
    serve: (req: ServeRequest, bytes: Uint8Array, o?: { transaction?: Transaction }): Promise<Served> => {
      const m = L.M.find(x => x.name === req.method);
      const keyed = req.key !== undefined && req.key !== null;
      const writes = keyed || (m !== undefined && (capsOf(m).includes('Sql') || capsOf(m).includes('Timer')));
      const inner = o?.transaction ?? direct;
      return serve(L, req, bytes, { transaction: writes ? storeOf(L).transact(inner) : inner });
    },
    invariants: ({ settled = false }: { settled?: boolean } = {}): Broken[] => invariants(L, module, settled),
    declared: (): Declared[] => declaredIn(module),
    due: (now = Date.now()): number[] => dueKeys(L, now),
    next: (): number | null => nextDue(L),
    wake: (
      key: number,
      o?: { transaction?: Transaction; now?: number; transient?: (err: unknown) => boolean },
    ): Promise<Woken | null> => wakeDue(L, key, { ...o, transaction: storeOf(L).transact(o?.transaction ?? direct) }),
    store: storeOf(L),
  };
}
export type App = ReturnType<typeof link>;
