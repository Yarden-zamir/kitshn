// Cloudflare as a Worker deploy sees it: scripts with their live version, and files under the names that kitshn gave.
import { CloudflareError } from "./cloudflare.ts";
import type { CloudflareApi } from "./cf-app.ts";

interface Script {
  deployment: string;
  version: string;
  tag: string | undefined;
  module: string;
  metadata: Record<string, unknown> & { bindings: { name: string; text?: string }[] };
}

export class FakeWorkers implements CloudflareApi {
  readonly calls: string[] = [];
  readonly uploads: { path: string; module: string }[] = [];
  readonly scripts = new Map<string, Script>();
  /** The files that Cloudflare has, by name. */
  readonly files = new Map<string, { type: string; bytes: Uint8Array }>();
  private readonly sessions = new Map<string, readonly string[]>();
  private made = 0;
  /** How many files go into one group. */
  group = 2;
  /** Breaks the next call whose `METHOD path` holds `at`, before or after Cloudflare did it. */
  fail: { at: string; after?: boolean; status?: number; also?: () => void } | null = null;

  live(script: string, tag?: string, module = "", metadata: Script["metadata"] = { bindings: [] }) {
    const n = String(++this.made);
    const version = `12345678-aaaa-bbbb-cccc-${n.padStart(12, "0")}`;
    this.scripts.set(script, { deployment: `deployment-${n}`, version, tag, module, metadata });
  }

  /** Whether visitors get two versions at once, half of them each. */
  split = false;

  /** An upload that waits for the files with these names. */
  session(jwt: string, names: readonly string[] = []) {
    this.sessions.set(jwt, names);
  }

  private async answer<T>(name: string, run: () => T | Promise<T>): Promise<T> {
    this.calls.push(name);
    const fail = this.fail !== null && name.includes(this.fail.at) ? this.fail : null;
    if (fail) this.fail = null;
    fail?.also?.();
    const broken = () =>
      fail?.status === undefined ? new Error("lost connection") : new CloudflareError(fail.status, "failed");
    if (fail && !fail.after) throw broken();
    const result = await run();
    if (fail) throw broken();
    return result;
  }

  readonly call: CloudflareApi["call"] = <T>(method: string, path: string, body?: unknown) =>
    this.answer(`${method} ${path}`, () => this.respond(method, path, body) as T);

  private respond(method: string, path: string, body: unknown): unknown {
    const [, name = "", rest = ""] = /\/workers\/(?:scripts|workers)\/([^/?]+)\/?(.*)$/.exec(path) ?? [];
    const script = this.scripts.get(name);
    if (method === "POST" && path.endsWith("/namespaces")) return { id: `ns-${++this.made}` };
    if (rest === "assets-upload-session") {
      const { manifest } = body as { manifest: Record<string, { hash: string }> };
      const names = [...new Set(Object.values(manifest).map(({ hash }) => hash))];
      const jwt = `session-${++this.made}`;
      this.sessions.set(jwt, names);
      const missing = names.filter((hash) => !this.files.has(hash));
      const buckets = [];
      while (missing.length > 0) buckets.push(missing.splice(0, this.group));
      return { jwt, buckets };
    }
    if (method === "DELETE") return void this.scripts.delete(name);
    if (method !== "GET") return {};
    if (!script) throw new CloudflareError(404, "This Worker does not exist.");
    if (rest === "deployments")
      return {
        deployments: [
          {
            id: script.deployment,
            versions: this.split
              ? [script.version, "another"].map((version_id) => ({ percentage: 50, version_id }))
              : [{ percentage: 100, version_id: script.version }],
          },
        ],
      };
    if (rest === `versions/${script.version}`)
      return { annotations: script.tag === undefined ? {} : { "workers/tag": script.tag } };
    throw new Error(`FakeWorkers has no answer to ${method} ${path}`);
  }

  readonly upload = (path: string, form: FormData) =>
    this.answer(`PUT ${path}`, async () => {
      const module = await (form.get("worker.js") as Blob).text();
      const metadata = JSON.parse(await (form.get("metadata") as Blob).text());
      this.uploads.push({ path, module });
      this.live(path.split("/").at(-1)!, metadata.annotations["workers/tag"], module, metadata);
    });

  readonly uploadAssets: CloudflareApi["uploadAssets"] = (path, jwt, contentType, body) =>
    this.answer(`POST ${path}`, async () => {
      // Cloudflare answers 500 to a body that breaks off or misses its last line, and keeps none of its files.
      const text = await new Response(body).text().catch(() => "");
      const boundary = /boundary=(.+)$/.exec(contentType)![1]!;
      if (!text.endsWith(`--${boundary}--\r\n`)) throw new CloudflareError(500, "The body is cut off.");
      for (const part of text.split(`--${boundary}\r\n`).slice(1)) {
        const [head, data] = part.split("\r\n\r\n") as [string, string];
        const bytes = Uint8Array.from(atob(data.split("\r\n")[0]!), (char) => char.charCodeAt(0));
        this.files.set(/name="([^"]+)"/.exec(head)![1]!, {
          type: /content-type: (.+)$/.exec(head)![1]!,
          bytes,
        });
      }
      return this.sessions.get(jwt)!.every((name) => this.files.has(name)) ? `done-${jwt}` : null;
    });

  /** What a visitor gets, through the names that the live version has. */
  textOf(name: string) {
    const file = this.files.get(name);
    return file && new TextDecoder().decode(file.bytes);
  }
}
