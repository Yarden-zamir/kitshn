import { expect, it } from "vitest";
import { probeFacts } from "./facts.ts";
import type { Ran } from "./run.ts";

const probe = (ran: Partial<Ran>) =>
  probeFacts(
    { run: async () => ({ code: null, stdout: "", stderr: "", ...ran }), stream: async () => null },
    { platform: "darwin", arch: "x64" },
  );

it("says no only where Docker is not there, and nothing while it does not answer", async () => {
  expect(await probe({ code: 0, stdout: "29.1.0\n" })).toEqual({ docker: true, gpu: false });
  expect(await probe({})).toEqual({ docker: false, gpu: false });
  // Else a machine that builds would leave `place:docker`, and the next build would not find it.
  await expect(probe({ timedOut: true })).rejects.toThrow("docker did not answer");
});
