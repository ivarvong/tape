// Replay-backed local forks. A fresh simulator world per branch. Never load executable Wasm from the file.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { getMigrations, callRows, storeFor, wakeRows } from '../host.ts';
import { auto } from '../sim.ts';
import type { Auto } from '../sim/model.ts';
import { apply } from '../sim/apply.ts';
import { declared, rowsOf } from '../sim/checks.ts';
import { settle } from '../sim/settle.ts';
import { boot, enabled, relink, rng } from '../sim/world.ts';
import type { Client, Model, World } from '../sim/world.ts';

type Source = { name: string; text: string };
type Fork = { version: 1; files: Source[]; history: string[]; fingerprint: string };
const digest = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const read = (path: string) => readFileSync(path, 'utf8');
const json = (path: string): unknown => JSON.parse(read(path));
function strings(x: unknown): string[] {
  if (!Array.isArray(x) || !x.every(v => typeof v === 'string' && /^[A-Z]+ \/[^\r\n]*/.test(v)))
    throw new Error('expected an array of Tape request strings');
  return x.map(String);
}
function parse(x: unknown): Fork {
  if (
    x === null ||
    typeof x !== 'object' ||
    !('version' in x) ||
    x.version !== 1 ||
    !('files' in x) ||
    !Array.isArray(x.files) ||
    !('history' in x) ||
    !('fingerprint' in x) ||
    typeof x.fingerprint !== 'string'
  )
    throw new Error('invalid fork');
  const files = x.files.map((f: unknown) => {
    if (
      f === null ||
      typeof f !== 'object' ||
      !('name' in f) ||
      typeof f.name !== 'string' ||
      !('text' in f) ||
      typeof f.text !== 'string'
    )
      throw new Error('invalid source');
    return { name: f.name, text: f.text };
  });
  return { version: 1, files, history: strings(x.history), fingerprint: x.fingerprint };
}
function compile(files: Source[]): Auto {
  if (
    !files[0] ||
    new Set(files.map(f => f.name)).size !== files.length ||
    files.some(f => !f.name || f.name in Object.prototype)
  )
    throw new Error('use distinct program names');
  const a = auto(files, { coverage: true });
  if (a.errors) throw new Error(JSON.stringify(a.errors));
  if (a.model.entry !== files[0].name) throw new Error('the first file must have a handle');
  if (Object.keys(a.stubs).length > 0)
    throw new Error('include all remote programs: ' + Object.keys(a.stubs).join(', '));
  for (const v of a.invariants)
    for (const peer of v.with ?? [])
      if (!Object.hasOwn(a.model.modules, peer)) throw new Error('missing invariant peer ' + peer);
  return a;
}
function state(world: World) {
  const tables = rowsOf(world);
  const host = Object.fromEntries(
    Object.entries(world.programs).map(([name, p]) => {
      const store = storeFor(p.sql);
      return [
        name,
        {
          migrations: getMigrations(store).map(({ version, hash }) => ({ version, hash })),
          calls: callRows(store),
          timers: wakeRows(store).map(({ key, due, tries }) => ({ key, due, tries })),
          schema: p.sql.exec('SELECT type,name,sql FROM sqlite_master ORDER BY type,name').toArray(),
        },
      ];
    }),
  );
  return { tables, host };
}
const client = (texts: string[]): Client => ({
  next: 0,
  busy: false,
  mem: { notes: {} },
  ops: texts.map(text => {
    const i = text.indexOf('\n');
    const req = i < 0 ? { line: text } : { line: text.slice(0, i), body: text.slice(i + 1) };
    return { name: req.line, make: () => req };
  }),
});
function issues(world: World) {
  if (world.crash) throw world.crash;
  return world.failed ? [world.failed] : declared(world, false);
}
function observe(model: Model, events: unknown[]): Model {
  return {
    ...model,
    observe: (name, run) => {
      const effects = run.effects.slice(1).map(e => {
        if ('q' in e) return { ...e, q: model.queries?.[name]?.[e.q]?.sql ?? e.q };
        if ('call' in e || 'fetch' in e)
          return { ...e, sent: undefined, sent_us: undefined, took: undefined, took_us: undefined };
        return e;
      });
      events.push({
        name,
        target: run.target,
        undone: run.undone,
        effects,
        answer: Buffer.from(run.out).toString('hex'),
      });
    },
  };
}
async function sequential(world: World, model: Model, texts: string[], events: unknown[]) {
  const clients = [client(texts)];
  const steps = [];
  let violations = issues(world);
  for (const text of texts) {
    if (violations.length > 0) break;
    let action: string | undefined = 'start c0';
    for (let i = 0; action && violations.length === 0; i++) {
      if (i >= 500) throw new Error('request exceeded 500 deliveries');
      await apply(world, model, clients, action);
      violations = issues(world);
      action = enabled(world, clients, 0).find(a => a.startsWith('deliver '));
    }
    const sent = world.sent.at(-1);
    if ((sent?.status ?? 0) === 0 && violations.length === 0) throw new Error('request did not complete');
    steps.push({
      request: text,
      status: sent?.status,
      body: sent?.answer,
      events: events.splice(0),
      state: state(world),
    });
  }
  return { steps, violations };
}
async function restore(base: Auto, files: Source[], history: string[], expected?: string) {
  const events: unknown[] = [];
  const model = observe(base.model, events);
  const world = boot(model);
  Date.now = () => world.clock;
  const prefix = await sequential(world, model, history, events);
  if (prefix.violations.length > 0) throw new Error('invalid starting state: ' + prefix.violations.join(', '));
  const fingerprint = digest({ files, history, prefix, state: state(world) });
  if (expected !== undefined && fingerprint !== expected) throw new Error('fork fingerprint mismatch');
  return { world, fingerprint, statuses: prefix.steps.map(s => s.status) };
}
async function experiment(fork: Fork, candidate: string, requests: string[], seeds: number, review?: string) {
  if (requests.length === 0) throw new Error('provide at least one request');
  const { files, history, fingerprint } = fork;
  const base = compile(files);
  const proposed = compile([{ name: base.model.entry, text: candidate }, ...files.slice(1)]);
  const removed = base.invariants.filter(v => !proposed.invariants.some(p => digest(p) === digest(v))).map(v => v.name);
  const fresh = async (a: Auto, events: unknown[]) => {
    const { world } = await restore(base, files, history, fingerprint);
    const model = observe(a.model, events);
    relink(world, model);
    return { world, model };
  };
  const timeline = async (a: Auto) => {
    const events: unknown[] = [];
    const { world, model } = await fresh(a, events);
    const initial = state(world);
    const result = await sequential(world, model, requests, events);
    return { initial, ...result };
  };
  const before = await timeline(base);
  const after = await timeline(proposed);
  const violations = [
    ...before.violations.map(v => 'baseline: ' + v),
    ...after.violations,
    ...removed.map(v => 'missing invariant: ' + v),
  ];
  const migrationChanged = digest(before.initial) !== digest(after.initial);
  const differences = requests.flatMap((request, index) => {
    const a = before.steps[index],
      b = after.steps[index];
    if (digest(a ?? null) === digest(b ?? null)) return [];
    const tables = new Set([...Object.keys(a?.state.tables ?? {}), ...Object.keys(b?.state.tables ?? {})]);
    return [
      {
        index,
        request,
        baseline: { status: a?.status, body: a?.body },
        candidate: { status: b?.status, body: b?.body },
        changedTables: [...tables].filter(
          t => digest(a?.state.tables[t] ?? null) !== digest(b?.state.tables[t] ?? null),
        ),
        hostChanged: digest(a?.state.host ?? null) !== digest(b?.state.host ?? null),
        events:
          digest(a?.events ?? null) === digest(b?.events ?? null) ? undefined : { before: a?.events, after: b?.events },
      },
    ];
  });
  const token = digest({ fingerprint, candidate, requests, before, after });
  const needsReview = migrationChanged || differences.length > 0;
  const reviewed = review === undefined ? !needsReview : review === token;
  const faults: Record<string, number> = {};
  let ran = 0;
  let counterexample;
  for (let seed = 1; seed <= seeds && violations.length === 0; seed++) {
    const { world, model } = await fresh(proposed, []);
    const clients = requests.map(t => client([t]));
    const pick = rng(seed);
    const script: string[] = [];
    ran++;
    for (let i = 0; i < 500; i++) {
      const actions = enabled(world, clients, 2);
      if (!actions.some(a => a.startsWith('start ') || a.startsWith('deliver '))) break;
      const action = actions[Math.floor(pick() * actions.length)];
      if (!action) throw new Error('missing choice');
      const [choice] = action.split(' ');
      if (choice && ['lose', 'drop', 'cut', 'cutafter'].includes(choice)) faults[choice] = (faults[choice] ?? 0) + 1;
      script.push(action);
      await apply(world, model, clients, action);
      violations.push(...issues(world));
      if (violations.length > 0) break;
    }
    if (violations.length === 0) {
      if (clients.some(c => c.next === 0)) violations.push('schedule limit before all requests started');
      const stuck = await settle(world, model, clients);
      if (stuck !== null) violations.push(...(typeof stuck === 'string' ? [stuck] : stuck.safety));
      violations.push(...issues(world), ...declared(world, true));
    }
    if (violations.length > 0) counterexample = { seed, script, log: world.log };
  }
  const missed = proposed.arms.filter(a => !proposed.model.matched?.[a.program]?.has(a.site));
  return {
    ok: violations.length === 0 && reviewed,
    fingerprint,
    requests: requests.length,
    migrationChanged,
    timeline: requests.map((request, i) => ({
      request,
      baseline: before.steps[i]?.status,
      candidate: after.steps[i]?.status,
    })),
    differences,
    faults,
    reviewRequired: !reviewed,
    reviewToken: token,
    violations,
    counterexample,
    schedules: ran,
    invariants: proposed.invariants.map(v => v.name),
    coverage: { reached: proposed.arms.length - missed.length, total: proposed.arms.length },
    limits: [
      'local replay, simulated time and services',
      'sampled schedules, up to two call faults',
      'no live traffic or production credentials',
    ],
  };
}
export async function branch(command: 'fork' | 'compare' | 'prove', args: string[]) {
  const real = Date.now;
  try {
    const [path, input, ...rest] = args;
    if (!path || !input || !rest[0]) throw new Error('see tape --help for arguments');
    if (command === 'fork') {
      const files = rest.map(f => ({ name: basename(f, '.tape'), text: read(f) }));
      const history = strings(json(input));
      const { fingerprint, statuses } = await restore(compile(files), files, history);
      writeFileSync(path, JSON.stringify({ version: 1, files, history, fingerprint }), { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ ok: true, path, fingerprint, statuses }));
      return;
    }
    const plan = json(rest[0]);
    if (plan === null || typeof plan !== 'object' || !('requests' in plan))
      throw new Error('expected a plan with requests');
    const review = 'review' in plan && typeof plan.review === 'string' ? plan.review : undefined;
    const seeds = command === 'prove' ? Number(rest[1] ?? 50) : 0;
    if (
      rest.length > (command === 'prove' ? 2 : 1) ||
      !Number.isSafeInteger(seeds) ||
      (command === 'prove' && seeds < 1)
    )
      throw new Error('expected a positive schedule count for prove');
    const result = await experiment(parse(json(path)), read(input), strings(plan.requests), seeds, review);
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    process.exitCode = 2;
  } finally {
    Date.now = real;
  }
}
