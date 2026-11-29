# Operating the Tape service

How to deploy, roll back, rotate secrets (by name only), read traces, respond to alerts, and recover a name's
data. Every procedure below is taken from the scripts and types in this repository, with the file that defines it.
The live service is https://tape.ivar.workers.dev, Worker `tape`, configuration
[`service/cloudflare.config.ts`](../service/cloudflare.config.ts). Use the `cf` CLI, never wrangler. Run `cf`
with the OAuth login (`CLOUDFLARE_API_TOKEN` unset), and `CLOUDFLARE_ACCOUNT_ID` in the environment, never in a
file. A Durable Object's SQLite (and its own key-value store) is the source of truth; R2 is for blobs and
archives. This document never holds a secret's value.

## Deploy

The hosted service deploys only through [`service/scripts/ship.sh`](../service/scripts/ship.sh) (the fast path when
the diff does not touch Durable Object classes, migrations or storage) or
[`service/scripts/deploy.sh`](../service/scripts/deploy.sh) (the stepped ramp). Both require a clean commit that
has a passing full-gate record from [`service/scripts/gate.sh`](../service/scripts/gate.sh), and `ALLOW_BRANCH=1`
when the commit is not on `main`.

```sh
CLOUDFLARE_ACCOUNT_ID=<id> service/scripts/ship.sh "<message>"
# or the ramp, also used when the diff touches service/src/name.ts, program.ts, cloudflare.config.ts, host/, sql/
CLOUDFLARE_ACCOUNT_ID=<id> service/scripts/ship.sh "<message>" --ramp
```

What the scripts do, in order (headers of those files):

1. Preflight: clean tree, the gate's record, a lock so nothing else is deploying, `cf` logged in. `ship.sh` also
   runs [`service/scripts/observability.ts`](../service/scripts/observability.ts): live Workers Observability
   settings must match the config. Observability is a *script* setting, not a version's; a versions upload does
   not apply it ([`docs/telemetry_and_profiling.md`](telemetry_and_profiling.md)).
2. `PREV`: the version now at 100%. The deployment must not already be split. `PREV` is what a rollback restores.
3. Build and upload `NEW` (`cf workers versions create`). `NEW` must already have the `TOKEN` and `IP_SALT`
   secrets (checked, not written here).
4. Route `PREV` 100% / `NEW` 0%. Pinned smoke ([`service/scripts/smoke.ts`](../service/scripts/smoke.ts)), MCP
   smoke, and parity. Durable Objects still run `PREV` at this step (an object runs the version the deployment
   assigned its id).
5. Telemetry gate ([`service/scripts/telemetry.ts`](../service/scripts/telemetry.ts)): no invocation not `ok`, no
   unexpected 5xx, no error logs. A 503 whose own invocation logged `tape.stopped` with a deploy-reset reason is
   expected ([`service/src/web.ts`](../service/src/web.ts) `stopped`).
6. Fast path: 100% and a short probe window. Ramp path (`deploy.sh` or `--ramp`): 10% → 50% → 100% with a dwell
   under [`service/scripts/probe.ts`](../service/scripts/probe.ts).
7. At 100%: `POST /_rebuild`, warm published names ([`service/scripts/warm.ts`](../service/scripts/warm.ts)),
   unpinned prod smokes, the telemetry gate over the run.

A failure after the 0% route rolls back to `PREV`, but only while the deployment is still the one this run last
wrote. Each run appends to `$DEPLOY_LOG` (default `$HOME/code/lab_notebook/tape-2026-11-21/deploys.md`).

A copy you run yourself can go straight to 100% with `cd service && npx cf deploy`
([`docs/service.md`](service.md) "Running your own"). That path is not used for the hosted service.

## Roll back

Automatic: the deploy scripts call `route "$PREV:100"` on failure (`back` in `deploy.sh` / `ship.sh`).

By hand, to the `PREV` a run recorded:

```sh
env -u CLOUDFLARE_API_TOKEN npx cf workers deployments create --worker tape \
  --body '{"strategy":"percentage","versions":[{"version_id":"<PREV>","percentage":100}]}'
```

