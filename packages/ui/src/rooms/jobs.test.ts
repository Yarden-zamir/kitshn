import { PLACE_EDGE_ID, type CardId } from "@kitshn/core/client";
import { describe, expect, it } from "vitest";
import { jobMachine } from "./jobs.ts";

describe("jobMachine", () => {
  it("names the machine of a Job, and none for an http Action that ran in kitshn (place-edge)", () => {
    expect(jobMachine({ placeId: "pi" as CardId })).toBe("pi");
    expect(jobMachine({ placeId: PLACE_EDGE_ID })).toBeNull();
    expect(jobMachine({ placeId: null })).toBeNull();
  });
});
