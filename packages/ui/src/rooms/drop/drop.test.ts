// @vitest-environment node
import { dotenvFile, dotenvValues, invalidAssignments } from "../../../../core/test/dotenv-fixtures.ts";
import type { AskId, CardId, RoomId } from "@kitshn/core/client";
import { describe, expect, it } from "vitest";
import {
  canRunImmediately,
  defaultInput,
  dropMachinesOf,
  matchDropPayload,
  registerDropHandler,
} from "./matchers.ts";

import { takeDataTransfer } from "./take.ts";
import { demoDropOps, DEMO_DROP, planDrop } from "./pipeline.ts";
import {
  MAX_DROP_FILES,
  normalizeDataTransfer,
  normalizeTaken,
  payloadOf,
  splitText,
  uriList,
} from "./normalize.ts";
import { BundleTooLarge, extractExposePort, synthesizeComposeYml, tarBlob, tarGzip } from "./tar.ts";
import { composePorts, parseEnv } from "./text.ts";
import type {
  DropCandidate,
  DropInput,
  DropMachine,
  DropOps,
  DroppedPayload,
  MatchContext,
} from "./types.ts";

const ROOM = "team" as RoomId;
const machine = (
  id: string,
  plugins: readonly string[] | null = ["compose", "localhost", "ports"],
): DropMachine => ({
  id: id as CardId,
  name: id,
  online: true,
  plugins,
  accepts: [],
});
const ctx = (extra: Partial<MatchContext> = {}): MatchContext => ({
  roomId: ROOM,
  machines: [machine("m1")],
  zones: ["example.com"],
  edgePlugins: null,
  ...extra,
});
const file = (path: string, content: string | Uint8Array<ArrayBuffer> = "", type = "") => ({
  path,
  file: new File([content], path.slice(path.lastIndexOf("/") + 1), { type }),
});
const loose = (...files: ReturnType<typeof file>[]) => payloadOf({ files });
const folder = (name: string, ...files: ReturnType<typeof file>[]) => payloadOf({ files, folderName: name });
const ids = async (payload: DroppedPayload, context = ctx()) =>
  (await matchDropPayload(payload, context)).map((choice) => choice.id);
const pick = async (payload: DroppedPayload, id: string, context = ctx()) => {
  const choice = (await matchDropPayload(payload, context)).find((each) => each.id === id);
  if (choice === undefined) throw new Error(`no choice ${id}`);
  return choice;
};

interface Call {
  readonly name: string;
  readonly input: unknown;
  readonly bytes?: Blob | null;
}

/** Fake ops: each card gets the next id, every call lands in `calls`. An `Error` answer refuses that op. */
function fakeOps(answers: Record<string, unknown> = {}) {
  const calls: Call[] = [];
  const bundles: Blob[] = [];
  let next = 0;
  let missing: unknown[] = [];
  const ops: DropOps = {
    kernel: (async (name: string, input: unknown) => {
      calls.push({ name, input });
      next += 1;
      const answer = answers[name];
      if (answer instanceof Error) return { ok: false, error: { code: "refused", message: answer.message } };
      if (name === "card.delete" || name === "room.delete") return { ok: true, data: { changeId: "x" } };
      return name === "room.create"
        ? { ok: true, data: { roomId: `folder${next}`, changeId: "x" } }
        : { ok: true, data: { cardId: `card${next}`, changeId: "x" } };
    }) as DropOps["kernel"],
    plugin: async (name, input, bytes) => {
      calls.push({ name, input, bytes: bytes ?? null });
      if (name === "release.deploy") missing = (input as { manifest: { files: unknown[] } }).manifest.files;
      const release =
        name === "release.missing"
          ? { count: missing.length, files: missing }
          : name === "release.deploy"
            ? { state: "staging", revision: "v1" }
            : { state: "routing" };
      if (name === "release.upload") missing = [];
      const answer = answers[name] ?? release;
      if (answer instanceof Error) return { ok: false, error: { code: "internal", message: answer.message } };
      return {
        ok: true,
        data: typeof answer === "function" ? (answer as (input: unknown) => unknown)(input) : answer,
      };
    },
    sleep: async () => {},
    deployBundle: async (cardId, start, bundle) => {
      calls.push({ name: "deploy.start", input: { cardId, ...start } });
      bundles.push(bundle);
    },
  };
  return { ops, calls, bundles };
}

const input = (choice: DropCandidate, extra: Partial<DropInput> = {}): DropInput => ({
  ...defaultInput(choice, ROOM),
  ...extra,
});

