// The SLO checks: a window of only expected deploy 503s passes; an unexpected 5xx, a deferred timer, or a slow
// health p99 fails. A quiet window does not fail.
import '../node25.ts';
import { evaluate, passed } from '../service/scripts/slo-lib.ts';
import type { LogEvent } from '../service/scripts/slo-lib.ts';
import type { Invocation } from '../service/scripts/obs/o11y.ts';
import { finish, ok, same } from './harness.ts';

const inv = (over: Partial<Invocation>): Invocation => ({
  version: 'v',
  entrypoint: 'default',
  model: '',
  route: '/',
  url: 'https://tape.ivar.workers.dev/',
  method: 'GET',
  status: 200,
  cpu: 1,
  wall: 20,
  outcome: 'ok',
  requestId: 'r1',
  traceId: 't',
  rayId: 'y',
  at: 1,
  ...over,
});

const log = (over: Partial<LogEvent>): LogEvent => ({
  level: 'info',
  message: '',
  requestId: 'r1',
  type: 'cf-worker',
  ...over,
});

const empty = evaluate([], []);
ok('a quiet window passes every check', passed(empty));

const deploy = evaluate(
  [inv({ status: 503, requestId: 'd1', wall: 10 })],
  [log({ requestId: 'd1', message: '{"tape.stopped":"The object was reset because its code was updated"}' })],
);
ok(
  'an expected deploy 503 does not fail error_rate or storage_errors',
  passed(deploy),
  deploy
    .filter(c => !c.ok)
    .map(c => c.name)
    .join(','),
);

const bad = evaluate(
  [inv({ status: 500, requestId: 'e1', route: '/:account/:program…', url: 'https://x/a/n/v/1/' })],
  [],
);
const names = bad.filter(c => !c.ok).map(c => c.name);
ok('an unexpected 500 fails error_rate', names.includes('error_rate'));

const health = Array.from({ length: 20 }, (_, i) => inv({ requestId: `h${i}`, wall: i === 19 ? 5000 : 30 }));
const slow = evaluate(health, []);
ok('a 5 s health p99 fails p99_latency', !slow.find(c => c.name === 'p99_latency')?.ok);

const parked = evaluate(
  [inv({ status: 200 })],
  [log({ message: '{"tape.timers_deferred":{"version":3,"reason":"rebuild_failed"}}', level: 'warn' })],
);
ok('a deferred-timer warning fails wake_lag', !parked.find(c => c.name === 'wake_lag')?.ok);

const storage = evaluate([inv({ status: 503, requestId: 's1', route: '/:account/:program…' })], []);
ok('an unexpected 503 fails storage_errors', !storage.find(c => c.name === 'storage_errors')?.ok);

same(
  'the five named checks are always present',
  empty.map(c => c.name),
  ['error_rate', 'p99_latency', 'trap_counts', 'wake_lag', 'storage_errors'],
);

finish();
