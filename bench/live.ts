// bench/live.ts: a capped load test against a live tape service, on a throwaway account that is deleted afterwards.
//   TAPE_TOKEN=… node bench/live.ts [--base https://tape.ivar.workers.dev] [--seconds 60] [--rps 8] [--out file.json]
// The token is the operator bearer token, from the environment only; this script never prints it. Default 60 s at
// 8 requests/s. Checks: p50/p99, error rate, that a repeated Idempotency-Key replays the stored 200, and that a
// 1 s wake runs.
import '../node25.ts';
import { writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const opt = (name: string, fallback: string): string => {
  const i = args.indexOf(`--${name}`);
  return i < 0 ? fallback : (args[i + 1] ?? fallback);
};
const base = opt('base', process.env['TAPE_BASE'] ?? 'https://tape.ivar.workers.dev').replace(/\/$/, '');
const seconds = Number(opt('seconds', '60'));
const rps = Number(opt('rps', '8'));
const out = opt('out', '');
const token = process.env['TAPE_TOKEN'] ?? '';
if (token === '' || !/^https?:\/\//.test(base) || !(seconds > 0) || !(rps > 0)) {
  console.error('usage: TAPE_TOKEN=… node bench/live.ts [--base <url>] [--seconds 60] [--rps 8] [--out file.json]');
  process.exit(2);
}

const SOURCE = `schema "CREATE TABLE IF NOT EXISTS notes(id TEXT PRIMARY KEY NOT NULL, body TEXT NOT NULL)"
type Id { Id(id: View) }
type Note { Note(body: View) }
type Done { Done }
fn handle(raw: View, db: Sql, timer: Timer) -> Response {
  match request(raw) {
    Request(method: Put, path: "/n/" ++ id, body) -> write(db: db, timer: timer, id: id, body: body)
    Request(method: Get, path: "/n/" ++ id) -> read(db: db, id: id)
    _ -> empty(status: 404)
  }
}
fn write(db: Sql, timer: Timer, id: View, body: View) -> Response {
  let result = sql_first(db, row: Id, query: "INSERT INTO notes(id, body) VALUES (:id, :body) ON CONFLICT(id) DO NOTHING RETURNING id", id: id, body: body)
  match result {
    Some(value) -> {
      do wake(after: 1000, key: 1)
      buf() |> write_text(text: "created") |> respond(status: 201)
    }
    None -> buf() |> write_text(text: "replay") |> respond(status: 200)
  }
}
fn read(db: Sql, id: View) -> Response {
  let found = sql_first(db, row: Note, query: "SELECT body FROM notes WHERE id = :id", id: id)
  match found {
    Some(value: Note(body)) -> buf() |> write_text(text: body) |> respond(status: 200)
    None -> empty(status: 404)
  }
}
export fn woken(timer: Timer, message: Wake) -> Result[Done, View] {
  Ok(value: Done)
}
`;

const auth = { authorization: `Bearer ${token}`, 'x-tape-synthetic': 'bench-live' };
const stamp = new Date()
  .toISOString()
  .replaceAll(/[-:TZ.]/g, '')
  .slice(0, 14);
const rand = Math.floor(Math.random() * 36 ** 4)
  .toString(36)
  .padStart(4, '0');
const account = `opsload-${stamp}-${rand}`.toLowerCase();
const name = 'notes';

type Sample = { path: string; status: number; ms: number; error?: string };
const samples: Sample[] = [];

const call = async (path: string, init: RequestInit = {}): Promise<Response> => {
  const r = await fetch(`${base}${path}`, {
    ...init,
    headers: { ...auth, ...Object.fromEntries(new Headers(init.headers ?? {})) },
    signal: AbortSignal.timeout(15_000),
  });
  return r;
};

const pct = (values: readonly number[], p: number): number => {
  if (values.length === 0) return NaN;
  const s = values.toSorted((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))] ?? NaN;
};

const sleep = (ms: number): Promise<void> =>
  new Promise(resolve => {
    setTimeout(resolve, ms);
  });

const timed = async (path: string, init: RequestInit = {}): Promise<Sample> => {
  const t0 = Date.now();
  try {
    const r = await call(path, init);
    await r.arrayBuffer();
    const sample = { path, status: r.status, ms: Date.now() - t0 };
    samples.push(sample);
    return sample;
  } catch (e) {
    const sample = { path, status: 0, ms: Date.now() - t0, error: e instanceof Error ? e.message : String(e) };
    samples.push(sample);
    return sample;
  }
};

const put = (id: string, body: string, key: string): Promise<Sample> =>
  timed(`/${account}/${name}/v/1/n/${id}`, {
    method: 'PUT',
    body,
    headers: { 'idempotency-key': key, 'content-type': 'text/plain' },
  });

const getNote = (id: string): Promise<Sample> => timed(`/${account}/${name}/v/1/n/${id}`);

