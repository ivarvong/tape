// Check single-file stored sources against this checkout before changing compilers.
import '../node25.ts';
import { readFileSync } from 'node:fs';
import { compile } from '../compiler.ts';
import { std } from '../std.ts';

const paths = process.argv.slice(2);
if (paths.length === 0) {
  console.error('usage: node proof/compat.ts program.tape [more.tape ...]');
  process.exitCode = 2;
}
for (const path of paths) {
  const files = [...std, { name: 'program.tape', text: readFileSync(path, 'utf8') }];
  let valid = true;
  for (const trace of [false, true]) {
    const { wasm, errors } = compile(files, { rules: false, trace });
    if (wasm && WebAssembly.validate(wasm)) continue;
    const reason = errors.map(e => `${e.code} line ${e.line} ${e.message}`).join('\n') || 'invalid Wasm';
    console.error(`${path}: rebuild blocked (${trace ? 'traced' : 'plain'}): ${reason}`);
    valid = false;
    process.exitCode = 1;
    break;
  }
  if (!valid) continue;
  const diagnostics = compile(files).errors;
  console.log(`${path}: rebuild OK`);
  for (const e of diagnostics) console.warn(`${path}: new upload: ${e.code} line ${e.line} ${e.message}`);
}
