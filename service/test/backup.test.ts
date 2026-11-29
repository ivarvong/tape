// Archival backup of a name's data (program tables and the host store) and a verified restore into a scratch name.
// This test does not schedule a PITR rewind: that would apply on the next session and would undo the restore below.
import { expect, it } from 'vitest';
import { anyone, at, call, json as body, list, num, text } from './help.ts';
import type { Init } from './help.ts';

const json = async (path: string, init?: Init): Promise<[number, unknown]> => {
  const r = await call(path, init);
  return [r.status, await body(r)];
};

const NOTES = `schema "CREATE TABLE IF NOT EXISTS notes(id TEXT PRIMARY KEY NOT NULL, body TEXT NOT NULL)"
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
      do wake(after: 60000, key: 1)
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

const put = (account: string, name: string, id: string, bodyText: string, key: string): Promise<Response> =>
  call(`/${account}/${name}/v/1/n/${id}`, {
    method: 'PUT',
    body: bodyText,
    headers: { 'idempotency-key': key, 'content-type': 'text/plain' },
  });

it('exports a name and restores it into a scratch name: rows, stored replies and the wake survive', async () => {
  const a = 'jepsen-backup1';
  expect((await call(`/${a}/notes`, { method: 'POST', body: NOTES })).status).toBe(201);
  expect((await put(a, 'notes', 'a', 'hello', 'put-a')).status).toBe(201);
  expect((await put(a, 'notes', 'b', 'world', 'put-b')).status).toBe(201);
  expect((await put(a, 'notes', 'a', 'hello', 'put-a')).status).toBe(200);
  expect(await (await call(`/${a}/notes/v/1/n/a`)).text()).toBe('hello');

  expect((await anyone(`/${a}/notes/backup`)).status).toBe(401);

  const [backStatus, snap] = await json(`/${a}/notes/backup`);
  expect(backStatus).toBe(200);
  expect(at(snap, 'format')).toBe('tape-backup-v1');
  expect(at(snap, 'account')).toBe(a);
  expect(at(snap, 'name')).toBe('notes');
  const tables = list(at(snap, 'tables')).map(t => text(at(t, 'name')));
  expect(tables).toContain('notes');
  expect(tables.every(n => !n.startsWith('sqlite_'))).toBe(true);
  const host = list(at(snap, 'host'));
  expect(host.length).toBeGreaterThan(0);

  const [bmStatus, bookmark] = await json(`/${a}/notes/bookmark`);
  expect(bmStatus).toBe(200);
  expect(typeof at(bookmark, 'available')).toBe('boolean');
  if (at(bookmark, 'available') === true) expect(typeof at(bookmark, 'current')).toBe('string');

  expect((await call(`/${a}/scratch`, { method: 'POST', body: NOTES })).status).toBe(201);
  expect((await put(a, 'scratch', 'z', 'leftover', 'put-z')).status).toBe(201);
  expect(
    (
      await call(`/${a}/scratch/restore`, {
        method: 'POST',
        body: JSON.stringify({ snapshot: snap }),
      })
    ).status,
  ).toBe(400);
  const began = Date.now();
  const [st, out] = await json(`/${a}/scratch/restore`, {
    method: 'POST',
    body: JSON.stringify({ confirm: `${a}/scratch`, snapshot: snap }),
  });
  const rto = Date.now() - began;
  expect([st, at(out, 'tables'), at(out, 'rows')]).toEqual([200, 1, 2]);
  expect(num(at(out, 'host'))).toBeGreaterThan(0);
  expect(await (await call(`/${a}/scratch/v/1/n/a`)).text()).toBe('hello');
  expect(await (await call(`/${a}/scratch/v/1/n/b`)).text()).toBe('world');
  expect((await call(`/${a}/scratch/v/1/n/z`)).status).toBe(404);
  // the stored reply for put-a still answers 200 without writing
  expect((await put(a, 'scratch', 'a', 'hello', 'put-a')).status).toBe(200);
  const [wakeStatus, wakeBody] = await json(`/${a}/scratch/wakes`);
  expect(wakeStatus).toBe(200);
  expect(list(at(wakeBody, 'set')).length).toBeGreaterThan(0);
  expect(rto).toBeLessThan(5000);
});
