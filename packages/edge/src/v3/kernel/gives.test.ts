import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { OWN_RULES } from "./gives.ts";

/**
 * What writes shares, people or places without `commit`, and why the rule of `gives.ts` has no part in it. Such a write never
 * waits for anybody and is never refused. A number says how often a file does it, so that one more has to come here too.
 */
const PAST_COMMIT: Readonly<Record<string, readonly [number, string]>> = {
  "db/store.ts": [8, "the tables themselves"],
  "db/schema.ts": [
    14,
    "a new kitshn, and an update of it, which also makes the views, their first shares and the Screen",
  ],
  "db/identity-store.ts": [
    2,
    "the sharing page, whose policy lets nobody give more than they hold (`canGrant`)",
  ],
  "kernel/changes.ts": [8, "`Writer`, which `commit` reads"],
  "kernel/default-shares.ts": [1, "kitshn makes it once, and it only lets Members ask the owners"],
  "kernel/owners.ts": [4, "the first owners, as the installer names them"],
  "kernel/return.ts": [3, "a copy comes back, with the owners whom the installer names"],
  "kernel/copy.ts": [1, "a copy comes back as it was, without its tokens of Cloudflare"],
  "kernel/place-sets.ts": [1, "the groups by what a machine says about itself, which hold no share"],
  "kernel/zones.ts": [1, "the card of a domain, new in the private Room"],
  "kernel/deploy.ts": [2, "a preview, and the shares of the run that made it on it"],
  "kernel/preview-access.ts": [1, "the same share of a run, shorter"],
  "kernel/app-rights.ts": [1, "a right of an app, shorter"],
  "kernel/connected-again.ts": [1, "a machine connects again, and people approved what its apps get back"],
};
const WRITES =
  /\b(putWire|insertExtendedWire|putMember|addMemberEdge|removeMemberEdge|putRoom|putCard|putCardRow)\(|\b(INTO|UPDATE) (wires|members|member_edges|rooms|cards|wire_requirements)\b/g;

it("names everything that writes access without the rule", () => {
  const root = join(import.meta.dirname, "..");
  const found: Record<string, number> = {};
  for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith(".ts") || /\.test\.ts$|fixture|testkit|^demo\//.test(file)) continue;
    const code = readFileSync(join(root, file), "utf8").replaceAll(/^\s*(\/\/|\*|\/\*).*$/gm, "");
    const calls = code.replaceAll(/export (const|function) \w+/g, "").match(WRITES);
    if (calls) found[file] = calls.length;
  }
  expect(found).toEqual(
    Object.fromEntries(Object.entries(PAST_COMMIT).map(([file, [times]]) => [file, times])),
  );
});

it("uses each rule of its own that it names", () => {
  const root = import.meta.dirname;
  const code = [
    "builds.ts",
    "client-grants.ts",
    "deploy.ts",
    "do.ts",
    "infrastructure.ts",
    "op.ts",
    "../oauth/connections.ts",
  ]
    .map((file) => readFileSync(join(root, file), "utf8"))
    .join("\n");
  const shares = ["wire.set", "wire.share"];
  for (const rule of Object.keys(OWN_RULES).filter((each) => !shares.includes(each)))
    expect(code, rule).toContain(`gives: "${rule}"`);
});