Do not split traffic by hand while a ship is running (the script will refuse to start if the current deployment
is already split). After a rollback, unpinned requests should name `PREV` in `tape-worker-version`.

## Rotate tokens (names only)

The Worker has two secrets, set with `cf`, never written to the repository
([`service/cloudflare.config.ts`](../service/cloudflare.config.ts)):

| Name | What it is | What rotating it does |
| --- | --- | --- |
| `TOKEN` | The operator bearer token, and the key that signs trace links and derives each account's agent token (`HMAC(TOKEN, "agent/<account>")` in [`service/src/index.ts`](../service/src/index.ts) `agentToken`; sessions in [`service/src/session.ts`](../service/src/session.ts)). | Invalidates every signed `/t/…` and `/otlp/…` link, every agent token, and every session cookie. Every operator and agent client must be given the new value out of band. |
| `IP_SALT` | Salt for hashing client addresses on the hosted compiler and runner. | Hosted `/mcp` and `/v1/*` refuse every call (503, `misconfigured`) until the new value is on the version that serves them ([`docs/mcp.md`](mcp.md)). Existing hashed rate-limit keys do not carry over. |

Rotating a secret uploads a new *version* of the Worker; it is not live until a deploy or a versions placement
points traffic at that version. The same command shape as in `docs/mcp.md`:

```sh
env -u CLOUDFLARE_API_TOKEN npx cf workers secrets update TOKEN --worker tape --text "<new value, generated elsewhere>"
env -u CLOUDFLARE_API_TOKEN npx cf workers secrets update IP_SALT --worker tape --text "$(openssl rand -hex 32)"
```

The operator token used by `ship.sh` for `/_rebuild` is read from `$TAPE_TOKEN_FILE` (default
`$HOME/.config/tape/operator-token`), not from the repo. After rotating `TOKEN`, replace that file too. Never
print the file, and never commit it.

## Read traces

A request the operator made to a program carries `tape-request-id`, `traceparent`, `tape-outcome`,
`tape-trace-url` (a signed page, seven days) and `tape-otlp-url`
([`docs/service.md`](service.md)). `GET /:account/:name/trace/:version/:id` is that run, made by replaying the
effect log through the traced build. `GET /:account/:name/requests` lists recent requests with signed links;
`GET /:account/:name/wakes` lists timers and woken runs.

Workers Observability traces are on, `headSamplingRate: 1` (`cloudflare.config.ts`). They are a script setting;
`node service/scripts/observability.ts` compares live settings with the config. To print one request:

```sh
cd service && node scripts/obs/trace.ts <trace id>    # or --latest /v1/run
```

([`docs/telemetry_and_profiling.md`](telemetry_and_profiling.md), [`service/scripts/obs/trace.ts`](../service/scripts/obs/trace.ts)).

The runtime's own spans ([`service/src/spans.ts`](../service/src/spans.ts), plus
[`service/src/programs.ts`](../service/src/programs.ts) and [`service/src/kv.ts`](../service/src/kv.ts)):

- The request, with `url.full`, method, status, `tape.trace.from_client`, `tape.clock.lag_ms`.
- Program calls: `tape.account`, `tape.name`, `tape.version`, `tape.via`, `tape.call.outcome`, and, when a
  Jepsen fault is injected, `tape.fault.injected` / `tape.fault.kind`.
- KV: `kv.cluster.lookup`, `kv.fault.decide`, `kv.route`.
- From a program's effect log, the OTLP events in [`service/src/view.ts`](../service/src/view.ts):
  `tape.timer.set` (`tape.wake.key`, `tape.wake.after_ms`, `tape.wake.due`, `tape.timer.undone`), `tape.clock`,
  `tape.entropy`, `tape.secret` (name and version only), `tape.fetch.*`, `tape.migration.*`, `tape.sql.*`.

A trace carries no request or response body. A secret's value is never in a log, a trace page, or an OTLP span.

## Alerts

