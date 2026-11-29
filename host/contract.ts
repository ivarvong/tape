// host/contract.ts: the embedding contract of a compiled program. The compiler writes each method's name,
// fingerprint, signature and capabilities into the module; this file reads them, and adds the host's reply
// statuses (the same set for every program). contractOf in host.ts joins that with the typed Response of
// handle (issues #11 and #14). A page or a test that needs the whole contract calls contractOf, so the
// numbers cannot drift from a second handwritten copy.
import { capsOf, entryCaps } from './caps.ts';
import { listed, section, stepVersionOf } from './run.ts';
import type { HostParam, Method } from './run.ts';

export { METHOD_OUTCOMES, isOutcome } from './outcomes.ts';
export type { MethodOutcome } from './outcomes.ts';

/** One exported method, as an embedder names it and as the two sides agree on it. */
export type MethodContract = {
  name: string;
  fingerprint: string;
  capabilities: string[];
  message: string | null;
  reply: string | null;
  error: string | null;
  input: unknown;
  output: unknown;
  error_schema: unknown;
};

/** What the compiler wrote of a program, plus whether a database is required to apply its schema or serve a method
 * that names Sql. */
export type ProgramContract = {
  build: string;
  step_version: number | null;
  entry: { capabilities: string[]; params: HostParam[] } | null;
  methods: MethodContract[];
  needs: { sql: boolean };
};

const asMethod = (m: Method): MethodContract => ({
  name: m.name,
  fingerprint: m.fingerprint,
  capabilities: capsOf(m),
  message: m.message ?? null,
  reply: m.reply ?? null,
  error: m.error ?? null,
  input: m.input ?? null,
  output: m.output ?? null,
  error_schema: m.error_schema ?? null,
});

/** True when serving some method, running handle, or applying the schema needs a database. */
export function sqlRequired(module: WebAssembly.Module): boolean {
  const methods = listed<Method>(module, 'methods');
  const entry = listed<HostParam>(module, 'entry');
  if (listed<unknown>(module, 'schema').length > 0) return true;
  if (listed<unknown>(module, 'queries').length > 0) return true;
  if (listed<unknown>(module, 'machines').length > 0) return true;
  if (listed<unknown>(module, 'migrations').length > 0) return true;
  if (entryCaps(entry).includes('Sql')) return true;
  return methods.some(m => capsOf(m).includes('Sql'));
}

/** The methods a module serves, with fingerprints and the capabilities each one needs. */
export function methodsOf(module: WebAssembly.Module): MethodContract[] {
  return listed<Method>(module, 'methods').map(asMethod);
}

/** The program half of the embedding contract, read from the module's custom sections. */
export function programContract(module: WebAssembly.Module): ProgramContract {
  const entry = listed<HostParam>(module, 'entry');
  const methods = methodsOf(module);
  const build = section(module, 'build');
  return {
    build: typeof build === 'string' ? build : String(build),
    step_version: stepVersionOf(module),
    entry: entry.length === 0 ? null : { capabilities: entryCaps(entry), params: entry },
    methods,
    needs: { sql: sqlRequired(module) },
  };
}
