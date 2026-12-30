// Each operation and each `KITSHN_*` variable that a guide or the site names exists, so an example works as it stands.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { EVENT_TYPES } from "../packages/core/src/events.ts";
import { OPERATION_LEVELS } from "../packages/core/src/levels.generated.ts";

const git = (...args: string[]) =>
  execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 28 })
    .trim()
    .split("\n");
const operations = Object.keys(OPERATION_LEVELS);
const kinds = new Set(operations.map((name) => name.split(".")[0]!));
const known = new Set([
  ...operations,
  ...EVENT_TYPES,
  // Rights that a Wire can name, a file, and what GitHub calls the values of a run.
  ...["events.run", "proxy.call", "site.hook", "site.db", "screen.read", "screen.arrange"],
  ...["github.event_name", "github.repository", "github.sha", "github.workflow"],
  // Tests do not count: they also hold names that must not work.
  ...git("grep", "-hoE", "KITSHN_[A-Z0-9_]+", "--", "packages", ".github", ":!*.md", ":!*.test.ts"),
  // The reader sets these two: the token of a proxy, and the alias `anthropic` of the example.
  ...["KITSHN_PROXY_TOKEN", "KITSHN_MESH_PROXY_ANTHROPIC"],
]);
const NAMES = /KITSHN_[A-Z0-9_]*[A-Z0-9](?![_A-Z0-9])|(?<![\w./@-])[a-z][a-z-]*\.[a-z_]+(?![\w.(*/-]|\s*=)/g;
/** An Action has the name that its card gives it, and a file is no operation. */
const other = /^action\.|\.(?:md|sh|json|ya?ml)$/;

const wrong: string[] = [];
for (const file of git("ls-files", "docs/user/*.md", "site/*.html", "site/enterprise/ent.js"))
  for (const [at, line] of readFileSync(file, "utf8").split("\n").entries()) {
    for (const [name] of line.matchAll(NAMES)) {
      const looks = name.startsWith("KITSHN_") || (kinds.has(name.split(".")[0]!) && !other.test(name));
      if (looks && !known.has(name)) wrong.push(`${file}:${at + 1}: ${name} does not exist`);
    }
    if (line.includes("/releases/download/edge/"))
      wrong.push(`${file}:${at + 1}: nothing changes the release edge any more, use kitshn.com/install.sh`);
  }
if (wrong.length > 0)
  throw new Error(`Guides and the site name things that do not work:\n${wrong.join("\n")}`);
console.log("Checked the names in the guides and on the site.");
