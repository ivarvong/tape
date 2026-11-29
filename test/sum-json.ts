// A constructor's JSON is decided by that constructor, not by how many siblings the type has (issue #32).
// A constructor with no fields is always its name as text (`TooBig` is "too_big"), whether it is the only
// constructor or it sits beside one with fields. A record (one constructor, with fields) stays an object of
// those fields. decode reads the same shapes write_json writes; the issue's old forms (`{}` for a lone
// fieldless constructor, `{"AlwaysUp":{}}` for a fieldless one of a mixed sum) are refused. Run on the
// default build, the build that never releases, the checked build and the reference interpreter. A failing
// first run on main at 9953356 wrote `{}` for `type Refusal { TooBig }` and `"too_big"` once `Negative` was
// added; both now write `"too_big"`.
import '../node25.ts';
import { compile } from '../compiler.ts';
import type { Options } from '../compiler.ts';
import { instantiate } from '../host.ts';
import { interpret } from '../interp.ts';
import { cellText } from '../host/log.ts';
import { nodeSql } from '../nodesql.ts';
import { answerBody, built, finish, same, std } from './harness.ts';

const enc = new TextEncoder(),
  dec = new TextDecoder();

const PROGRAM = (refusal: string): string => `type Ask { Ask(n: Int) }
type Reply { Reply(n: Int) }
type Refusal {
${refusal}
}

export fn check(message: Ask) -> Result[Reply, Refusal] {
  match {
    message.n > 10 -> Err(error: TooBig)
    else -> Ok(value: Reply(n: message.n))
  }
}

fn handle(raw: View) -> Response {
  match raw {
    "w" ++ json -> written(found: decode(json, as: Refusal))
    "d" ++ json -> decoded(found: decode(json, as: Refusal))
    _ -> empty(status: 404)
  }
}

fn written(found: Result[Refusal, View]) -> Response {
  match found {
    Ok(value) -> buf() |> write_json(value) |> respond(status: 200)
    Err(error) -> buf() |> append(view: error) |> respond(status: 400)
  }
}

fn decoded(found: Result[Refusal, View]) -> Response {
  written(found)
}
`;

const LONE = '  TooBig';
const TWO = '  TooBig\n  Negative';
const MIXED_SRC = `type Found {
  Sets(ms: Int, rounds: Int)
  AlwaysUp
}

type Day { Day(date: View, found: Found, note: Option[View]) }

fn handle(raw: View) -> Response {
  answer(raw) |> respond(status: 200)
}

fn answer(raw: View) -> Buf {
  match raw {
    "b" -> buf() |> write_json(value: Day(date: "d", found: AlwaysUp, note: Some(value: "hi")))
    "s" -> buf() |> write_json(value: Day(date: "d", found: Sets(ms: 5, rounds: 2), note: None))
    "f" ++ json -> shown(d: decode(json, as: Found))
    "r" ++ json -> again(d: decode(json, as: Found))
    _ -> buf()
  }
}

fn shown(d: Result[Found, View]) -> Buf {
  match d {
    Ok(value: Sets(ms)) -> buf() |> append(view: "sets \\(ms)")
    Ok(value: AlwaysUp) -> buf() |> append(view: "up")
    Err(error) -> buf() |> append(view: error)
  }
}

fn again(d: Result[Found, View]) -> Buf {
  match d {
    Ok(value) -> buf() |> write_json(value)
    Err(error) -> buf() |> append(view: error)
  }
}
`;

const BUILDS: [string, Partial<Options>][] = [
  ['the default build', {}],
  ['the build that never releases', { reuse: false }],
  ['the checked build', { check: true }],
];

// the issue's reproduction: one constructor, then the same constructor after a second is added
{
  const lone = built(PROGRAM(LONE));
  const two = built(PROGRAM(TWO));
  same(
    "the issue's fingerprints differ once a constructor is added (a Tape caller gets Skew)",
    lone.methods[0]?.fingerprint === two.methods[0]?.fingerprint,
    false,
  );
  const run = async (error: string, n: number): Promise<string> => {
    const b = error === LONE ? lone : two;
    const app = instantiate(new WebAssembly.Module(b.wasm), { sql: nodeSql() });
    const r = await app.serve(
      { method: 'check', fingerprint: b.methods[0]?.fingerprint ?? '' },
      enc.encode(`{"n":${n}}`),
    );
    return `${r.status} ${dec.decode(r.body)}`;
  };
  same('the issue: TooBig alone, n=11, is "too_big" (it was {})', await run(LONE, 11), 'rejected "too_big"');
  same('the issue: TooBig beside Negative, n=11, is still "too_big"', await run(TWO, 11), 'rejected "too_big"');
  same('an accepted reply is the record, untagged', await run(LONE, 4), 'ok {"n":4}');
  const itLone = interpret([...std, { name: 'program.tape', text: PROGRAM(LONE) }]);
  const itTwo = interpret([...std, { name: 'program.tape', text: PROGRAM(TWO) }]);
  same(
    'the interpreter writes the same refusal for one constructor and for two',
    [
      dec.decode(itLone.serve('check', enc.encode('{"n":11}'))),
      dec.decode(itTwo.serve('check', enc.encode('{"n":11}'))),
    ],
    ['1"too_big"', '1"too_big"'],
  );
}

