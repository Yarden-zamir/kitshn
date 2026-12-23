// @vitest-environment node
// Every way to put files online on the map is one release: what happens when a step fails or its answer is lost, and
// what somebody who must ask gets.
import type { CardId, RoomId, SiteDrop } from "@kitshn/core/client";
import { RELEASE_CHANGED, VERSION_REPLACED } from "@kitshn/core/publish";
import { describe, expect, it } from "vitest";
import {
  deployActiveSite,
  deployFiles,
  deploySite,
  deployVersion,
  DropPaused,
  filePage,
  versionPages,
} from "./deploy.ts";
import { canRunImmediately, defaultInput, matchDropPayload } from "./matchers.ts";
import { MAX_DROP_FILES, payloadOf } from "./normalize.ts";
import type { DropInput, DropOps, DropResult } from "./types.ts";

const room = "team" as RoomId;
const input: DropInput = { title: "Lunch", roomId: room, machineId: null, hostname: null, port: null };
const file = (path: string, text = path) => ({ path, file: new File([text], path) });
const payload = (files: ReturnType<typeof file>[], folderName: string | null = null) =>
  payloadOf({ files, folderName });
const page = (path: string, text: string) => ({ path, data: new Blob([text]), type: "text/html" });

interface Version {
  readonly cardId: string;
  readonly revision: string;
  readonly files: SiteDrop["files"];
  readonly stored: Map<string, string>;
  live: boolean;
}
type Loss = { readonly step: string; readonly at: "request" | "answer" };

/** kitshn as these steps see it: a repeated `requestId` finds its own page and version, and bytes stay. */
function server({ lose, asks = false }: { lose?: Loss; asks?: boolean } = {}) {
  const cards = new Map<string, { cardId: string; draft: { siteDrop?: SiteDrop } }>();
  const versions = new Map<string, Version>();
  const requests = new Map<
    string,
    { state: "pending" | "approved" | "denied"; op: string; files: string[] }
  >();
  const calls: string[] = [];
  let open = lose;
  const done = (data: unknown) => ({ ok: true, data }) as const;
  const refuse = (message: string) => ({ ok: false, error: { code: "refused", message } }) as const;
  const asked = (op: string, requestId: string, files: SiteDrop["files"]) => {
    if (!asks) return null;
    const askId = `ask-${requestId}`;
    const known = requests.get(askId);
    if (known?.state === "approved") return null;
    // As kitshn does: a declined request is over, and the same call asks once more.
    if (known?.state === "denied") requests.set(`${askId}-old`, known);
    requests.set(askId, { state: "pending", op, files: files.map(({ path }) => path) });
    return { ok: false, askId } as const;
  };
  const answer = (name: string, body: any, bytes?: Blob | null): unknown => {
    switch (name) {
      case "card.create": {
        const id = body.siteDrop?.requestId ?? `plain-${cards.size}`;
        const wait = body.siteDrop && asked(name, id, body.siteDrop.files);
        if (wait) return wait;
        if (!cards.has(id)) cards.set(id, { cardId: `card${cards.size + 1}`, draft: body });
        return done({ cardId: cards.get(id)!.cardId });
      }
      case "ask.read": {
        const { state, op } = requests.get(body.askId)!;
        const kind = { pending: "wait", approved: "retryExact", denied: "stop" }[state];
        const expiresAt = Date.now() + 60_000;
        const reply = { duration: "once" };
        return done({
          askId: body.askId,
          op,
          state,
          job: null,
          used: false,
          answer: state === "approved" ? reply : null,
          expiresAt,
          nextAction: { kind },
        });
      }
      case "release.inspect": {
        const card = cards.get(body.requestId);
        const version = versions.get(body.requestId);
        const ask = requests.has(`ask-${body.requestId}`) ? `ask-${body.requestId}` : null;
        const row = { requestId: body.requestId, cardId: body.cardId, source: "client", askId: ask };
        if (!card && version) return done([{ ...row, revision: version.revision, state: "staging" }]);
        if (!card && ask && requests.get(ask)!.op === "release.deploy")
          return done([{ ...row, revision: null, state: "deploy" }]);
        if (!card) return done([]);
        return done([
          {
            requestId: body.requestId,
            cardId: card.cardId,
            revision: version?.revision ?? null,
            state: version ? (version.live ? "confirmed" : "staging") : "deploy",
            askId: ask,
            source: "html",
            draft: card.draft,
          },
        ]);
      }
      case "release.deploy": {
        const { requestId, cardId, manifest } = body;
        const wait = cards.has(requestId) ? null : asked(name, requestId, manifest.files);
        if (wait) return wait;
        const known = versions.get(requestId);
        const revision = known?.revision ?? `v${versions.size + 1}`;
        if (!known)
          versions.set(requestId, {
            cardId,
            revision,
            files: manifest.files,
            stored: new Map(),
            live: false,
          });
        return done({ revision, state: known?.live ? "confirmed" : "staging" });
      }
    }
    const version = [...versions.values()].find((each) => each.revision === body.revision)!;
    if (name === "release.missing") {
      const files = version.files.filter(({ path }) => !version.stored.has(path));
      return done({ count: files.length, files });
    }
    if (name === "release.upload") version.stored.set(body.path, bytes!.size.toString());
    if (name === "release.activate") {
      if (version.stored.size !== version.files.length) return refuse("Files are missing.");
      version.live = true;
      return done({ revision: version.revision, state: "confirmed" });
    }
    return done({});
  };
  const line = { down: false };
  const send = async (name: string, body: unknown, bytes?: Blob | null) => {
    calls.push(name);
    // As a browser does when no answer comes.
    const offline = new TypeError("Failed to fetch");
    if (line.down) throw offline;
    const lost = open?.step === name ? open : undefined;
    if (lost) open = undefined;
    if (lost?.at === "request") throw offline;
    const result = answer(name, body, bytes);
    if (lost) throw offline;
    return result;
  };
  const ops = {
    kernel: send,
    plugin: send,
    deployBundle: async () => {},
    sleep: async () => {},
  } as unknown as DropOps;
  return {
    ops,
    line,
    cards,
    versions,
    requests,
    calls,
    lost: () => lose !== undefined && open === undefined,
  };
}

