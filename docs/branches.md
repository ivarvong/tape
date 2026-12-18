# Fork, compare and prove a local change

Tape can reconstruct a checkpoint from a program and a list of requests. Each experiment
rebuilds that checkpoint using the original code, checks its fingerprint, and links the
candidate against the populated databases. Nothing is deployed.

## Transfer an unpaid hold

Use Node 25 or newer from the repository root. The box office already supports transferring
issued tickets. This proposal lets an operator change the buyer of an unexpired hold. Public
callers have no authority to transfer a hold. The service treats buyer names as labels.

```sh
d=$(mktemp -d)
demo=apps/tickets/branch
node "$demo/proposal.ts" "$d"
node tape.ts fork "$d/fork.json" "$demo/history.json" apps/tickets/tickets.tape apps/tickets/pay.tape
node tape.ts compare "$d/fork.json" "$d/candidate.tape" "$demo/plan.json" > "$d/compare.json"
node tape.ts prove "$d/fork.json" "$d/broken.tape" "$demo/plan.json" 10 > "$d/failure.json"
```

The last two commands intentionally exit 1. Read both reports. The broken proposal resets
the quantity to one. After the transfer, 18 free seats and one held seat fail to account for
the tier's capacity of 20. The invariant stops this branch before checkout.

For the corrected version check the public 403, the operator's 200 and the stale sender's
409. Inspect the update, the payment effects and the two tickets owned by Lin in the audit.
If these changes are intended, copy the report's `reviewToken` to a `review` field beside
`requests` in a **copy** of the plan. Use that copy for the next command.

```sh
node tape.ts prove "$d/fork.json" "$d/candidate.tape" "$d/reviewed.json" 1000
```

A review token covers the fork fingerprint, exact candidate source, ordered requests and both
recorded timelines. Editing the source invalidates the review. A token is a checksum anyone
can compute. It conveys no identity or deployment authority. It cannot waive a violation.
The end-to-end test `node test/branch.ts` exercises the workflow with six schedules.

## Inputs and evidence

- `fork out.json history.json entry.tape [peers.tape ...]` takes an array of trusted request
  strings, e.g. `["GET / public","POST /x public\n{}"]` with a JSON newline escape. Include
  each remote by its filename, with one program per file. An omitted caller suffix grants
  operator access. The output contains source and history and is created exclusively. Keep
  it private, along with the reports, which can contain request bodies, SQL parameters and replies.
- `compare fork.json candidate.tape plan.json` replaces the entry program only. The plan contains
  a nonempty `requests` array. Each side runs the requests in order with prompt call delivery
  and a fixed clock. Each step compares raw response frames, effects with SQL text in place
  of query numbers, table rows, schema, migrations, keyed replies and pending timers.
  Trace IDs, profiling timings and resource counters are excluded. A table may still differ
  several steps after the write. Check the first difference to see where the histories split.
- `prove fork.json candidate.tape plan.json [count]` also runs the proposed program under
  seeded schedules (default 50). Each request becomes an independent client, so requests can
  race or run out of order. The simulator may advance time, run timers and inject up to two
  lost calls, lost replies or resets per schedule. It checks safety after each action, then
  drains timers and calls and checks settled invariants. The first failing schedule includes
  a seed, choices and log. Rerun with that count to reproduce it. Sequential failures appear
  in `violations` and the timeline before scheduling begins.
- The JSON report includes the review decision, faults, invariant names and the union of
  executed candidate and peer match arms. Exit 0 means the requested checks passed, 1 means
  a violation or a pending review, and 2 means invalid input or an execution error.

## Boundaries

This is a local, replay-backed fork. It needs the original sources and complete ordered setup
requests. It cannot attach to a running Worker or capture a production database. It starts
at the simulator's fixed epoch with seeded entropy. Setup delivers calls without faults and
leaves timers pending. Use synthetic data and local peers. Real HTTP and credentials are absent.
Programs and history must be trusted. Use the same checkout to create and replay the fork.

Schedules sample the candidate only. They do not compare every concurrent outcome with the
baseline, enforce authorization beyond the supplied cases or establish exhaustive correctness.
Review coverage and missing cases before considering an upgrade. Keep irreversible effects and
production rollout outside this tool.
