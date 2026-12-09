import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT, runCli } from "./cli.ts";
import { credentialRequest, githubRepoOf } from "./git-cred.ts";
import { ask, fakeKitshn, run, type FakeKitshn, type Recorded, type Reply } from "./testkit.ts";

const STATE = {
  rooms: [],
  places: [],
  cards: [
    {
      id: "repo-site",
      look: "repo",
      name: "site",
      roomId: "r",
      placeId: null,
      capabilities: { repo: { config: { repo: "Owner/Site", repoId: "1" } } },
    },
    {
      id: "other",
      look: "compose",
      name: "x",
      roomId: "r",
      placeId: null,
      capabilities: { workload: { config: { driver: "compose", repo: "owner/app" } } },
    },
  ],
};

let server: FakeKitshn | undefined;
let out = "";
let err: string[];
beforeEach(() => {
  out = "";
  err = [];
});
afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function cli(
  argv: readonly string[],
  input: string,
  answer: (call: Recorded) => Reply = () => run(null),
) {
  server = await fakeKitshn((call) => (call.path === "/op/state.read" ? run(STATE) : answer(call)));
  return runCli(argv, {
    env: { KITSHN_SERVER: server.url, KITSHN_TOKEN: "id:secret" },
    cwd: "/",
    out: (line) => (out += `${line}\n`),
    err: (line) => err.push(line),
    write: (bytes) => void (out += Buffer.from(bytes).toString()),
    stdin: async () => input,
  });
}

const mint = (call: Recorded) =>
  call.path === "/op/github.mint_token"
    ? run({ token: "ghs_abc", expiresAt: "2026-12-08T12:00:00Z" })
    : run(null);

describe("kitshn git-cred", () => {
  it("answers a short-lived read token of the repo card that matches the path in any case", async () => {
    const input = "protocol=https\nhost=github.com\npath=owner/site.git\n\n";
    expect(await cli(["git-cred", "get"], input, mint)).toBe(EXIT.ok);
    const minted = server!.calls.find((call) => call.path === "/op/github.mint_token");
    expect(minted?.input).toEqual({ cardId: "repo-site", permission: "read" });
    expect(out).toBe(
      "protocol=https\nhost=github.com\nusername=x-access-token\npassword=ghs_abc\npassword_expiry_utc=1796731200\n",
    );
  });

  it("asks for a write token with --write", async () => {
    const input = "protocol=https\nhost=www.github.com\npath=Owner/Site/info/refs\n";
    expect(await cli(["git-cred", "--write", "get"], input, mint)).toBe(EXIT.ok);
    expect(server!.calls.find((call) => call.path === "/op/github.mint_token")?.input).toEqual({
      cardId: "repo-site",
      permission: "write",
    });
  });

  it("answers nothing for another host, another protocol or a repo with no repo card, so git asks its next helper", async () => {
    for (const input of [
      "protocol=https\nhost=gitlab.com\npath=owner/site.git\n",
      "protocol=http\nhost=github.com\npath=owner/site.git\n",
    ]) {
      expect(await cli(["git-cred", "get"], input, mint)).toBe(EXIT.ok);
      expect(server!.calls).toEqual([]);
      await server!.close();
    }
    // A card of another kind with the same field does not count.
    expect(await cli(["git-cred", "get"], "protocol=https\nhost=github.com\npath=owner/app\n", mint)).toBe(
      EXIT.ok,
    );
    expect(server!.calls.map((call) => call.path)).toEqual(["/op/state.read"]);
    expect(out).toBe("");
  });

  it("says how to send the repo path when git sends none", async () => {
    expect(await cli(["git-cred", "get"], "protocol=https\nhost=github.com\n", mint)).toBe(EXIT.ok);
    expect(err.at(-1)).toContain("useHttpPath true");
    expect(out).toBe("");
  });

  it("keeps nothing on store and erase", async () => {
    for (const action of ["store", "erase"]) {
      expect(await cli(["git-cred", action], "protocol=https\nhost=github.com\npassword=x\n", mint)).toBe(
        EXIT.ok,
      );
      expect(server!.calls).toEqual([]);
      await server!.close();
    }
  });

  it("exits 3 with the /ask link when the token waits for approval", async () => {
    expect(
      await cli(["git-cred", "get"], "protocol=https\nhost=github.com\npath=owner/site\n", () => ask("a1")),
    ).toBe(EXIT.asked);
    expect(err.at(-1)).toContain("/ask/a1");
  });
});

describe("the git credential request", () => {
  it("reads key=value lines up to the first blank line", () => {
    expect(credentialRequest("protocol=https\r\nhost=github.com\n\npath=late\n")).toEqual({
      protocol: "https",
      host: "github.com",
    });
  });

  it("names owner/repo without .git and further path segments", () => {
    const of = (path: string) => githubRepoOf({ protocol: "https", host: "GitHub.com", path });
    expect(of("o/r.git")).toBe("o/r");
    expect(of("/o/r.git/info/refs")).toBe("o/r");
    expect(of("o")).toBeNull();
    expect(of("o/.git")).toBeNull();
  });
});
