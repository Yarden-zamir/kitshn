import {
  addresses,
  asRow,
  labeledLines,
  line,
  said,
  versionChanges,
  type AskLine,
  type ThingFacts,
} from "@kitshn/core";
import { addressThing, bundlePlace, bundleThing } from "../plugins/deploy-shows.ts";
import { settingsRow } from "./site-standing.ts";
import { describe, expect, it } from "vitest";
import { classified, decisionOf } from "./asks.ts";
import {
  about,
  codePower,
  fullAccess,
  getsKeys,
  keyPower,
  logsShow,
  pagePresses,
  runsAtGitHub,
  staysDone,
} from "./things.ts";

const shown = (lines: readonly AskLine[]) =>
  decisionOf(classified(lines, { undo: "call", access: "none" }) as never);
const fn = (name: string, more: Partial<ThingFacts> = {}): ThingFacts => ({
  kind: "function",
  name,
  short: `Push to main, on box`,
  brief: "Push to main",
  on: "box",
  group: "runs",
  ...more,
});
const row = (thing: ThingFacts, ...more: AskLine[]) => about(thing, [line.decides("As bot."), ...more]);

const open = (lines: readonly AskLine[]) =>
  shown(lines).lines.flatMap(({ of, text }) => (of === undefined ? [text] : []));
const names = new Proxy(
  {},
  {
    get: (_all, key) =>
      ["card", "room", "member"].includes(String(key))
        ? (id: string) => said`${id}`
        : ["open", "uses", "spends", "onMachine", "preview"].includes(String(key))
          ? () => false
          : ["hostnames", "hostnamesElsewhere", "proxies", "starts"].includes(String(key))
            ? () => []
            : () => null,
  },
) as never;
const shows = {
  hostnames: asRow(addresses as never, addressThing as never),
  bundle: asRow(bundlePlace as never, bundleThing as never),
} as never;
const deploy = (hostnames: string[], port: number | null = null) =>
  labeledLines(
    { shows } as never,
    {
      hostnames,
      bundle: {
        file: "compose.yaml",
        port,
        environment: "production",
        recipeKey: "app",
        dump: null,
        files: { count: 1, digest: "a".repeat(64) },
        envNames: [],
      },
    },
    names,
    false,
  );
const runs = Array.from({ length: 6 }, (_, at) =>
  about({ kind: "action", name: "a" + at, short: "Every day, in the app", group: "runs" }, [
    line.decides("As bot."),
  ]),
).flat();

