# Embedding a compiled program

Tape compiles to WebAssembly and runs in Node, in the browser, and on Workers. This page is the way to call a
compiled program from your own code: compile it, read its contract, instantiate the host, and serve a method
or handle a request. The contract is generated from the compiler and the host (`contractOf` and `methodsOf` in
`host.ts`); it is not maintained by hand. `test/embed.ts` compiles the program below, serves the request, and
fails if this page drifts from what they write.

A method's signature says what the host must supply. Sql has no default: a method that names it is served only
when `instantiate` was given a database. Clock, Entropy and Timer are bound by the host; Secrets and Http have
empty defaults (every secret is None, every fetch is Unreachable). A method that names no capability, or only
ones the host supplies itself, needs nothing: no database, and no transaction when the call has no key.

## A pure method, from source to a request

This program exports one method and names no capability. It is the first-use example that ran thirty times a
second from a browser page and from Node.

```tape
type Check { Check(n: Int) }
type Verdict { Verdict(n: Int) }
type Refusal { TooBig }

export fn check(message: Check) -> Result[Verdict, Refusal] {
  match message {
    Check(n) if n > 10 -> Err(error: TooBig)
    Check(n) -> Ok(value: Verdict(n: n * 2))
  }
}
```

Compile it with the standard library, the same way the CLI does. `compile` is in `compiler.ts`. The fingerprint
is part of the contract: both sides must send it, and a mismatch answers `skew` and runs nothing.

```ts
import { compile } from './compiler.ts';
import { std } from './std.ts';
import { contractOf, instantiate, methodsOf } from './host.ts';

const built = compile([...std, { name: 'check.tape', text: source }]);
if (built.wasm === null) throw new Error(built.errors.map(e => e.message).join('\n'));
const module = new WebAssembly.Module(built.wasm);
const contract = contractOf(module);
const [check] = methodsOf(module);
```

`contractOf` writes the following for this program. The `serve` and `handle` halves are the host's: every
program has the same outcomes and the same typed Response (status 200 to 599, the closed list of contents,
the header limits). The `methods` half is this program's: its name, fingerprint, empty capabilities, and the
JSON shapes of the message, the reply and the error.

```json contract
{
  "build": "793c2fe7bc654dd7",
  "step_version": 3,
  "entry": null,
  "methods": [
    {
      "name": "check",
      "fingerprint": "045ebba91e9ead54",
      "capabilities": [],
      "message": "Check",
      "reply": "Verdict",
      "error": "Refusal",
      "input": {
        "type": "object",
        "properties": {
          "n": {
            "type": "integer"
          }
        },
        "required": [
          "n"
        ],
        "additionalProperties": false
      },
      "output": {
        "type": "object",
        "properties": {
          "n": {
            "type": "integer"
          }
        },
        "required": [
          "n"
        ],
        "additionalProperties": false
      },
      "error_schema": {
        "type": "object",
        "properties": {},
        "required": [],
        "additionalProperties": false
      }
    }
  ],
  "needs": {
    "sql": false
  },
  "serve": {
    "ok": "the method returned Ok; the body is the reply as JSON",
    "rejected": "the method returned Err; the body is the error as JSON, a value of the method's error type",
    "skew": "nothing ran: the two sides disagree on the method, its fingerprint, or the message already stored under the key",
    "unreachable": "nothing settled: a previous send of the key is still running, or storage failed; send the same key again"
  },
  "handle": {
    "status": {
      "min": 200,
      "max": 599,
      "no_body": [
        204,
        205,
        304
      ]
    },
    "contents": [
      {
        "type": "text/plain",
        "header": "text/plain; charset=utf-8"
      },
      {
        "type": "text/html",
        "header": "text/html; charset=utf-8"
      },
      {
        "type": "application/json",
        "header": "application/json"
      },
      {
        "type": "text/css",
        "header": "text/css; charset=utf-8"
      },
      {
        "type": "image/svg+xml",
        "header": "image/svg+xml"
      },
      {
        "type": "text/csv",
        "header": "text/csv; charset=utf-8"
      },
      {
        "type": "application/atom+xml",
        "header": "application/atom+xml; charset=utf-8"
      },
      {
        "type": "application/rss+xml",
        "header": "application/rss+xml; charset=utf-8"
      },
      {
        "type": "application/xml",
        "header": "application/xml; charset=utf-8"
      },
      {
        "type": "application/problem+json",
        "header": "application/problem+json"
      }
    ],
    "header_limits": {
      "count": 32,
      "name": 64,
      "value": 4096,
      "head": 16384
    }
  }
}
```

Because `needs.sql` is false and `check` lists no capabilities, instantiate the module with a name and nothing
else: no `sql`, no stand-in, no transaction.

```ts
const app = instantiate(module, { name: 'check' });
const { status, body } = await app.serve(
  { method: 'check', fingerprint: check.fingerprint },
  new TextEncoder().encode('{"n":3}'),
);
// status === "ok", body is the bytes of {"n":6}
```

A `Check(n)` of 11 answers `rejected` with `{}`: `Refusal` has one constructor and no fields. A fingerprint
the module does not serve answers `skew`, and the method does not run. A repeated `key` is answered from the
host's store, still with no database.

## A method that names Sql

`export fn ping(db: Sql, message: Msg) -> Result[Msg, Refusal]` lists `Sql` in its contract. `instantiate` takes
`{ sql, name }`, and the host applies the module's schema. Serving `ping` without a database throws: the method
needs Sql, and the host was given no witness. A second method in the same module that names no capability can
still be served without one; the schema is not applied until a database is supplied.

For a Durable Object, pass `ctx.storage.sql` and the host store, `durableStore(ctx.storage.kv)`, as
`instantiate(module, { sql, store, name })`. Host bookkeeping does not live in the program's Sql.

## A request to `handle`

A program that declares `fn handle(raw: View, …) -> Response` is called with `app.handle(bytes)` or
`await app.run(bytes, { transaction })`. `responseOf` reads the typed Response the compiler framed: a status
from 200 to 599, a content from the closed list above, headers within the limits, and a body. Bytes a request
sent cannot become a status or a header. The CLI, the service and `replay(module, bytes, effects)` use this
path; [the guide](guide.md) walks a whole HTTP service.

## The surface

| Name | Where | What |
|---|---|---|
| `compile([...std, source])` | `compiler.ts` | The module and its methods, or the diagnostics. |
| `methodsOf(module)` | `host.ts` | Each method's name, fingerprint, capabilities and signature. |
| `contractOf(module)` | `host.ts` | The contract above, including `serve` and `handle`. |
| `sqlRequired(module)` | `host.ts` | Whether a database is needed for the schema or for a method that names Sql. |
| `instantiate(module, options)` | `host.ts` | Link the module. `sql` only when the contract needs it. |
| `app.serve({ method, fingerprint, key }, bytes)` | `host.ts` | Call a method. Statuses: `ok`, `rejected`, `skew`, `unreachable`. |
| `app.handle(bytes)` / `app.run(bytes)` | `host.ts` | Call `handle`. `responseOf` reads the Response. |
| `replay(module, bytes, effects)` | `host.ts` | The same answer from the effect log, with no database. |

Node 25 or newer is required to compile. An embedder that already has the module and `host.ts` can run it
wherever WebAssembly and the host run, including a browser page. The playground is such a build.