/** The files of a tar: each header's name (or PAX path) and its text. */
async function untar(blob: Blob): Promise<Map<string, string>> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const text = (from: number, length: number) =>
    new TextDecoder().decode(bytes.subarray(from, from + length)).replace(/\0.*$/s, "");
  const out = new Map<string, string>();
  let offset = 0;
  let paxPath: string | null = null;
  while (offset + 512 <= bytes.length && bytes[offset] !== 0) {
    const name = text(offset, 100);
    const size = Number.parseInt(text(offset + 124, 12), 8);
    const type = text(offset + 156, 1);
    const body = new TextDecoder().decode(bytes.subarray(offset + 512, offset + 512 + size));
    if (type === "x") paxPath = body.slice(body.indexOf("path=") + 5, -1);
    else {
      out.set(paxPath ?? name, body);
      paxPath = null;
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}
const gunzip = async (blob: Blob) =>
  new Response(blob.stream().pipeThrough(new DecompressionStream("gzip"))).blob();

describe("files", () => {
  it("a lone PDF or PNG is a file card that runs at once and uploads its bytes", async () => {
    for (const [name, type] of [
      ["report.pdf", "application/pdf"],
      ["photo.png", "image/png"],
    ] as const) {
      const payload = loose(file(name, new Uint8Array([1, 2, 3]), type));
      const choices = await matchDropPayload(payload, ctx());
      expect(choices.map((each) => each.id)).toEqual(["files:file"]);
      const now = canRunImmediately(choices);
      expect(now?.id).toBe("files:file");
      const { ops, calls } = fakeOps();
      await now!.run(input(now!), ops);
      expect(calls[0]).toMatchObject({
        name: "card.create",
        input: {
          name,
          roomId: ROOM,
          placeId: null,
          capabilities: { workload: { driver: "site", hostname: null, name } },
          siteDrop: { hostname: null, source: "folder", files: [{ path: name, contentType: type }] },
        },
      });
      const upload = calls.find((each) => each.name === "release.upload");
      expect(upload).toMatchObject({ input: { cardId: "card1", path: name } });
      expect(upload?.bytes?.size).toBe(3);
    }
  });

  it("explains the missing storage before creating an HTML card", async () => {
    const choices = await matchDropPayload(loose(file("lunch.html")), ctx({ edgePlugins: new Set() }));
    expect(choices[0]?.unavailable).toContain("enable R2");
    expect(canRunImmediately(choices)).toBeNull();
  });

  it("takes a cross-window page through Site review without fetching or running it", async () => {
    const html = "<!doctype html>\n<title>Lunch & café</title>";
    const drag = (data: string) =>
      takeDataTransfer({
        items: [],
        files: [],
        getData: (type: string) => (type === "text/plain" ? data : ""),
      } as unknown as DataTransfer);
    const header = "data:text/html;name=lunch.html;charset=utf-8,";
    const taken = drag(header + encodeURIComponent(html));
    expect(taken.looseFiles[0]?.name).toBe("lunch.html");
    const plan = await planDrop(
      taken,
      ctx({ edgePlugins: new Set(["files", "github"]), machines: [] }),
      true,
    );
    expect(plan.kind).toBe("choose");
    if (plan.kind !== "choose") throw Error();
    expect(plan.formats).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: "GitHub repo", status: "Plugin on" }),
        expect.objectContaining({ label: "Cloudflare Worker", status: "Plugin off" }),
        expect.objectContaining({ label: "Compose or Docker app", status: "No online machine runs it" }),
      ]),
    );
    expect(plan.formats.some((f) => f.label === "File or Site")).toBe(false);
    const site = plan.candidates[0]!;
    expect(site.id).toBe("files:site");
    const { ops, calls } = fakeOps();
    await site.run(input(site), ops);
    expect(await calls.find((c) => c.name === "release.upload")?.bytes?.text()).toBe(html);
    for (const bad of [
      header + "%zz",
      header + "a".repeat(1_048_576),
      header.replace("lunch", "../private"),
      "https://example.com/lunch.html",
    ])
      expect(drag(bad).looseFiles).toHaveLength(0);
  });

  it("offers the installer picker for review and enables only temporary picks before uploading", async () => {
    const html =
      '<!doctype html><html lang="en"><head><meta charset="utf-8" /><meta name="kitshn" content="visitor-choices" /></head><body>Pick</body></html>';
    const payload = loose(file("lunch.html", html));
    const choices = await matchDropPayload(payload, ctx());
    expect(canRunImmediately(choices)).toBeNull();
    const site = choices[0]!;
    expect(site.label).toBe("Active Site");
    const { ops, calls } = fakeOps();
    await site.run(input(site), ops);
    expect(calls.map((c) => c.name)).toEqual([
      "card.create",
      "site.configure",
      "release.deploy",
      "release.missing",
      "release.upload",
      "release.activate",
    ]);
    expect(calls[1]?.input).toEqual({ cardId: "card1", active: { visitorChoices: true } });
    expect(await calls[4]?.bytes?.text()).toBe(html);
    const staticPage = await pick(loose(file("copy.html", "<!--" + html + "-->")), "files:site");
    expect(staticPage.label).toBe("Site");
    const failed = fakeOps({ "site.configure": new Error("Lost reply") });
    await expect(site.run(input(site), failed.ops)).rejects.toThrow(/unconfirmed/);
    expect(failed.calls.map((c) => c.name)).toEqual(["card.create", "site.configure"]);
  });

  it("an .html file is a site first, published as index.html", async () => {
    const payload = loose(file("landing.html", "<h1>Hi</h1>", "text/html"));
    expect(await ids(payload)).toEqual(["files:site", "files:file"]);
    const site = await pick(payload, "files:site");
    expect(site.defaultTitle).toBe("landing");
    const { ops, calls } = fakeOps();
    await site.run(input(site), ops);
    expect(calls.map((each) => each.name)).toEqual([
      "card.create",
      "release.deploy",
      "release.missing",
      "release.upload",
      "release.activate",
    ]);
    expect(calls[0]?.input).toMatchObject({ capabilities: { workload: { driver: "site" } } });
    expect(calls[1]?.input).toMatchObject({
      manifest: { files: [{ path: "index.html", contentType: "text/html; charset=utf-8" }] },
    });
  });

  it("suggests an address from the current Site name and a visible zone, never as a default", async () => {
    for (const payload of [
      loose(file("index.htm")),
      loose(file("notes.md")),
      folder("blog", file("index.html")),
    ]) {
      const site = await pick(payload, "files:site");
      expect(site.suggestHostnames?.("New Name")).toEqual(["new-name.example.com"]);
      const multi = await pick(
        payload,
        "files:site",
        ctx({ zones: ["example.com", "other.org"], occupiedHosts: new Set(["taken.example.com"]) }),
      );
      expect(multi.suggestHostnames?.("New Name")).toEqual(["new-name.example.com", "new-name.other.org"]);
      expect(multi.suggestHostnames?.("Taken")).toEqual(["taken.other.org"]);
      for (const name of ["Kitshn", "pages", "files", "kitshn-s-laptop"])
        expect(site.suggestHostnames?.(name)).toEqual([]);
      const taken = await pick(payload, "files:site", ctx({ occupiedHosts: new Set(["taken.example.com"]) }));
      expect(taken.suggestHostnames?.("Taken")).toEqual([]);
      expect(input(site).hostname).toBeNull();
      const included = await pick(payload, "files:site", ctx({ zones: ["studio.workers.dev"] }));
      expect(included.suggestHostnames?.("New Name")).toEqual(["new-name.studio.workers.dev"]);
      // Names that start with `kitshn-` are for kitshn's own Workers.
      expect(included.suggestHostnames?.("kitshn notes")).toEqual(["page-kitshn-notes.studio.workers.dev"]);
      const noZone = await pick(payload, "files:site", ctx({ zones: [] }));
      expect(noZone.suggestHostnames?.("New Name")).toEqual([]);
    }
  });

  it("a .md file is a styled site from markdown first, and a file second", async () => {
    const payload = loose(file("notes.md", "# Title\n\n- one\n- **two**\n"));
    expect(await ids(payload)).toEqual(["files:site", "files:file"]);
    const site = await pick(payload, "files:site");
    const { ops, calls } = fakeOps();
    await site.run(input(site), ops);
    const html = await calls.find((c) => c.name === "release.upload")!.bytes!.text();
    expect(html).toContain("<h1>Title</h1>");
    expect(html).toContain("<li><strong>two</strong></li>");
  });

  it("several loose files are one file card each; more than the cap cannot run", async () => {
    const payload = loose(file("a.txt", "a"), file("b.txt", "b"));
    expect(await ids(payload)).toEqual(["files:files"]);
    const choice = await pick(payload, "files:files");
    expect(canRunImmediately([choice])?.id).toBe("files:files");
    const { ops, calls } = fakeOps();
    expect(await choice.run(input(choice), ops)).toEqual({ cardIds: ["card1", "card2"] });
    expect(calls.filter((each) => each.name === "release.activate")).toHaveLength(2);
    const many = loose(...Array.from({ length: 51 }, (_, index) => file(`f${index}.txt`)));
    const capped = await pick(many, "files:files");
    expect(capped.unavailable).toContain("at most 50");
    expect(canRunImmediately([capped])).toBeNull();
  });

  it("a plain folder is a shared site and a Folder of file cards", async () => {
    const payload = folder("photos", file("a.jpg"), file("trip/b.jpg"));
    expect(await ids(payload)).toEqual(["files:site", "files:folder"]);
    const site = await pick(payload, "files:site");
    expect(site.label).toBe("Shared folder site");
    const cards = await pick(payload, "files:folder");
    const { ops, calls } = fakeOps();
    expect(await cards.run(input(cards), ops)).toEqual({ cardIds: ["card2", "card3"], folderId: "folder1" });
    expect(calls[0]).toEqual({ name: "room.create", input: { name: "photos", parentRoomId: ROOM } });
    expect(calls[1]?.input).toMatchObject({
      roomId: "folder1",
      name: "a.jpg",
      siteDrop: { source: "folder", files: [{ path: "a.jpg" }] },
    });
    expect(calls.filter((each) => each.name === "card.create")[1]?.input).toMatchObject({
      roomId: "folder1",
      name: "trip/b.jpg",
      siteDrop: { source: "folder", files: [{ path: "b.jpg" }] },
    });
  });

  it("skips VCS data, dependencies and OS litter of a folder", () => {
    const payload = folder(
      "app",
      file("index.html"),
      file(".git/HEAD"),
      file("node_modules/x/i.js"),
      file(".DS_Store"),
    );
    expect(payload.files.map((each) => each.path)).toEqual(["index.html"]);
  });

  it("K-805: a site drop never publishes a dot file such as .env or .npmrc", async () => {
    const payload = folder(
      "blog",
      file("index.html"),
      file(".env", "SECRET=1"),
      file(".npmrc", "//registry/:_authToken=x"),
      file("conf/.secret/key.txt"),
      file("about.html"),
    );
    const site = await pick(payload, "files:site");
    const { ops, calls } = fakeOps();
    await site.run(input(site), ops);
    expect(
      calls
        .filter((each) => each.name === "release.upload")
        .map((each) => (each.input as { path: string }).path),
    ).toEqual(["about.html", "index.html"]);
  });

  it("keeps the Card after an interrupted release and offers Activity recovery", async () => {
    const site = await pick(folder("blog", file("index.html")), "files:site");
    const { calls, ops } = fakeOps({ "release.upload": new Error("R2 is down.") });
    await expect(site.run(input(site), ops)).rejects.toMatchObject({
      leftCardIds: ["card1"],
      message: expect.stringContaining("Activity"),
    });
    // Four attempts, then the Card stays for Activity.
    expect(calls.map((c) => c.name)).toEqual([
      "card.create",
      "release.deploy",
      "release.missing",
      ...Array.from({ length: 4 }, () => "release.upload"),
    ]);
  });
  it("leaves a demo drop editable without sending it to Activity", async () => {
    const site = await pick(folder("blog", file("index.html")), "files:site");
    await expect(site.run(input(site), demoDropOps)).rejects.toMatchObject({ message: DEMO_DROP });
  });
  it("keeps the release Ask and Card together", async () => {
    const site = await pick(folder("blog", file("index.html")), "files:site");
    const { ops } = fakeOps();
    await expect(
      site.run(input(site), { ...ops, plugin: async () => ({ ok: false, askId: "a" as AskId }) }),
    ).rejects.toMatchObject({ askId: "a", leftCardIds: ["card1"] });
  });

  it("checks every site path before it makes the card", async () => {
    const payload = payloadOf({ files: [file("a\\b.html")], folderName: "x" });
    const site = await pick(payload, "files:site");
    const { ops, calls } = fakeOps();
    await expect(site.run(input(site), ops)).rejects.toThrow("cannot be a path of a site");
    expect(calls).toEqual([]);
  });

  it("caps a folder: over the drop cap every choice says so, over the site cap the site cannot run", async () => {
    const huge = payloadOf({
      files: Array.from({ length: MAX_DROP_FILES + 1 }, (_, index) => file(`f${index}.txt`)),
      folderName: "home",
    });
    expect([huge.truncated, huge.files.length]).toEqual([true, MAX_DROP_FILES]);
    const choices = await matchDropPayload(huge, ctx());
    expect(choices.length).toBeGreaterThan(0);
    expect(choices.every((each) => each.unavailable?.includes("more than"))).toBe(true);
    const big = folder("pics", ...Array.from({ length: 501 }, (_, index) => file(`p${index}.jpg`)));
    expect((await pick(big, "files:site")).unavailable).toContain("at most 500");
  });
});

