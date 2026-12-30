import "./old-approvals.ts";
import { UNSEEN_RECIPIENT } from "@kitshn/core/client";
import { expect, it } from "vitest";
import { access } from "../../kitshn/src/v3/access-cli.ts";
import { opClient, type Fetch } from "../../kitshn/src/v3/client.ts";
import { AskedError, EXIT, UsageError } from "../../kitshn/src/v3/common.ts";
import { ready } from "../../kitshn/src/v3/ready.ts";
import { putCard, putMember, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import {
  ana,
  bob,
  pending,
  respond,
  robot,
  seed,
  send,
  SHOP,
  view,
  wireRepo,
  wiresOfRepo,
} from "./new-app.ts";
import { inDb, wire } from "./kernel.ts";

/** The robot may ask ana for shares of the card `menu`, and sees no repository. */
async function map() {
  const object = await seed();
  await wireRepo(object, "w-shop", { targetId: "team", level: "view" });
  await inDb(object, (sql) => {
    putCard(sql, card("menu", { roomId: "deployments", name: "Menu" }));
    putWire(sql, wire("w-robot", { targetKind: "card", targetId: "menu", who: "robot", asks: "ana" }));
    for (const id of ["m-1", "m-2"]) putMember(sql, { id, kind: "set", body: { name: "Twins" } });
  });
  return object;
}
/** One command of the CLI without its argument parser, which workerd cannot run. */
async function cli(
  object: string,
  command: "grant" | "ready",
  member: string,
  who: object = robot,
  preview = false,
) {
  const said: string[] = [];
  const say = (text: string) => void said.push(text);
  const io = { env: {}, cwd: "/", out: say, err: say, write: () => {} };
  const fetch: Fetch = (url, init) => send(object, who, url.pathname, { ...init, redirect: "manual" });
  const mcp = { server: "https://kit.example.com", credentials: async () => ({}), fetch };
  const client = opClient(mcp.server, mcp.credentials, fetch);
  const flags = { level: "control", op: ["cf-app.deploy"], permanent: true, preview };
  const run =
    command === "ready"
      ? ready(client, mcp, io, ["wire.set", "menu", member], flags)
      : access(client, mcp, io, ["grant", "menu", member], flags, async () => {
          throw new Error("It waits for no approval");
        });
  const code = await run.catch((error: Error) => {
    say(error.message);
    return error instanceof AskedError ? EXIT.asked : error instanceof UsageError ? EXIT.usage : EXIT.failed;
  });
  return { code, said: said.join("\n") };
}

it("asks for a share for a repository that the caller does not see, and makes it after the yes", async () => {
  const object = await map();
  const grant = () => cli(object, "grant", "repo:Acme/Shop");
  const preview = await cli(object, "grant", "repo:Acme/Shop", robot, true);
  expect(preview.code, preview.said).toBe(0);
  expect(preview.said).toContain(UNSEEN_RECIPIENT);
  expect(await pending(object)).toEqual([]);

  const asked = await grant();
  expect(asked.code, asked.said).toBe(3);
  expect(asked.said).toContain(UNSEEN_RECIPIENT);
  const [askId] = await pending(object);
  expect(asked.said).toContain(`/ask/${askId}`);
  expect(JSON.stringify(await view(object, askId!))).toContain(SHOP);

  expect(await respond(object, askId!)).toMatchObject({ ok: true });
  const made = await grant();
  expect(made.code, made.said).toBe(0);
  expect(made.said).toContain("Shared. You do not see this recipient, so your own view does not show it.");
  expect(await wiresOfRepo(object)).toEqual(["card:menu control cf-app.deploy", "room:team view all"]);
});

it("shares with a hidden repository at once for somebody who controls the card, and verifies it", async () => {
  const object = await map();
  await inDb(object, (sql) =>
    putWire(sql, wire("w-bob", { targetKind: "card", targetId: "menu", who: "bob" })),
  );
  const { code, said } = await cli(object, "grant", SHOP, bob);
  expect(code, said).toBe(0);
  expect(said).toContain(UNSEEN_RECIPIENT);
  expect(said).toContain("Verified the Wire");
});

it("refuses an unknown repository, a part of a name and a name of two Members, and asks nobody", async () => {
  const object = await map();
  for (const [who, reason] of [
    ["repo:acme/nothing", "No Member repo:acme/nothing. The first deploy of a repository registers it."],
    ["repo:acme", "repo:owner/name"],
    ["acme/shop", "repo:owner/name"],
    ["shop", "repo:owner/name"],
  ] as const) {
    const { code, said } = await cli(object, "grant", who);
    expect(code, said).toBe(1);
    expect(said).toContain(reason);
  }
  const twins = await cli(object, "grant", "Twins", ana);
  expect(twins).toMatchObject({ code: 2, said: expect.stringContaining("m-1, m-2") });
  expect(await pending(object)).toEqual([]);
});

it("says in kitshn ready what will happen, with one answer for a hidden and an unknown recipient", async () => {
  const object = await map();
  const check = (who: string) => cli(object, "ready", who);
  const hidden = await check(SHOP);
  expect(hidden.said).toContain("Approval required · ");
  expect(hidden.said).toContain(UNSEEN_RECIPIENT);
  expect(await check("repo:acme/nothing")).toEqual(hidden);
  expect(await pending(object)).toEqual([]);
});
