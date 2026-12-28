import { TARGET, inputLines, said, type AnyShows, type AskNames } from "@kitshn/core";
import { describe, expect, it } from "vitest";
import { contracts } from "../../../scripts/operations.ts";

const all = contracts({} as never).all as unknown as Readonly<Record<string, { readonly shows?: AnyShows }>>;
type Actions = Readonly<Record<string, object>>;
/** The page of a call that sends `actions` to an app that has `before`. bob sends it. */
function page(op: string, actions: Actions | null | undefined, before: Actions = {}) {
  const names: AskNames = {
    card: (id) => said`${id}`,
    room: (id) => said`${id}`,
    member: (id) => said`${id}`,
    author: () => "bob",
    caller: () => "bob",
    features: () => ({}),
    storedActions: (_cardId, sent) =>
      Object.fromEntries(Object.entries(sent).map(([name, each]) => [name, { grantedBy: "bob", ...each }])),
    open: () => false,
    uses: () => false,
    spends: () => false,
    machineOf: () => null,
    onMachine: () => false,
    icon: () => null,
    config: (_cardId, capability) => (capability === "actions" ? before : null),
    hostnames: () => [],
    preview: () => false,
    proxies: () => [],
    builds: () => [],
    repository: () => ({ settings: null, also: [], hidden: 0 }),
    previousRelease: () => null,
    starts: () => [],
    machine: () => null,
    held: () => undefined,
    versionAt: () => null,
    branch: () => null,
    backedUp: () => false,
    hostnamesElsewhere: () => [],
    setAt: () => null,
    backupTime: () => null,
  };
  const { shows } = all[op]!;
  const input = { cardId: "shop", ...(actions === undefined ? {} : { actions }) };
  const lines = inputLines({ shows: { cardId: TARGET, actions: shows!["actions"]! } }, input, names, true);
  const texts = (detail: boolean) =>
    lines.filter(({ kind }) => (kind === "detail") === detail).map(({ text }) => text);
  return { first: texts(false), details: texts(true) };
}
const sync = { title: "Sync", level: "control", service: "web", run: ["bin/sync"] };
const report = { title: "Report", level: "use", service: "web", run: ["bin/report"], schedule: "0 3 * * *" };

describe.each(["actions.configure", "deploy.start"])("the Actions of %s", (op) => {
  it("show what differs, and the rest in one line of Details", () => {
    const now = {
      sync: { ...sync, level: "use" },
      report,
      clean: { ...sync, title: "Clean", run: ["rm", "x"] },
    };
    expect(page(op, now, { sync, report: { ...report, grantedBy: "bob" }, old: sync })).toEqual({
      first: [
        "Action clean runs in the service web, in its own folder. Whoever controls the app can start it. Command: rm x",
        "Action sync: whoever may use the app can now start it (before: whoever controls the app)",
        "Removes the Actions: old",
      ],
      details: [
        "Action clean · Title: Clean",
        "After this: Action sync runs in the service web, in its own folder. Whoever may use the app can start it. Command: bin/sync",
        "Stays as it is: the Actions report",
      ],
    });
  });

  it("are the same when one only spells out a default", () => {
    const spelled = {
      ...sync,
      hidden: false,
      notify: "never",
      concurrency: "forbid",
      secrets: [],
      params: { name: { type: "string", pattern: "[a-z]+", maxLength: 256 } },
    };
    const before = { ...sync, params: { name: { type: "string", pattern: "[a-z]+" } } };
    expect(page(op, { sync: spelled }, { sync: before })).toEqual({
      first: ["Changes no Action."],
      details: ["Stays as it is: the Actions sync"],
    });
  });

  it("stay when the call names none, and go when it sends an empty set", () => {
    expect(page(op, undefined, { sync })).toEqual({
      first: [],
      details: ["Stays as it is: the Actions sync"],
    });
    expect(page(op, {}, { sync }).first).toEqual(["Removes the Actions: sync"]);
    expect(page(op, {}).first).toEqual(["The app has no Actions after this."]);
  });

  it("say which store wins when two hold the same name", () => {
    const from = (...secrets: string[]) => ({ sync: { ...sync, secrets } });
    expect(page(op, from("live", "test")).first.join()).toContain(
      "It gets every key of live, test (a later one wins a name that both have).",
    );
    expect(page(op, from("test", "live"), from("live", "test")).first).toEqual([
      "Action sync: it gets every key of: test, live (a later one wins a name that both have) (before: live, test (a later one wins a name that both have))",
      '"sync" gets every key of test, also new ones.',
      '"sync" gets every key of live, also new ones.',
    ]);
  });

  it("say whose access an Action of its own start gets, also when nothing else differs", () => {
    expect(page(op, { report }, { report: { ...report, grantedBy: "alice" } }).first).toEqual([
      "Action report: starts by itself with the access of: bob (before: alice)",
    ]);
  });

  it("say that a hidden value is another one, and never the value", () => {
    const ping = (token: string) => ({
      title: "Ping",
      level: "use",
      kind: "http",
      url: `https://a.example.com/b?key=${token}`,
      headers: { "X-Key": token },
    });
    const { first, details } = page(op, { ping: ping("s3cret-2") }, { ping: ping("s3cret-1") });
    expect(first).toEqual([
      "Action ping: headers (values hidden): X-Key, with other values than before; it now runs: GET https://a.example.com/b?key=(hidden), with other values than before",
    ]);
    expect(details.join()).not.toContain("s3cret");
  });
});