describe("the rows of a request", () => {
  it("names each line in a plain list, and says it without the name in its row", () => {
    const { lines, things } = shown(row(fn("check")));
    expect(lines).toEqual([{ text: "Function check · As bot.", kind: "decides", of: 0, row: "As bot." }]);
    expect(things).toEqual([{ kind: "function", name: "check", short: "Push to main", group: "runs" }]);
  });

  it("never puts into a row what nobody can take back or what opens to strangers", () => {
    const thing = fn("check");
    const { lines } = shown(
      about(thing, [line.final("Gone."), line.open("Everyone."), line.differs("Later.")]),
    );
    expect(lines.map(({ kind, of }) => [kind, of])).toEqual([
      ["final", undefined],
      ["public", undefined],
      ["differs", 0],
    ]);
  });

  it("says the machine once when all of them run there, and in each row when not", () => {
    const one = shown([...row(fn("a")), ...row(fn("b"))]);
    expect(one.shared).toEqual({ on: "box" });
    expect(one.things!.map(({ short }) => short)).toEqual(["Push to main", "Push to main"]);
    const two = shown([...row(fn("a")), ...row(fn("b", { on: "den", short: "Push to main, on den" }))]);
    expect(two.shared).toBeUndefined();
    expect(two.things!.map(({ short }) => short)).toEqual(["Push to main, on box", "Push to main, on den"]);
    // A hook runs on no machine.
    const hook: ThingFacts = { kind: "hook", name: "c", short: "Sends", group: "runs" };
    expect(shown([...row(fn("a")), ...row(hook)]).shared).toBeUndefined();
  });

  it("says new code once, only when it is true for all that people read about before", () => {
    const code = { code: "bbbbbbb", news: "new code" };
    const marks = (...things: ThingFacts[]) => {
      const { things: rows, shared } = shown(things.flatMap((each) => row(each)));
      return [shared?.code ?? null, ...rows!.map(({ news }) => news ?? null)];
    };
    expect(marks(fn("a", code), fn("b", code))).toEqual(["bbbbbbb", null, null]);
    expect(marks(fn("a", code), fn("b"))).toEqual([null, "new code", null]);
    expect(marks(fn("a", code), fn("b", { ...code, code: "ccccccc" }))).toEqual([
      null,
      "new code",
      "new code",
    ]);
    expect(marks(fn("a", code), fn("b", code), fn("c", { news: "new" }))).toEqual([
      "bbbbbbb",
      null,
      null,
      "new",
    ]);
    expect(marks(fn("a", code), fn("b", code), fn("c", { news: "starts again" }))).toEqual([
      "bbbbbbb",
      null,
      null,
      "starts again",
    ]);
    expect(marks(fn("a", { ...code, news: "changed: when it starts" }), fn("b", code))).toEqual([
      "bbbbbbb",
      "changed: when it starts",
      null,
    ]);
  });

  it("makes one line of what is true for several, and says All only for each row", () => {
    const box = said`box`;
    const all = (...names: string[]) => names.map((name) => fullAccess("box", `"${name}"`, box, "bot"));
    const texts = (lines: readonly AskLine[]) =>
      shown(lines).lines.flatMap(({ kind, text }) => (kind === "decides" ? [] : [text]));
    const rows = [...row(fn("a")), ...row(fn("b")), ...row(fn("c"))];
    expect(texts([...rows, ...all("a", "b", "c")])).toEqual([
      "All 3 can do everything on box, and bot could copy its key. That works until an owner connects box again.",
    ]);
    expect(texts([...rows, ...all("a", "b")])).toEqual([
      '"a" and "b" can do everything on box, and bot could copy its key. That works until an owner connects box again.',
    ]);
    expect(
      texts([...rows, ...["a", "b", "c"].map((name) => codePower("shop", `"${name}"`, said`shop`))]),
    ).toEqual([
      "Whoever can push to shop writes the code of all 3. So can another repository, if an owner links it.",
    ]);
    // Six names read slower than the one that is missing.
    const six = ["a", "b", "c", "d", "e", "f"];
    const many = [
      ...six.flatMap((name) => row(fn(name))),
      ...about({ kind: "files", name: "1 file", short: "Starts it", group: "now" }, [
        line.decides("Port: 80"),
      ]),
    ];
    expect(texts([...many, ...all(...six.slice(0, 5))])).toEqual([
      '5 of the 6 (all but "f") can do everything on box, and bot could copy its key. That works until an owner connects box again.',
    ]);
    // Files and addresses run nothing, so they do not count.
    expect(texts([...many, ...all(...six)])[0]).toMatch(/^All 6 can do/);
    expect(texts([...many, ...all("a", "b", "c")])[0]).toMatch(/^"a", "b" and "c" can do/);
    expect(texts([...rows, getsKeys("vault", '"a"', said`vault`, "K")])).toEqual([
      '"a" gets every key of vault, also new ones. Now: K',
    ]);
  });

  it("keeps open who reads a log, and which keys GitHub Actions gets", () => {
    const lines = [...row(fn("a")), logsShow('"a"'), runsAtGitHub('"a"', said`build.yml`, said`shop`)];
    expect(shown(lines).lines.flatMap(({ of, text }) => (of === undefined ? [text] : []))).toEqual([
      'Whoever sees the commit on GitHub reads the end of the log of "a".',
      'If no machine can run "a", GitHub Actions runs the workflow build.yml, with the keys of shop.',
    ]);
  });

  it("keeps two cards of one name apart, and what stays done comes last", () => {
    const vault = said`vault`;
    const lines = [
      ...row(fn("a")),
      staysDone("a call sent"),
      keyPower("one", "URL", vault, "sends", "a"),
      keyPower("one", "CI", vault, "calls", "b"),
      keyPower("two", "URL", vault, "sends", "c"),
      staysDone("a run did"),
    ];
    expect(
      shown(lines)
        .lines.slice(1)
        .map(({ text }) => text),
    ).toEqual([
      'Whoever can change URL or CI in vault decides where the data of "a" goes and who can call "b".',
      'Whoever can change URL in vault decides where the data of "c" goes.',
      "Nothing takes back what a call sent or a run did.",
    ]);
  });

  it("stays a plain list when it is about one simple thing", () => {
    const files: ThingFacts = { kind: "files", name: "1 file", short: "Replaces it", group: "now" };
    const five = Array.from({ length: 5 }, (_, at) => ({ ...line.decides(`Line ${at}`), thing: files }));
    expect(shown(five).things).toBeUndefined();
    expect(shown([...five, { ...line.decides("One more"), thing: files }]).things).toHaveLength(1);
  });

  it("names the keys, also when there are as many keys as rows", () => {
    const hook = (name: string, key: string) => [
      ...about({ kind: "hook", name, short: "Sends", group: "runs" }, [line.decides("Sends.")]),
      keyPower("vault", key, said`vault`, "sends", name),
    ];
    expect(open([...hook("one", "URL"), ...hook("two", "URLTWO")]).join()).toContain(
      "Whoever can change URL or URLTWO in vault",
    );
  });
  it("shows a new and a lost address of a Compose app without a tap", () => {
    const [before, now] = [deploy(["app.example.com"]), deploy(["new.example.com"])];
    const lines = [...versionChanges(before, now, now), ...runs];
    expect(open(lines).join()).toContain("app.example.com");
  });
  it("shows a new port of the machine without a tap", () => {
    const [before, now] = [deploy(["app.example.com"]), deploy(["app.example.com"], 22)];
    const lines = [...versionChanges(before, now, now), ...runs];
    expect(open(lines).join()).toContain("22");
  });
  it("keeps open what goes away from a Site", () => {
    const rows = settingsRow([
      { ...line.decides("Schedule more: new"), entry: "Schedule more" },
      { ...line.decides("Removes the collections: notes"), open: true },
    ]);
    expect(rows.map(({ text, thing }) => [text, thing?.short])).toEqual([
      ["Removes the collections: notes", undefined],
      ["Schedule more: new", "Schedule more"],
    ]);
  });
  describe("when two rows share a name", () => {
    const box = said`box`;
    const named = (kind: ThingFacts["kind"], name: string) => row(fn(name, { kind }));
    it("names them instead of a word for all", () => {
      const presses = [pagePresses("contact"), pagePresses("lamp")];
      const lines = [
        ...named("hook", "contact"),
        ...named("button", "contact"),
        ...named("button", "lamp"),
        ...presses,
      ];
      expect(open(lines)).toEqual([
        'Whoever deploys the app can also press "contact" and "lamp" for such a visitor.',
      ]);
      const full = [fullAccess("box", '"backup"', box, "bot"), fullAccess("box", '"tidy"', box, "bot")];
      const other = [
        ...named("action", "backup"),
        ...named("function", "backup"),
        ...named("function", "tidy"),
      ];
      expect(open([...other, ...full]).join()).toContain('"backup" and "tidy" can do everything on box');
    });
  });
  it("says each power once, also when the last version is known", () => {
    const box = said`box`;
    const [a, b] = ["a", "b"].map((name) => row(fn(name, { kind: "action" })));
    const change = (each: AskLine) => ({ ...each, compared: "change" as const });
    const power = [
      change(fullAccess("box", '"a"', box, "bot")),
      change(getsKeys("vault", '"a"', said`vault`)),
    ];
    const rest = [fullAccess("box", '"b"', box, "bot"), getsKeys("vault", '"b"', said`vault`)];
    expect(open([...a!, ...versionChanges([], power, power), ...rest, ...b!])).toEqual([
      "Both can do everything on box, and bot could copy its key. That works until an owner connects box again.",
      "Both get every key of vault, also new ones.",
    ]);
  });
});
