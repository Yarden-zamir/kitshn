// @vitest-environment node
// What the first screen says of the decision that the Worker builds, with the Worker's own code. Which kind each line
// has is tested there (packages/edge/src/v3/kernel/asks.test.ts).
import {
  KITSHN_ROOM_ID,
  afterOf,
  buildGraph,
  kernelAskContext,
  kernelOps,
  line,
  type AskDecision,
  type CardId,
  type OpInput,
} from "@kitshn/core";
import { renderAsk } from "../../../core/src/ask.ts";
import { describe, expect, it } from "vitest";
import { demoGraph } from "../rooms/demo.ts";
import {
  aboutAll,
  accessText,
  changesOf,
  commandMusts,
  merged,
  mustsOf,
  revisionOf,
  sentenceOf,
  undoable,
} from "./consequences.ts";
import { demoCallAsks } from "./demo-calls.ts";
import { demoDeployAsks } from "./demo-deploy.ts";
import { demoReleaseAsks } from "./demo-releases.ts";
import { demoChangeAsks } from "./demo-changes.ts";
import { makeAsk, NOW } from "./fixture.ts";
import { countdown, initialChoice, type AskView } from "./model.ts";
import { toAskView } from "./source.ts";

// The types of this module need the globals of the Worker, so the type check of the UI cannot follow the import.
const worker: string = "../../../edge/src/v3/kernel/asks.ts";
const { classified, decisionOf, proposedEffects } = (await import(worker)) as {
  proposedEffects: (
    graph: object,
    spec: object,
    now: number,
    wire: object,
  ) => { lines: []; headline: string };
  classified: (lines: readonly object[], after: object) => object;
  decisionOf: (spec: object) => AskDecision;
};

const graph = buildGraph(demoGraph(NOW));
const wireAsk = (over: object = {}) => {
  const input = {
    wireId: null,
    who: "family",
    targetKind: "card",
    targetId: "riffle",
    level: "use",
    ops: null,
    asks: null,
    needsPasskey: false,
    endsAt: null,
    ...over,
  } as unknown as OpInput<"wire.set">;
  const { lines, headline } = proposedEffects(graph, { op: "wire.set", requirements: [] }, NOW, input);
  const after = afterOf(kernelOps["wire.set"].after!, input);
  return makeAsk({
    op: "wire.set",
    command: renderAsk(kernelOps["wire.set"].ask!, input, kernelAskContext("wire.set", input)),
    decision: decisionOf(classified(lines, { ...after, headline })),
  });
};
const blocks = (ask: AskView) => merged(mustsOf(ask));
const titles = (ask: AskView) => blocks(ask).map((must) => must.title);
const decided = (decision: Partial<AskDecision>, over: Partial<AskView> = {}) =>
  makeAsk({ decision: { headline: null, lines: [], undo: "history", access: "none", ...decision }, ...over });

describe("a Wire", () => {
  it("says how long it lasts, apart from the one use of its approval", () => {
    const forever = wireAsk();
    expect(initialChoice(forever).duration).toBe("once");
    expect(accessText(forever.decision.access)).toBe("Access forever");
    expect(sentenceOf(forever).text).toMatch(/gets use on .*, without an end\.$/);
    expect(accessText(wireAsk({ endsAt: Date.UTC(2026, 11, 24, 12) }).decision.access)).toMatch(
      /^Until .*24/,
    );
  });

  it("keeps public access among what must be read, also when it edits a Wire", () => {
    expect(titles(wireAsk({ who: "everyone" }))).toEqual(["Open to the internet"]);
    expect(titles(wireAsk({ who: "everyone", wireId: "wire-1" }))).toEqual(["Open to the internet"]);
    expect(titles(wireAsk())).toEqual([]);
  });

  it("shows each effect: in the sentence, among what must be read or in the list", () => {
    for (const ask of [wireAsk(), wireAsk({ who: "everyone" })]) {
      const shown = [
        sentenceOf(ask).text,
        ...blocks(ask).flatMap((must) => must.lines),
        ...changesOf(ask.decision),
      ];
      // What opens to the internet must be read, also where the sentence says it.
      expect([...new Set(shown)].toSorted()).toEqual(ask.decision.lines.map(({ text }) => text).toSorted());
    }
  });
});

describe("what cannot be undone", () => {
  it("names each final line, or what the operation loses", () => {
    const lost = { lost: "The value goes for good." };
    expect(blocks(decided({ undo: lost }))[0]).toMatchObject({
      title: "Cannot be undone",
      lines: [lost.lost],
    });
    const both = decided({ undo: lost, lines: [line.final("Delete the store"), line.change("Move it")] });
    expect(blocks(both)[0]!.lines).toEqual(["Delete the store"]);
    const move = demoDeployAsks(NOW)[2]!;
    const { retire, deletes } = move.deploy!.transition!;
    expect(blocks(move).find(({ title }) => title === "Cannot be undone")).toMatchObject({
      tone: "coral",
      lines: [`Retire ${retire}`, ...deletes.map((item) => `Permanently delete ${item}`)],
    });
  });

  it("promises Undo only when History restores all of it", () => {
    expect(undoable(decided({}).decision)).toBe(true);
    for (const decision of [
      { undo: "call" },
      { undo: "nothing" },
      { undo: null },
      { lines: [line.final("Its data goes")] },
    ] as const)
      expect(undoable(decided(decision).decision)).toBe(false);
  });

  it("looks dangerous when the Worker states nothing", () => {
    // An old kernel sends its effects without a decision.
    const old = {
      id: "ask",
      caller: "agent",
      callerName: "agent",
      callerVerifier: "token",
      approver: "you",
      approverName: "you",
      op: "card.move",
      text: "move it",
      requirements: [{ level: "control" }],
      pending: [],
      cardId: null,
      roomId: null,
      state: "pending",
      choices: null,
      deploy: null,
      effects: ["everyone gains view on Home"],
    };
    const ask = toAskView(old as unknown as Parameters<typeof toAskView>[0]);
    expect(blocks(ask)[0]).toMatchObject({ title: "Cannot be undone", lines: old.effects });
    expect(accessText(ask.decision.access)).toBe("Access time not stated");
    expect(blocks(decided({ undo: null }))[0]!.lines).toEqual([
      "kitshn does not know if this can be undone.",
    ]);
  });

  it("shows the exact text of a call that no sentence covers", () => {
    const command = `site.sql blog\n${"DROP TABLE posts; ".repeat(12)}`;
    expect(blocks(decided({}, { op: "site.sql", command })).at(-1)?.lines).toEqual([command]);
  });
});

