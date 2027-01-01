// What a request changes for other people is for whoever decides about it. Whoever only waits reads what they sent and how
// it stands: no line, no name and no number, by any way and at any time.
import { KITSHN_ROOM_ID } from "@kitshn/core";
import { expect } from "vitest";
import { addMemberEdge, putMember, putRoom } from "../src/v3/db/store.ts";
import { approval, scenario, type Fixture } from "./two-approvals.ts";

const DAY = 24 * 60 * 60 * 1000;
const ids = ["4f1c", "9a2e", "b7d3", "c05a", "d411", "e9b8", "f6c2"].map(
  (start) => `${start}0000-0000-4000-8000-000000000000`,
);
/** A group with so many people whom the asker does not see, and its share of the Folder Bed. */
function hide(f: Fixture, size: number, targetId = "bed") {
  putMember(f.sql, { kind: "set", id: "group", body: { name: "Hidden Group" } });
  for (const [n, id] of ids.slice(0, size).entries()) {
    const login = { verifier: "person", externalId: `hidden${n}@example.com` } as const;
    putMember(f.sql, { kind: "leaf", id, ...login, body: { name: `Hidden ${n}` } });
    addMemberEdge(f.sql, "group", id);
  }
  putRoom(f.sql, { id: "bed", name: "Bed", parentRoomId: "garden" });
  f.changed();
  f.shareAll([{ id: "groups", targetId, who: "group", requirements: [] }]);
}
type Asker = {
  readonly who: string;
  readonly send: (f: Fixture, op: string, input: unknown) => Promise<any>;
};
const ASKERS: Readonly<Record<string, Asker>> = {
  "a person": { who: "kim", send: (f, op, input) => f.own("kim", op, input) },
  "an agent": { who: "bot", send: (f, op, input) => f.op("bot", op, input) },
};
const share = { wireId: null, ops: null, endsAt: null, asks: null, needsPasskey: false };
const SHARES = "a share of a card with a group";
const CALLS: Readonly<Record<string, (f: Fixture, size: number) => Promise<readonly [string, object]>>> = {
  "a move": async (f, size) => {
    hide(f, size);
    return ["card.move", { cardId: "app", toRoomId: "bed" }];
  },
  "a Folder that goes": async (f, size) => {
    hide(f, size);
    return ["room.delete", { roomId: "bed" }];
  },
  "an Undo": async (f, size) => {
    hide(f, size);
    const { data } = await f.own("owner", "wire.delete", { wireId: "groups" });
    return ["change.undo", { changeId: data.changeId }];
  },
  [SHARES]: async (f, size) => {
    hide(f, size);
    return ["wire.set", { ...share, targetKind: "card", targetId: "app", who: "group", level: "use" }];
  },
  "somebody out of a group": async (f, size) => {
    hide(f, size);
    return ["member.set", { kind: "set", memberId: "group", remove: ids.slice(0, size) }];
  },
  "a code for a machine": async (f, size) => {
    hide(f, size, "garden");
    return ["machine.join", { roomId: "garden" }];
  },
};
/** Every way to read a request, or about one. */
async function reads(f: Fixture, { who, send }: Asker, id: string): Promise<Record<string, string>> {
  const get = async (path: string, headers: Record<string, string> = {}) => {
    const response = await f.post(who, path, null, headers, "GET");
    return `${response.status} ${await response.text()}`;
  };
  const say = async (answer: Promise<unknown>) => JSON.stringify(await answer);
  return {
    "ask.read": await say(send(f, "ask.read", { askId: id })),
    "state.read": await say(send(f, "state.read", {})),
    "the request": await get("/api/asks/" + id),
    Activity: await get("/api/history"),
    "Activity, searched": await get("/api/history?q=Bed"),
    "a tool of MCP": await say(f.mcp(who, "ask.read", { askId: id }, who !== "bot")),
    ...(who === "bot"
      ? {}
      : {
          "the map": await get("/api/state", { "Kitshn-Identity": "1" }),
          Inbox: await say(f.identity(who, "inbox", {})),
          "Inbox, opened": await say(f.identity(who, "inbox", { opened: id })),
        }),
  };
}

