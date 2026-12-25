// The real ssh and git, against the agent of the command line with an approved key. The keys are made here. The sshd
// talks over a pipe (`sshd -i`), so nothing listens on a port, and no key or agent of this computer takes part.
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { base64Of, bytesOfBase64, fingerprintOf, publicKeyLine } from "../ssh-agent.ts";
import { keyBlobOf, signEd25519 } from "../ssh-key.ts";
import { runCli } from "./cli.ts";
import { fakeKitshn, refuse, run, type FakeKitshn } from "./testkit.ts";

const SSHD = "/usr/sbin/sshd";
const key = generateKeyPairSync("ed25519").privateKey;
const keyBlob = keyBlobOf(key);
const fingerprint = await fingerprintOf(keyBlob);
let server: FakeKitshn | undefined;
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ksr-"));
  for (const name of ["key.pub", "authorized"])
    writeFileSync(join(dir, name), `${publicKeyLine(keyBlob, "throwaway")}\n`, { mode: 0o600 });
});
afterEach(async () => {
  await server?.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Runs `script` with the agent, while kitshn signs only for `approved`. Answers its exit code and its output. */
async function withAgent(approved: "ssh-auth" | "sshsig" | null, script: string) {
  server = await fakeKitshn((call) => {
    if (call.path === "/op/state.read")
      return run({
        places: [{ placeId: "place-1", name: "home", connected: true }],
        cards: [],
        myAsks: [],
        asksToAnswer: [],
        zone: "example.com",
      });
    if (call.path === "/op/exec.ssh_key")
      return run({
        keyBlob: base64Of(keyBlob),
        comment: "throwaway",
        fingerprint,
        endsAt: Date.now() + 900_000,
      });
    const { purpose, data } = call.input as { purpose?: string; data: string };
    if (call.path !== "/op/ssh-agent.sign" || purpose !== approved) return refuse("Nobody approved this.");
    return run({ signature: base64Of(signEd25519(key, bytesOfBase64(data))) });
  });
  const code = await runCli(
    [
      "ssh-agent",
      "--target",
      "home",
      "--for",
      approved === "sshsig" ? "sign" : "login",
      "--",
      "sh",
      "-c",
      `cd "$HOME" && { ${script}; } > out 2>&1`,
    ],
    {
      env: {
        KITSHN_SERVER: server.url,
        KITSHN_TOKEN: "id:secret",
        PATH: process.env["PATH"],
        HOME: dir,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
      cwd: dir,
      out: () => {},
      err: () => {},
      write: () => {},
      sleep: async () => {},
      onSignal: () => () => {},
    },
  );
  return { code, out: readFileSync(join(dir, "out"), "utf8") };
}

it.skipIf(!existsSync(SSHD))(
  "ssh logs in with an approved key, and not without",
  async () => {
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(dir, "host")]);
    const config = {
      HostKey: join(dir, "host"),
      AuthorizedKeysFile: join(dir, "authorized"),
      StrictModes: "no",
      PidFile: "none",
      PasswordAuthentication: "no",
      KbdInteractiveAuthentication: "no",
    };
    const lines = Object.entries(config).map(([name, value]) => `${name} ${value}\n`);
    writeFileSync(join(dir, "sshd_config"), lines.join(""));
    const options = [
      "UserKnownHostsFile=/dev/null",
      "StrictHostKeyChecking=no",
      "IdentityFile=none",
      "BatchMode=yes",
      `ProxyCommand=${SSHD} -i -f ${dir}/sshd_config`,
    ];
    // Without root, sshd may open no session after the login. ssh itself says that the server took the key.
    const ssh = `ssh -v -F /dev/null ${options.map((each) => `-o "${each}"`).join(" ")} ${userInfo().username}@throwaway true`;
    expect((await withAgent("ssh-auth", ssh)).out).toContain("Authenticated to throwaway");
    await server?.close();
    const refused = await withAgent(null, ssh);
    expect(refused.out).toContain("Permission denied (publickey)");
    expect(refused.out).not.toContain("Authenticated to");
    expect(refused.code).toBe(255);
  },
  30_000,
);

it("git signs a commit with an approved key, and makes none without", async () => {
  const settings = ["user.name=a", "user.email=a@b", "gpg.format=ssh", "user.signingkey=../key.pub"];
  const commit = `git init -q r && cd r && git ${settings.map((each) => `-c ${each}`).join(" ")} commit -q --allow-empty -S -m one`;
  const approved = await withAgent("sshsig", `${commit} && git cat-file commit HEAD`);
  expect(approved.out).toContain("BEGIN SSH SIGNATURE");
  expect(approved.code).toBe(0);
  await server?.close();
  rmSync(join(dir, "r"), { recursive: true });
  expect((await withAgent("ssh-auth", commit)).code).not.toBe(0);
}, 30_000);