describe("stores", () => {
  const env = "# comment\nexport API_KEY=\"a b\"\nTOKEN=xyz # trailing\n\nEMPTY=\nQUOTED='x#y'\n";

  it("parses KEY=VALUE lines with comments, export and quotes", () => {
    expect(parseEnv(env)).toEqual({
      entries: [
        ["API_KEY", "a b"],
        ["TOKEN", "xyz"],
        ["EMPTY", ""],
        ["QUOTED", "x#y"],
      ],
      invalid: 0,
    });
    expect(parseEnv("not env\nA=1").invalid).toBe(1);
  });

  it("imports .env.local with the same values as kitshn try", async () => {
    const secret = await pick(loose(file(".env.local", dotenvFile)), "stores:secrets");
    expect(secret.note).toBeUndefined();
    const { ops, calls } = fakeOps();
    await secret.run(input(secret), ops);
    expect(calls.slice(1).map((each) => each.input)).toEqual(
      Object.entries(dotenvValues).map(([key, value]) => ({ cardId: "card1", key, value, preview: false })),
    );
  });

  it("warns before import and keeps unsupported values out of the note and entries", async () => {
    for (const invalid of invalidAssignments) {
      const text = "OK=yes\n" + invalid;
      expect(parseEnv(text)).toEqual({ entries: [["OK", "yes"]], invalid: 1 });
      const secret = await pick(loose(file(".env", text)), "stores:secrets");
      expect(secret.note).toContain("Skipping 1 invalid assignment");
      expect(secret.note).not.toContain("private-text");
    }
  });

  it("an .env file is secrets, values or a file", async () => {
    const payload = loose(file(".env.production", env));
    expect(await ids(payload)).toEqual(["stores:secrets", "stores:values", "files:file"]);
    expect((await pick(payload, "files:file")).unavailable).toContain("never takes a hidden file");
    const secret = await pick(payload, "stores:secrets");
    const { ops, calls } = fakeOps();
    await secret.run(input(secret), ops);
    expect(calls[0]?.input).toMatchObject({ name: ".env.production", capabilities: { values_meta: {} } });
    expect(calls.slice(1).map((each) => each.input)).toEqual([
      { cardId: "card1", key: "API_KEY", value: "a b", preview: false },
      { cardId: "card1", key: "TOKEN", value: "xyz", preview: false },
      { cardId: "card1", key: "EMPTY", value: "", preview: false },
      { cardId: "card1", key: "QUOTED", value: "x#y", preview: false },
    ]);
  });

  it("dragged text with two or more KEY=VALUE lines is a store; other text is not", async () => {
    expect(await ids(payloadOf(splitText("A=1\nB=http://localhost:3000")))).toEqual([
      "stores:secrets",
      "stores:values",
    ]);
    expect(await ids(payloadOf(splitText("A=1")))).toEqual([]);
    expect(await ids(payloadOf(splitText("hello there\nA=1")))).toEqual([]);
  });
});

