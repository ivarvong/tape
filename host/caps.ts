// host/caps.ts: the capabilities a method or handle names, and which of them the host must supply as a witness.
// Clock, Entropy and Timer have platform defaults. Secrets and Http have empty defaults (every secret is None,
// every fetch is Unreachable). Sql has no default: a method that names it is served only when instantiate was
// given a database. A method that names no capability, or only ones the platform supplies, needs nothing.

/** Built-in capabilities the host binds, named as a program declares them. An interface is stored as Remote. */
export const BUILTIN_CAPS = ['Sql', 'Remote', 'Remotes', 'Clock', 'Entropy', 'Timer', 'Secrets', 'Http'] as const;
export type BuiltinCap = (typeof BUILTIN_CAPS)[number];

const BUILTIN = new Set<string>(BUILTIN_CAPS);

/** Capabilities a method's `params` or `capabilities` may name that the embedder must supply. Sql is the only
 * one with no default: the others are bound by the host itself, or have a defined empty default. */
export const REQUIRED_WITNESSES = ['Sql'] as const;
export type RequiredWitness = (typeof REQUIRED_WITNESSES)[number];

export type CapSource = {
  readonly capabilities?: readonly string[];
  readonly params: readonly { readonly type: string }[];
};

/** The capabilities a method names: the compiler's list when the module has it, otherwise those of its host
 * parameters (modules built before the list was written). */
export function capsOf(m: CapSource): string[] {
  if (m.capabilities !== undefined) return [...m.capabilities];
  return m.params.filter(p => BUILTIN.has(p.type)).map(p => p.type);
}

/** The capabilities an entry (`handle`) names, from its host parameters. */
export function entryCaps(params: readonly { readonly type: string }[]): string[] {
  return params.filter(p => BUILTIN.has(p.type)).map(p => p.type);
}

/** Witnesses this call needs from the embedder and the host did not supply. Clock, Entropy, Timer, Secrets, Http
 * and Remote are never missing: the host binds them, or they have an empty default. */
export function missingWitnesses(required: readonly string[], supplied: { readonly sql?: unknown }): RequiredWitness[] {
  return required.includes('Sql') && supplied.sql === undefined ? ['Sql'] : [];
}
