// The settings of a Site can let strangers add rows, and its request says what they start with that.
import { expect, vi } from "vitest";
import { putCard } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { ConnectBridge } from "../src/v3/kernel/connect.ts";
import { machineOf, scenario } from "./two-approvals.ts";

const LINE =
  "public: Anyone on the internet can start the operation site.kv_get in kitshn, with a row that they add.";
for (const way of ["several approvers", "one"])
  scenario(`site.configure says what a new row starts, with ${way}`, async (f) => {
    vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dana");
    machineOf(f);
    f.grant("kitshn", "jo");
    if (way === "one") {
      f.unshare();
      f.grant("garden", "bot", { asks: "owner" });
    }
    const workload = { driver: "site", hostname: "site.example.com" };
    putCard(f.sql, card("site", { roomId: "garden", placeId: "place-edge", capabilities: { workload } }));
    f.shareWith("everyone", { id: "open", level: "view" });
    f.restart();
    f.changed();
    const handler = { kind: "op", op: "site.kv_get", input: { cardId: "site", key: "x" } };
    const where = { subject: "site", match: { collection: "inbox" } };
    const made = await f.op("owner", "subscriptions.create", { on: "site.submitted", where, handler });
    expect(made, JSON.stringify(made)).toMatchObject({ ok: true });
    const lines = async (active: object) => {
      const { askId } = await f.op("bot", "site.configure", { cardId: "site", active });
      expect(askId).toBeDefined();
      const page =
        (await f.view("owner", askId!)) ??
        (await (
          await f.page("owner", askId!)
        ).json<{ decision: { lines: { kind: string; text: string }[] } }>());
      return page.decision!.lines.map(({ kind, text }) => `${kind}: ${text}`);
    };
    const add = (create: string) => ({ collections: { inbox: { rules: { create } } } });
    expect(await lines(add("view"))).toContain(LINE);
    for (const active of [add("use"), add("none"), { collections: { rest: { rules: { create: "view" } } } }])
      expect((await lines(active)).join(), JSON.stringify(active)).not.toContain("can start");
  });
