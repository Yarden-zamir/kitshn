// A new app that runs as a service: whoever may start it on its machine counts too. And a new app of a person without a
// login of kitshn, whose shares can need a passkey.
import { describe, expect } from "vitest";
import { addMemberEdge, putCard, putMember } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { type Fixture, approval, scenario } from "./two-approvals.ts";

const both = [approval("jo"), approval("kim")];
const machine = (f: Fixture, id: string) => {
  putCard(f.sql, card(id, { roomId: "shed", capabilities: { place: { name: id } } }));
  putMember(f.sql, {
    kind: "leaf",
    id: "m-" + id,
    verifier: "place",
    externalId: id,
    body: { name: id },
  } as never);
  addMemberEdge(f.sql, "label:deploy", "m-" + id);
};
const start = (f: Fixture, ...machines: string[]) => {
  f.unshare();
  f.sql.exec("DELETE FROM wires WHERE id='jo'");
  putMember(f.sql, {
    id: "ann",
    kind: "leaf",
    verifier: "person",
    externalId: "ann@example.com",
    body: { name: "Ann" },
  } as never);
  putMember(f.sql, { kind: "set", id: "label:deploy", body: { name: "Deploy machines" } } as never);
  for (const id of machines) machine(f, id);
  for (const who of ["jo", "kim"]) f.grant("garden", who, { id: who });
};
const ask = async (f: Fixture, driver = "service", who = "bot") => {
  f.changed();
  const hostnames = driver === "site" ? ["web.example.com"] : [];
  const answer = await f.op(who, "deploy.ensure_card", {
    cardId: "web",
    key: "app",
    driver,
    hostnames,
    suggest: { room: "Garden" },
  });
  if (!answer.askId) return answer.error?.message;
  return f.sql
    .exec<{ l: string }>(
      "SELECT json_extract(requirement,'$.label') l FROM request_rows WHERE parent=? ORDER BY l",
      answer.askId,
    )
    .toArray()
    .map(({ l }) => l);
};
describe("whom a service asks", () => {
  scenario("who approves what the service starts lends its machine", async (f) => {
    start(f, "attic");
    f.grant("garden", "bot", { id: "alone", asks: "ann" });
    f.grant("attic", "ann", { id: "ann-attic", targetKind: "card" });
    f.grant("attic", "bot", { id: "exec", targetKind: "card", ops: ["exec.*"], asks: "ann" });
    f.shareAll([{ id: "both", targetKind: "room", targetId: "garden", requirements: both }]);
    expect(await ask(f)).toEqual(["Ann", "jo", "kim"]);
  });
  for (const alone of [false, true])
    for (const machines of [["attic"], ["attic", "zoo"]])
      scenario(
        `several hold a whole service, ${machines.join()}${alone ? ", beside a share that asks one" : ""}`,
        async (f) => {
          start(f, ...machines);
          for (const who of ["jo", "kim"]) f.grant("attic", who, { id: who + "a", targetKind: "card" });
          if (alone) f.grant("garden", "bot", { id: "alone", asks: "ann" });
          if (machines.length > 1)
            f.grant("zoo", "bot", { id: "free", targetKind: "card", ops: ["deploy.*"] });
          f.shareAll([
            { id: "both", targetKind: "room", targetId: "garden", requirements: both },
            { id: "both2", targetKind: "card", targetId: "attic", requirements: both },
          ]);
          expect(await ask(f)).toEqual(["jo", "kim"]);
        },
      );
  scenario("nobody can say yes to what the service starts: refused, and no owner", async (f) => {
    start(f, "attic");
    f.grant("garden", "bot", { id: "alone", asks: "ann" });
    f.shareAll([{ id: "both", targetKind: "room", targetId: "garden", requirements: both }]);
    expect(await ask(f)).toContain("needs control on a machine that you do not see");
    expect(await ask(f)).not.toContain("attic");
  });
  scenario("a caller who needs nobody makes it at once", async (f) => {
    start(f, "attic");
    f.grant("garden", "bot", { id: "room" });
    f.grant("attic", "bot", { id: "machine", targetKind: "card" });
    expect(await ask(f)).toBeUndefined();
    expect(f.sql.exec("SELECT place_id p FROM cards WHERE id='web'").one()).toEqual({ p: "attic" });
    expect(f.requests()).toEqual([]);
  });
  scenario("the refusal names the machine where nobody may start it", async (f) => {
    start(f, "attic", "zoo");
    f.grant("garden", "bot", { id: "room" });
    f.grant("attic", "bot", { id: "deploys", targetKind: "card", ops: ["deploy.*"], asks: "ann" });
    f.grant("attic", "ann", { id: "ann-attic", targetKind: "card" });
    f.grant("zoo", "bot", { id: "starts", targetKind: "card", ops: ["exec.*"] });
    expect(await ask(f)).toContain("needs control on card:attic");
  });
  scenario("an open request keeps its machine when another one could take the app", async (f) => {
    start(f, "zoo");
    putCard(f.sql, card("attic", { roomId: "shed", capabilities: { place: { name: "attic" } } }));
    for (const who of ["jo", "kim"]) f.grant("zoo", who, { id: who + "z", targetKind: "card" });
    f.grant("zoo", "bot", { id: "free", targetKind: "card", ops: ["deploy.*"] });
    f.shareAll([
      { id: "both", targetKind: "room", targetId: "garden", requirements: both },
      { id: "both2", targetKind: "card", targetId: "zoo", requirements: both },
      { id: "both3", targetKind: "card", targetId: "attic", requirements: both },
    ]);
    expect(await ask(f)).toEqual(["jo", "kim"]);
    const place = () =>
      f.sql.exec("SELECT json_extract(projection,'$.review.place') p FROM request_operation_refs").toArray();
    expect(place()).toEqual([{ p: "zoo" }]);
    machine(f, "attic");
    for (const who of ["jo", "kim"]) f.grant("attic", who, { id: who + "a", targetKind: "card" });
    f.grant("attic", "bot", { id: "free2", targetKind: "card", ops: ["deploy.*"] });
    expect(await ask(f)).toEqual(["jo", "kim"]);
    expect(place()).toEqual([{ p: "zoo" }]);
  });
  for (const [asks, passkey] of [
    ["a", "b"],
    ["b", "a"],
  ] as const)
    scenario(
      `an owner is asked where the share with a passkey has the ${passkey === "a" ? "first" : "last"} ID`,
      async (f) => {
        start(f);
        f.sql.exec("DELETE FROM wires WHERE id='kim'");
        f.grant("garden", "kim", { id: asks, asks: "jo" });
        f.grant("garden", "kim", { id: passkey, needsPasskey: true });
        expect(await ask(f, "site", "kim")).toEqual(["an owner"]);
      },
    );
});
