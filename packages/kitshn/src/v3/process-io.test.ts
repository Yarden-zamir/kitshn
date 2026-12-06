import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { CliError } from "../cli-error.ts";
import { writeTo } from "./process-io.ts";

describe("processIo", () => {
  it("fails a write to a reader that went away (EPIPE) with a CliError, not a crash", async () => {
    const closed = new Writable({
      write: (_chunk, _encoding, done) => done(Object.assign(new Error("write EPIPE"), { code: "EPIPE" })),
    });
    const write = writeTo(closed);
    await expect(write(new Uint8Array([1]))).rejects.toBeInstanceOf(CliError);
    await expect(write(new Uint8Array([2]))).rejects.toThrow("the local output closed");
  });
});