describe("the inputs of a call", () => {
  const inputs = [
    line.decides("Command: node server.js"),
    line.detail("Starts again: always"),
    line.change("The app gets an address."),
  ];
  const bare = { op: "compose.rollback", command: "compose.rollback control on card:riffle" };

  it("stand among what must be read, in full and apart from what kitshn found", () => {
    const many = Array.from({ length: 12 }, (_, at) => line.decides(`Command ${at}: ${"x".repeat(400)}`));
    const ask = decided({ lines: [...inputs, ...many] }, bare);
    expect(blocks(ask)).toMatchObject([
      { title: "What it asks for", tone: "plain", lines: [inputs[0]!.text, ...many.map(({ text }) => text)] },
    ]);
    // The other lines fold after three. An input that does not decide stands in Details only.
    expect(changesOf(ask.decision)).toEqual(["The app gets an address."]);
  });

  it("show also under a title of its own", () => {
    const ask = decided({ headline: "Take the data back", lines: inputs }, bare);
    expect(sentenceOf(ask).text).toBe("Take the data back");
    expect(titles(ask)).toEqual(["What it asks for"]);
  });

  it("take the place of a text that names only the access, and of no other text", () => {
    expect(titles(decided({ lines: inputs }, bare))).toEqual(["What it asks for"]);
    expect(titles(decided({ lines: [] }, bare))).toEqual(["Exactly this"]);
    const look = { ...bare, op: "card.look", command: "look inside the card Shop for an hour" };
    expect(titles(decided({ lines: inputs }, look))).toEqual(["What it asks for"]);
    const site = { ...bare, op: "site.configure", command: "set the Active Site features of Shop" };
    expect(titles(decided({ lines: inputs }, site))).toEqual(["What it asks for"]);
    const text = `compose.rollback ${"y".repeat(120)}`;
    expect(titles(decided({ lines: inputs }, { ...bare, command: text }))).toEqual([
      "Exactly this",
      "What it asks for",
    ]);
  });
});

it("says what an operation does and never its name", () => {
  const long = `x\n${"y".repeat(120)}`;
  const said = (over: Partial<AskView>) => sentenceOf(decided({}, { command: long, ...over })).text;
  const room = { card: null, room: { id: "sites" as never, name: "Sites" } };
  expect(said({ op: "secrets.set" })).toBe("Change the values in riffle");
  expect(said({ op: "acme.frobnicate" })).toBe("Change riffle");
  expect(said({ op: "release.deploy", ...room })).toBe("Deploy an app to Room Sites");
  // Only the machine of the deploy waits for this approver.
  expect(said({ op: "deploy.start", part: true })).toBe("Deploy an app to riffle");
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

it("counts a machine that lost its guard as another request", () => {
  const box = { id: "box", label: "box", detail: "linux", sets: [], online: true, canApprove: true };
  const ask = (over: object) =>
    makeAsk({
      choices: [{ ...box, composeGuard: true, ...over }] as unknown as NonNullable<AskView["choices"]>,
    });
  expect(revisionOf(ask({ composeGuard: false }))).not.toBe(revisionOf(ask({})));
  // Whether it is online now changes nothing that the approver decides.
  expect(revisionOf(ask({ online: false }))).toBe(revisionOf(ask({})));
});

it("says the name of the app alone in the title of each demo request", () => {
  for (const ask of [...demoCallAsks(NOW), ...demoReleaseAsks(NOW), ...demoChangeAsks(NOW)])
    expect(sentenceOf(ask).text, ask.id).not.toContain(`(${ask.card!.id})`);
  // The title of a release is its whole text, so it names no ID and no checksum.
  expect(sentenceOf(demoReleaseAsks(NOW)[0]!)).toEqual({
    text: "Release a new version of Report at https://report.example.com",
    whole: true,
  });
});

it("puts a name in place of an id only where kitshn put the target", () => {
  const text = (over: Partial<AskView>) => sentenceOf(decided({}, over)).text;
  const card = { id: "box" as CardId, name: "Office" };
  const label = "Office (box)";
  const command = `run echo "${label}" box on ${label}`;
  const run = { op: "exec.run", card, command };
  const spot = { at: command.lastIndexOf(label), length: label.length, is: "card" as const };
  expect(text({ ...run, spots: [spot] })).toBe(`Run echo "${label}" box on Office`);
  const notes = { op: "card.set_data", card, command: "change the card box: notes box" };
  expect(text({ ...notes, spots: [{ at: 16, length: 3, is: "card" }] })).toBe(
    "Change the card Office: notes box",
  );
  // A request from before the Worker said the spots, or a spot of something else, keeps the id.
  expect(text(run)).toBe(`Run echo "${label}" box on ${label}`);
  expect(text({ ...notes, spots: [{ at: 21, length: 5, is: "card" }] })).toBe(
    "Change the card box: notes box",
  );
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
