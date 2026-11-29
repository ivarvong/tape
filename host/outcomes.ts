// host/outcomes.ts: the statuses `serve` answers. One list, used by the host, the embedding contract, and
// docs/embedding.md (via contractOf), so a new status cannot be served without a name in the contract.
/** What `serve` answers, and when. The host writes these statuses; a program cannot invent another. */
export const METHOD_OUTCOMES = {
  ok: 'the method returned Ok; the body is the reply as JSON',
  rejected: "the method returned Err; the body is the error as JSON, a value of the method's error type",
  skew: 'nothing ran: the two sides disagree on the method, its fingerprint, or the message already stored under the key',
  unreachable:
    'nothing settled: a previous send of the key is still running, or storage failed; send the same key again',
} as const;

export type MethodOutcome = keyof typeof METHOD_OUTCOMES;

/** Whether a stored or returned status is one serve answers. */
export function isOutcome(status: string): status is MethodOutcome {
  switch (status) {
    case 'ok':
    case 'rejected':
    case 'skew':
    case 'unreachable':
      return true;
    default:
      return false;
  }
}