Checks live in [`service/scripts/slo-lib.ts`](../service/scripts/slo-lib.ts), evaluated against Workers
Observability by [`service/scripts/slo.ts`](../service/scripts/slo.ts):

```sh
cd service && node scripts/slo.ts --minutes 15
```

The starting budgets are the deploy telemetry gate (no unexpected 5xx, no error logs) and a 2000 ms p99 wall
budget, above the public-request cold p95 of 808 ms recorded in `docs/telemetry_and_profiling.md` (2026-11-24).
A window with no traffic does not fail. What each check means, and the first response:

| Check | Signal | First response |
| --- | --- | --- |
| `error_rate` | Unexpected 5xx (not a deploy `tape.stopped` 503) or error-level logs. | `node scripts/obs/cpu.ts --minutes 30` for the version and route; `trace.ts` on a failing request id; if a deploy is in flight, wait for it to roll back or finish. |
| `p99_latency` | Worker-fetch `wallTimeMs` p99 on health routes (`/`, `/playground`, `/p/…`, `/t/…`) and on other API routes except `/v1/run` and `/mcp` (those compile). | `cpu.ts` and `public.ts` for the same window; a cold Durable Object and a stale `tape.clock.lag_ms` can inflate one span (see the telemetry doc). |
| `trap_counts` | HTTP 500 answers, which include a program's own trap (step limit, a bug) and a host fault. The budget is a spike cap, not "no program may trap". | Distinguish a single name's 500s (`/:account/:name/requests`, `tape-outcome`) from a host-wide spike. A step-limit trap is the program's; it will do the same again on the same key ([`service/src/program.ts`](../service/src/program.ts)). |
| `wake_lag` | `tape.timers_deferred` logs: the latest version could not be rebuilt, so timers are parked and the alarm is set an hour later ([`service/src/name.ts`](../service/src/name.ts)). | `GET /:account/:name?rules` and the rebuild errors; `POST /_rebuild` once the compiler can build that source again. |
| `storage_errors` | A 503 that is not an expected deploy reset, including a storage failure at commit (`not_applied`, retry-after) in `program.ts`. | Retry is the client's job with the same key ([`docs/service.md`](service.md) "What a client should do"). If they pile up, the object or the placement is in trouble; do not retry in a tight loop (a storage reset fails the requests in flight together). |

A public synthetic probe ([`service/scripts/probe.ts`](../service/scripts/probe.ts): `/` 200, unauth API 401,
unpublished `/p/…` 404) runs in [`.github/workflows/slo.yml`](../.github/workflows/slo.yml) every 15 minutes. It
needs no token. The full `slo.ts` query needs the operator's `cf` login, so it is not in GitHub Actions.

Cloudflare Workers Observability can also notify on detected issues
(`cf observability issues automations create`, which requires a notification `policy-id`). That is not wired
here: it needs a notification policy in the account, which this change does not create.

## Failure modes (known)

Taken from the service, not invented.

**Storage errors.** A failure at commit answers 503, `not_applied` when the log never began (the log is in the
same transaction as the writes), or `unknown` when the object stopped mid-way (`stopped` in
`service/src/web.ts`). The client retries with the same key after `retry-after`. Injected only on `jepsen-*`
accounts: `tape-fault: storage_error` (fails as the transaction commits) and `storage_reset` (fails as it opens),
[`service/src/program.ts`](../service/src/program.ts).

