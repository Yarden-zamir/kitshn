import { describe, expect, it } from "vitest";
import { renderAsk } from "./ask.ts";
import { decodeExecOpInput, execOpNames, execOps, type ExecOpName, type ExecOpRequest } from "./exec-ops.ts";

const key = "a".repeat(43);
/** One input per op, with only what a client must send. A new op fails to compile here until it has a sample. */
const samples = {
  "exec.run": { cardId: "box", argv: ["ls", "-la"] },
  "exec.ssh": { cardId: "box", sshPublicKey: "ssh-ed25519 AAAAC3Nz me@laptop", key },
  "exec.forward": { cardId: "box", port: 5432, key },
  "exec.ssh_key": { cardId: "box", purpose: "ssh-auth" },
  "action.run": { cardId: "app", action: "restart" },
  "ports.connect": { cardId: "mc", key },
  "jobs.list": { cardId: "box" },
  "jobs.get": { cardId: "box", jobId: "j1" },
  "jobs.output": { cardId: "box", jobId: "j1" },
  "jobs.attach": { cardId: "box", jobId: "j1", key },
  "jobs.stop": { cardId: "box", jobId: "j1" },
  "place.update": { cardId: "box", jobIds: ["j1"] },
} satisfies { [K in ExecOpName]: ExecOpRequest<K> };

/** What the Worker fills besides the input: the card, for `exec.ssh` the daemon's user, for an Action its name and argv. */
const context = (name: ExecOpName): Record<string, string> => ({
  card: '"Pi" (box)',
  ...(name === "exec.ssh" ? { user: "kitshn" } : {}),
  ...(name === "place.update" ? { work: "1 open terminal" } : {}),
  ...(name === "action.run" ? { action: "restart", argv: "docker compose restart web" } : {}),
});

describe("exec op contracts", () => {
  it("decodes a minimal input of every op and renders its Ask from it", () => {
    expect(execOpNames.toSorted()).toEqual(Object.keys(samples).toSorted());
    for (const name of execOpNames) {
      const input = decodeExecOpInput(name, samples[name]) as Record<string, unknown>;
      const ask = execOps[name].ask;
      if (ask !== undefined) expect(() => renderAsk(ask, input, context(name)), name).not.toThrow();
    }
  });

  it("fills the run defaults, so the Ask names every field that it binds", () => {
    const input = decodeExecOpInput("exec.run", samples["exec.run"]);
    expect(input).toEqual({ ...samples["exec.run"], cwd: null, env: {}, secrets: [], stdin: false });
    const run = execOps["exec.run"].ask!;
    // The Worker names the variables, never their values.
    expect(
      renderAsk(run, { ...input, env: { TOKEN: "s3cret" } }, { ...context("exec.run"), envNames: "TOKEN" }),
    ).toBe('run ls -la on "Pi" (box), with the variables TOKEN');
    expect(
      renderAsk(
        run,
        { ...input, cwd: "/srv", secrets: ["db", "s3"], stdin: true },
        { ...context("exec.run"), envNames: "" },
      ),
    ).toBe('run ls -la in /srv on "Pi" (box), with the stores db s3, with stdin');
  });

  it("takes no caller variables for an Action: it gets them only from its stores", () => {
    expect(
      decodeExecOpInput("action.run", { ...samples["action.run"], env: { A: "1" } } as never),
    ).not.toHaveProperty("env");
  });

  it("refuses inputs that break a contract", () => {
    const bad: [ExecOpName, unknown][] = [
      ["exec.run", { cardId: "box", argv: [] }],
      ["exec.run", { cardId: "box", argv: [""] }],
      ["exec.run", { cardId: "box", argv: ["ls"], env: { "BAD-NAME": "x" } }],
      ["exec.run", { cardId: "box", argv: ["ls"], secrets: ["s", "s"] }],
      ["exec.run", { cardId: "box", argv: ["ls"], timeoutMs: 10 * 60_000 }],
      ["exec.run", { cardId: "box", argv: ["ls"], key: "short" }],
      ["exec.ssh", { ...samples["exec.ssh"], user: "Root" }],
      ["exec.ssh", { ...samples["exec.ssh"], sshPublicKey: "ssh-ed25519 AAAA\nssh-rsa BBBB" }],
      ["exec.forward", { ...samples["exec.forward"], port: 0 }],
      ["action.run", { cardId: "app", action: "Restart" }],
      ["action.run", { cardId: "app", action: "restart", params: { n: 1.5 } }],
      ["action.run", { cardId: "app", action: "restart", params: { "-n": 1 } }],
      ["jobs.output", { cardId: "box", jobId: "j1", from: { out: -1, err: 0 } }],
    ];
    for (const [name, input] of bad)
      expect(() => decodeExecOpInput(name, input), JSON.stringify(input)).toThrow();
  });
});