describe("compose", () => {
  const composeText = 'services:\n  web:\n    build: .\n    ports:\n      - "8080:80"\n';

  it("a folder with a compose file deploys its source bundle on the one machine", async () => {
    const payload = folder(
      "shop",
      file("compose.yml", composeText),
      file("src/app.py", "print(1)"),
      file(".env.local", "X=1"),
    );
    const choices = await matchDropPayload(payload, ctx());
    expect(choices[0]?.id).toBe("compose:folder");
    const compose = choices[0]!;
    expect(compose.needsInput).toEqual(["hostname"]);
    expect([compose.defaultHostname, compose.defaultPort]).toEqual(["shop.example.com", 8080]);
    expect(canRunImmediately(choices)).toBeNull();
    const { ops, calls, bundles } = fakeOps();
    await compose.run(input(compose), ops);
    expect(calls.map((each) => each.name)).toEqual(["card.create", "deploy.start"]);
    expect(calls[0]?.input).toEqual({
      name: "shop",
      roomId: ROOM,
      placeId: "m1",
      capabilities: { workload: { driver: "compose" } },
    });
    expect(calls[1]?.input).toEqual({
      cardId: "card1",
      hostnames: ["shop.example.com"],
      bundle: { file: "compose.yml", port: 8080, environment: "production", recipeKey: "app", dump: null },
    });
    const tar = await untar(await gunzip(bundles[0]!));
    expect([...tar.keys()]).toEqual(["compose.yml", "src/app.py"]);
  });

  it("asks for a machine when more than one runs compose, and cannot run with none", async () => {
    const payload = folder("shop", file("docker-compose.yaml", composeText));
    const two = await pick(
      payload,
      "compose:folder",
      ctx({ machines: [machine("m1"), machine("m2"), machine("m3", ["exec"])] }),
    );
    expect(two.needsInput).toEqual(["machine", "hostname"]);
    expect(two.machines?.map((each) => each.id)).toEqual(["m1", "m2"]);
    const none = await pick(payload, "compose:folder", ctx({ machines: [] }));
    expect(none.unavailable).toContain("No online machine runs compose");
  });

  it("a compose file, Dockerfile or wrangler config wins over index.html in the same folder", async () => {
    const compose = folder("app", file("index.html"), file("compose.yml", "services:\n  a:\n    image: x\n"));
    expect((await ids(compose))[0]).toBe("compose:folder");
    const docker = folder("app", file("index.html"), file("Dockerfile", "FROM nginx\n"));
    expect((await ids(docker))[0]).toBe("compose:dockerfile");
    const wrangler = folder(
      "app",
      file("index.html"),
      file("wrangler.toml", 'main = "w.js"\n'),
      file("w.js"),
    );
    expect((await ids(wrangler))[0]).toBe("cf-app:worker");
  });

  it("a lone compose file with services and no build runs first; one that builds cannot run", async () => {
    const pulls = loose(
      file(
        "compose.yml",
        'services:\n  db:\n    image: postgres\n    ports:\n      - "127.0.0.1:5432:5432"\n',
      ),
    );
    expect(await ids(pulls)).toEqual(["compose:file", "files:file"]);
    expect((await pick(pulls, "compose:file")).defaultPort).toBe(5432);
    const plan = await planDrop(
      { looseFiles: pulls.files.map((each) => each.file), entries: [], plain: "", uriList: "" },
      ctx(),
      false,
      "My Lunch",
    );
    expect(plan).toMatchObject({
      kind: "choose",
      candidates: [
        { id: "compose:file", defaultTitle: "My Lunch", defaultHostname: "my-lunch.example.com" },
        { id: "files:file", defaultTitle: "My Lunch" },
      ],
    });
    const builds = loose(file("compose.yml", composeText));
    expect(await ids(builds)).toEqual(["files:file", "compose:file"]);
    expect((await pick(builds, "compose:file")).unavailable).toContain("drop its whole folder");
  });

  it("a folder with only a Dockerfile gets a compose.yml for its EXPOSE port", async () => {
    const payload = folder(
      "api",
      file("Dockerfile", "FROM node\nCOPY . .\nEXPOSE 8080/tcp\n"),
      file("server.js"),
    );
    const choice = await pick(payload, "compose:dockerfile");
    expect(choice.priority).toBe(105);
    expect(choice.defaultPort).toBe(8080);
    const { ops, bundles, calls } = fakeOps();
    await choice.run(input(choice), ops);
    const tar = await untar(await gunzip(bundles[0]!));
    expect(tar.get("compose.yml")).toBe(synthesizeComposeYml(8080));
    expect(tar.get("compose.yml")).toContain('"127.0.0.1:8080:8080"');
    expect(calls.at(-1)?.input).toMatchObject({ bundle: { file: "compose.yml", port: 8080 } });
  });

  it("a synthesized compose.yml takes the port that the person set, or the socket with none", async () => {
    const payload = folder("api", file("Dockerfile", "FROM node\nEXPOSE 8080\n"));
    const choice = await pick(payload, "compose:dockerfile");
    for (const port of [9090, null]) {
      const { ops, bundles } = fakeOps();
      await choice.run(input(choice, { port }), ops);
      expect((await untar(await gunzip(bundles[0]!))).get("compose.yml")).toBe(synthesizeComposeYml(port));
    }
  });

  it("guesses no port when several services publish ports", async () => {
    const text =
      'services:\n  db:\n    image: postgres\n    ports:\n      - "5432:5432"\n  web:\n    image: nginx\n    ports:\n      - "8080:80"\n';
    const choice = await pick(folder("shop", file("compose.yml", text)), "compose:folder");
    expect(choice.defaultPort).toBeUndefined();
    expect(choice.note).toContain("Several services publish ports");
  });

  it("a lone Dockerfile that copies files warns to drop the folder", async () => {
    const payload = loose(file("Dockerfile", "FROM nginx\nCOPY site /usr/share/nginx/html\n"));
    expect(await ids(payload)).toEqual(["compose:dockerfile", "files:file"]);
    expect((await pick(payload, "compose:dockerfile")).note).toContain("COPY or ADD");
  });

  it("reads EXPOSE, the published port of a Compose file, and writes a socket compose.yml with no port", () => {
    expect(extractExposePort("FROM x\nexpose 3000 4000\n")).toBe(3000);
    expect(extractExposePort("FROM x\n")).toBeNull();
    expect(composePorts("services:\n  a:\n    ports:\n      - 9000:80/tcp\n      - 9001:81\n")).toEqual([
      9000,
    ]);
    expect(synthesizeComposeYml(null)).toContain("${KITSHN_SOCKET_DIR}:${KITSHN_SOCKET_DIR}");
  });
});

