// A method that names no capability is served with no database on the Worker service (issue #33): a published
// pure tool, and an HTTP front in the same account that asks it. Neither program declares Sql; Program.app
// therefore supplies none.
import { describe, expect, it } from 'vitest';
import { compile } from '../../compiler.ts';
import { STD } from '../src/build.ts';
import { at, call, got } from './help.ts';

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

const FRONT = `type Check { Check(n: Int) }
type Verdict { Verdict(n: Int) }
type Refusal { TooBig }

fn handle(raw: View, check: Remote) -> Response {
  match request(raw) {
    Request(method: Post, path: "/twice", body) -> answer(check, body)
    _ -> empty(status: 404)
  }
}

fn answer(check: Remote, body: View) -> Response {
  let Ok(value: msg) = decode(json: body, as: Check) else -> problem(
    status: 400,
    detail: "bad message"
  )
  match ask(to: check, method: "check", send: msg, reply: Verdict, error: Refusal, within: 2000) {
    Ok(value: Verdict(n)) -> json(status: 200, value: Verdict(n: n))
    Err(error: Rejected(reason: TooBig)) -> problem(status: 400, detail: "too big")
    Err(error: Skew(reason)) -> problem(status: 500, detail: reason)
    Err(error: Timeout) -> problem(status: 504, detail: "timeout")
    Err(error: Unreachable) -> problem(status: 503, detail: "unreachable")
  }
}
`;

describe('embedding a pure method', () => {
  it('the check program names no capability and has no schema', () => {
    const built = compile([...STD, { name: 'check.tape', text: CHECK }]);
    expect(built.wasm).not.toBeNull();
    if (built.wasm === null) return;
    expect(built.methods.find(m => m.name === 'check')?.capabilities).toEqual([]);
    expect(built.schema).toEqual([]);
    expect(built.entry).toEqual([]);
  });

  it('a published front asks the pure tool, and neither program declares Sql', async () => {
    expect(at(await got('/emb/check', { method: 'POST', body: CHECK }), 'version')).toBe(1);
    expect(at(await got('/emb/front', { method: 'POST', body: FRONT }), 'version')).toBe(1);
    const r = await call('/emb/front/v/1/twice', { method: 'POST', body: '{"n":3}' });
    expect([r.status, await r.text()]).toEqual([200, '{"n":6}']);
    const big = await call('/emb/front/v/1/twice', { method: 'POST', body: '{"n":11}' });
    expect(big.status).toBe(400);
    expect(await big.text()).toContain('too big');
  });
});
