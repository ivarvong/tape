// tape program.tape 'METHOD /path' …: compile one program with std, check its SQL against its schema, run the
// requests against it on one in-memory SQLite, and print each response, its effect log, and the trace made
// afterwards from that log. Remotes are not provided here. `--secret name=value` gives the program's Secrets that
// secret (version 1; the log records its name and version, never its value), and `--http table.json` its Http: a stub that answers from the table ({"METHOD URL" or "URL":
// {status, headers, body}}) and refuses every other request; without it every fetch is Err(Unreachable).
import { readFileSync } from 'node:fs';
import { checkQueries } from '../check.ts';
import { compile } from '../compiler.ts';
import type { Built } from '../compiler.ts';
import {
  answerText,
  instantiate,
  fixedSecrets,
  isCall,
  isFetch,
  isHead,
  isSecret,
  isNow,
  isRandom,
  isWake,
  measuredText,
  responseOf,
  stubHttp,
  traceOf,
} from '../host.ts';
import type { Cell, Effect, StubAnswer, TraceEvent } from '../host.ts';
import { nodeSql } from '../nodesql.ts';
import { std } from '../std.ts';

const enc = new TextEncoder();
const answer = (e: { rows?: Cell[][] | undefined; r?: number | undefined }): string =>
  e.rows ? JSON.stringify(e.rows) : `${e.r} written`;

/** One entry of the effect log, as a line. */
function effectLine(plain: Built, e: Effect): string {
  // a write or a timer that the run's rollback(out) or trap undid, and the run that did it
  const undone = 'undone' in e && e.undone ? '  (undone)' : '';
  if (isHead(e)) return `start   build ${e.build}  flags ${JSON.stringify(e.flags)}  ${measuredText(e)}${undone}`;
  if (isCall(e)) return `call    ${e.call}.${e.method} within ${e.within} ms -> ${e.status}`;
  if (isFetch(e)) return `fetch   ${e.method} ${e.fetch} within ${e.within} ms -> ${e.status}`;
  if (isSecret(e)) return `secret  ${e.secret} -> ${e.version === null ? 'none' : `version ${e.version}`}`;
  if (isWake(e)) return `wake    ${e.wake} after ${e.after} ms (due ${new Date(e.due).toISOString()})${undone}`;
  if (isNow(e)) return `now     -> ${e.now}`;
  if (isRandom(e)) return `random  -> ${e.random}`;
  return `sql     ${plain.queries[e.q]?.sql ?? e.q}  ${JSON.stringify(e.p)} -> ${answer(e)}${undone}`;
}

/** What the host did between two sites of a trace; null for what the trace does not show. */
function hostLine(e: TraceEvent): string | null {
  if ('sql' in e) return `        sql ${JSON.stringify(e.p)} -> ${answer(e)}`;
  if ('fetch' in e) return `        fetch ${e.method} ${e.fetch} -> ${e.status}`;
  return 'call' in e ? `        call ${e.call}.${e.method} -> ${e.status}` : null;
}

/** The trace of one request as lines: each function entered, and each arm or step tried in this file. */
function traceLines(traced: Built, file: string, lines: readonly string[], events: readonly TraceEvent[]): string[] {
  // an arm tried and matched is shown once, as matched
  const matched = (site: number, i: number): boolean => {
    const next = events.slice(i + 1).find(e => 'site' in e && e.site === site);
    return next !== undefined && 'what' in next && next.what === 1;
  };
  const source = (line: number): string =>
    `${String(line).padStart(3)}  ${(lines[line - 1] ?? '').trim().slice(0, 100)}`;
  return events.flatMap((e, i) => {
    if (!('site' in e)) return hostLine(e) ?? [];
    const s = traced.sites[e.site];
    if (s?.file !== file) return [];
    if (e.what === 2) return [`  ${s.fn}`];
    if (e.what === 0 && s.kind !== 'else' && !matched(e.site, i)) return [`    ✗ ${source(s.line)}`];
    return e.what === 1 ? [`    ✓ ${source(s.line)}`] : [];
  });
}

/** The program compiled plain and traced, or the process ends with what is wrong with it. */
function compiled(file: string, text: string): { plain: Built; traced: Built } {
  const sources = [...std, { name: file, text }];
  const plain = compile(sources);
  const traced = compile(sources, { trace: true });
  if (plain.wasm === null || traced.wasm === null) {
    for (const e of plain.errors)
      console.error(`${file}:${e.line}: ${e.code} ${e.message}${e.hint ? `\n  ${e.hint}` : ''}`);
    process.exit(1);
  }
  const bad = checkQueries(plain);
  for (const b of bad) console.error(`${file}: SQL: ${b}`);
  if (bad.length > 0) process.exit(1);
  return { plain, traced };
}

