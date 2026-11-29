// A method that names no capability is served with no database, and a compiled program has one embedding
// contract generated from the compiler and the host (issues #33 and #34). The issue's five-line check program
// is the worked example in docs/embedding.md: these checks compile it from the page, serve it with no Sql,
// and fail when the page drifts from the contract.
import '../node25.ts';
import { format } from '../fmt.ts';
import { METHOD_OUTCOMES, contractOf, instantiate, methodsOf, sqlRequired } from '../host.ts';
import { nodeSql } from '../nodesql.ts';
import { built, finish, messageOf, moduleOf, ok, raw, same as T } from './harness.ts';

const enc = new TextEncoder();
const dec = new TextDecoder();
const bytes = (s: string): Uint8Array<ArrayBuffer> => enc.encode(s);
const text = (b: Uint8Array | undefined): string => (b === undefined ? '' : dec.decode(b));

/** The worked example in docs/embedding.md, and the program the first-use review served 30 times a second. */
const CHECK = `type Check { Check(n: Int) }
type Verdict { Verdict(n: Int) }
type Refusal { TooBig }

export fn check(message: Check) -> Result[Verdict, Refusal] {
  match message {
    Check(n) if n > 10 -> Err(error: TooBig)
    Check(n) -> Ok(value: Verdict(n: n * 2))
  }
}
`;

const SQL_METHOD = `schema "CREATE TABLE IF NOT EXISTS hits(n INTEGER NOT NULL)"
schema "INSERT OR IGNORE INTO hits VALUES (0)"
type Msg { Msg(n: Int) }
type Refusal { Refused }

export fn ping(db: Sql, message: Msg) -> Result[Msg, Refusal] {
  let _ = sql_exec(query: "UPDATE hits SET n = n + 1")
  Ok(value: Msg(n: message.n + 1))
}

export fn peek(message: Msg) -> Result[Msg, Refusal] {
  Ok(value: message)
}
`;

const CLOCK_ONLY = `type Tick { Tick }
type When { When(ms: Int) }
type Refusal { NoClock }

export fn when(clock: Clock, message: Tick) -> Result[When, Refusal] {
  Ok(value: When(ms: now()))
}
`;

// ---- 1. the compiler writes each method's capabilities and signature into the build and the module
const checkBuild = built(CHECK);
T('the check program compiles', checkBuild.errors, []);
const checkMethod = checkBuild.methods.find(m => m.name === 'check');
ok('check is exported', checkMethod !== undefined);
T('check names no capability', checkMethod?.capabilities, []);
T(
  'check signature type names',
  [checkMethod?.message, checkMethod?.reply, checkMethod?.error],
  ['Check', 'Verdict', 'Refusal'],
);
ok('check has a fingerprint', (checkMethod?.fingerprint.length ?? 0) > 0, checkMethod?.fingerprint ?? '');

const sqlBuild = built(SQL_METHOD);
const ping = sqlBuild.methods.find(m => m.name === 'ping');
const peek = sqlBuild.methods.find(m => m.name === 'peek');
T('ping requires Sql', ping?.capabilities, ['Sql']);
T('peek, in a program that has Sql, still names no capability', peek?.capabilities, []);
T('the module needs Sql because one method and the schema do', sqlRequired(moduleOf(sqlBuild)), true);
T('the check module does not need Sql', sqlRequired(moduleOf(checkBuild)), false);

const clockBuild = built(CLOCK_ONLY);
T('when requires only Clock', clockBuild.methods.find(m => m.name === 'when')?.capabilities, ['Clock']);
T('a Clock method does not need a database', sqlRequired(moduleOf(clockBuild)), false);

// ---- 2. the issue's reproduction: instantiate with no sql, serve the pure method
const checkMod = moduleOf(checkBuild);
const methods = methodsOf(checkMod);
T(
  'methodsOf reads the same name, fingerprint and capabilities the compiler wrote',
  methods.map(m => ({ name: m.name, fingerprint: m.fingerprint, capabilities: m.capabilities })),
  checkBuild.methods.map(m => ({ name: m.name, fingerprint: m.fingerprint, capabilities: m.capabilities })),
);
const contract = contractOf(checkMod);
T('contractOf and the compile result agree on the build name', contract.build, checkBuild.build);
T('the contract says the program needs no database', contract.needs.sql, false);
ok(
  'the contract lists every host outcome for serve',
  METHOD_OUTCOMES.ok !== undefined &&
    contract.serve.ok !== undefined &&
    contract.serve.rejected !== undefined &&
    contract.serve.skew !== undefined &&
    contract.serve.unreachable !== undefined,
);
T('handle is not an entry of a methods-only program', contract.entry, null);

