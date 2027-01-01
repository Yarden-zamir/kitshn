// @vitest-environment node
import { KITSHN_ROOM_ID, line, type AskDecision } from "@kitshn/core";
import { describe, expect, it } from "vitest";
import { aboutAll, accessText, commandMusts, merged, undoable } from "./consequences.ts";
import { countdown } from "./model.ts";

it("promises Undo only when History restores all of it", () => {
  const says = (more: object): AskDecision => ({
    headline: null,
    lines: [],
    undo: "history",
    access: "none",
    ...more,
  });
  expect(undoable(says({}))).toBe(true);
  for (const more of [
    { undo: "call" },
    { undo: "nothing" },
    { undo: null },
    { lines: [line.final("Its data goes")] },
  ])
    expect(undoable(says(more))).toBe(false);
});

it("gives an access time only to a request that changes access", () => {
  const DAY = 86_400_000;
  expect(accessText("none")).toBeNull();
  expect(accessText({ ms: 30 * DAY })).toBe("Access for 30 days");
  expect(accessText({ ms: DAY / 24 })).toBe("Access for 1 hour");
  expect(accessText({ ms: 10 * 60_000 })).toBe("Access for 10 minutes");
  // What the device may do comes from its group, so only its login has this time.
  expect(accessText({ ms: 365 * DAY }, "device.invite")).toBe("Login for 365 days");
});

it("shows blocks of one title as one, and no line twice", () => {
  const open = (...lines: string[]) => ({ title: "Open", icon: "globe", tone: "coral", lines }) as const;
  expect(merged([open("a", "b"), open(), { ...open("c"), title: "Other" }, open("b", "d")])).toEqual([
    open("a", "b", "d"),
    { ...open("c"), title: "Other" },
  ]);
});

it("says in one red box what of a command stays hidden, and nothing when all shows", () => {
  const red = (variables: string[], input: Parameters<typeof commandMusts>[0]["input"] = "none") =>
    merged(commandMusts({ argv: ["ls"], facts: [], variables, input }, "Kim")).filter(
      ({ tone }) => tone === "coral",
    );
  expect(red([])).toEqual([]);
  expect(red(["NODE_OPTIONS", "DATABASE_URL"])[0]!.lines).toEqual([
    "Kim set NODE_OPTIONS and DATABASE_URL. You do not see their values, and they can change what the command does.",
  ]);
  expect(red([], { bytes: 2048, sha256: "a".repeat(64) })[0]!.lines).toEqual([
    "Kim sends a file of 2 KB to it. You do not see what is in the file.",
  ]);
  const both = red(["LEVEL"], "typed");
  expect(both).toHaveLength(1);
  expect(both[0]!.lines).toEqual([
    "Kim set LEVEL. You do not see its value, and it can change what the command does.",
    "Kim can type anything into it while it runs, and you do not see it.",
  ]);
});

it("shows each hidden character in a row of a command, so a folder cannot look like another one", () => {
  const facts = [{ label: "Folder", value: "/srv/\u202Egpj.exe\n/etc" }];
  const rows = commandMusts({ argv: ["ls"], facts, variables: [], input: "none" }, "Kim").find(
    ({ title }) => title === "Where and with what",
  )!.lines;
  expect(rows).toEqual(["\u2068Folder\u2069 · \u2068/srv/\\u202egpj.exe\\u000a/etc\u2069"]);
});

it("shows a script as its file has it, and apart from it how it starts", () => {
  const show = (text: string, more: readonly string[] = []) => {
    const argv = ["/usr/bin/env", "python3", text, ...more];
    const command = {
      argv,
      script: { at: 2, name: "a.py" },
      facts: [],
      variables: [],
      input: "none",
    } as const;
    return commandMusts(command, "Kim")
      .filter(({ lines }) => lines.length > 0)
      .map(({ title, lines, mono }) => [title, ...lines, mono]);
  };
  expect(show('#!/usr/bin/env python3\nprint("a\u200b")\n', ["a b"])).toEqual([
    ["The script, 2 lines", '#!/usr/bin/env python3↵\nprint("a\\u200b")', true],
    ["How the script starts", '/usr/bin/env python3 a.py "a b"', true],
  ]);
  expect(show("exit")[0]).toEqual(["The script", "exit", true]);
});

