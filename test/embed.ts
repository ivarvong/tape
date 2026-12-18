import { embed } from '../embed.ts';
import { nodeSql } from '../nodesql.ts';
import { built, finish, moduleOf, raw, same } from './harness.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const sql = nodeSql();
const feedback = moduleOf(built(raw('apps/feedback/feedback.tape')));
const connect = () => embed(feedback, { sql, transaction: f => sql.transaction(f) });
const client = connect();
const post = (rating: number) =>
  encoder.encode(
    'POST /feedback public\n' + JSON.stringify({ token: 'feedback-test-001', rating, comment: 'Easy to use' }),
  );
same('invalid rating', (await client.request(post(6))).answer.status, 400);
same('submission', (await client.request(post(4))).answer.status, 201);
same('same submission after relinking', (await connect().request(post(4))).answer.status, 204);
same('conflicting retry', (await client.request(post(3))).answer.status, 409);
same('private list', (await client.request(encoder.encode('GET /feedback public\n'))).answer.status, 403);
const list = await client.request(encoder.encode('GET /feedback\n'));
same('stored once', decoder.decode(list.answer.body), '[{"id":1,"rating":4,"comment":"Easy to use"}]');

const form = await client.request(encoder.encode('GET / public\n'));
const token = /name=token value='([^']+)'/.exec(decoder.decode(form.answer.body))?.[1];
if (!token) throw new Error('missing form token');
const send = () =>
  client.request(
    encoder.encode(
      'POST /submit public\n' + new URLSearchParams({ token, rating: '5', comment: 'A+B & "C"' }).toString(),
    ),
  );
same('browser submission', (await send()).answer.status, 200);
same('browser resubmission', (await send()).answer.status, 200);
const inbox = await connect().request(encoder.encode('GET /feedback\n'));
same(
  'form escaping and retry',
  decoder.decode(inbox.answer.body),
  JSON.stringify([
    { id: 2, rating: 5, comment: 'A+B & "C"' },
    { id: 1, rating: 4, comment: 'Easy to use' },
  ]),
);

const methods = moduleOf(
  built(`
type NumberIn { NumberIn(n: Int) }
type Failure { Bad }
export fn twice(message: NumberIn) -> Result[NumberIn, Failure] {
  Ok(value: NumberIn(n: message.n * 2))
}
export fn echo(message: NumberIn) -> Result[NumberIn, Failure] {
  Ok(value: message)
}`),
);
const pure = embed(methods);
const result = await pure.invoke('twice', encoder.encode('{"n":21}'));
same('pure method needs no database', [result.status, decoder.decode(result.body)], ['ok', '{"n":42}']);
const db = nodeSql();
const keyed = () => embed(methods, { sql: db, transaction: f => db.transaction(f) });
const input = encoder.encode('{"n":21}');
same('first keyed reply', decoder.decode((await keyed().invoke('twice', input, 'one')).body), '{"n":42}');
same('same key after reconnect', decoder.decode((await keyed().invoke('twice', input, 'one')).body), '{"n":42}');
same(
  'changed message cannot reuse a key',
  (await keyed().invoke('twice', encoder.encode('{"n":22}'), 'one')).status,
  'skew',
);
same('key scoped to method', decoder.decode((await keyed().invoke('echo', input, 'one')).body), '{"n":21}');
finish();