for (const [asker, by] of Object.entries(ASKERS))
  for (const [what, prepare] of Object.entries(CALLS))
    for (const size of [1, 7])
      for (const end of ["taken back", "denied", "expired", "done"] as const)
        scenario(`${asker} asks for ${what}, with ${size} hidden: ${end}`, async (f) => {
          f.shareAll([
            { id: "asks", targetId: KITSHN_ROOM_ID, who: by.who, requirements: [approval("owner")] },
          ]);
          const [op, input] = await prepare(f, size);
          const first = await by.send(f, op, input);
          expect(first.askId, JSON.stringify(first)).toBeDefined();
          const page = (await f.view("owner", first.askId))!;
          const found = new Set<string>();
          /** A way that did not answer proves nothing. */
          const silent = new Set<string>();
          const look = (where: string, text: string) => {
            // Whoever shares with a group names it, and reads its name on that change of their own.
            const words = what === SHARES ? ["Hidden 0", "Hidden 6"] : ["Hidden"];
            for (const word of [...words, "hidden0", ...ids, ...page.effects])
              if (text.includes(JSON.stringify(word).slice(1, -1)))
                found.add(
                  `${where}: ${word} in ${text.slice(Math.max(0, text.indexOf(word) - 130), text.indexOf(word) + 60)}`,
                );
            if (/\d+ (people|persons|more)\b/.test(text)) found.add(`${where}: a number`);
          };
          const all = async (when: string) => {
            for (const [where, text] of Object.entries(await reads(f, by, first.askId))) {
              // After a week only the kept page is left, and these two read the request itself.
              const gone = when === "a week later" && ["ask.read", "the request"].includes(where);
              if (!gone && !/^200 |"ok":true|"result":|"requests":/.test(text))
                silent.add(`${when}, ${where}: ${text.slice(0, 120)}`);
              look(`${when}, ${where}`, text);
            }
          };
          look("the answer", JSON.stringify(first));
          look("the same call again", JSON.stringify(await by.send(f, op, input)));
          await all("open");
          if (end === "taken back")
            look("take back", JSON.stringify(await by.send(f, "ask.cancel", { askId: first.askId })));
          if (end === "denied") {
            const row = page.rows.find(({ actions }) => actions.includes("deny"))!;
            const response = { requestId: first.askId, rowId: row.id, nonce: row.nonce, action: "deny" };
            expect(await f.identity("owner", "respond", { response })).toEqual({ accepted: true });
          }
          if (end === "expired") f.advance(DAY + 60_000);
          if (end === "done") {
            expect(await f.approve("owner", first.askId)).toEqual({ accepted: true });
            await all("approved");
            look("the call after the yes", JSON.stringify(await by.send(f, op, input)));
            await f.settle();
          }
          const again = () => ["kim", "owner"].forEach((who) => f.newLogin(who));
          again();
          await all(end);
          f.advance(8 * DAY);
          await f.settle();
          again();
          await all("a week later");
          // The page has to say something about them, or nothing can come out.
          const empty = page.effects.some((text) => /Hidden|\d+ (people|more)/.test(text))
            ? []
            : page.effects;
          expect({ empty, silent: [...silent], found: [...found] }).toEqual({
            empty: [],
            silent: [],
            found: [],
          });
        });

/** Calls that kitshn refuses, while people are there whom the asker does not see. */
const REFUSED: Readonly<Record<string, readonly [string, object]>> = {
  "a move to where they have nothing": ["card.move", { cardId: "app", toRoomId: "shed" }],
  "a share for somebody hidden of more than they have": [
    "wire.set",
    { ...share, targetKind: "room", targetId: "shed", who: "group", level: "control" },
  ],
  "a Folder that is not empty": ["room.delete", { roomId: "bed" }],
  "a card that is not there": ["card.move", { cardId: "nothing", toRoomId: "bed" }],
  "an Undo of what was undone": ["change.undo", { changeId: "1" }],
  "the end of somebody hidden": ["member.delete", { memberId: ids[0] }],
};
for (const [asker, by] of Object.entries(ASKERS))
  for (const [what, [op, input]] of Object.entries(REFUSED))
    scenario(`${asker} reads nobody hidden where kitshn refuses ${what}`, async (f) => {
      hide(f, 7);
      // Only the group could say yes, and some of them gain by it.
      f.shareAll([{ id: "asks", targetId: "garden", who: by.who, requirements: [approval("group")] }]);
      const { data } = await f.own("owner", "card.move", { cardId: "app", toRoomId: "bed" });
      await f.own("owner", "change.undo", { changeId: data.changeId });
      await f.own("owner", "card.move", { cardId: "site", toRoomId: "bed" });
      const answer = await by.send(f, op, input);
      const text = JSON.stringify(answer);
      expect(answer.ok, text).toBe(false);
      expect(answer.askId, text).toBeUndefined();
      expect(text).not.toMatch(/Hidden|hidden\d|\d+ (people|persons|more)\b/);
    });
