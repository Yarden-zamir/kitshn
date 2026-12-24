import { describe, expect, it } from "vitest";
import { said } from "./ask-inputs.ts";
import { hostAccessText, newAppPage, type NewApp } from "./new-app.ts";
import { M } from "./testkit.ts";

const names = {
  card: (id: string) => said`${id}`,
  room: (id: string) => said`${id}`,
  spends: () => false,
  onMachine: () => false,
  // Nobody may see kim.
  member: (id: string) => said`${id === "kim" ? id : id.toUpperCase()}`,
};
const page = (app: Partial<NewApp>) =>
  newAppPage(
    {
      roomId: "sites",
      openRoom: false,
      inherited: [],
      wires: [],
      hostAccess: [],
      unguarded: false,
      proxies: [],
      env: [],
      ...app,
    },
    names,
  );

describe("the page of a new app", () => {
  it("says nothing about what the app does not have", () => {
    expect(page({})).toEqual({ opens: [], reaches: [], gets: [] });
  });
  it("names who gets in through the Room with their level, and counts whom it may not name", () => {
    const people = (ids: string[]) =>
      ids.map((id) => ({ id: M(id), level: "view", limited: id === "rob" }) as const);
    const text = (ids: string[]) => page({ inherited: people(ids) }).gets.map((each) => each.text);
    expect(text(["jo", "kim"])).toEqual(["Who gets in through its Room: JO (view), 1 more."]);
    expect(text(["rob"])).toEqual(["Who gets in through its Room: ROB (view, limited)."]);
    const many = text(Array.from({ length: 25 }, (_, at) => `p${at}`))[0]!;
    expect(many).toContain("P19 (view), 5 more.");
    expect(many).not.toContain("P20");
  });
  it("puts each exact host setting behind its words, and never takes one for words of kitshn", () => {
    expect(hostAccessText("bind:/data/media").text).toBe("Mounts a folder of the machine (bind:/data/media)");
    expect(hostAccessText("network_mode").text).toContain("(network_mode)");
    expect(hostAccessText("services.web.new: Safe setting").text).toBe(
      'The host setting "services.web.new: Safe setting"',
    );
    expect(hostAccessText("constructor").text).toBe("The host setting constructor");
  });
});