const app = instantiate(checkMod, { name: 'x' });
const fingerprint = checkMethod?.fingerprint ?? '';
const doubled = await app.serve({ method: 'check', fingerprint }, bytes('{"n":3}'));
T('unkeyed check of 3, with no database, is ok {n:6}', [doubled.status, text(doubled.body)], ['ok', '{"n":6}']);
const refused = await app.serve({ method: 'check', fingerprint }, bytes('{"n":11}'));
T(
  'unkeyed check of 11, with no database, is rejected {} (one-constructor Refusal)',
  [refused.status, text(refused.body)],
  ['rejected', '{}'],
);
const skew = await app.serve({ method: 'check', fingerprint: 'deadbeefdeadbeef' }, bytes('{"n":3}'));
T('a wrong fingerprint is skew and runs nothing', skew.status, 'skew');
ok(
  'the skew body names both fingerprints',
  text(skew.body).includes(fingerprint) && text(skew.body).includes('deadbeefdeadbeef'),
);

const keyed = await app.serve({ method: 'check', fingerprint, key: 'embed/check/1' }, bytes('{"n":4}'));
T(
  'a keyed pure method stores its reply in the host store, still with no Sql',
  [keyed.status, text(keyed.body)],
  ['ok', '{"n":8}'],
);
const again = await app.serve({ method: 'check', fingerprint, key: 'embed/check/1' }, bytes('{"n":4}'));
T('the same key is answered from the stored reply', [again.status, text(again.body)], ['ok', '{"n":8}']);

const clockApp = instantiate(moduleOf(clockBuild), { name: 'clock' });
const whenFp = clockBuild.methods.find(m => m.name === 'when')?.fingerprint ?? '';
const when = await clockApp.serve({ method: 'when', fingerprint: whenFp }, bytes('{}'));
T('a Clock method is served with no database', when.status, 'ok');
ok('when answers a millisecond', /^{"ms":\d+}$/.test(text(when.body)), text(when.body));

// ---- 3. a method that names Sql is refused at the serve boundary when the host supplied no Sql
const mixed = instantiate(moduleOf(sqlBuild), { name: 'mixed' });
const peekFp = peek?.fingerprint ?? '';
const peekOk = await mixed.serve({ method: 'peek', fingerprint: peekFp }, bytes('{"n":1}'));
T(
  'the pure method of a mixed program is served with no database',
  [peekOk.status, text(peekOk.body)],
  ['ok', '{"n":1}'],
);
const pingFp = ping?.fingerprint ?? '';
let pingWithout: string;
try {
  await mixed.serve({ method: 'ping', fingerprint: pingFp }, bytes('{"n":1}'));
  pingWithout = 'served';
} catch (e) {
  pingWithout = messageOf(e);
}
ok(
  'ping without Sql is refused as a missing witness, before the method runs',
  pingWithout.includes('Sql') && pingWithout.includes('ping') && !pingWithout.includes('served'),
  pingWithout,
);

const withSql = instantiate(moduleOf(sqlBuild), { sql: nodeSql(), name: 'mixed-sql' });
const pingOk = await withSql.serve({ method: 'ping', fingerprint: pingFp }, bytes('{"n":1}'));
T('ping with a database is ok', [pingOk.status, text(pingOk.body)], ['ok', '{"n":2}']);

// ---- 4. docs/embedding.md is held to the generated contract and the worked request
const doc = raw('docs/embedding.md');
const tapeBlock = /```tape\n([\s\S]*?)```/.exec(doc)?.[1] ?? '';
ok('the page has a tape program', tapeBlock !== '');
ok("the page's program is in fmt's layout", format(tapeBlock) === tapeBlock, 'fmt would rewrite the block');
ok(
  "the page's program is the check example these tests serve",
  tapeBlock === CHECK,
  'the fenced program drifted from test/embed.ts CHECK',
);
const docBuild = built(tapeBlock, {}, 'check.tape');
const docContract = contractOf(moduleOf(docBuild));
const jsonBlock = /```json contract\n([\s\S]*?)```/.exec(doc)?.[1] ?? '';
ok('the page has a ```json contract block', jsonBlock !== '');
const shown: unknown = JSON.parse(jsonBlock);
T(
  'the contract in the docs is the one contractOf writes for that program',
  shown,
  JSON.parse(JSON.stringify(docContract)),
);
const docApp = instantiate(moduleOf(docBuild), { name: 'docs' });
const docFp = docBuild.methods.find(m => m.name === 'check')?.fingerprint ?? '';
const docRun = await docApp.serve({ method: 'check', fingerprint: docFp }, bytes('{"n":3}'));
ok(
  'the page shows the worked request answering ok {"n":6}',
  doc.includes('{"n":3}') &&
    doc.includes('{"n":6}') &&
    doc.includes('"ok"') &&
    docRun.status === 'ok' &&
    text(docRun.body) === '{"n":6}',
);
for (const name of ['instantiate', 'serve', 'methodsOf', 'contractOf'] as const)
  ok(`the page names ${name}`, doc.includes(name));
for (const status of ['ok', 'rejected', 'skew', 'unreachable'] as const)
  ok(`the page names the serve outcome ${status}`, doc.includes(status));
ok('the page names the typed Response', /Response/.test(doc) && /status/.test(doc) && /content/.test(doc));

finish();