describe("cf-app", () => {
  it("a folder with index.html is a site on the edge, never a static-only Worker", async () => {
    const payload = folder("blog", file("index.html", "<p>hi</p>"), file("css/a.css", "a{}"));
    expect(await ids(payload)).toEqual(["files:site", "files:folder"]);
  });

  it("a site in dist/ publishes dist/ at the root", async () => {
    const payload = folder("app", file("package.json"), file("dist/index.html"), file("dist/a.js"));
    const site = await pick(payload, "files:site");
    const { ops, calls } = fakeOps();
    await site.run(input(site), ops);
    expect(
      calls
        .filter((each) => each.name === "release.upload")
        .map((each) => (each.input as { path: string }).path),
    ).toEqual(["a.js", "index.html"]);
  });

  it("a Worker script is a Cloudflare Worker first; other JavaScript is a file", async () => {
    const worker = loose(
      file("worker.mjs", "export default {\n  async fetch(request) { return new Response('hi') }\n}"),
    );
    expect(await ids(worker)).toEqual(["cf-app:worker", "files:file"]);
    const choice = await pick(worker, "cf-app:worker");
    const { ops, calls } = fakeOps();
    await choice.run(input(choice, { hostname: "w.example.com" }), ops);
    expect(calls[0]?.input).toMatchObject({
      name: "worker",
      capabilities: { workload: { driver: "cf-worker", hostnames: ["w.example.com"] } },
    });
    expect(calls[1]?.input).toMatchObject({ cardId: "card1", hostnames: ["w.example.com"] });
    expect((calls[1]!.input as { module: string }).module).toContain("async fetch");
    expect(await ids(loose(file("util.js", "export function add(a, b) { return a + b }")))).toEqual([
      "files:file",
    ]);
  });

  it("a wrangler folder with a built main is a Worker; an unbuilt one cannot run", async () => {
    const built = folder(
      "w",
      file("wrangler.toml", 'name = "w"\nmain = "./dist/worker.js"\n'),
      file("dist/worker.js", "export default { fetch() {} }"),
    );
    const choice = await pick(built, "cf-app:worker");
    expect(choice.priority).toBe(105);
    expect(choice.note).toContain("kitshn deploy");
    const unbuilt = folder(
      "w",
      file("wrangler.jsonc", '// config\n{ "main": "src/index.ts" }'),
      file("src/index.ts"),
    );
    expect((await pick(unbuilt, "cf-app:build")).unavailable).toContain("needs a build");
    // A wrangler folder of static assets alone is no Worker: the drop offers it as a site.
    const assets = folder(
      "w",
      file("wrangler.toml", '[assets]\ndirectory = "./public"\n'),
      file("public/index.html"),
    );
    expect(await ids(assets)).not.toContain("cf-app:assets");
  });

  it("a folder with kitshn.recipe.ts matches its target and says that the recipe needs kitshn deploy", async () => {
    const payload = folder(
      "app",
      file("kitshn.recipe.ts"),
      file("compose.yml", "services:\n  a:\n    image: x\n"),
    );
    const compose = await pick(payload, "compose:folder");
    expect(compose.note).toContain("kitshn.recipe.ts");
    expect((await pick(payload, "files:folder")).note).toBeUndefined();
  });
});