/** Runs a drop as a person does: every time it stops, they press the button of the dialog. */
async function untilDone(run: () => Promise<DropResult>, before = async (_paused: DropPaused) => {}) {
  let step = run;
  for (let tries = 0; tries < 5; tries++)
    try {
      return await step();
    } catch (error) {
      if (!(error instanceof DropPaused)) throw error;
      await before(error);
      step = error.check;
    }
  throw new Error("The drop never ended.");
}
const online = (kitshn: ReturnType<typeof server>) =>
  [...kitshn.versions.values()].map(({ cardId, live, files, stored }) => ({
    cardId,
    live,
    files: files.map(({ path }) => path),
    stored: [...stored.keys()].sort(),
  }));
const live = (cardId: string, ...files: string[]) => ({ cardId, live: true, files, stored: files });

const STEPS = ["release.deploy", "release.missing", "release.upload", "release.activate"];
const losses = (steps: string[]) =>
  steps.flatMap((step) => (["request", "answer"] as const).map((at) => ({ step, at })));

describe("a lost connection leads to one page, and the next try goes on", () => {
  it.each(losses(["card.create", ...STEPS]))("a page: the $at of $step is lost", async (lose) => {
    const kitshn = server({ lose });
    const pages = [page("index.html", "hello"), page("menu.css", "blue")];
    await untilDone(() => deploySite(pages, input, kitshn.ops));
    expect(kitshn.lost()).toBe(true);
    expect(kitshn.cards.size).toBe(1);
    expect(online(kitshn)).toEqual([live("card1", "index.html", "menu.css")]);
  });

  it.each(losses(["card.create", ...STEPS]))("several files: the $at of $step is lost", async (lose) => {
    const kitshn = server({ lose });
    const { files } = payload([file("a.txt"), file("b.txt")]);
    const result = await untilDone(() => deployFiles(files, input, kitshn.ops));
    expect(kitshn.lost()).toBe(true);
    expect(result.cardIds).toEqual(["card1", "card2"]);
    expect(kitshn.cards.size).toBe(2);
    expect(online(kitshn)).toEqual([live("card1", "a.txt"), live("card2", "b.txt")]);
  });

  it.each(losses(STEPS))("a new version: the $at of $step is lost", async (lose) => {
    const kitshn = server({ lose });
    await untilDone(() => deployVersion("lunch" as CardId, "v0", [page("index.html", "new")], kitshn.ops));
    expect(kitshn.lost()).toBe(true);
    expect(online(kitshn)).toEqual([live("lunch", "index.html")]);
  });

  it.each(losses(STEPS))("an Active Site: the $at of $step is lost", async (lose) => {
    const kitshn = server({ lose });
    await untilDone(() => deployActiveSite([page("index.html", "pick")], input, kitshn.ops));
    expect(kitshn.lost()).toBe(true);
    expect(kitshn.calls.slice(0, 2)).toEqual(["card.create", "site.configure"]);
    expect(kitshn.cards.size).toBe(1);
    expect(online(kitshn)).toEqual([live("card1", "index.html")]);
  });

  it.each(["page", "several files", "new version"])(
    "%s: goes on after a try without a connection",
    async (kind) => {
      const kitshn = server({ lose: { step: "release.deploy", at: "answer" } });
      const run = {
        page: () => deploySite([page("a.txt", "a")], input, kitshn.ops),
        "several files": () => deployFiles(payload([file("a.txt")]).files, input, kitshn.ops),
        "new version": () => deployVersion("card1" as CardId, "v0", [page("a.txt", "a")], kitshn.ops),
      }[kind]!;
      const messages: string[] = [];
      await untilDone(run, async ({ message }) => {
        messages.push(message);
        kitshn.line.down = messages.length < 3;
      });
      expect(messages).toHaveLength(3);
      for (const message of messages) expect(message).toContain("The connection was lost.");
      expect(online(kitshn)).toEqual([live("card1", "a.txt")]);
    },
  );

  it("an upload repeats by itself after a lost connection", async () => {
    const kitshn = server({ lose: { step: "release.upload", at: "answer" } });
    await deploySite([page("a.txt", "a")], input, kitshn.ops);
    expect(online(kitshn)).toEqual([live("card1", "a.txt")]);
  });

  it("a new version goes on in another tab, and other files or another live version start a new one", async () => {
    const kitshn = server({ lose: { step: "release.missing", at: "request" } });
    const send = (live: string, text: string) =>
      deployVersion("lunch" as CardId, live, [page("index.html", text)], kitshn.ops);
    await expect(send("v0", "new")).rejects.toBeInstanceOf(DropPaused);
    await send("v0", "new");
    expect(kitshn.versions.size).toBe(1);
    await send("v0", "newer");
    expect(kitshn.versions.size).toBe(2);
    await send("v2", "new");
    expect(kitshn.versions.size).toBe(3);
  });

  it("a new version starts again when its earlier request no longer fits the page", async () => {
    const kitshn = server();
    const ids: string[] = [];
    const ops: DropOps = {
      ...kitshn.ops,
      plugin: async (name, body, bytes) => {
        if (name === "release.deploy" && ids.push((body as { requestId: string }).requestId) === 1)
          return { ok: false, error: { code: "refused", message: RELEASE_CHANGED } };
        return kitshn.ops.plugin(name, body, bytes);
      },
    };
    await deployVersion("lunch" as CardId, "v0", [page("index.html", "new")], ops);
    expect(new Set(ids).size).toBe(2);
    expect(online(kitshn)).toEqual([live("lunch", "index.html")]);
  });
});

