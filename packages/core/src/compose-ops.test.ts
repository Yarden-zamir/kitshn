import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { renderAsk } from "./ask.ts";
import {
  composeOps,
  DeployMetaSchema as DeployMeta,
  type ComposeOpName,
  type ComposeOpRequest,
} from "./compose-ops.ts";
import { JOB_KINDS } from "./jobs.ts";

/** One input per op with only what a client must send. A new op fails to compile here until it has a sample. */
const samples = {
  "compose.restart": { cardId: "app" },
  "compose.rollback": { cardId: "app" },
  "deploy.redeploy": { cardId: "app" },
} satisfies { [K in ComposeOpName]: ComposeOpRequest<K> };

describe("compose op contracts", () => {
  it("decodes a minimal input of every op and renders its Ask without optional parts", () => {
    expect(Object.keys(composeOps).toSorted()).toEqual(Object.keys(samples).toSorted());
    for (const name of Object.keys(samples) as ComposeOpName[]) {
      const op = composeOps[name];
      const input = Schema.decodeUnknownSync(op.input as Schema.Decoder<Record<string, unknown>>)(
        samples[name],
      );
      expect(renderAsk(op.ask, input, { card: '"Shop" (app)' })).not.toContain("{");
    }
  });

  it("hides the env values of a rollback in its Ask", () => {
    const text = renderAsk(
      composeOps["compose.rollback"].ask,
      { cardId: "app", releaseTag: "20261207120000-abc1234", env: { TOKEN: "s3cret" } },
      { card: "app" },
    );
    expect(text).toBe("roll app back to the release 20261207120000-abc1234");
    expect(text).not.toContain("s3cret");
  });

  it("refuses a release tag that cannot be part of a Docker image tag", () => {
    const decode = Schema.decodeUnknownSync(composeOps["compose.rollback"].input);
    expect(() => decode({ cardId: "app", releaseTag: "../etc" })).toThrow();
    expect(() => decode({ cardId: "app", releaseTag: "A".repeat(3) })).toThrow();
  });

  it("keeps only full digests and short or full commits in a release record", () => {
    const meta = {
      releaseTag: "20261207120000-abc1234",
      previousReleaseTag: null,
      commit: "abc1234",
      imageDigest: `sha256:${"a".repeat(64)}`,
      strategy: "blue-green",
      slot: "g",
      retainedReleases: ["20261207120000-abc1234"],
    };
    expect(Schema.decodeUnknownSync(DeployMeta)(meta)).toEqual(meta);
    expect(() => Schema.decodeUnknownSync(DeployMeta)({ ...meta, imageDigest: "sha256:abc" })).toThrow();
  });

  it("records rollback and restart as job kinds", () => {
    expect(JOB_KINDS).toContain("rollback");
    expect(JOB_KINDS).toContain("restart");
  });
});
