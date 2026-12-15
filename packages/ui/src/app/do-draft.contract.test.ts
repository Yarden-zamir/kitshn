// @vitest-environment node
import { importDoDraft } from "@kitshn/core/client";
import { describe, expect, it } from "vitest";
import { validateCommand } from "../../../kitshn/src/v3/grammar.ts";

describe("the map's do subset", () => {
  it("passes the real argument grammar in both binaries, including the bound server", () => {
    const actions = {
      read: { title: "Read", level: "use" },
      set: {
        title: "Set",
        level: "use",
        params: {
          item: { type: "enum", values: ["Jo's 梨"] },
          count: { type: "int", min: 0, max: 10 },
          sync: { type: "enum", values: ["false", "true"] },
        },
      },
    };
    const visible = {
      cards: [
        { id: "list", title: "List", roomId: "home", placeId: null, look: "app", configs: { actions } },
      ],
      rooms: [],
    };
    for (const command of [
      "kitshn do list read --detach",
      `kitshn do list set item="Jo's 梨" count=0 sync=false --detach`,
    ]) {
      const result = importDoDraft(command, "https://cloud.example.test", visible);
      expect(result.ok).toBe(true);
      if (result.ok)
        for (const scope of ["app", "daemon"] as const)
          expect(validateCommand(result.argv, scope)).toBeNull();
    }
  });
});
