// What a visitor does on a page of a Site, in a real browser. The page and what it says are the same wherever the Site
// runs, so a test opens one Site at kitshn and one on a machine and compares them.
import { chromium, type Browser } from "playwright";
import { door, listen, secureServer } from "./door.fixture.ts";
import type { LocalCloudflare } from "./local-cloudflare.fixture.ts";

/** Where the hooks go. */
export const RECEIVER = "https://hooks.example.org/in";
export const WEBHOOK_SECRET = "s3cret-of-the-webhook";

/** The recipe of a Site with everything that a page can use. `cardId` and `vault`: its Card and its secrets. */
export const siteRecipe = (cardId: string, vault: string, runsOn: string | null) => `site({
    card: "${cardId}", hostname: "${cardId}.localhost", output: "public",${runsOn === null ? "" : ` runsOn: ["${runsOn}"],`}
    state: true, kv: true, live: true, uploads: { enabled: true }, collections: { notes: {} },
    hooks: {
      now: { target: { kind: "external", urlStore: { storeId: "${vault}", key: "URL" } } },
      later: { target: { kind: "external", urlStore: { storeId: "${vault}", key: "URL" } }, delivery: "queue" },
    },
    ops: { mark: { cardId: "${cardId}", op: "site.kv_set", fixedInput: { key: "mark" }, allowInputKeys: ["value"] } },
    inbound: {
      in: {
        auth: { secretStore: { storeId: "${vault}", key: "SECRET" } },
        target: { kind: "collection", collection: "notes" },
      },
    },
  })`;

/** Runs in the page. */
async function visit(secret: string) {
  const { kitshn } = globalThis as unknown as { kitshn: any };
  const { name, level } = await kitshn.me();
  await kitshn.state().set({ open: true });
  const notes = kitshn.collection("notes");
  await notes.add({ text: "from the page" });
  const file = await kitshn.upload(new File(["the file"], "a.txt", { type: "text/plain" }));
  const sync = await kitshn.hook("now", { a: 1 });
  const refused = await kitshn.hook("nothing", {}).catch((error: { status: number }) => error.status);
  // The live connection says when the queue has sent the call.
  const live = new Promise<string[]>((resolve) => {
    const steps: string[] = [];
    kitshn.onEvent((message: { type: string; delivery?: { status: string } }) => {
      if (message.type === "hook" && steps.push(message.delivery!.status) === 2) resolve(steps);
    });
  });
  await new Promise<void>((resolve) => kitshn.onPresence(() => resolve()));
  const queued = await kitshn.hook("later", { a: 2 });
  const button = await kitshn.op("mark", { value: "pressed" });
  const webhook = async (token: string) => {
    const response = await fetch("/_kitshn/in/in", {
      method: "POST",
      credentials: "omit",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: '{"text":"from a webhook"}',
    } as RequestInit);
    return response.status;
  };
  return {
    me: { name, level },
    state: (await kitshn.state().get()).value,
    file: await (await fetch(file.url)).text(),
    sync: [sync.status, sync.body],
    refused,
    queued: queued.status,
    live: await live,
    button: button.status,
    mark: (await kitshn.kv("mark").get()).value,
    webhooks: [await webhook("wrong"), await webhook(secret)],
    notes: (await notes.list()).rows.map((row: { data: { text: string } }) => row.data.text).sort(),
  };
}

export const EXPECTED: Awaited<ReturnType<typeof visit>> = {
  me: { name: "Bob", level: "use" },
  state: { open: true },
  file: "the file",
  sync: ["delivered", "thanks"],
  refused: 404,
  queued: "queued",
  live: ["queued", "delivered"],
  button: "ok",
  mark: "pressed",
  webhooks: [401, 201],
  notes: ["from a webhook", "from the page"],
};

/** A browser that reaches `https://<name>.localhost` through a stand-in of Cloudflare. `gate`: the tunnel of a machine. */
export class SiteBrowser {
  private constructor(
    private readonly cloudflare: LocalCloudflare,
    private readonly browser: Browser,
    private readonly close: () => void,
  ) {}

  static async open(cloudflare: LocalCloudflare, gate: (host: string) => number | null) {
    const { server } = door(
      async ({ headers }) => gate(headers.host!) ?? Number((await cloudflare.address()).port),
      async ({ headers, url }) => {
        // Access passes the login of the cookie on.
        const login = /CF_Authorization=([^;]+)/.exec(headers.cookie ?? "")?.[1];
        return {
          ...headers,
          ...(login && { "cf-access-jwt-assertion": login }),
          "x-forwarded-proto": "https",
          "mf-original-url": `https://${headers.host}${url}`,
        };
      },
      secureServer(),
    );
    const port = await listen(server);
    const args = [`--host-resolver-rules=MAP *.localhost 127.0.0.1:${port}`];
    return new SiteBrowser(cloudflare, await chromium.launch({ args }), () => server.close());
  }

  /** What the page of a public Site says to this person, or null while the Site does not know their Wire yet. */
  async visit(host: string, email: string) {
    const app = this.cloudflare.lists["apps"]!.find((each) => each["domain"] === `${host}/_kitshn/login`);
    if (app === undefined) return null;
    const context = await this.browser.newContext({ ignoreHTTPSErrors: true });
    const url = `https://${host}`;
    const value = await this.cloudflare.login({ email }, String(app["aud"]));
    await context.addCookies([{ name: "CF_Authorization", value, url, httpOnly: true, secure: true }]);
    try {
      const page = await context.newPage();
      if ((await page.goto(url))?.status() !== 200) return null;
      // As text, because Vitest rewrites the `import()` of a function.
      await page.evaluate(`import("/_kitshn/sdk.js").then((sdk) => void (globalThis.kitshn = sdk.default))`);
      const level = await page.evaluate("kitshn.me().then((me) => me.level)");
      return level === EXPECTED.me.level ? await page.evaluate(visit, WEBHOOK_SECRET) : null;
    } finally {
      await context.close();
    }
  }

  async stop() {
    await this.browser.close();
    this.close();
  }
}
