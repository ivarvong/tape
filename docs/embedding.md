# Embedding Tape 0.4

Use [embed.ts](../embed.ts) as the application entry point for a precompiled module.
Pin a checkout including the host, compiler and standard library together. This is a source API
in an alpha project. The repository has no published npm package.

## Node 25+

From the repository root run the following with `node --input-type=module` on stdin.

```js
import { readFileSync } from 'node:fs'
import { compile } from './compiler.ts'
import { std } from './std.ts'
import { nodeSql } from './nodesql.ts'
import { embed } from './embed.ts'

const text = readFileSync('examples/hello.tape', 'utf8')
const b = compile([...std, { name: 'program.tape', text }])
if (!b.wasm) throw new Error(JSON.stringify(b.errors))
const sql = nodeSql()
const app = embed(new WebAssembly.Module(b.wasm), { sql, transaction: f => sql.transaction(f) })
const bytes = new TextEncoder().encode('GET /hello/Ada public\n')
const { answer, effects } = await app.request(bytes)
console.log(app.build, answer.status, new TextDecoder().decode(answer.body), effects.length)
```

**The host authenticates callers.** Construct the request line yourself. A line without the
` public` suffix grants operator access by default. Validate the verb and target, reject spaces
and control characters in either and append the raw body after the newline. Never forward
an untrusted request line or session ID. Treat effects and error details as private data.

## Browser

Build a pure method on Node using the following snippet, again from the root on stdin.

```js
import { writeFileSync } from 'node:fs'
import { compile } from './compiler.ts'
import { std } from './std.ts'
const text = `
type NumberIn { NumberIn(n: Int) }
type Failure { Bad }
export fn twice(message: NumberIn) -> Result[NumberIn, Failure] {
  Ok(value: NumberIn(n: message.n * 2))
}`
const b = compile([...std, { name: 'program.tape', text }])
if (!b.wasm) throw new Error(JSON.stringify(b.errors))
writeFileSync('twice.wasm', b.wasm)
```

Install the bundler with `npm ci --prefix mcp` and run
`mcp/node_modules/.bin/esbuild embed.ts --bundle --platform=browser --format=esm --outfile=embed.mjs`.
Serve the two output files alongside a page running this module script over HTTP.

```js
import { embed } from './embed.mjs'
const response = await fetch('./twice.wasm')
if (!response.ok) throw new Error(String(response.status))
const app = embed(await WebAssembly.compile(await response.arrayBuffer()))
const result = await app.invoke('twice', new TextEncoder().encode('{"n":21}'))
console.log(result.status, new TextDecoder().decode(result.body)) // ok {"n":42}
```

## Contract

- Keep one instance per program and data store. `app.build` identifies the compiled program.
  `app.methods` lists exported names and wire fingerprints. `request(bytes)` calls `handle`
  and resolves to the parsed answer and effect log. Catch traps at the host boundary.
- `invoke(name, messageBytes, key?)` accepts UTF-8 JSON. Check the status before decoding the
  reply. A typed refusal is `rejected`, incompatible input is `skew`, and an unavailable
  outcome may be `unreachable`. An unknown method throws. Without a key, each call runs.
  Use a caller-scoped operation ID and identical bytes for retries. Keys are scoped by method
  in the program's store. Stored replies have no automatic expiry.
- For SQL supply a synchronous transaction on the same database which rolls back on throw.
  Linking applies migrations. A call can commit earlier work before the request finishes.
  `nodeSql()` is for in-memory use. The default bookkeeping store lives as long as the SQL object
  (one instance without SQL). For restart safety, provide a durable `store` participating in
  the same transaction as SQL. The browser example requires no database.
- The wrapper does not serve HTTP, schedule timers or provide service authentication.
  See [test/embed.ts](../test/embed.ts) for retries, authorization and form handling.
