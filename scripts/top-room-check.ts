// Proves that a step of the move from the admin card to the top Room `kitshn` changes only what the owner expects.
//   kitshn state --json > before.json      (as an owner, before the step)
//   kitshn state --json > after.json       (after it, for example after `card.delete` of the old admin card)
//   node scripts/top-room-check.ts before.json after.json [--ready]
// It prints what Cloudflare Access lets in for each card and every rule verdict that differs, for each leaf Member
// over every op and target that both exports hold. It names the Rooms and cards that only one export holds.
// With --ready it exits 1 unless a person holds `kitshn` as K-105 counts it (a permanent `control` Wire with no ops
// and no asks) in the second export. Delete this script when no map holds an old admin card.
import { readFileSync } from "node:fs";
import {
  compareExports,
  isReady,
  renderReport,
  type StateExport,
} from "../packages/core/src/top-room-check.ts";

const args = process.argv.slice(2);
const ready = args.includes("--ready");
const files = args.filter((arg) => arg !== "--ready");
const [beforePath, afterPath] = files;
if (beforePath === undefined || afterPath === undefined || files.length !== 2) {
  console.error("usage: node scripts/top-room-check.ts <before.json> <after.json> [--ready]");
  process.exit(2);
}
const read = (path: string) => JSON.parse(readFileSync(path, "utf8")) as StateExport;
const after = read(afterPath);
const report = compareExports(read(beforePath), after, Date.now());
console.log(renderReport(report, after));
process.exit(ready && !isReady(report) ? 1 : 0);
