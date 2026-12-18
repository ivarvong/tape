// The public host for a precompiled module. Keep Node-only compiler inputs out of browser bundles.
import { instantiate, responseOf } from './host.ts';
import type { InstantiateOptions, Transaction } from './host.ts';
import { listed } from './host/run.ts';
import type { Method } from './host/run.ts';

export type EmbedOptions = Omit<InstantiateOptions, 'sql'> &
  ({ sql: NonNullable<InstantiateOptions['sql']>; transaction: Transaction } | { sql?: never; transaction?: never });

/** Supply the transaction belonging to the same database. Request bytes use Tape's trusted host format. */
export function embed(module: WebAssembly.Module, options: EmbedOptions = {}) {
  const app = instantiate(module, options);
  const methods = listed<Method>(module, 'methods').map(({ name, fingerprint }) => ({ name, fingerprint }));
  const tx = options.transaction ? { transaction: options.transaction } : {};
  return {
    build: app.build,
    methods,
    async request(bytes: Uint8Array) {
      const { out, effects } = await app.runLogged(bytes, tx);
      return { answer: responseOf(out), effects };
    },
    invoke(method: string, message: Uint8Array, key?: string) {
      const entry = methods.find(m => m.name === method);
      if (!entry) throw new Error(`Unknown method ${method}`);
      return app.serve(
        { method, fingerprint: entry.fingerprint, key: key === undefined ? null : JSON.stringify([method, key]) },
        message,
        tx,
      );
    },
  };
}