describe("urls", () => {
  it("http://localhost:3000 shares the local server first and opens a TCP port second", async () => {
    const payload = payloadOf(splitText("http://localhost:3000"));
    expect(await ids(payload)).toEqual(["localhost:share", "ports:set"]);
    const share = await pick(payload, "localhost:share");
    expect([share.needsInput, share.defaultPort, share.defaultHostname]).toEqual([
      ["hostname"],
      3000,
      "app-3000.example.com",
    ]);
    const { ops, calls } = fakeOps();
    await share.run(input(share), ops);
    expect(calls).toEqual([
      {
        name: "card.create",
        input: {
          name: "localhost:3000",
          roomId: ROOM,
          placeId: "m1",
          capabilities: { workload: { driver: "local-port", hostname: "app-3000.example.com" } },
        },
      },
      {
        name: "localhost.share",
        input: { cardId: "card1", hostname: "app-3000.example.com", port: 3000 },
        bytes: null,
      },
    ]);
    expect(await ids(payloadOf(splitText("127.0.0.1:8080")))).toEqual(["localhost:share", "ports:set"]);
  });

  it("tcp://localhost:25565 opens a port", async () => {
    const payload = payloadOf(splitText("tcp://localhost:25565"));
    expect(await ids(payload)).toEqual(["ports:set"]);
    const choice = await pick(payload, "ports:set");
    const { ops, calls } = fakeOps();
    await choice.run(input(choice), ops);
    // `kitshn connect` reads the port and the protocol of the workload of the card.
    expect(calls[0]?.input).toMatchObject({
      name: "tcp 25565",
      capabilities: {
        workload: { driver: "port", hostname: "port-25565.example.com", port: 25565, protocol: "tcp" },
      },
    });
    expect(calls[1]?.input).toEqual({
      cardId: "card1",
      hostname: "port-25565.example.com",
      port: 25565,
      protocol: "tcp",
      srv: null,
      backup: null,
    });
  });

  it("a GitHub repo URL resolves the repo and makes a repo card", async () => {
    for (const url of [
      "https://github.com/ann/site",
      "https://github.com/ann/site.git",
      "https://github.com/ann/site/",
    ]) {
      const payload = payloadOf({ urls: uriList(`# dragged\n${url}`) });
      expect(await ids(payload)).toEqual(["github:repo"]);
    }
    const choice = await pick(payloadOf({ urls: ["https://github.com/ann/site.git"] }), "github:repo");
    // A repo card lets workflows deploy, so the person always confirms it.
    expect(canRunImmediately([choice])).toBeNull();
    for (const page of [
      "settings/profile",
      "orgs/acme",
      "topics/rust",
      "marketplace/actions",
      "sponsors/ann",
    ])
      expect(await ids(payloadOf({ urls: [`https://github.com/${page}`] }))).toEqual([]);
    const { ops, calls } = fakeOps({
      "github.resolve_repo": { repo: "Ann/Site", repoId: "42", private: true, defaultBranch: "main" },
    });
    await choice.run(input(choice), ops);
    expect(calls).toEqual([
      { name: "github.resolve_repo", input: { repo: "ann/site" }, bytes: null },
      {
        name: "card.create",
        input: {
          name: "site",
          roomId: ROOM,
          placeId: null,
          capabilities: {},
        },
      },
      // Only github.link_repo writes the repo capability, with the id that GitHub gives it.
      {
        name: "github.link_repo",
        input: { cardId: "card1", repo: "ann/site", expectedRepoId: "42" },
        bytes: null,
      },
    ]);
    expect(
      await ids(
        payloadOf({ urls: ["https://github.com/ann/site"] }),
        ctx({ edgePlugins: new Set(["files"]) }),
      ),
    ).toEqual([]);
  });
});

