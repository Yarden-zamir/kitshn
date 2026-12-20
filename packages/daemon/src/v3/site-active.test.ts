import { describe, it } from "vitest";
import { EVERYONE_MEMBER_ID, type MemberId } from "@kitshn/core/client";
import {
  testConfig,
  scenarios,
  checkSite,
  checkDiskQuotas,
  checkCompoundIndexes,
} from "../../../edge/test/site-conformance.ts";
import { MachineSiteBackend, serveActive } from "./plugins/site-active.ts";
import { C, tempFolder } from "./testkit.ts";

describe("Bun Active Site", () => {
  it("upgrades quota accounting and rolls back a failed import", async () => {
    const directory = tempFolder();
    await checkDiskQuotas(async () => new MachineSiteBackend(directory, C("board")));
  });

  it("returns the same pages with and without a compound index across value types", () => {
    checkCompoundIndexes(new MachineSiteBackend(tempFolder(), C("board")).data);
  });

  it.each(scenarios)("applies the shared policy to $identity", async (scenario) => {
    const cardId = C("demo");
    const backend = new MachineSiteBackend(tempFolder(), cardId);
    const { identity, level } = scenario;
    const anonymous = identity === "anonymous";
    const leafId = anonymous ? EVERYONE_MEMBER_ID : (identity as MemberId);
    const origin = "https://board.example.com";
    try {
      await checkSite(scenario, (path, init) =>
        serveActive(
          new Request(origin + path, {
            ...init,
            headers: { ...Object.fromEntries(new Headers(init.headers)), origin },
          }),
          {
            kind: "site",
            config: testConfig,
            cardId,
            paused: false,
            everyoneLevel: anonymous ? "view" : null,
            everyoneUses: false,
            logins: { plain: true, passkey: false },
            caller: {
              signedIn: !anonymous,
              principalId: anonymous ? null : leafId,
              leafId,
              name: null,
              kind: anonymous ? "everyone" : "person",
              sets: [],
              level,
              passkeyLevel: level,
              passkey: false,
            },
          },
          backend,
        ),
      );
    } finally {
      backend.close();
    }
  });
});
