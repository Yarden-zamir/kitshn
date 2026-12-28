import { inputLines, said, sizeText, type AnyShows, type AskLine, type AskNames } from "@kitshn/core";
import { DEFAULT_ROW_RULES, MAX_BODY_BYTES, type ActiveConfig } from "@kitshn/core/active-site";
import { Schema, SchemaAST } from "effect";
import { describe, expect, it } from "vitest";
import { contracts } from "../../../scripts/operations.ts";
import { SERVES_NOTHING, releaseLines, servesAfter, type ReleaseView } from "./release-shows.ts";

const all = contracts({} as never).all as unknown as Readonly<
  Record<string, { readonly input: Schema.Top; readonly shows?: AnyShows }>
>;
const { input } = all["release.deploy"]!;
const { fields } = input as unknown as { readonly fields: { readonly manifest: Schema.Top } };
const manifestAst = Schema.toType(fields.manifest).ast;

type Manifest = ReleaseView["manifest"] & { readonly hostnames?: readonly string[] };
const names = (features: ActiveConfig = {}, open = false): AskNames => ({
  card: (id) => said`${id}`,
  room: (id) => said`${id}`,
  member: (id) => said`${id}`,
  author: () => "bob",
  caller: () => "alice",
  storedActions: (_cardId, actions) => actions,
  open: () => open,
  uses: () => false,
  spends: () => false,
  machineOf: () => null,
  onMachine: () => false,
  icon: () => null,
  features: () => features,
  config: () => null,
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
});
/** The page of `manifest` on a machine, after `before` or as the first version. */
function page(manifest: Manifest, before: Manifest | null = null, machine: string | null = "box") {
  const was = before && servesAfter(before, machine === null ? null : SERVES_NOTHING);
  const view: ReleaseView = {
    cardId: "report",
    machine,
    moves: false,
    before: before && { files: before.files, serves: was! },
    hostnamesBefore: before?.hostnames ?? [],
    hostnames: manifest.hostnames ?? before?.hostnames ?? [],
    serves: servesAfter(manifest, machine === null ? null : (was ?? SERVES_NOTHING)),
    manifest,
    artifactDigest: "f00d",
  };
  const stored = before?.active && JSON.parse(JSON.stringify(before.active));
  for (const kind of ["hooks", "inbound", "ops"])
    for (const each of Object.values((stored?.[kind] ?? {}) as Record<string, { grantedBy?: string }>))
      each.grantedBy = "alice";
  return releaseLines(view, names(stored));
}
const texts = (...args: Parameters<typeof page>) => page(...args).map(({ text }) => text);
const first = (...args: Parameters<typeof page>) =>
  page(...args)
    .filter(({ kind }) => kind !== "detail")
    .map(({ text }) => text);

/** A number that differs by place and by turn, and is the same each time. */
const pick = (path: string, turn: number) => {
  let hash = 2166136261;
  for (const char of `${path} ${turn}`) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0;
  return hash >>> 8;
};
/** A manifest of every form. The value at `other` is a different one, and `paths` collects each place that has one. */
function sample(ast: SchemaAST.AST, path: string, turn: number, other: string, paths: Set<string>): unknown {
  const next = path === other ? 1 : 0;
  const deep = (each: SchemaAST.AST, at: string) => sample(each, at, turn, other, paths);
  if (SchemaAST.isSuspend(ast)) return deep(ast.thunk(), path);
  if (SchemaAST.isUnion(ast)) {
    const types = ast.types.filter((each) => !SchemaAST.isUndefined(each));
    if (types.length > 1) paths.add(path);
    return deep(types[(pick(path, turn) + next) % types.length]!, types.length > 1 ? `${path}|` : path);
  }
  if (SchemaAST.isLiteral(ast)) return ast.literal;
  if (SchemaAST.isNull(ast)) return null;
  if (SchemaAST.isArrays(ast)) return [...ast.elements, ...ast.rest].map((each) => deep(each, `${path}[]`));
  if (SchemaAST.isObjects(ast) && ast.propertySignatures.length + ast.indexSignatures.length > 0)
    return Object.fromEntries([
      ...ast.propertySignatures.flatMap(({ name, type }) => {
        const at = `${path}.${String(name)}`;
        if (!SchemaAST.isOptional(type)) return [[name, deep(type, at)]];
        paths.add(`${at}?`);
        const there = pick(`${at}?`, turn) % 3 > 0 !== (other === `${at}?`);
        return there ? [[name, deep(type, at)]] : [];
      }),
      ...ast.indexSignatures.map(({ type }) => [`${path}{}`, deep(type, `${path}{}`)]),
    ]);
  paths.add(path);
  if (SchemaAST.isBoolean(ast)) return (pick(path, turn) + next) % 2 === 0;
  if (SchemaAST.isNumber(ast)) return 7 + next;
  return path.endsWith(".path") ? `/${path}/${next}` : `${path} ${next}`;
}