describe("external plugins", () => {
  it("turns the drop accepts of online machines into choices that call the plugin op", async () => {
    const list = {
      machines: [
        {
          placeId: "m1",
          name: "m1",
          connected: true,
          protocol: "v3" as const,
          version: "3",
          os: "linux x64",
          plugins: [
            {
              name: "blender",
              version: "1",
              scope: "external" as const,
              ops: [{ name: "blender.render", level: "use" as const, mode: "call" as const }],
              accepts: [
                { label: "Render", extensions: [".blend"], op: "blender.render", cardType: "blender-render" },
                // Forged: an op of another plugin never becomes a choice.
                { label: "Down", extensions: [".blend"], op: "compose.down" },
              ],
            },
          ],
        },
      ],
    };
    const machines = dropMachinesOf(list);
    expect(machines[0]?.accepts).toEqual([
      { plugin: "blender", spec: list.machines[0]!.plugins[0]!.accepts[0] },
    ]);
    const payload = loose(file("scene.blend", "x"));
    expect(await ids(payload, ctx({ machines }))).toEqual(["blender:blender.render:Render", "files:file"]);
    const choice = await pick(payload, "blender:blender.render:Render", ctx({ machines }));
    expect(canRunImmediately([choice])).toBeNull();
    const { ops, calls } = fakeOps();
    await choice.run(input(choice), ops);
    expect(calls[0]?.input).toMatchObject({
      name: "scene",
      placeId: "m1",
      capabilities: { "external:blender": { type: "blender-render" } },
    });
    expect(calls[1]).toMatchObject({
      name: "blender.render",
      input: { cardId: "card1", urls: [], text: null, files: [{ path: "scene.blend", size: 1, text: null }] },
    });
    expect(await ids(loose(file("a.txt")), ctx({ machines }))).toEqual(["files:file"]);
  });

  it("caps total inline text across files in an external plugin drop", async () => {
    const machines = [
      {
        ...machine("m1"),
        accepts: [{ plugin: "notes", spec: { label: "Import", extensions: [".txt"], op: "notes.import" } }],
      },
    ];
    const chunk = "a".repeat(200 * 1024);
    const bigFiles = Array.from({ length: 12 }, (_, i) => file(`f${i}.txt`, chunk, "text/plain"));
    const choice = await pick(folder("notes", ...bigFiles), "notes:notes.import:Import", ctx({ machines }));
    const { ops, calls } = fakeOps();
    await choice.run(input(choice), ops);
    const sent = ((calls[1]?.input ?? { files: [] }) as { files: { text: string | null }[] }).files;
    expect(sent.filter((each) => each.text !== null)).toHaveLength(10);
    expect(sent.filter((each) => each.text === null)).toHaveLength(2);
  });

  it("throws DropFailed when rollback cannot delete the Folder it created", async () => {
    const payload = folder("pics", file("a.txt", "a"), file("b.txt", "b"));
    const choice = await pick(payload, "files:folder");
    const { ops } = fakeOps({
      "room.delete": new Error("no"),
      "card.create": new Error("boom"),
    });
    await expect(choice.run(input(choice), ops)).rejects.toMatchObject({
      leftCardIds: [],
      leftFolderId: "folder1",
    });
  });

  it("keeps two different accepts of the same plugin on two machines apart", async () => {
    const accepts = (spec: Record<string, unknown>): DropMachine["accepts"] => [
      { plugin: "blender", spec: { label: "Render", op: "blender.render", ...spec } },
    ];
    const machines = [
      { ...machine("m1"), accepts: accepts({ extensions: [".blend"] }) },
      { ...machine("m2"), accepts: accepts({ extensions: [".blend"], description: "On the GPU box." }) },
      { ...machine("m3"), accepts: accepts({ extensions: [".blend"] }) },
    ];
    const choices = (await matchDropPayload(loose(file("scene.blend")), ctx({ machines }))).filter(
      (each) => each.plugin === "blender",
    );
    expect(choices.map((each) => [each.id, each.machines?.map((one) => one.id)])).toEqual([
      ["blender:blender.render:Render", ["m1", "m3"]],
      ["blender:blender.render:Render:2", ["m2"]],
    ]);
  });

  it("registerDropHandler adds a handler and takes it away again", async () => {
    const remove = registerDropHandler({
      plugin: "demo",
      match: (payload) =>
        payload.text === null
          ? []
          : [
              {
                plugin: "demo",
                id: "demo:note",
                cardLook: "note",
                label: "Note",
                description: "A note.",
                priority: 10,
                needsInput: [],
                defaultTitle: "note",
                run: async () => ({ cardIds: [] }),
              },
            ],
    });
    expect(await ids(payloadOf({ text: "just text" }))).toEqual(["demo:note"]);
    remove();
    expect(await ids(payloadOf({ text: "just text" }))).toEqual([]);
  });
});

