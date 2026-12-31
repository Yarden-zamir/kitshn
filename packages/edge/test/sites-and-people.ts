// Two Sites, a server and a small group, for tests of what people read before they say yes.
import { addMemberEdge, putCard, putMember, putRoom, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import type { Fixture } from "./identity-login.ts";

export const at = (id: string, who: string, targetId: string, more: object = {}) => ({
  id,
  who,
  targetKind: targetId === "garden" || targetId === "shed" ? "room" : "card",
  targetId,
  level: "view",
  ops: null,
  endsAt: null,
  ...more,
});
/** Two sites, a server without a website, and the group Team of ann and ben. */
export function start(f: Fixture) {
  putRoom(f.sql, { id: "shed", name: "Shed", parentRoomId: null });
  for (const id of ["one", "two"])
    putCard(f.sql, {
      ...card(id, {
        roomId: "garden",
        capabilities: { workload: { driver: "site", hostname: id + ".example.com" } },
      }),
      name: "Site " + id,
    });
  putCard(f.sql, card("machine", { capabilities: { place: {} } }));
  putCard(f.sql, {
    ...card("server", {
      placeId: "machine",
      roomId: "garden",
      capabilities: { workload: { driver: "compose", mesh: { port: 8080 } } },
    }),
    name: "Server",
  });
  for (const id of ["ann", "ben"]) person(f, id);
  putMember(f.sql, { id: "team", kind: "set", body: { name: "Team" } });
  for (const id of ["ann", "ben"]) addMemberEdge(f.sql, "team", id);
}
export const person = (f: Fixture, id: string) =>
  putMember(f.sql, {
    id,
    kind: "leaf",
    verifier: "person",
    externalId: id + "@example.com",
    body: { name: id },
  });
export const has = (f: Fixture, id: string, who: string, targetId: string, more: object = {}) =>
  putWire(f.sql, { ...at(id, who, targetId), asks: null, needsPasskey: false, ...more } as never);
