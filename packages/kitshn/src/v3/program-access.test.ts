// The script of `docs/user/program-access.md`, run as it stands there: its own Node process calls a stand-in for the
// command line and for the server. The code works only once, so nothing may fail between the code and the file.
import { execFile } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const guide = readFileSync(join(import.meta.dirname, "../../../../docs/user/program-access.md"), "utf8");
const [, script] = /Save this as `token\.mjs`:\n\n```js\n([\s\S]+?)\n```/.exec(guide) ?? [];
const CODE = "ab".repeat(16);
const pair = { memberId: "member-1", serviceToken: { clientId: "client", clientSecret: "top-secret" } };
let root: string;
let server: Server;
let trades: unknown[];
let answer: { status: number; body: object };

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "kitshn-program-access-"));
  trades = [];
  answer = { status: 200, body: pair };
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "token.mjs"), script ?? "throw new Error('The guide holds no script.');");
  // It keeps the words of the call, and answers as `kitshn op` does.
  const cli = join(root, "bin", "kitshn");
  writeFileSync(
    cli,
    `#!${process.execPath}\nrequire("fs").writeFileSync(${JSON.stringify(join(root, "call.json"))}, JSON.stringify(process.argv.slice(2)));\nconsole.log(JSON.stringify({ code: "${CODE}", link: null }));\n`,
  );
  chmodSync(cli, 0o755);
  server = createServer(async (request, response) => {
    let text = "";
    for await (const part of request) text += String(part);
    trades.push([request.method, request.url, JSON.parse(text)]);
    response
      .writeHead(answer.status, { "content-type": "application/json" })
      .end(JSON.stringify(answer.body));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
});
afterEach(() => {
  server.close();
  rmSync(root, { recursive: true, force: true });
});

const run = (args: readonly string[], env: Record<string, string> = {}) =>
  new Promise<{ code: number; text: string }>((done) => {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    execFile(
      process.execPath,
      [join(root, "token.mjs"), ...args],
      { cwd: root, env: { PATH: join(root, "bin"), KITSHN_SERVER: url, ...env } },
      (error, out, err) => done({ code: error === null ? 0 : 1, text: out + err }),
    );
  });
const asked = () => existsSync(join(root, "call.json"));

describe.skipIf(process.platform === "win32")("the script that gives a program its own token", () => {
  it("names the group, trades the code and writes a file that only its user can read", async () => {
    const { code, text } = await run(["Report script", "group-1", "token.json"]);
    expect(code, text).toBe(0);
    const [op, name, input] = JSON.parse(readFileSync(join(root, "call.json"), "utf8")) as string[];
    expect([op, name, JSON.parse(input!)]).toEqual([
      "op",
      "device.invite",
      { name: "Report script", memberSetId: "group-1" },
    ]);
    expect(trades).toEqual([["POST", "/join/device", { code: CODE }]]);
    const file = join(root, "token.json");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      memberId: "member-1",
      token: "client:top-secret",
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(text).toContain("member-1");
    expect(text).not.toMatch(/top-secret|abab/);
  });

  it("asks nobody before it can write the file", async () => {
    writeFileSync(join(root, "there.json"), "mine");
    for (const [args, env] of [
      [["Report script", "group-1", "there.json"], {}],
      [["Report script", "group-1", "no-folder/token.json"], {}],
      [["Report script", "group-1"], {}],
      [["Report script", "group-1", "token.json"], { KITSHN_SERVER: "" }],
    ] as const) {
      expect((await run(args, env)).code, args.join(" ")).toBe(1);
      expect(asked()).toBe(false);
    }
    expect(readFileSync(join(root, "there.json"), "utf8")).toBe("mine");
    expect(trades).toEqual([]);
  });

  it("says why kitshn made no token", async () => {
    answer = { status: 410, body: { error: "This invite is over." } };
    const { code, text } = await run(["Report script", "group-1", "token.json"]);
    expect([code, text]).toEqual([1, expect.stringContaining("This invite is over.")]);
    expect(readFileSync(join(root, "token.json"), "utf8")).toBe("");
  });
});