describe("tar", () => {
  it("round-trips through gzip, with a PAX header for a long path", async () => {
    const long = `${"deep/".repeat(30)}file.txt`;
    const gz = await tarGzip([
      { path: "a.txt", data: "hello" },
      { path: long, data: new Blob(["world"]) },
      { path: "ünï.txt", data: "x" },
    ]);
    expect(gz.type).toBe("application/gzip");
    const files = await untar(await gunzip(gz));
    expect(files).toEqual(
      new Map([
        ["a.txt", "hello"],
        [long, "world"],
        ["ünï.txt", "x"],
      ]),
    );
  });

  it("refuses a path that would leave the bundle", () => {
    for (const path of ["/etc/passwd", "../up.txt", "a/../../b", "a//b", ""])
      expect(() => tarBlob([{ path, data: "x" }])).toThrow("cannot be a path in a bundle");
  });

  it("refuses files over the cap before it builds anything", async () => {
    expect(() => tarBlob([{ path: "big", data: new Blob([new Uint8Array(11)]) }], 10)).toThrow(
      BundleTooLarge,
    );
    await expect(tarGzip([{ path: "big", data: "x".repeat(20) }], 10)).rejects.toThrow(/at most/);
  });
});

describe("canRunImmediately", () => {
  const choice = (extra: Partial<DropCandidate> = {}): DropCandidate => ({
    plugin: "files",
    id: "x",
    cardLook: "file",
    label: "File",
    description: "",
    priority: 1,
    needsInput: [],
    defaultTitle: "x",
    run: async () => ({ cardIds: [] }),
    ...extra,
  });
  it("runs only a sole available choice with nothing to settle", () => {
    expect(canRunImmediately([choice()])?.id).toBe("x");
    expect(canRunImmediately([])).toBeNull();
    expect(canRunImmediately([choice(), choice({ id: "y" })])).toBeNull();
    expect(canRunImmediately([choice({ needsInput: ["hostname"] })])).toBeNull();
    expect(canRunImmediately([choice({ unavailable: "no" })])).toBeNull();
  });
});

describe("normalize", () => {
  it("reads URL lists, bare local addresses and leaves other text as text", () => {
    expect(uriList("# comment\nhttps://a.example.com\n\nnot a url\n")).toEqual(["https://a.example.com"]);
    expect(splitText("localhost:5173\nhttps://x.io")).toEqual({
      urls: ["http://localhost:5173", "https://x.io"],
      text: null,
    });
    expect(splitText("API=http://localhost:3000\nB=1")).toEqual({
      urls: [],
      text: "API=http://localhost:3000\nB=1",
    });
    expect(splitText("  \n")).toEqual({ urls: [], text: null });
  });

  it("walks a dropped folder through its entries and reads text heads lazily", async () => {
    const entry = (name: string, children?: readonly unknown[], content = "") =>
      children === undefined
        ? {
            name,
            isFile: true,
            isDirectory: false,
            file: (done: (file: File) => void) => done(new File([content], name)),
          }
        : {
            name,
            isFile: false,
            isDirectory: true,
            createReader: () => {
              let read = false;
              return {
                readEntries: (done: (entries: readonly unknown[]) => void) => {
                  done(read ? [] : children);
                  read = true;
                },
              };
            },
          };
    const root = entry("site", [
      entry("index.html", undefined, "<p>long page</p>"),
      entry("node_modules", [entry("x.js")]),
      entry("css", [entry("a.css")]),
    ]);
    const transfer = {
      items: [{ kind: "file", webkitGetAsEntry: () => root, getAsFile: () => null }],
      files: [],
      getData: () => "",
    } as unknown as DataTransfer;
    const payload = await normalizeDataTransfer(transfer);
    expect([payload.isFolder, payload.folderName, payload.files.map((each) => each.path)]).toEqual([
      true,
      "site",
      ["index.html", "css/a.css"],
    ]);
    expect(await payload.files[0]!.readTextHead(3)).toBe("<p>");

    const text = {
      items: [],
      files: [],
      getData: (type: string) => (type === "text/plain" ? "tcp://localhost:7777" : ""),
    };
    expect((await normalizeDataTransfer(text as unknown as DataTransfer)).urls).toEqual([
      "tcp://localhost:7777",
    ]);
  });
});

describe("a folder from a picker", () => {
  const picked = (path: string) =>
    Object.defineProperty(new File(["x"], path.split("/").at(-1)!), "webkitRelativePath", { value: path });

  it("reads as the same folder that a drop gives", async () => {
    const payload = await normalizeTaken({
      looseFiles: ["site/index.html", "site/img/a.png", "site/node_modules/x/y.js"].map(picked),
      entries: [],
      plain: "",
      uriList: "",
    });
    expect(payload).toMatchObject({ isFolder: true, folderName: "site" });
    expect(payload.files.map((each) => each.path)).toEqual(["index.html", "img/a.png"]);
  });
});