/** What the page never says, and why. */
const NEVER: Readonly<Record<string, readonly string[]>> = {
  "kitshn writes who sends the release and who approved it here, whatever the manifest says.": [
    ".active.hooks{}.approval",
    ".active.hooks{}.approval?",
    ".active.hooks{}.grantedBy",
    ".active.hooks{}.grantedBy?",
    ".active.hooks{}.since",
    ".active.hooks{}.since?",
    ".active.inbound{}.approval",
    ".active.inbound{}.approval?",
    ".active.inbound{}.grantedBy",
    ".active.inbound{}.grantedBy?",
    ".active.ops{}.approval",
    ".active.ops{}.approval?",
    ".active.ops{}.grantedBy",
    ".active.ops{}.grantedBy?",
  ],
  "Only the page of a move is about it, and that one says from where to where the app goes.": [
    ".move",
    ".runsOn",
    ".runsOn?",
    ".runsOn|",
    ".runsOn|.allOf[]",
    ".runsOn|[]",
  ],
};
/** Hidden values. The page says that there is one, and that a later one is another. */
const HIDDEN = [".active.crons{}.payload", ".files[].contentType", ".files[].sha256"];
/** Which fields say nothing in any turn. `after`: against the same release without that one difference. */
function silent(after: boolean) {
  const spoken = new Set<string>();
  const all = new Set<string>();
  for (let turn = 0; turn < 60; turn++) {
    const paths = new Set<string>();
    const base = sample(manifestAst, "", turn, "none", paths) as Manifest;
    const same = JSON.stringify(after ? page(base, base) : page(base));
    for (const path of paths) {
      all.add(path);
      if (spoken.has(path)) continue;
      const changed = sample(manifestAst, "", turn, path, new Set()) as Manifest;
      if (JSON.stringify(after ? page(changed, base) : page(changed)) !== same) spoken.add(path);
    }
  }
  return [...all].filter((path) => !spoken.has(path)).sort();
}