describe("somebody who must ask gets one request for exactly these files", () => {
  const drops = {
    page: (ops: DropOps) => deploySite([page("index.html", "a"), page("menu.css", "b")], input, ops),
    "new version": (ops: DropOps) =>
      deployVersion("card1" as CardId, "v0", [page("index.html", "a"), page("menu.css", "b")], ops),
  };
  it.each(Object.keys(drops) as (keyof typeof drops)[])(
    "%s: nothing runs before the answer",
    async (kind) => {
      const kitshn = server({ asks: true });
      let checks = 0;
      await untilDone(
        () => drops[kind](kitshn.ops),
        async (paused) => {
          const [request] = kitshn.requests.values();
          expect(kitshn.requests.size).toBe(1);
          expect(paused.askId).toBe([...kitshn.requests.keys()][0]);
          expect(request!.files).toEqual(["index.html", "menu.css"]);
          expect(kitshn.versions.size).toBe(0);
          if (++checks === 2) request!.state = "approved";
        },
      );
      expect(checks).toBe(2);
      expect(kitshn.requests.size).toBe(1);
      expect(online(kitshn)).toEqual([live("card1", "index.html", "menu.css")]);
    },
  );

  it("a declined new version never asks again by itself", async () => {
    const kitshn = server({ asks: true });
    const first = await drops["new version"](kitshn.ops).catch((error: unknown) => error);
    if (!(first instanceof DropPaused)) throw new Error("Missing request");
    [...kitshn.requests.values()][0]!.state = "denied";
    kitshn.line.down = true;
    const second = await first.check().catch((error: unknown) => error);
    if (!(second instanceof DropPaused)) throw new Error("The request is lost");
    kitshn.line.down = false;
    await expect(second.check()).rejects.toThrow("Review the request");
    expect(kitshn.calls.filter((name) => name === "release.deploy")).toHaveLength(1);
    expect(kitshn.versions.size).toBe(0);
  });

  it("a request that was declined while its answer was lost never asks again", async () => {
    const kitshn = server({ asks: true, lose: { step: "release.deploy", at: "answer" } });
    const first = await drops["new version"](kitshn.ops).catch((error: unknown) => error);
    if (!(first instanceof DropPaused)) throw new Error("The drop cannot go on");
    expect(first.askId).toBeUndefined();
    [...kitshn.requests.values()][0]!.state = "denied";
    const second = await first.check().catch((error: unknown) => error);
    expect(second).toBeInstanceOf(DropPaused);
    expect(String(second)).toContain("Review the request");
    expect(kitshn.requests.size).toBe(1);
    expect(kitshn.calls.filter((name) => name === "release.deploy")).toHaveLength(1);
  });

  it("several files become one page with one request; a folder of cards would need more", async () => {
    const ctx = { roomId: room, machines: [], zones: [], edgePlugins: null, asks: () => true };
    const [choice, ...rest] = await matchDropPayload(payload([file("a.txt"), file("b.txt")]), ctx);
    expect(rest).toEqual([]);
    const kitshn = server({ asks: true });
    // The page has an address to set, so it never runs without a look at it.
    expect(choice).toMatchObject({ label: "Shared folder site", optionalInput: ["hostname"] });
    expect(canRunImmediately([choice!])).toBeNull();
    const at = { ...defaultInput(choice!, room), title: "Menus", hostname: "menus.example.com" };
    await untilDone(
      () => choice!.run(at, kitshn.ops),
      async () => [...kitshn.requests.values()].forEach((request) => (request.state = "approved")),
    );
    expect([...kitshn.requests.values()].map(({ files }) => files)).toEqual([
      ["a.txt", "b.txt", "index.html"],
    ]);
    expect(online(kitshn)).toEqual([live("card1", "a.txt", "b.txt", "index.html")]);
    expect([...kitshn.cards.values()][0]!.draft.siteDrop!.hostname).toBe("menus.example.com");
    const folder = await matchDropPayload(payload([file("a.txt"), file("b.txt")], "docs"), ctx);
    expect(folder.find(({ id }) => id === "files:folder")?.unavailable).toMatch(/own request/);
    expect(folder.find(({ id }) => id === "files:site")?.unavailable).toBeUndefined();
  });
});

