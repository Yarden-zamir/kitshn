import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT, runCli } from "./cli.ts";
import { ask, fakeKitshn, refuse, run, type FakeKitshn, type Recorded, type Reply } from "./testkit.ts";

let dir: string;
let server: FakeKitshn;
let out: string[];
let err: string[];
let bytes: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kitshn-v3-"));
  out = [];
  err = [];
  bytes = "";
});
afterEach(async () => {
  rmSync(dir, { recursive: true, force: true });
  await server?.close();
});

function files(entries: Record<string, string>) {
  for (const [path, text] of Object.entries(entries)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

const recipe = (apps: string) =>
  `import { defineApps } from "kitshn";\nexport default defineApps(${apps});\n`;

async function cli(
  argv: string[],
  answer: (call: Recorded) => Reply,
  env: Record<string, string> = {},
  stdin?: string,
) {
  server = await fakeKitshn(answer);
  return runCli(argv, {
    env: { KITSHN_SERVER: server.url, KITSHN_TOKEN: "id:secret", ...env },
    cwd: dir,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    write: (chunk) => {
      bytes += new TextDecoder().decode(chunk);
    },
    ...(stdin === undefined ? {} : { stdin: async () => stdin }),
  });
}

const op = (name: string) => server.calls.find((call) => call.path === `/op/${name}`);

describe("kitshn check", () => {
  it("prints each app's plugin and card", async () => {
    files({ "kitshn.config.ts": recipe(`{ web: { site: { output: "dist" } } }`) });
    expect(await cli(["check"], () => run(null))).toBe(EXIT.ok);
    expect(out).toEqual(["web: files → web"]);
  });

  it("marks the card of a compose or cf-app app without card as found on deploy", async () => {
    files({
      "kitshn.config.ts": recipe(
        `{ web: { compose: { file: "c.yml", hostname: "w.example.com" } }, api: { card: "api-1", "cf-app": { assets: { folder: "s" } } } }`,
      ),
    });
    expect(await cli(["check"], () => run(null))).toBe(EXIT.ok);
    expect(out).toEqual(["web: compose → (found or created on deploy)", "api: cf-app → api-1"]);
  });

  it("takes an absolute --dir as is", async () => {
    files({ "kitshn.config.ts": recipe(`{ web: { site: { output: "dist" } } }`) });
    const code = await runCli(["check", "--dir", dir], {
      env: {},
      cwd: "/elsewhere",
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      write: () => {},
    });
    expect(code).toBe(EXIT.ok);
  });

  it("fails with the issues of an invalid recipe", async () => {
    files({ "kitshn.config.ts": recipe(`{ web: { compose: { file: "compose.yaml" } } }`) });
    expect(await cli(["check"], () => run(null))).toBe(EXIT.failed);
    expect(err.join("\n")).toContain("web.compose.hostname");
  });
});

describe("kitshn deploy", () => {
  const apps = `{
    web: {
      compose: { file: "compose.yaml", hostname: "web.example.com" },
      stores: { "web-secrets": { kind: "secret-store", keys: ["DB"] }, flags: { kind: "value-store" } },
      previews: { hostname: "web-pr-{pr}.example.com", stores: { "web-secrets": "preview-secrets", flags: null } },
      backup: { paths: [], dump: ["sqlite3", "/data/app.db", ".backup /data/dump.db"], service: "app" },
    },
    docs: { site: { output: "dist" }, needs: { apps: ["web"] } },
    mc: { ports: { hostname: "mc.example.com", port: 25565, protocol: "tcp" }, backup: { paths: ["world"] } },
    nix: { plugin: { kind: "nix", config: { flake: ".#app" } } },
  }`;
  const repo = {
    "kitshn.config.ts": recipe(apps),
    "compose.yaml": "services: {}\n",
    "dist/index.html": "<h1>hi</h1>",
    "dist/css/site.css": "h1{}",
    "dist/.env": "SECRET=1",
  };

  const answer = (call: Recorded): Reply => {
    if (call.path === "/op/stores.inject")
      return run({
        values: (call.input as { cardId: string }).cardId === "flags" ? { BETA: "1" } : { DB: "pw" },
      });
    if (call.path === "/op/files.publish") return run({ key: "files/docs/x" });
    if (call.path === "/op/deploy.ensure_card")
      return run({ cardId: "app-web-1-prod", created: false, placeId: null });
    return run({});
  };

  it("dispatches each app to its plugin's deploy op", async () => {
    files(repo);
    expect(await cli(["deploy"], answer)).toBe(EXIT.ok);
    expect(op("deploy.ensure_card")?.input).toEqual({
      key: "web",
      kind: "compose-app",
      hostnames: ["web.example.com"],
      cardId: null,
      runsOn: ["docker"],
      room: null,
    });
    expect(server.calls.filter((call) => call.path === "/op/deploy.ensure_card")).toHaveLength(1);
    expect(op("compose.deploy")?.input).toEqual({
      cardId: "app-web-1-prod",
      compose: "services: {}\n",
      env: { DB: "pw", BETA: "1" },
      recipeKey: "web",
      environment: "prod",
      hostname: "web.example.com",
      port: null,
      dump: { service: "app", command: ["sqlite3", "/data/app.db", ".backup /data/dump.db"] },
      actions: {},
    });
    const published = server.calls.filter((call) => call.path === "/op/files.publish");
    expect(published.map((call) => call.input)).toEqual([
      { cardId: "docs", path: "css/site.css", contentType: "text/css; charset=utf-8" },
      { cardId: "docs", path: "index.html", contentType: "text/html; charset=utf-8" },
    ]);
    expect(published[1]?.body.toString()).toBe("<h1>hi</h1>");
    expect(op("ports.set")?.input).toMatchObject({ cardId: "mc", srv: null, backup: { folder: "world" } });
    expect(op("nix.deploy")?.input).toEqual({
      cardId: "nix",
      config: { flake: ".#app" },
      env: {},
      backup: null,
    });
    expect(out).toContain("kitshn: [web] deployed app-web-1-prod: https://web.example.com");
  });

  it("asks for the first deploy of an app without card, and skips the apps that need it", async () => {
    files(repo);
    const code = await cli(["deploy"], (call) =>
      call.path === "/op/deploy.ensure_card" ? ask("ask-first") : answer(call),
    );
    expect(code).toBe(EXIT.asked);
    expect(err.join("\n")).toContain(
      `deploy.ensure_card waits for approval. Approve it here: ${server.url}/ask/ask-first`,
    );
    expect(err.join("\n")).toContain("[docs] not deployed, because it needs web");
    expect(op("compose.deploy")).toBeUndefined();
    expect(op("nix.deploy")).toBeDefined();
  });

  it("sends runsOn, room and public, and names card as the way out of a deploy outside GitHub Actions", async () => {
    files({
      "kitshn.config.ts": recipe(`{
        app: {
          compose: { file: "compose.yml", hostname: "demo.example.com", runsOn: ["docker", "arch:arm64"] },
          room: "Games",
          public: true,
        },
        site: { "cf-app": { assets: { folder: "site" } } },
      }`),
      "compose.yml": "services: { app: { image: nginx } }\n",
      "site/index.html": "<h1>hi</h1>",
    });
    const code = await cli(["deploy", "--app", "app"], (call) =>
      call.path === "/op/deploy.ensure_card"
        ? refuse("No GitHub repository in the token.", "invalid")
        : run({}),
    );
    expect(code).toBe(EXIT.failed);
    expect(op("deploy.ensure_card")?.input).toEqual({
      key: "app",
      kind: "compose-app",
      hostnames: ["demo.example.com"],
      cardId: null,
      runsOn: ["docker", "arch:arm64"],
      room: "Games",
      public: true,
    });
    expect(err.join("\n")).toContain("set card in kitshn.config.ts");
    expect(op("compose.deploy")).toBeUndefined();

    // In GitHub Actions, an invalid answer (such as an unknown Room) prints the Worker's message only.
    err.length = 0;
    const inActions = await cli(["deploy", "--app", "app"], () => refuse("No Room Games.", "invalid"), {
      GITHUB_ACTIONS: "true",
    });
    expect(inActions).toBe(EXIT.failed);
    expect(err.join("\n")).toContain("No Room Games.");
    expect(err.join("\n")).not.toContain("set card");
  });

  it("swaps and drops stores in a pull request run, and refuses PR runs missing PR metadata", async () => {
    files(repo);
    const eventFile = join(dir, "pr-event.json");
    writeFileSync(eventFile, JSON.stringify({ action: "opened", pull_request: { number: 7 } }));
    const code = await cli(
      ["deploy", "--app", "web"],
      (call) => (call.path === "/op/deploy.preview_ensure" ? run({ cardId: "web-pr-7" }) : answer(call)),
      { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: eventFile },
    );
    expect(code).toBe(EXIT.ok);
    const injected = server.calls.filter((call) => call.path === "/op/stores.inject");
    expect(injected.map((call) => call.input)).toEqual([{ cardId: "preview-secrets", keys: ["DB"] }]);
    expect(op("compose.deploy")?.input).toMatchObject({
      cardId: "web-pr-7",
      hostname: "web-pr-7.example.com",
    });
    expect(out).toContain("kitshn: [web] deployed web-pr-7: https://web-pr-7.example.com");

    // Missing PR number fails closed instead of deploying to prod.
    server.calls.length = 0;
    const noPr = await cli(["deploy", "--app", "web"], answer, { GITHUB_EVENT_NAME: "pull_request" });
    expect(noPr).toBe(EXIT.failed);
    expect(server.calls).toHaveLength(0);
  });

  it("prints the /ask link of an Ask, skips the apps that need it, and exits 3", async () => {
    files(repo);
    const code = await cli(["deploy"], (call) =>
      call.path === "/op/compose.deploy" ? ask("ask-7") : answer(call),
    );
    expect(code).toBe(EXIT.asked);
    expect(err.join("\n")).toContain(`${server.url}/ask/ask-7`);
    expect(err.join("\n")).toContain("[docs] not deployed, because it needs web");
    expect(op("files.publish")).toBeUndefined();
    expect(op("nix.deploy")).toBeDefined();
  });

  it("exits 1 when an op is refused", async () => {
    files(repo);
    const code = await cli(["deploy", "--app", "nix"], () => refuse("Refused: needs control on card:nix."));
    expect(code).toBe(EXIT.failed);
    expect(err.join("\n")).toContain("needs control on card:nix");
  });

  it("forwards KITSHN_PARAMS_JSON merged with stores, strips KITSHN_, and deletes the temp file", async () => {
    files({
      "kitshn.config.ts": recipe(`{
        web: {
          card: "app-web-1-prod",
          compose: { file: "compose.yml", hostname: "web.example.com" },
          stores: { sec: { kind: "secret-store" } },
        },
      }`),
      "compose.yml": "services: { web: { image: nginx } }\n",
    });
    const paramsFile = join(dir, "params.json");
    writeFileSync(
      paramsFile,
      JSON.stringify({
        vars: { KITSHN_MODE: "var", KITSHN_SHARED: "from-var", OTHER: "ignored" },
        secrets: { KITSHN_SHARED: "from-secret", KITSHN_SSH_KEY: "blocked", KITSHN_OVERRIDE: "from-param" },
      }),
    );
    const code = await cli(
      ["deploy"],
      (call) => (call.path === "/op/stores.inject" ? run({ values: { OVERRIDE: "from-store" } }) : run({})),
      { KITSHN_PARAMS_JSON: paramsFile },
    );
    expect(code).toBe(EXIT.ok);
    expect(op("compose.deploy")?.input).toMatchObject({
      cardId: "app-web-1-prod",
      env: { MODE: "var", SHARED: "from-secret", OVERRIDE: "from-store" },
    });
  });

  it("creates and tears down PR previews on the card that deploy.ensure_card finds, and skips non-matching runs", async () => {
    const prod = (call: Recorded, other: Reply = run({})): Reply =>
      call.path === "/op/deploy.ensure_card"
        ? run({ cardId: "app-demo-1-prod", created: false, placeId: null })
        : other;
    files({
      "kitshn.config.ts": recipe(`{
        app: {
          compose: { file: "compose.yml", hostname: "demo.example.com" },
          previews: { hostname: "demo-pr-{pr}.example.com", public: true },
        },
      }`),
      "compose.yml": "services: { app: { image: nginx } }\n",
    });
    const eventFile = join(dir, "event.json");
    // 1. Push to feature branch skips cleanly.
    writeFileSync(eventFile, JSON.stringify({ repository: { default_branch: "main" } }));
    expect(
      await cli(["deploy"], () => run({}), {
        GITHUB_EVENT_NAME: "push",
        GITHUB_REF: "refs/heads/feature",
        GITHUB_EVENT_PATH: eventFile,
      }),
    ).toBe(EXIT.ok);
    expect(server.calls).toHaveLength(0);

    // 2. PR open ensures preview card and deploys to it.
    writeFileSync(eventFile, JSON.stringify({ action: "opened", pull_request: { number: 42 } }));
    expect(
      await cli(
        ["deploy"],
        (call) =>
          call.path === "/op/deploy.preview_ensure" ? run({ cardId: "app-demo-1-pr-42" }) : prod(call),
        { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: eventFile },
      ),
    ).toBe(EXIT.ok);
    expect(op("deploy.preview_ensure")?.input).toEqual({
      cardId: "app-demo-1-prod",
      pr: 42,
      hostname: "demo-pr-42.example.com",
      public: true,
      roomId: null,
    });
    expect(op("compose.deploy")?.input).toMatchObject({
      cardId: "app-demo-1-pr-42",
      hostname: "demo-pr-42.example.com",
    });

    // 3. PR close removes containers/volumes and removes preview card.
    writeFileSync(eventFile, JSON.stringify({ action: "closed", pull_request: { number: 42 } }));
    expect(
      await cli(["deploy"], (call) => prod(call, run({ removed: true, cardId: "app-demo-1-pr-42" })), {
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: eventFile,
      }),
    ).toBe(EXIT.ok);
    expect(op("compose.remove")?.input).toEqual({ cardId: "app-demo-1-pr-42", volumes: true });
    expect(op("deploy.preview_remove")?.input).toEqual({ cardId: "app-demo-1-prod", pr: 42 });

    // 4. A pull request skips an app without previews.hostname before it looks up the card.
    files({
      "kitshn.config.ts": recipe(
        `{ app: { compose: { file: "compose.yml", hostname: "demo.example.com" } } }`,
      ),
    });
    writeFileSync(eventFile, JSON.stringify({ action: "opened", pull_request: { number: 43 } }));
    expect(
      await cli(["deploy"], prod, { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: eventFile }),
    ).toBe(EXIT.ok);
    expect(server.calls).toHaveLength(0);
  });
});

describe("kitshn logs", () => {
  it("calls <plugin>.logs with the plugin of the card's app", async () => {
    files({
      "kitshn.config.ts": recipe(
        `{ web: { card: "web", compose: { file: "c.yaml", hostname: "w.example.com" } } }`,
      ),
    });
    expect(await cli(["logs", "web", "--tail", "50"], () => run({ text: "a\nb\n" }))).toBe(EXIT.ok);
    expect(op("compose.logs")?.input).toEqual({ cardId: "web", tail: 50 });
    expect(out).toEqual(["a\nb"]);
  });

  it("needs --plugin without a recipe", async () => {
    expect(await cli(["logs", "box"], () => run(null))).toBe(EXIT.usage);
  });

  it("refuses a --plugin that is no plugin kind, so it never changes the op path", async () => {
    for (const kind of ["card.delete#", "card.delete?", "card/x", "Compose"])
      expect(await cli(["logs", "box", "--plugin", kind], () => run(null))).toBe(EXIT.usage);
    expect(server.calls).toEqual([]);
    expect(err.at(-1)).toContain("--plugin takes a plugin kind");
  });
});

describe("kitshn share", () => {
  it("publishes a file and prints its address", async () => {
    files({ "clip.mp4": "video" });
    const code = await cli(["share", "clip.mp4", "--card", "clip", "--hostname", "clip.example.com"], () =>
      run({ key: "files/clip/clip.mp4" }),
    );
    expect(code).toBe(EXIT.ok);
    expect(op("files.publish")?.input).toEqual({ cardId: "clip", path: null, contentType: "video/mp4" });
    expect(out).toEqual(["https://clip.example.com/clip.mp4"]);
  });

  it("sends the --intent and --passkey of the command with its op, as every command does", async () => {
    const argv = ["share", "localhost:3000", "--card", "c", "--hostname", "h.example.com"];
    expect(await cli([...argv, "--intent", "a demo", "--passkey"], () => run({ online: true }))).toBe(
      EXIT.ok,
    );
    expect(server.calls[0]?.path).toBe("/op/passkey/localhost.share");
    expect(server.calls[0]?.headers["x-kitshn-intent"]).toBe(encodeURIComponent("a demo"));
  });

  it("shares a local port and prints its address", async () => {
    const code = await cli(
      ["share", "localhost:3000", "--card", "dev", "--hostname", "dev.example.com"],
      () => run({ online: false }),
    );
    expect(code).toBe(EXIT.ok);
    expect(op("localhost.share")?.input).toEqual({ cardId: "dev", hostname: "dev.example.com", port: 3000 });
    expect(out).toEqual(["https://dev.example.com"]);
    expect(err.join("\n")).toContain("nothing listens on port 3000");
  });
});

describe("kitshn op", () => {
  it("calls any op and prints its data", async () => {
    const code = await cli(["op", "card.move", `{"cardId":"a","toRoomId":"r"}`], () =>
      run({ changeId: "c" }),
    );
    expect(code).toBe(EXIT.ok);
    expect(server.calls[0]?.input).toEqual({ cardId: "a", toRoomId: "r" });
    expect(JSON.parse(out.join("\n"))).toEqual({ changeId: "c" });
  });

  it("sends --intent URI-encoded, and no intent header without it", async () => {
    const intent = "ship the fix — PR 12";
    const code = await cli(["op", "card.move", `{"cardId":"a","toRoomId":"r"}`, "--intent", intent], () =>
      ask("a1"),
    );
    expect(code).toBe(EXIT.asked);
    expect(server.calls[0]?.headers["x-kitshn-intent"]).toBe(encodeURIComponent(intent));
    expect(err.join("\n")).toContain("/ask/a1");
    await server.close();
    expect(
      await cli(["op", "card.move", `{"cardId":"a","toRoomId":"r"}`], () => run({ changeId: "c" })),
    ).toBe(EXIT.ok);
    expect(server.calls[0]?.headers["x-kitshn-intent"]).toBeUndefined();
  });

  it("reads the input from stdin with --input -, also when it is too large for an argument", async () => {
    const input = { cardId: "box", argv: ["cat"], env: { TEXT: "é".repeat(300_000) }, wait: true };
    expect(await cli(["op", "exec.run", "--input", "-"], () => run(null), {}, JSON.stringify(input))).toBe(
      EXIT.ok,
    );
    expect(server.calls[0]?.input).toEqual(input);
  });

  it("reads the input from a file with --input <file>, relative to the working folder", async () => {
    files({ "in/move.json": `{"cardId":"a","toRoomId":"r"}` });
    expect(await cli(["op", "card.move", "--input", "in/move.json"], () => run(null))).toBe(EXIT.ok);
    expect(server.calls[0]?.input).toEqual({ cardId: "a", toRoomId: "r" });
  });

  it("refuses --input with a JSON argument, with --body - on stdin, with no stdin, and with a missing file", async () => {
    const refused: Array<[string[], string]> = [
      [["op", "card.move", "{}", "--input", "-"], "not both"],
      [["op", "files.publish", "--input", "-", "--body", "-"], "--body - cannot"],
      [["op", "card.move", "--input", "missing.json"], "does not exist"],
    ];
    for (const [argv, message] of refused) {
      expect(await cli(argv, () => run(null), {}, "{}")).toBe(EXIT.usage);
      expect(err.at(-1)).toContain(message);
      expect(server.calls).toHaveLength(0);
      await server.close();
    }
    expect(await cli(["op", "card.move", "--input", "-"], () => run(null))).toBe(EXIT.usage);
    expect(err.at(-1)).toContain("needs stdin");
  });

  it("refuses input that is not JSON", async () => {
    expect(await cli(["op", "card.move", "{"], () => run(null))).toBe(EXIT.usage);
    expect(server.calls).toHaveLength(0);
  });
});
