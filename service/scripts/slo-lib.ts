// slo-lib.ts: SLO-style checks on signals the service already emits, as pure functions. slo.ts queries Workers
// Observability and passes the rows here. Thresholds are the deploy telemetry gate (scripts/telemetry.ts) plus a
// latency budget taken from the public-request times in docs/telemetry_and_profiling.md (2026-11-24: cold answer
// p95 808 ms). A window with no traffic does not fail.
import { pct } from './obs/o11y.ts';
import type { Invocation } from './obs/o11y.ts';

/** The reasons a deploy gives an object that stops: a 503 with one of these is expected (telemetry.ts). */
export const DEPLOY_RESET = /code was updated|reset because|Network connection lost|object was reset/i;

export type LogEvent = {
  level: string;
  message: string;
  requestId: string;
  type: string;
};

export type Thresholds = {
  /** Unexpected 5xx / Worker-fetch invocations. The telemetry gate is 0. */
  maxUnexpected5xxRate: number;
  /** Error-level Worker logs. The telemetry gate is 0. */
  maxErrorLogs: number;
  /** p99 wallTimeMs of Worker fetch invocations on health-like routes (/, /playground, public 404, unauth 401). */
  maxHealthP99Ms: number;
  /** p99 wallTimeMs of other Worker fetch invocations, excluding /v1/run and /mcp (those compile). */
  maxApiP99Ms: number;
  /** 500 answers (program traps and host faults). A single bad program can produce these; this is a spike cap. */
  maxTraps: number;
  /** `tape.timers_deferred` warnings: the latest version cannot be rebuilt, so timers are parked. */
  maxDeferredTimers: number;
  /** 503s that are not an expected deploy reset, including storage failures (docs/service.md, program.ts). */
  maxStorageOrUnexpected503: number;
  /** Do not judge percentiles with fewer than this many samples. */
  minSamples: number;
};

/** Starting thresholds: the same zeros the deploy gate uses, and latency budgets above the measured public p95. */
export const DEFAULT_THRESHOLDS: Thresholds = {
  maxUnexpected5xxRate: 0,
  maxErrorLogs: 0,
  maxHealthP99Ms: 2000,
  maxApiP99Ms: 2000,
  maxTraps: 50,
  maxDeferredTimers: 0,
  maxStorageOrUnexpected503: 0,
  minSamples: 5,
};

export type CheckName = 'error_rate' | 'p99_latency' | 'trap_counts' | 'wake_lag' | 'storage_errors';

export type Check = {
  name: CheckName;
  ok: boolean;
  /** Why this passed or failed, with the measured number. */
  detail: string;
  measured: number;
  budget: number;
};

const isFetch = (r: Invocation): boolean => r.model !== 'durableObject';

const healthRoute = (r: Invocation): boolean =>
  r.route === '/' || r.route === '/playground' || r.route === '/p/:account/…' || r.route === '/t/:account/…';

const compileRoute = (r: Invocation): boolean =>
  r.route === '/v1/run' || r.route === '/mcp' || r.route === '/mcp/:account';

export function evaluate(
  invocations: readonly Invocation[],
  logs: readonly LogEvent[],
  t: Thresholds = DEFAULT_THRESHOLDS,
): Check[] {
  const fetches = invocations.filter(isFetch);
  const stopped = new Set(
    logs.filter(e => e.message.includes('"tape.stopped"') && DEPLOY_RESET.test(e.message)).map(e => e.requestId),
  );
  const expected503 = (r: Invocation): boolean => r.status === 503 && stopped.has(r.requestId);
  const unexpected5xx = fetches.filter(r => r.status !== null && r.status >= 500 && !expected503(r));
  const rate = fetches.length === 0 ? 0 : unexpected5xx.length / fetches.length;
  const errors = logs.filter(e => e.level === 'error');
  const traps = fetches.filter(r => r.status === 500);
  const deferred = logs.filter(e => e.message.includes('tape.timers_deferred'));
  const unexpected503 = fetches.filter(r => r.status === 503 && !expected503(r));
  const storageish = [
    ...unexpected503,
    ...logs.filter(e => /storage (error|reset)|Durable Object storage/i.test(e.message) && e.level !== 'debug'),
  ];

  const healthWalls = fetches.filter(healthRoute).map(r => r.wall);
  const apiWalls = fetches.filter(r => !healthRoute(r) && !compileRoute(r)).map(r => r.wall);
  const healthP99 = healthWalls.length >= t.minSamples ? pct(healthWalls, 0.99) : NaN;
  const apiP99 = apiWalls.length >= t.minSamples ? pct(apiWalls, 0.99) : NaN;
  const latencyOk =
    (Number.isNaN(healthP99) || healthP99 <= t.maxHealthP99Ms) && (Number.isNaN(apiP99) || apiP99 <= t.maxApiP99Ms);
  const latencyDetail = [
    Number.isNaN(healthP99)
      ? `health p99: not enough samples (${healthWalls.length}, need ${t.minSamples})`
      : `health p99 ${Math.round(healthP99)} ms (budget ${t.maxHealthP99Ms})`,
    Number.isNaN(apiP99)
      ? `api p99: not enough samples (${apiWalls.length}, need ${t.minSamples})`
      : `api p99 ${Math.round(apiP99)} ms (budget ${t.maxApiP99Ms}; /v1/run and /mcp excluded)`,
  ].join('; ');

  return [
    {
      name: 'error_rate',
      ok: rate <= t.maxUnexpected5xxRate && errors.length <= t.maxErrorLogs,
      detail: `unexpected 5xx ${unexpected5xx.length}/${fetches.length} (${(rate * 100).toFixed(2)}%), error logs ${errors.length}`,
      measured: Math.max(rate, errors.length),
      budget: t.maxUnexpected5xxRate,
    },
    {
      name: 'p99_latency',
      ok: latencyOk,
      detail: latencyDetail,
      measured: Number.isNaN(healthP99) ? (Number.isNaN(apiP99) ? 0 : apiP99) : healthP99,
      budget: t.maxHealthP99Ms,
    },
    {
      name: 'trap_counts',
      ok: traps.length <= t.maxTraps,
      detail: `500 answers ${traps.length} (program traps and host faults; budget ${t.maxTraps} in the window)`,
      measured: traps.length,
      budget: t.maxTraps,
    },
    {
      name: 'wake_lag',
      ok: deferred.length <= t.maxDeferredTimers,
      detail: `tape.timers_deferred logs ${deferred.length} (timers parked because a latest version could not be rebuilt)`,
      measured: deferred.length,
      budget: t.maxDeferredTimers,
    },
    {
      name: 'storage_errors',
      ok: unexpected503.length <= t.maxStorageOrUnexpected503,
      detail: `unexpected 503 ${unexpected503.length} (not a deploy reset), storage-like logs ${storageish.length - unexpected503.length}`,
      measured: unexpected503.length,
      budget: t.maxStorageOrUnexpected503,
    },
  ];
}

export const passed = (checks: readonly Check[]): boolean => checks.every(c => c.ok);