for (const [name, options] of BUILDS) {
  const sources = (text: string) => [...std, { name: 'program.tape', text }];
  const lone = compile(sources(PROGRAM(LONE)), options);
  const two = compile(sources(PROGRAM(TWO)), options);
  same(`${name}: both programs compile`, [lone.errors, two.errors], [[], []]);
  if (lone.wasm === null || two.wasm === null) continue;
  const answer = (wasm: Uint8Array, input: string): string => {
    const app = instantiate(new WebAssembly.Module(wasm), {});
    return answerBody(app.handle(enc.encode(input)));
  };
  same(`${name}: write_json of TooBig alone is "too_big"`, answer(lone.wasm, 'w"too_big"'), '"too_big"');
  same(`${name}: write_json of TooBig beside Negative is "too_big"`, answer(two.wasm, 'w"too_big"'), '"too_big"');
  same(`${name}: decode of "too_big" as the lone type writes it again`, answer(lone.wasm, 'd"too_big"'), '"too_big"');
  same(`${name}: decode of "too_big" as the grown type writes it again`, answer(two.wasm, 'd"too_big"'), '"too_big"');
  same(`${name}: the old {} of a lone constructor is refused`, answer(lone.wasm, 'd{}'), 'expected one of "too_big"');
  same(
    `${name}: the old {} of the grown type is refused`,
    answer(two.wasm, 'd{}'),
    'expected one of "too_big", "negative"',
  );
}

// a fieldless constructor beside one with fields: still its text, never {"AlwaysUp":{}}
{
  const sources = [...std, { name: 'program.tape', text: MIXED_SRC }];
  for (const [name, options] of BUILDS) {
    const b = compile(sources, options);
    same(
      `${name}: the mixed program compiles`,
      b.errors.map(e => `${e.code}:${e.line}`),
      [],
    );
    if (b.wasm === null) continue;
    const app = instantiate(new WebAssembly.Module(b.wasm), {});
    const got = (input: string): string => answerBody(app.handle(enc.encode(input)));
    same(
      `${name}: AlwaysUp in a record is "always_up", not {"AlwaysUp":{}}`,
      got('b'),
      '{"date":"d","found":"always_up","note":"hi"}',
    );
    same(`${name}: a fielded constructor stays tagged`, got('s'), '{"date":"d","found":{"Sets":{"ms":5,"rounds":2}}}');
    same(`${name}: decode of the string`, got('f"always_up"'), 'up');
    same(`${name}: decode of the tagged fielded constructor`, got('f{"Sets":{"ms":7,"rounds":1}}'), 'sets 7');
    same(`${name}: untagged fielded constructor still reads, as before`, got('f{"ms":3,"rounds":1}'), 'sets 3');
    same(
      `${name}: the old tagged {} of AlwaysUp is refused`,
      got('f{"AlwaysUp":{}}').startsWith('expected one of'),
      true,
    );
    same(`${name}: write after decode of "always_up" is "always_up"`, got('r"always_up"'), '"always_up"');
    same(
      `${name}: write after decode of Sets is the tagged object`,
      got('r{"Sets":{"ms":1,"rounds":1}}'),
      '{"Sets":{"ms":1,"rounds":1}}',
    );
  }
  const it = interpret(sources);
  same(
    'the interpreter writes AlwaysUp as "always_up"',
    answerBody(it.handle(enc.encode('b'))),
    '{"date":"d","found":"always_up","note":"hi"}',
  );
  same('the interpreter reads the string', answerBody(it.handle(enc.encode('f"always_up"'))), 'up');
  same(
    'the interpreter refuses the old tagged form',
    answerBody(it.handle(enc.encode('f{"AlwaysUp":{}}'))).startsWith('expected one of'),
    true,
  );
}

// std's Done is a type of one fieldless constructor: write_json writes "done", not {}
{
  const src = `fn handle(raw: View) -> Response {
  buf() |> write_json(value: Done) |> respond(status: 200)
}
`;
  const b = built(src);
  const app = instantiate(new WebAssembly.Module(b.wasm), {});
  same('write_json of Done is "done", not {}', answerBody(app.handle(enc.encode('x'))), '"done"');
  const it = interpret([...std, { name: 'program.tape', text: src }]);
  same('the interpreter writes Done as "done"', answerBody(it.handle(enc.encode('x'))), '"done"');
}

// a one-constructor fieldless type is a TEXT column, like a two-constructor one
{
  const src = `migration 1 "marks" {
  CREATE TABLE marks(id INTEGER PRIMARY KEY, kind TEXT NOT NULL)
}

type Kind { TooBig }
type Mark { Mark(id: Int, kind: Kind) }

fn handle(raw: View, db: Sql) -> Response {
  match raw {
    "put" ++ json -> put(json)
    "get" -> got(found: sql_first(row: Mark, query: "SELECT id, kind FROM marks WHERE id = 1"))
    _ -> empty(status: 404)
  }
}

fn put(body: View) -> Response uses db {
  let Ok(value: Mark(id, kind)) = decode(json: body, as: Mark) else {
    Err(error) -> buf() |> append(view: error) |> respond(status: 400)
  }
  buf()
    |> write_int(value: sql_exec(query: "INSERT INTO marks(id, kind) VALUES (:id, :kind) ON CONFLICT(id) DO NOTHING", id, kind))
    |> respond(status: 200)
}

fn got(found: Option[Mark]) -> Response {
  match found {
    Some(value) -> buf() |> write_json(value) |> respond(status: 200)
    None -> empty(status: 404)
  }
}
`;
  const b = built(src);
  const sql = nodeSql();
  const app = instantiate(new WebAssembly.Module(b.wasm), { sql });
  const put = answerBody(app.handle(enc.encode('put{"id":1,"kind":"too_big"}')));
  const got = answerBody(app.handle(enc.encode('get')));
  same('a one-constructor fieldless type inserts as TEXT', put, '1');
  same('and reads back as "too_big", not {}', got, '{"id":1,"kind":"too_big"}');
  const cell = sql.exec('SELECT kind FROM marks WHERE id = 1').toArray()[0]?.['kind'];
  same('the column holds the constructor text', cell === undefined ? undefined : cellText(cell), 'too_big');
}

finish();
