// Each operation and each `KITSHN_*` variable that a guide or the site names exists, so an example works as it stands. And
// no guide offers what left kitshn with 3.0 (`GONE`).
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
/** What left kitshn with 3.0. A line may name it only to say so: "before 3.0", or "no … any more". */
const GONE: readonly (readonly [RegExp, string])[] = [
  [/\bproxies\b|\bproxy cards?\b|`proxy`|\bproxy\.[a-z_]+/i, "proxies"],
  [
    /\bservice\(|`service` (?:app|card|target)|\bservice apps?\b|\bCompose(?:,| and| or) services\b/,
    "apps without Docker",
  ],
  [/\bwithout Docker\b/i, "apps without Docker"],
  [/\bown gateway\b|`gateway`|\broutes\.configure\b/i, "an own gateway"],
  [/\bLAN\b|"lan"|\blanPort\b|\bset_ingress\b/, "addresses only on the local network"],
  [/\bkitshn (?:apply|clip|paste|git-cred)\b|\bGitHub credential helper\b/, "a command"],
  [
    /\bsend\b[^|`]*--offline\b|\bdrop_offline\b|\boffline vaults?\b|\bofflineCache/i,
    "sending and vaults without a connection",
  ],
  [/\btanstack\b/i, "the TanStack helper"],
  [
    /\bturn(?:s|ed)? combined approvals (?:on|off)\b|\bcombined approvals (?:on|off)\b/i,
    "the switch for combined approvals",
  ],
  [/\bHistory panel\b|\b(?:use|open|under) \*{0,2}History\b/, "the History panel, which is Activity now"],
  [/\ballow new versions\b|\bapproved? for (?:longer|an hour|a day|24 hours)\b/i, "an approval for a time"],
];
const SAYS_SO = /\bbefore 3\.0\b|\bno\b[^.]*\bany more\b/i;
const known = new Set([
  ...operations,
  ...EVENT_TYPES,
  // Rights that a Wire can name, a file, and what GitHub calls the values of a run.
  ...["events.run", "site.hook", "site.db", "screen.read", "screen.arrange"],
  ...["github.event_name", "github.repository", "github.sha", "github.workflow"],
  // Tests do not count: they also hold names that must not work.
  ...git("grep", "-hoE", "KITSHN_[A-Z0-9_]+", "--", "packages", ".github", ":!*.md", ":!*.test.ts"),
]);
const NAMES = /KITSHN_[A-Z0-9_]*[A-Z0-9](?![_A-Z0-9])|(?<![\w./@-])[a-z][a-z-]*\.[a-z_]+(?![\w.(*/-]|\s*=)/g;
/** An Action has the name that its card gives it, and a file is no operation. */
const other = /^action\.|\.(?:md|sh|json|ya?ml)$/;

const wrong: string[] = [];
/** Whatever people and agents read about kitshn. The changelog is not here, because it says what left. */
const READ = [
  "docs/user/*.md",
  "docs/README.md",
  "docs/reference/*.md",
  "packages/kitshn/skill/*.md",
  "packages/kitshn/src/index.ts",
  "examples/*.md",
  "README.md",
  "site/*.html",
  "site/*.js",
];
for (const file of git("ls-files", ...READ))
  for (const [at, line] of readFileSync(file, "utf8").split("\n").entries())
    for (const [name, what] of SAYS_SO.test(line) ? [] : GONE) {
      const found = name.exec(line);
      if (found) wrong.push(`${file}:${at + 1}: ${what} left kitshn with 3.0: ${found[0]}`);
    }
for (const file of git("ls-files", "docs/user/*.md", "site/*.html"))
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