/** The requests among the arguments, and the secrets and the stub table the options give. */
function options(args: readonly string[]): {
  requests: string[];
  secrets: Record<string, string>;
  table: Record<string, StubAnswer> | null;
} {
  const requests: string[] = [],
    secrets: Record<string, string> = {};
  let table: Record<string, StubAnswer> | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--secret') {
      const given = args[++i] ?? '',
        eq = given.indexOf('=');
      if (eq <= 0) {
        console.error('--secret takes name=value');
        process.exit(2);
      }
      secrets[given.slice(0, eq)] = given.slice(eq + 1);
    } else if (a === '--http') {
      const parsed: unknown = JSON.parse(readFileSync(args[++i] ?? '', 'utf8'));
      table = Object.fromEntries(
        Object.entries(typeof parsed === 'object' && parsed !== null ? parsed : {}).map(
          ([at, entry]: [string, unknown]) => {
            const field = (k: string): unknown =>
              typeof entry === 'object' && entry !== null ? Reflect.get(entry, k) : undefined;
            const [status, headers, body] = [field('status'), field('headers'), field('body')];
            const stub: StubAnswer = {
              ...(typeof status === 'number' ? { status } : {}),
              headers: Object.fromEntries(
                Object.entries(typeof headers === 'object' && headers !== null ? headers : {}).map(
                  ([k, v]: [string, unknown]) => [k, String(v)],
                ),
              ),
              ...(typeof body === 'string' ? { body } : {}),
            };
            return [at, stub];
          },
        ),
      );
    } else requests.push(a);
  }
  return { requests, secrets, table };
}

/** Turn a CLI request argument into the request text. `\n` and `\r` are unescaped only in the request line
 * and its headers (the first `\n`, escaped or real, ends them). The body is left as given, so a JSON string
 * that contains the two characters `\\n` stays a valid JSON string (issue #36). */
export function requestArg(r: string): string {
  const escaped = r.indexOf(String.raw`\n`);
  const real = r.indexOf('\n');
  const cuts = [escaped, real].filter(i => i >= 0);
  if (cuts.length === 0) return r.replaceAll(String.raw`\r`, '\r').replace(/^([A-Z]+ \S+)$/, '$1\n');
  const at = Math.min(...cuts);
  const skip = r.slice(at).startsWith(String.raw`\n`) ? 2 : 1;
  const head = r.slice(0, at).replaceAll(String.raw`\r`, '\r');
  return `${head}\n${r.slice(at + skip)}`;
}

export async function runRequests(file: string, args: readonly string[]): Promise<void> {
  const text = readFileSync(file, 'utf8');
  const lines = text.split('\n');
  const { plain, traced } = compiled(file, text);
  const tmod = new WebAssembly.Module(traced.wasm);
  const db = nodeSql();
  const { requests, secrets: given, table } = options(args);
  const secrets = fixedSecrets(given);
  const app = instantiate(new WebAssembly.Module(plain.wasm), {
    sql: db,
    name: 'cli',
    secrets,
    http: table ? stubHttp(table) : null,
  });
  console.log(`${file}: ${plain.wasm.length} bytes of Wasm, ${plain.functions.length} functions`);
  for (const r of requests.length > 0 ? requests : ['']) {
    // `\n` ends the request line and `\r` starts a header on it (`'POST /x\rcontent-type: text/csv\nbody'`)
    const req = enc.encode(requestArg(r));
    // each stretch of the run in a transaction, as the service runs it: a rollback(out) or a trap undoes its writes
    const ran = await app.runLogged(req, { transaction: f => db.transaction(f) });
    // the answer as a status line: a header the program set stands on it after a carriage return, shown as ␍
    console.log(
      `\n→ ${r}\n← ${answerText(responseOf(ran.out)).replaceAll('\r', ' ␍ ').replaceAll('\n', ' ⏎ ')}\n\n  effect log`,
    );
    for (const e of ran.effects) console.log(`    ${effectLine(plain, e)}`);
    const t = traceOf(tmod, req, ran.effects, undefined, { secrets });
    const out = [...traceLines(traced, file, lines, t.events), ...(t.error === null ? [] : [`  ${t.error}`])];
    console.log(`\n  trace, from that log\n${out.join('\n')}`);
  }
}