describe("the page of a release", () => {
  it("has words for each field of the manifest, in a first version and in a change of it", () => {
    const never = Object.values(NEVER).flat();
    expect(silent(true)).toEqual(never.toSorted());
    expect(silent(false)).toEqual([...never, ...HIDDEN].sort());
  });

  const file = (path: string, sha256 = path, contentType = "text/html") => ({ path, sha256, contentType });
  const plain: Manifest = { key: "site", hostnames: ["report.example.com"], files: [file("index.html")] };

  it("has at most three lines on the first screen when only files change", () => {
    const old = { ...plain, files: ["a", "b", "c", "d"].map((path) => file(path)) };
    const now = { ...plain, files: [file("a", "2"), file("b", "b", "text/plain"), file("d"), file("e")] };
    expect(page(now, old).map(({ kind, text }) => ({ kind, text }))).toEqual([
      {
        kind: "decides",
        text: "Only files change: 1 new, 2 changed, 1 gone. What the app does and who can open it stay the same.",
      },
      ...[
        "New files: e",
        "Changed files: a, b",
        "Files that go: c",
        "Stays as it is: the address report.example.com; 1 other file; where it runs, on the machine box",
        "Name in its recipe: site",
        "Checksum of the files: f00d",
      ].map((text) => ({ kind: "detail", text })),
    ]);
  });

  it("says that nothing changes, also when the manifest only spells out a default", () => {
    const spelled: Manifest = {
      ...plain,
      autoindex: false,
      headers: {},
      active: {
        state: false,
        uploads: { enabled: false },
        collections: { notes: { createRateLimit: false, rules: DEFAULT_ROW_RULES } },
      },
    };
    const old = { ...plain, active: { collections: { notes: {} } } };
    expect(first(spelled, old)).toEqual([
      "Changes nothing: the app has the same files and settings already.",
    ]);
  });

  it("says that it cannot compare when kitshn does not know the files from before", () => {
    const view: ReleaseView = {
      cardId: "report",
      machine: null,
      moves: false,
      before: { files: null, serves: SERVES_NOTHING },
      hostnamesBefore: [],
      hostnames: [],
      serves: SERVES_NOTHING,
      manifest: { ...plain, files: [file("_redirects"), file("index.html")] },
      artifactDigest: "f00d",
    };
    expect(
      releaseLines(view, names()).flatMap(({ kind, text }) => (kind === "detail" ? [] : [text])),
    ).toEqual([
      "Replaces all files with 2 files. kitshn does not know the files from before, so it cannot say which ones change.",
      "The file _redirects comes with this release. It decides where a visitor lands. kitshn does not show its content.",
    ]);
  });

  it("says how the answers change, with the values from before", () => {
    const old = { ...plain, spa: true, headers: { "X-Frame-Options": "DENY", "X-Old": "1" } };
    const now = {
      ...plain,
      autoindex: true,
      spa: { fallback: "app.html" },
      headers: { "X-Frame-Options": "SAMEORIGIN", "X-New": "a b" },
    };
    expect(first(now as Manifest, old as Manifest)).toEqual([
      "The answers no longer have the header X-Old (before: 1).",
      "An address without a file now shows the page app.html (before: the page index.html).",
      "Visitors can now see the list of files of a folder without a page.",
      "Each answer now has the header X-Frame-Options: SAMEORIGIN (before: DENY)",
      'Each answer now has the header X-New: "a b"',
    ]);
    // A machine keeps what a release leaves out.
    expect(first(plain, old as Manifest)).toEqual([
      "Changes nothing: the app has the same files and settings already.",
    ]);
    // kitshn itself uses neither, and shows "Not found" again once a release names no page.
    expect(texts(now as Manifest, old as Manifest, null)).toContain(
      "Has no effect, because the app runs on no machine: the list of files of a folder, the header X-Frame-Options (value hidden), the header X-New (value hidden)",
    );
    expect(texts(now as Manifest, old as Manifest, null).join()).not.toMatch(/SAMEORIGIN|a b/);
    expect(first(plain, old as Manifest, null)).toEqual([
      'An address without a file now shows "Not found" (before: the page index.html).',
    ]);
  });

  it("names the files that decide where a visitor lands", () => {
    const old = { ...plain, files: [file("_headers"), file("_redirects")] };
    const now = { ...plain, files: [file("_redirects", "2")] };
    expect(first(now, old, null)).toEqual([
      "Files: 1 changed, 1 gone",
      "The file _headers goes. It decided which headers the answers have.",
      "The file _redirects changes. It decides where a visitor lands. kitshn does not show its content.",
    ]);
    // A machine does not read them.
    expect(first(now, old)).toHaveLength(1);
  });

  it("names the addresses that come and go", () => {
    expect(first({ ...plain, hostnames: ["new.example.com"] }, plain)).toEqual([
      "Address: new.example.com",
      "The app no longer opens at: report.example.com",
    ]);
  });

  const configure = (active: ActiveConfig, before: ActiveConfig = {}, open = false) =>
    inputLines(
      { shows: all["site.configure"]!.shows! },
      { cardId: "report", active },
      names(before, open),
      true,
    );
  const deciding = (lines: readonly AskLine[]) =>
    lines.flatMap(({ kind, text }) => (kind === "detail" ? [] : [text]));

  it("says that everybody can open the app, once and only when a feature or an address changes", () => {
    const warning = "Anyone on the internet can open this app. Everyone may view it.";
    const notes = { collections: { notes: {} } };
    const times = (lines: readonly AskLine[]) => lines.filter(({ text }) => text === warning).length;
    expect(times(configure(notes, {}, true))).toBe(1);
    expect(times(configure(notes, notes, true))).toBe(0);
    expect(times(configure(notes))).toBe(0);
    const release = (hostnames: readonly string[], active?: ActiveConfig) => {
      const known = { files: plain.files, serves: SERVES_NOTHING };
      const manifest = { ...plain, ...(active && { active }) };
      const view = { cardId: "report", machine: null, moves: false, before: known, serves: SERVES_NOTHING };
      return releaseLines(
        { ...view, hostnamesBefore: [], hostnames, manifest, artifactDigest: "f00d" },
        names({}, true),
      );
    };
    expect(times(release(["new.example.com"], notes))).toBe(1);
    expect(times(release([], notes))).toBe(1);
    expect(times(release([]))).toBe(0);
  });

  it("shows which key a hook uses for Turnstile, on the first screen", () => {
    const hook = (key?: string) =>
      ({
        hooks: {
          pay: {
            target: { kind: "card", cardId: "bank", path: "/in" },
            ...(key && { turnstile: { secretStore: { storeId: "vault", key } } }),
            grantedBy: "alice",
          },
        },
      }) as unknown as ActiveConfig;
    expect(deciding(configure(hook("NEW")))).toEqual([
      "Hook pay: Whoever may use the app can make it send a POST to bank at the path /in. It checks visitors with Turnstile, with the key NEW of vault",
    ]);
    expect(deciding(configure(hook("NEW"), hook("OLD")))).toEqual([
      "Hook pay: it checks visitors with Turnstile: yes, with the key NEW of vault (before: yes, with the key OLD of vault)",
    ]);
  });

  it("shows the largest entry that the app takes without a limit of its own", () => {
    const limit = (maxCreateBodyBytes: number) => ({ collections: { notes: { maxCreateBodyBytes } } });
    expect(deciding(configure(limit(1000), { collections: { notes: {} } }))).toEqual([
      `Collection notes: entry at most: ${sizeText(1000).text} (before: ${sizeText(MAX_BODY_BYTES).text})`,
    ]);
  });

  it("gives one line to one changed collection among thirty, also in site.configure", () => {
    const lists = Object.fromEntries(
      Array.from({ length: 30 }, (_, at) => [`list_${at}`, { rules: { read: "control" as const } }]),
    );
    const now = { collections: { ...lists, list_7: { rules: { read: "view" as const } } } };
    const line =
      "Collection list_7: whoever may open the app can now read an entry (before: whoever controls the app)";
    expect(first({ ...plain, active: now }, { ...plain, active: { collections: lists } })).toEqual([line]);
    const page = configure(now, { collections: lists });
    expect(deciding(page)).toEqual([line]);
    // The rest is one line in Details, next to the whole of the collection that changes.
    expect(page.filter(({ kind }) => kind === "detail").map(({ text }) => text.slice(0, 40))).toEqual([
      "After this: Collection list_7: Whoever m",
      "Stays as it is: the collections list_0, ",
    ]);
  });

  it("says the same about the features of an app that moves to a Site as site.configure does", () => {
    const active = {
      collections: { notes: {} },
      uploads: { enabled: true },
      hooks: { pay: { target: { kind: "card", cardId: "bank", path: "/in" } } },
      kv: true,
    } as unknown as ActiveConfig;
    const moved = releaseLines(
      {
        cardId: "report",
        machine: null,
        moves: true,
        before: null,
        hostnamesBefore: plain.hostnames!,
        hostnames: plain.hostnames!,
        serves: SERVES_NOTHING,
        manifest: { ...plain, active },
        artifactDigest: "f00d",
      },
      names(),
    );
    expect(configure(active)).toHaveLength(5);
    const plainly = (lines: readonly AskLine[]) => lines.map(({ kind, text }) => ({ kind, text }));
    expect(plainly(moved)).toEqual(expect.arrayContaining(plainly(configure(active))));
    expect(deciding(moved)).toEqual(["Publishes 1 file.", ...deciding(configure(active))]);
  });

  it("puts files and settings into rows, and never who can do something or where the app answers", () => {
    const rules = (read: "view" | "control") => ({ rules: { read } });
    const old = { ...plain, active: { collections: { notes: rules("control") } } };
    const active = {
      collections: { notes: rules("view"), more: {} },
      hooks: { pay: { target: { kind: "card", cardId: "bank", path: "/in" } } },
      crons: { daily: { hook: "pay", schedule: "0 6 * * *" } },
    } as unknown as ActiveConfig;
    const lines = page({ ...plain, hostnames: ["new.example.com"], files: [file("a")], active }, old);
    const row = (text: string) => lines.find((each) => each.text.startsWith(text))!.thing;
    expect(row("Files: ")).toMatchObject({ kind: "files", name: "1 file", short: "1 new, 1 gone" });
    expect(row("Schedule daily: ")).toMatchObject({ kind: "settings", short: "Schedule daily" });
    for (const text of [
      "Collection notes: whoever may open the app can now read an entry",
      "Collection more: Whoever may open the app can read an entry",
      "Hook pay: Whoever may use the app can make it send",
      "Address: new.example.com",
      "The app no longer opens at: report.example.com",
    ])
      expect(row(text), text).toBeUndefined();
  });
});