**Step-limit traps.** Steps are a cost model ([`docs/service.md`](service.md), issue #19). A trap is the
program's: 500, final for that key, replayed as the same trap. It is not a storage failure and not a reason to
retry.

**Skew.** A served method that runs nothing answers `skew` when the message does not fit the type, the two sides
hold different definitions, there is no such method, or a key was reused for another message
([`host/run.ts`](../host/run.ts); issue #35, still open). Between Tape programs this is coherent; an embedder
currently has to read the text to tell the cases apart.

**Wake and timer stalls.** Only the latest version runs `woken`. If that version cannot be rebuilt, timers are
kept and the alarm is deferred an hour (`tape.timers_deferred`). A run that fails on storage keeps the timer
(`WAKE_RETRY` in `host/run.ts`); a run that traps is recorded and not retried (`name.ts` alarm path). A timer's
delay is 0 ms to 30 days. `GET /:account/:name/wakes` shows the ones set, the alarm, and the latest runs.

## Backup and restore

Two different things, which must not be confused.

**Point-in-time recovery (same object, 30 days).** SQLite-backed Durable Objects expose
`getCurrentBookmark`, `getBookmarkForTime`, and `onNextSessionRestoreBookmark`
([`service/runtime.d.ts`](../service/runtime.d.ts); [Cloudflare's SQLite storage API](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)).
This rewinds *that object's* SQL and its key-value store (the host store lives in `ctx.storage.kv` after #39).
It is not an export, it is not a copy into another name, and it is not available in local development. Operator
routes: `GET /:account/:name/bookmark` and `POST /:account/:name/pitr` with
`{"confirm": "<account>/<name>", "bookmark": "…"}`, which *schedules* the restore for the object's next restart
and returns an undo bookmark ([`service/src/program.ts`](../service/src/program.ts) `scheduleRestore`). There is
no generally available `cf durable-objects export` (a proposed command was not shipped).

**Archival snapshot (copy, including to a scratch name).** `GET /:account/:name/backup` returns a
`tape-backup-v1` JSON snapshot of the program's tables and the host store (calls, wakes, migrations, the effect
log), built by [`host/backup.ts`](../host/backup.ts). `POST /:account/:name/restore` with
`{"confirm": "<account>/<name>", "snapshot": {…}}` replaces that name's data, in one transaction. The scratch
name must already have the same program uploaded (its source lives on the Name object, not in the data snapshot).
The restore body is capped at 1 MB (`BODY_MAX` in `service/src/web.ts`); a larger archive belongs in R2 and is
applied from there once a backups binding is deployed. Until then, put a snapshot in a bucket with
`cf r2 object put` (a new `tape-backups` bucket is the intended place; this change does not create one, and does
not bind it, because that would need a production deploy).

`cf durable-objects namespaces query` can run SQL against a live object, but after #39 it cannot see the host
store, so it is not a complete backup.

Measured in the fixture tests, not in production (the new routes are not on the live Worker until a deploy): a
two-row notes snapshot restored in 1 ms in Node (`test/backup.ts`); the workerd drill in
`service/test/backup.test.ts` restored the same two-row snapshot in 13 ms (asserted under 5 s). **RPO for a snapshot is the time
since it was taken** (all committed writes at `GET /backup` are in it). **PITR RPO is "any point in the last 30
days"** on that object. **RTO** is the restore time plus, for PITR, the next restart of the object.

## Load test

[`bench/live.ts`](../bench/live.ts) runs a capped load against a throwaway account and deletes it afterwards:

```sh
TAPE_TOKEN=… node bench/live.ts --seconds 60 --rps 8 --out /tmp/tape-live.json
```

It checks p50/p99, error rate, that a repeated `Idempotency-Key` replays the stored 200, and that a 1 s wake
runs. Use a throwaway account only; the default base is the live service. The script reads `TAPE_TOKEN` from the
environment only and never prints it (the operator token, usually `$HOME/.config/tape/operator-token`).

On 29 November 2026 (America/New_York), a 30 s public-only probe at 2 requests/s against
`https://tape.ivar.workers.dev` (homepage 200, unauthenticated API 401) answered 60/60 with p50 19 ms, p99 274 ms,
and no 5xx. The Worker that answered was `d3bc50d3-e25f-4ba8-ad34-cfdbb1617867`. An authenticated 60 s / 8 rps run
against a throwaway `opsload-*` account was not started: `POST /:account/:name` returned 401, because the operator
token file is not on this machine and the demo service token the scripts usually read was not accepted. Re-run
`TAPE_TOKEN=… node bench/live.ts --seconds 60 --rps 8 --out /tmp/tape-live.json` once that token is present; the
script deletes the throwaway account afterwards.
