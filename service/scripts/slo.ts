// slo.ts: evaluate the service's SLOs against Workers Observability for a recent window.
//   node scripts/slo.ts [--minutes 15] [--service tape]
// Needs CLOUDFLARE_ACCOUNT_ID; runs cf with the OAuth login (CLOUDFLARE_API_TOKEN unset). Exit 0 if every check
// passes or the window has no traffic; exit 1 if a check fails; exit 2 on usage or a query error.
import '../../node25.ts';
import { invocationOf, lastMinutes, query, field } from './obs/o11y.ts';
import type { Invocation } from './obs/o11y.ts';
import { DEFAULT_THRESHOLDS, evaluate, passed } from './slo-lib.ts';
import type { LogEvent } from './slo-lib.ts';

const args = process.argv.slice(2);
const opt = (name: string, fallback: string): string => {
  const i = args.indexOf(`--${name}`);
  return i < 0 ? fallback : (args[i + 1] ?? fallback);
};
const minutes = Number(opt('minutes', '15'));
if (!Number.isFinite(minutes) || minutes <= 0) {
  console.error('usage: node scripts/slo.ts [--minutes 15] [--service tape]');
  process.exit(2);
}
if (opt('service', '') !== '') process.env['TAPE_SERVICE'] = opt('service', 'tape');

const window = lastMinutes(minutes);
const events = query([], window, 2000);
const invocations: Invocation[] = events.flatMap(e => {
  const row = invocationOf(e);
  return row ? [row] : [];
});
const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const logs: LogEvent[] = events.map(e => ({
  level: text(field(e, '$metadata', 'level')),
  message: text(field(e, '$metadata', 'message')),
  requestId: text(field(e, '$metadata', 'requestId')),
  type: text(field(e, '$metadata', 'type')),
}));

const checks = evaluate(invocations, logs, DEFAULT_THRESHOLDS);
const fetches = invocations.filter(r => r.model !== 'durableObject');
console.log(
  `slo ${minutes}m: ${invocations.length} invocations (${fetches.length} fetch), ${checks.filter(c => !c.ok).length} failed`,
);
for (const c of checks) console.log(`  ${c.ok ? 'ok  ' : 'FAIL'} ${c.name}: ${c.detail}`);
if (!passed(checks)) {
  console.log('FAIL slo');
  process.exit(1);
}
console.log('slo ok');
