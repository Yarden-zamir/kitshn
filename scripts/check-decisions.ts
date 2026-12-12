import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const names = new Map<string, string>();
for (const file of readdirSync("docs/internals").filter((file) => file.endsWith(".md"))) {
  const path = join("docs/internals", file);
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.startsWith("- **")) continue;
    const name = line.split("**")[1];
    if (!name.startsWith("K-") && !name.includes("/")) continue;
    if (names.has(name)) throw new Error(`${name} appears in ${names.get(name)} and ${path}`);
    names.set(name, path);
    if (name.startsWith("K-")) continue;
    const parts = name.split("/");
    if (parts.length !== 2 || parts.some((part) => !part || part.includes(" ")))
      throw new Error(`${path}: expected domain/decision, got ${name}`);
    const links = line
      .split("](")
      .slice(1)
      .map((part) => part.split(")")[0].split("#")[0]);
    const targets = links.filter((link) => !link.includes("://") && link);
    for (const link of targets) {
      const target = resolve(dirname(path), link);
      if (relative(".", target).startsWith("..") || !statSync(target, { throwIfNoEntry: false })?.isFile())
        throw new Error(`${name}: invalid link ${link}`);
    }
    if (!targets.some((link) => link.includes(".test.") || link.includes(".spec.")))
      throw new Error(`${name}: link the test that checks this decision`);
  }
}
console.log(`Checked ${names.size} decisions.`);
