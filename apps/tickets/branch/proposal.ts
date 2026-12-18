// Make two candidate files without changing the box office that supplied the history.
import '../../../node25.ts';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2];
if (!dir) throw new Error('pass an empty output directory');
const source = readFileSync(new URL('../tickets.tape', import.meta.url), 'utf8');
const proposal =
  source
    .replace(
      '    "/events" -> new_event(body)',
      `    "/holds/" ++ decimal(id) ++ "/transfer" -> reassign(id, body)
    "/events" -> new_event(body)`,
    )
    .replace(
      '    "/holds" -> new_hold(body)',
      `    "/holds/" ++ decimal(id) ++ "/transfer" -> Problem(status: 403, reason: "operator only")
    "/holds" -> new_hold(body)`,
    ) +
  `
fn reassign(id: Int, body: View) -> Outcome uses clock, db {
  let Ok(value: Transfer(from, to)) = decode(json: body, as: Transfer) else {
    Err(error) -> Problem(status: 400, reason: error)
  }
  let Some(value: Hold(expires)) = load_hold(id) else -> Problem(status: 404, reason: "no such hold")
  let True = expires > now() else {
    _ -> Problem(status: 409, reason: "hold unavailable")
  }
  match sql_move(
    row: Hold,
    query: "UPDATE holds SET buyer = :to WHERE id = :id AND buyer = :from AND state = 'held' RETURNING *",
    to,
    id,
    from
  ) {
    Moved(value) -> ShowHold(status: 200, hold: value)
    Raced(now) -> Problem(status: 409, reason: "hold unavailable or buyer changed")
    NoRow -> Problem(status: 404, reason: "no such hold")
  }
}
`;
const broken = proposal.replace('SET buyer = :to WHERE', 'SET buyer = :to, qty = 1 WHERE');
if (!proposal.includes('-> reassign(id, body)') || !proposal.includes('reason: "operator only"') || broken === proposal)
  throw new Error('ticket source changed');
writeFileSync(join(dir, 'candidate.tape'), proposal, { flag: 'wx' });
writeFileSync(join(dir, 'broken.tape'), broken, { flag: 'wx' });
