// Snapshots of a program's SQL and its host store: a failing-first check that a second request's stored reply
// and a row survive a restore into a fresh database (the archival path; not Cloudflare PITR).
import '../node25.ts';
import { nodeSql } from '../nodesql.ts';
import { memoryStore, putCall, getCall, putWake, wakeRows } from '../host/store.ts';
import { parseSnapshot, restoreInto, sameState, snapshotOf } from '../host/backup.ts';
import { finish, ok, same } from './harness.ts';

const src = nodeSql();
const srcStore = memoryStore();
src.exec('CREATE TABLE notes(id TEXT PRIMARY KEY, body TEXT NOT NULL)');
src.exec('INSERT INTO notes(id, body) VALUES (?, ?)', 'a', 'hello');
src.exec('INSERT INTO notes(id, body) VALUES (?, ?)', 'b', 'world');
src.exec('CREATE INDEX notes_body ON notes(body)');
putCall(srcStore, 'put-a', { status: 'ok', body: '201', message: 'PUT /notes/a' });
putWake(srcStore, 7, { due: 1_700_000_000_000, trace: 'aa'.repeat(16), span: 'bb'.repeat(8), tries: 0 });
srcStore.put('log/seq', 2);
srcStore.put('log/id/req-1', {
  id: 'req-1',
  version: 1,
  request: new Uint8Array([80, 85, 84, 32, 47]),
  effects: '[]',
  at: 1_700_000_000_000,
  seq: 1,
});

const snap = snapshotOf(src, srcStore, { account: 'ops', name: 'notes' });
ok(
  'snapshot names the format and the program',
  snap.format === 'tape-backup-v1' && snap.account === 'ops' && snap.name === 'notes',
);
same('snapshot holds the notes and the index, not sqlite internals', snap.tables.map(t => t.name).toSorted(), [
  'notes',
  'notes_body',
]);
let refused = '';
try {
  parseSnapshot({ format: 'nope' });
} catch (e) {
  refused = e instanceof Error ? e.message : String(e);
}
ok('parse rejects a random object', refused.includes('not a tape-backup-v1 snapshot'), refused);

const dst = nodeSql();
const dstStore = memoryStore();
dst.exec('CREATE TABLE leftover(x INT)');
dstStore.put('call/stale', { status: 'ok', body: 'stale', message: null });
const began = Date.now();
const stats = restoreInto(dst, dstStore, snap);
const took = Date.now() - began;
same('restore reports the tables and rows it loaded', [stats.tables, stats.rows], [1, 2]);
ok('restore loaded the host keys (at least the call, the wake and the log)', stats.host >= 3);
same(
  'the leftover table is gone and the notes are back',
  dst
    .exec('SELECT id, body FROM notes ORDER BY id')
    .toArray()
    .map(r => [r['id'], r['body']]),
  [
    ['a', 'hello'],
    ['b', 'world'],
  ],
);
same('the stored reply is the one from the snapshot, not the leftover', getCall(dstStore, 'put-a')?.body, '201');
ok('the stale host key is gone', getCall(dstStore, 'stale') === undefined);
same(
  'the wake is back',
  wakeRows(dstStore).map(w => [w.key, w.due, w.tries]),
  [[7, 1_700_000_000_000, 0]],
);
const log = dstStore.get('log/id/req-1');
const request =
  log !== null && typeof log === 'object' && 'request' in log && log.request instanceof Uint8Array
    ? [...log.request]
    : [];
same('the log request bytes survive the round trip', request, [80, 85, 84, 32, 47]);
ok('a snapshot of the restore matches the original state', sameState(snap, snapshotOf(dst, dstStore)));
ok(`restore of this fixture finished in well under a second (${took} ms)`, took < 1000);

finish();