let cleaned = false;
const cleanup = async (): Promise<void> => {
  if (cleaned) return;
  cleaned = true;
  const r = await call(`/_accounts/${account}`, {
    method: 'DELETE',
    body: JSON.stringify({ confirm: account }),
    headers: { 'content-type': 'application/json' },
  });
  const text = await r.text();
  if (r.status !== 200)
    console.error(`cleanup: DELETE /_accounts/${account} answered ${r.status}: ${text.slice(0, 200)}`);
  else console.log(`cleanup: deleted account ${account}`);
};

const report: Record<string, unknown> = { base, account, name, seconds, rps, at: new Date().toISOString() };
try {
  const up = await call(`/${account}/${name}`, { method: 'POST', body: SOURCE });
  const uploaded = await up.text();
  if (up.status !== 201) throw new Error(`upload answered ${up.status}: ${uploaded.slice(0, 300)}`);
  console.log(`uploaded ${account}/${name}`);

  const first = await put('seed', 'hello', 'seed-1');
  if (first.status !== 201) throw new Error(`seed put answered ${first.status}`);
  const replay = await put('seed', 'hello', 'seed-1');
  if (replay.status !== 200) throw new Error(`idempotent replay answered ${replay.status}, wanted 200`);
  const read = await getNote('seed');
  if (read.status !== 200) throw new Error(`seed get answered ${read.status}`);
  console.log(`idempotent replay: first ${first.status} in ${first.ms} ms, replay ${replay.status} in ${replay.ms} ms`);

  const t0 = Date.now();
  const pending: Promise<Sample>[] = [];
  let i = 0;
  while (Date.now() - t0 < seconds * 1000) {
    const n = i++;
    const kind = n % 5;
    if (kind === 0) pending.push(put(`k${n}`, `body-${n}`, `once-${n}`));
    else if (kind === 1) pending.push(put('seed', 'hello', 'seed-1'));
    else pending.push(getNote(n % 2 === 0 ? 'seed' : `k${Math.max(0, n - 3)}`));
    // oxlint-disable-next-line no-await-in-loop -- paced, not batched
    await sleep(1000 / rps);
  }
  await Promise.all(pending);
  const load = samples.slice(3);
  const walls = load.map(s => s.ms);
  const errors = load.filter(s => s.status === 0 || s.status >= 400);
  const replayOk = samples.filter(s => s.path.endsWith('/n/seed') && s.status === 200).length;
  const p50 = pct(walls, 0.5);
  const p99 = pct(walls, 0.99);
  console.log(
    `load ${seconds}s at ${rps}/s: ${load.length} requests, p50 ${p50.toFixed(0)} ms, p99 ${p99.toFixed(0)} ms, errors ${errors.length} (${((errors.length / Math.max(load.length, 1)) * 100).toFixed(2)}%)`,
  );
  report['requests'] = load.length;
  report['p50_ms'] = p50;
  report['p99_ms'] = p99;
  report['errors'] = errors.length;
  report['error_rate'] = errors.length / Math.max(load.length, 1);
  report['replay_200s'] = replayOk;
  report['statuses'] = Object.fromEntries(
    [...load.reduce((m, s) => m.set(s.status, (m.get(s.status) ?? 0) + 1), new Map<number, number>())].toSorted(
      (a, b) => a[0] - b[0],
    ),
  );

  // the seed put set a 1 s wake at first.ms; by the end of the load run it should already have fired
  let wakeRuns = 0;
  let wakeLag: number | null = null;
  for (let k = 0; k < 40; k++) {
    const w = await call(`/${account}/${name}/wakes`);
    const payload: unknown = await w.json();
    const raw: unknown = typeof payload === 'object' && payload !== null ? Reflect.get(payload, 'runs') : undefined;
    const list: unknown[] = Array.isArray(raw) ? raw : [];
    wakeRuns = list.length;
    if (wakeRuns > 0) {
      const run0 = list[0];
      const began =
        typeof run0 === 'object' && run0 !== null && typeof Reflect.get(run0, 'began') === 'string'
          ? Date.parse(String(Reflect.get(run0, 'began')))
          : NaN;
      const due =
        typeof run0 === 'object' && run0 !== null && typeof Reflect.get(run0, 'due') === 'string'
          ? Date.parse(String(Reflect.get(run0, 'due')))
          : NaN;
      wakeLag = Number.isFinite(began) && Number.isFinite(due) ? Math.max(0, began - due) : 0;
      break;
    }
    // oxlint-disable-next-line no-await-in-loop -- polling the alarm
    await sleep(250);
  }
  console.log(
    wakeRuns > 0
      ? `wake: ${wakeRuns} run(s) observed, lag ${wakeLag} ms after the 1 s due time`
      : 'wake: no run observed within 10 s of the 1 s timer',
  );
  report['wake_runs'] = wakeRuns;
  report['wake_lag_ms'] = wakeLag;

  if (errors.length > 0 || wakeRuns === 0 || replayOk === 0) {
    report['ok'] = false;
    if (out !== '') writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
    await cleanup();
    process.exit(1);
  }
  report['ok'] = true;
  if (out !== '') writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  await cleanup();
} catch (e) {
  report['ok'] = false;
  report['error'] = e instanceof Error ? e.message : String(e);
  if (out !== '') writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  console.error(e instanceof Error ? e.message : e);
  await cleanup();
  process.exit(1);
}
