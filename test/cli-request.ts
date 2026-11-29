// requestArg (cli/run.ts): `\n` is a line feed only in the request line and headers (issue #36).
import '../node25.ts';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { requestArg } from '../cli/run.ts';
import { finish, same as T } from './harness.ts';

T(
  'the first escaped newline ends the request line; one inside the JSON body is left',
  requestArg(String.raw`POST /echo\n{"text":"two\nlines"}`),
  'POST /echo\n{"text":"two\\nlines"}',
);
T(
  'escaped returns become header separators only before that first newline',
  requestArg(String.raw`POST /x\rcontent-type: text/csv\nbody\nmore`),
  'POST /x\rcontent-type: text/csv\nbody\\nmore',
);
T('a request with no body still gets a trailing newline', requestArg('GET /hello/ada'), 'GET /hello/ada\n');
T(
  'a real newline already in the argument still splits head and body',
  requestArg('POST /echo\n{"text":"x"}'),
  'POST /echo\n{"text":"x"}',
);

const echo = `type Note { Note(text: View) }
fn handle(raw: View) -> Response {
  match request(raw) {
    Request(method: Post, path: "/echo", body) -> said(body)
    _ -> empty(status: 404)
  }
}
fn said(body: View) -> Response {
  let Ok(value: Note(text)) = decode(json: body, as: Note) else {
    Err(error) -> problem(status: 400, detail: error)
  }
  buf() |> append(view: text) |> respond(status: 200)
}
`;
const dir = mkdtempSync(join(tmpdir(), 'tape-cli-'));
writeFileSync(join(dir, 'echo.tape'), echo);
const printed = execSync(
  `"${process.execPath}" "${join(process.cwd(), 'tape.ts')}" echo.tape ${JSON.stringify(String.raw`POST /echo\n{"text":"one line"}`)} ${JSON.stringify(String.raw`POST /echo\n{"text":"two\nlines"}`)}`,
  { cwd: dir, encoding: 'utf8' },
);
T(
  'node tape.ts: a JSON body with an escaped newline answers 200, not "not JSON" (issue #36)',
  [
    printed.includes('one line'),
    /two\\nlines|two.*lines/.test(printed) && printed.includes('← 200'),
    printed.includes('not JSON'),
  ],
  [true, true, false],
);

finish();