it("shows a query alone, with its line breaks and every character that hides", () => {
  const facts = [{ label: "Value name, a text", value: "Pear" }];
  const argv = ["SELECT 1\nWHERE 'a' = \"b\u200b\" -- Approve once"];
  const command = { argv, query: true, facts, variables: [], input: "none" } as const;
  const musts = commandMusts(command, "Kim").filter(({ lines }) => lines.length > 0);
  expect(musts.map(({ title, lines }) => [title, ...lines])).toEqual([
    ["The query, 2 lines", "SELECT 1↵\nWHERE 'a' = \"b\\u200b\" -- Approve once"],
    ["The values in it", "\u2068Value name, a text\u2069 · \u2068Pear\u2069"],
  ]);
});

it("counts days while more than a day is left, and the clock after that", () => {
  const HOUR = 3_600_000;
  expect([72 * HOUR - 7000, 25 * HOUR, 24 * HOUR - 1000, 61_000].map(countdown)).toEqual([
    "3 days",
    "1 day",
    "23:59:59",
    "01:01",
  ]);
});

describe("what is about all of kitshn", () => {
  it("is a Pause in any Room, and an Undo only in the top Room", () => {
    for (const room of [KITSHN_ROOM_ID, "garden", null]) expect(aboutAll("pause.set", room)).toBe(true);
    expect(aboutAll("change.undo", KITSHN_ROOM_ID)).toBe(true);
    expect(aboutAll("change.undo", "garden")).toBe(false);
    expect(aboutAll("room.rename", KITSHN_ROOM_ID)).toBe(false);
  });
});

it("shows only what is unusual about where a command runs, and names root", () => {
  const facts = [
    { label: "Machine", value: "Studio" },
    { label: "As the user", value: "ana" },
    { label: "Folder", value: "the home folder" },
    { label: "What it runs", value: "programs and scripts as they are at that moment" },
    { label: "Input", value: "none" },
  ];
  const lines = (more: typeof facts, op = "exec.run") => {
    const byLabel = new Map([...facts, ...more].map(({ label, value }) => [label, { label, value }]));
    const command = { argv: ["ls"], facts: [...byLabel.values()], variables: [], input: "none" } as const;
    const musts = commandMusts(command, "Kim", 0, { target: "Studio", op });
    return musts
      .find(({ title }) => title === "Where and with what")!
      .lines.join()
      .replace(/[\u2068\u2069]/g, "");
  };
  expect(lines([])).toBe("");
  expect(lines([{ label: "Machine", value: "Attic" }])).toBe("Machine · Attic");
  const all = ["root", "SYSTEM", "system", "NT AUTHORITY\\SYSTEM", "BOX\\Administrator", "BOX$"];
  for (const value of [...all, "the one that kitshn runs as there"])
    expect(lines([{ label: "As the user", value }])).toBe(`As the user · ${value}`);
  for (const value of ["rooted", "administrator-of-photos", "system.user"])
    expect(lines([{ label: "As the user", value }])).toBe("");
  expect(lines([{ label: "Folder", value: "/srv/shop" }])).toBe("Folder · /srv/shop");
  // A service of an app has an account of its own, and whoever gets the output can read the keys in it.
  const service = "the one that the service sets";
  expect(lines([{ label: "As the user", value: service }], "action.run")).toBe(`As the user · ${service}`);
  const output = { label: "Output", value: "goes to the one who asked" };
  expect(lines([output])).toBe("");
  expect(lines([{ label: "Every key of Vault", value: "TOKEN" }, output])).toContain("Output · ");
  // Over SSH the caller chooses the account.
  expect(lines([], "exec.ssh")).toBe("As the user · ana");
});
