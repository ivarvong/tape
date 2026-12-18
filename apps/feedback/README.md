# Feedback inbox

This is a local pilot for collecting a rating and a short comment after a Tape demo.
Run from the repository root with Node 25 or newer.

```sh
node tape.ts apps/feedback/feedback.tape \
  'POST /feedback public\n{"token":"feedback-test-001","rating":4,"comment":"Useful"}' \
  'POST /feedback public\n{"token":"feedback-test-001","rating":4,"comment":"Useful"}' \
  'GET /feedback'
node test/embed.ts
node tape.ts sim apps/feedback/feedback.tape --coverage --seeds 500
```

The CLI database lasts for one process. The first request creates a row (201), the second
acknowledges the same content (204), and the operator sees one row. On 13 December 2026 these
requests cost 263, 270 and 104 steps respectively under step version 3. The simulator ran 500
seeds without an invariant failure and hit 13 of 19 match arms. The embedding test also exercises
the URL-encoded form path, including retries and escaping.

## Trying it on a service

Use a private test account and the [service instructions](../../docs/service.md) to stage
`feedback.tape`. Open the public program URL with a trailing slash. The page at `GET /`
generates a fresh token and posts to `submit`. Reposting the same form is safe. A new page
load starts another submission. API clients should generate a unique token for each submission,
keep it for retries and send JSON to `POST /feedback`. Reusing a token with different content
returns 409. Ratings range from 1 to 5. Comments may be empty and are limited to 1,024 UTF-8 bytes.
The last 50 entries are visible to the operator at `GET /feedback`. Other callers receive 403.

## Before inviting users

Agree on a test window, retention and a deletion date for the database, backups and logs. Comments
and tokens appear in SQL logs. Limit access to operators, rate-limit writes at the host and use
synthetic data until those controls are in place. A token deduplicates requests and does not identify
a person. There is no built-in spam control or automatic deletion.

Track the following per build during the trial, excluding synthetic probes.

| Question | Measure |
|---|---|
| Did feedback arrive? | Count successful submissions, retries, conflicts, unexpected 5xx responses and duplicate rows. Reconcile accepted tokens with stored rows. |
| Can an operator diagnose failures? | Record request IDs, replay outcomes and minutes from first report to reproduction. Keep raw logs private. |
| Can the app be upgraded? | [Preflight](../../docs/changes.md#upgrading) old sources, stage the migration on a copy and retry an earlier submission. Record downtime and any lost or duplicated rows. |
| What did it cost? | Record p95 latency, step version, steps, SQL writes, storage growth and actual provider charges per accepted submission. |

Pause the trial on any private read by a public caller, lost submission or duplicate write.
No external-user results have been collected.