it("a new version names the version that it replaces, and stops for good when another one is live", async () => {
  const kitshn = server();
  const seen: unknown[] = [];
  const ops: DropOps = {
    ...kitshn.ops,
    plugin: async (name, body) => {
      seen.push([name, (body as { live?: string }).live]);
      return { ok: false, error: { code: "refused", message: VERSION_REPLACED } };
    },
  };
  const stopped = await deployVersion("lunch" as CardId, "v0", [page("index.html", "new")], ops).catch(
    (error: unknown) => error,
  );
  expect(stopped).not.toBeInstanceOf(DropPaused);
  expect(String(stopped)).toContain("choose the files again");
  expect(seen).toEqual([["release.deploy", "v0"]]);
});

describe("the files of a new version", () => {
  it("refuses a selection that was cut, because the rest would replace the whole page", async () => {
    const many = Array.from({ length: MAX_DROP_FILES }, (_, i) => file(`src/${i}.ts`));
    const cut = payload([file("dist/index.html"), ...many, file("dist/late.js")], "app");
    await expect(versionPages(cut, "App")).rejects.toThrow(
      "more than 2,000 files, and kitshn did not read all of them. Choose the folder of the built page",
    );
  });
  it("gives several files without a start page one that links to each of them", async () => {
    const files = [file("a & b.pdf"), file("trip/50%.jpg"), file("_headers")];
    const [start, ...rest] = await versionPages(payload(files, "docs"), "My <docs>");
    expect(rest.map(({ path }) => path)).toEqual(["a & b.pdf", "trip/50%.jpg", "_headers"]);
    expect(start!.path).toBe("index.html");
    const html = await start!.data.text();
    expect(html).toContain("<h1>My &lt;docs&gt;</h1>");
    expect(html).toContain('<li><a href="a%20%26%20b.pdf">a &amp; b.pdf</a></li>');
    expect(html).toContain('<li><a href="trip/50%25.jpg">trip/50%.jpg</a></li>');
    expect(html).not.toContain("_headers");
  });
  const paths = async (...args: Parameters<typeof versionPages>) =>
    (await versionPages(...args)).map(({ path }) => path);
  it("takes one file as it is, a folder at its paths, and a build from dist", async () => {
    expect(await paths(payload([file("menu.pdf")]), "Lunch")).toEqual(["menu.pdf"]);
    expect(
      await paths(payload([file("index.html"), file("a/b.css"), file(".env")], "lunch"), "Lunch"),
    ).toEqual(["index.html", "a/b.css"]);
    expect(await paths(payload([file("src/a.ts"), file("dist/index.html")], "app"), "App")).toEqual([
      "index.html",
    ]);
  });
  it("makes a page of markdown, unless the card holds the markdown file itself", async () => {
    const notes = payload([file("notes.md", "# Menu")]);
    const [made] = await versionPages(notes, "Lunch");
    expect([made!.path, await made!.data.text()]).toEqual([
      "index.html",
      expect.stringContaining("<h1>Menu</h1>"),
    ]);
    const [kept] = await versionPages(notes, "notes.md");
    expect(kept).toEqual(filePage(notes.files[0]!));
  });
});
