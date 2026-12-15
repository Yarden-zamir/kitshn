import { describe, expect, it } from "vitest";
import { formatDoDraft, importDoDraft, parseDoDraft, type DoDraft } from "./client.ts";

const server = "https://cloud.example.test";
const fruit = `Jo's "梨" 🍐`;
const unsafe = [
  "../notes",
  "/tmp/data",
  "config.env",
  "sk-fixture",
  "Bearer example",
  "~user",
  "a\nb",
  "-v",
  "$HOME",
  "$(id)",
  "x;y",
  "a\u202eb",
  "a\0b",
];
const action = { title: "Select", level: "use", run: ["private-script"] };
const actions = {
  select: {
    ...action,
    params: {
      item: { type: "enum", values: [fruit, "pears", ...unsafe] },
      count: { type: "int", min: 0, max: 8 },
      sync: { type: "enum", values: ["true", "false"] },
    },
  },
  read: action,
  hidden: { ...action, hidden: true },
  send: { ...action, params: { message: { type: "string", pattern: ".*" } } },
  sign: { ...action, params: { api_token: { type: "enum", values: ["private"] } } },
  unlock: { ...action, params: { pin: { type: "int", min: 0, max: 9999 } } },
  marked: { ...action, params: { size: { type: "int", min: 0, max: 8, private: true } } },
};
const visible = {
  cards: ["list", "other"].map((id) => ({
    id,
    roomId: "home",
    title: "Groceries",
    look: "app",
    placeId: null,
    configs: { actions },
  })),
  rooms: [],
};
const draft: DoDraft = {
  server,
  cardId: "list",
  action: "select",
  detach: true,
  params: { item: fruit, count: 0, sync: "false" },
};
const paste = (text: string) => importDoDraft(text, server, visible);

describe("detached do drafts", () => {
  it("round-trips a loopback IPv6 origin without accepting a path", () => {
    const server = "http://[::1]:8787";
    const result = formatDoDraft({ ...draft, server }, visible);
    if (!result.ok) throw new Error(result.error);
    expect(importDoDraft(result.command, server, visible)).toEqual(result);
    expect(formatDoDraft({ ...draft, server: server + "/." }, visible).ok).toBe(false);
  });
  it("round trips quotes, Unicode, false and zero through argv and a literal command", () => {
    const result = formatDoDraft(draft, visible);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.draft).toEqual(draft);
    expect(result.argv).toEqual([
      "do",
      "list",
      "select",
      "item=" + fruit,
      "count=0",
      "sync=false",
      "--detach",
      "--server",
      server,
    ]);
    expect(parseDoDraft(result.argv, server, visible)).toEqual(result);
    expect(paste(result.command)).toEqual(result);
    expect(result.command).not.toContain("private");
    const withIntent = { ...draft, intent: "private" };
    expect(formatDoDraft(withIntent, visible).ok).toBe(false);
    expect(paste("kitshn do list select item=pears sync=false --detach")).toMatchObject({
      ok: false,
      code: "input",
      field: "count",
    });
    expect(paste('kitshn do list select sync="false" --detach count=0 item=pears')).toMatchObject({
      ok: true,
      draft: { params: { item: "pears", count: 0, sync: "false" } },
    });
  });

  it("binds a no-input Action to the current server and exact visible IDs", () => {
    expect(paste("kitshn do list read --detach")).toMatchObject({
      ok: true,
      draft: { server, cardId: "list", action: "read", detach: true, params: {} },
    });
    for (const line of [
      "Groceries read",
      "list hidden",
      "list Select",
      "missing read",
      "list SelectByTitle",
      "list sel",
    ])
      expect(paste("kitshn do " + line + " --detach").ok).toBe(false);
    for (const url of [
      "https://other.test",
      server + "/secret",
      server + "?token=a",
      server + "#x",
      "https://token@cloud.example.test",
      "http://cloud.example.test",
    ])
      expect(paste("kitshn do list read --detach --server '" + url + "'")).toMatchObject({
        ok: false,
        code: "server",
      });
  });

  it("refuses private input, unsafe literals, missing, repeated and undeclared parameters without echoing them", () => {
    for (const item of unsafe)
      expect(formatDoDraft({ ...draft, params: { ...draft.params, item } }, visible)).toMatchObject({
        ok: false,
        code: "private",
      });
    for (const args of [
      "sign api_token=private",
      "unlock pin=1234",
      "send message=private",
      "read private=x",
      "read private",
      "select count=0 item=pears",
      "select item=pears count=9 sync=true",
      "select count=1 count=2 item=pears sync=true",
      "select item=apples count=0 sync=true",
      "select item=pears count=' 0' sync=true",
      "select count=1.5 item=pears sync=true",
      "read __proto__=private",
      "read constructor=private",
      "marked size=1",
    ]) {
      const result = paste("kitshn do list " + args + " --detach");
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain("private=x");
      expect(JSON.stringify(result)).not.toContain("1234");
    }
  });

  it("does not change foreground semantics or drop shell features, extra flags or identity", () => {
    expect(paste("kitshn do list read")).toMatchObject({ ok: false, code: "foreground" });
    for (const extra of [
      "--detach",
      "--",
      "--env A=b",
      "--secrets store",
      "--json",
      "--stdin",
      "--notify",
      "--passkey",
      "--intent private",
      "--as-machine",
      "--unknown",
      "--server",
      "--server " + server + " --server " + server,
      ">file",
      "; echo",
      "&& echo",
      "| cat",
      "# comment",
      "$HOME",
      "$(id)",
      "`id`",
      "*",
      "''",
      "'",
      "\\",
      "\nkitshn do list read",
    ]) {
      const result = paste("kitshn do list read --detach " + extra);
      expect(result.ok, extra).toBe(false);
    }
  });
});
