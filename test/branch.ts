import '../node25.ts';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finish, ok, same } from './harness.ts';

const dir = mkdtempSync(join(tmpdir(), 'tape-branch-'));
const demo = 'apps/tickets/branch/';
const fork = join(dir, 'fork.json'),
  candidate = join(dir, 'candidate.tape'),
  plan = demo + 'plan.json';
function run(status: number, ...args: string[]) {
  const r = spawnSync(process.execPath, args, { cwd: new URL('..', import.meta.url), encoding: 'utf8' });
  if (r.status !== status) throw new Error(`${args[1]} exit ${r.status}: ${r.stderr} ${r.stdout.slice(0, 400)}`);
  return r.stdout;
}
try {
  run(0, demo + 'proposal.ts', dir);
  const original = 'apps/tickets/tickets.tape';
  const create = ['tape.ts', 'fork', fork, demo + 'history.json', original, 'apps/tickets/pay.tape'];
  ok('seed hold created', run(0, ...create).includes('[201]'));
  const frozen = readFileSync(fork, 'utf8');
  run(2, ...create);
  const sameBuild = run(0, 'tape.ts', 'compare', fork, original, plan);
  ok('unchanged program, including payment and timers', sameBuild.includes('"differences": []'));
  const failed = run(1, 'tape.ts', 'prove', fork, join(dir, 'broken.tape'), plan, '1');
  ok('lost seat caught immediately', failed.includes('seats held add up to its capacity'));
  const diff = run(1, 'tape.ts', 'compare', fork, candidate, plan);
  const token = /"reviewToken": "([0-9a-f]+)"/.exec(diff)?.[1];
  if (!token) throw new Error('missing review token');
  const reviewed = join(dir, 'reviewed.json');
  const input = readFileSync(new URL('../' + plan, import.meta.url), 'utf8');
  writeFileSync(reviewed, input.replace('{', `{"review":"${token}",`));
  const report = run(0, 'tape.ts', 'prove', fork, candidate, reviewed, '6');
  same(
    'public denied, transfer, stale sender, checkout',
    Array.from(report.matchAll(/"candidate": (\d+)/g), m => Number(m[1])),
    [200, 403, 200, 409, 200, 200, 200],
  );
  ok(
    'transfer leaves two valid tickets with Lin',
    report.includes('\\"seat\\":2,\\"owner\\":\\"Lin\\",\\"state\\":\\"valid\\"'),
  );
  same('checkpoint untouched', readFileSync(fork, 'utf8'), frozen);
  writeFileSync(candidate, '// another candidate\n' + readFileSync(candidate, 'utf8'));
  ok(
    'old review cannot approve another source',
    run(1, 'tape.ts', 'compare', fork, candidate, reviewed).includes('"reviewRequired": true'),
  );
  writeFileSync(fork, frozen.replace('Ada', 'Eve'));
  ok(
    'changed checkpoint rejected',
    run(2, 'tape.ts', 'compare', fork, original, plan).includes('fingerprint mismatch'),
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}
finish();
