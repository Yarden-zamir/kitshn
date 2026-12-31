import { expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { RECIPE_RESERVED_NAMES } from "./plugin-names.ts";
import { RETIRED_KINDS, retiredOp } from "./retired-ops.ts";

/** Every operation of the build of 22 December 2026 (`edge-4307f41258dd`). Scripts and agents from then still call them. */
const BEFORE_3 = {
  accounts: "configure login logout",
  action: "run",
  actions: "configure schedules webhook_token",
  ask: "answer cancel read",
  backup: "list restore run",
  beam: "send",
  card: "create delete move remove_capability set_capability set_data set_place set_tags stage_icon",
  "cf-app": "assets_session assets_upload deploy logs logs_live storage teardown",
  change: "undo",
  client: "disconnect grant preview propose review revoke status",
  clipboard: "clear read write",
  command: "status",
  compose: "deploy logs logs_live remove restart rollback stats",
  deliveries: "cancel claim complete credentials heartbeat list replay report stopped",
  deploy:
    "context ensure_card job_status preview_ensure preview_remove recipe_list recipe_read recipe_save redeploy start",
  device: "invite revoke",
  diagnostics: "read",
  events: "publish",
  exec: "forward run ssh",
  files: "delete drop_offline publish",
  github: "delete_run_logs dispatch link_repo mint_token rerun_on_allow resolve_repo set_check_run",
  identity: "set status",
  jobs: "attach get list output stop",
  localhost: "share stop",
  machine: "join",
  member: "delete set",
  pause: "set",
  place: "set_ingress set_mesh stats",
  plugins: "list",
  ports: "connect open_door remove set",
  proxy: "configure issue_token list_tokens revoke_token",
  release: "activate bundle cancel deploy inspect missing revise upload",
  room: "create delete move rename turn_into_room",
  routes: "configure",
  secrets: "delete inject list names read set",
  service: "apply logs publish remove start status stop",
  site: "configure deliveries export go_back import kv_delete kv_get kv_patch kv_set releases remove replay rollback rows_list rows_mutate sql time undo_go_back uploads_stats",
  "ssh-agent": "identities sign",
  state: "access file_destination read readiness",
  stores: "check consumers env set_bindings",
  subscriptions: "create delete list replace update",
  values: "delete read set",
  wire: "delete set share",
};
const before = Object.entries(BEFORE_3).flatMap(([kind, ops]) => ops.split(" ").map((op) => `${kind}.${op}`));
/** The operations of now, from the generated table. */
const table = readFileSync(new URL("../../../docs/reference/operations.md", import.meta.url), "utf8");
const now = new Set(
  [...table.split("\n## ")[0]!.matchAll(/^\| ([a-z][\w.-]*\.\w+) /gm)].map((row) => row[1]!),
);

it("finds each operation from before 3.0, or says what to do in place of it", () => {
  expect(before).toHaveLength(177);
  expect(now.size).toBeGreaterThan(150);
  // The second one came and went since then. The last one had no dot.
  for (const name of [...before, "identity.set", "infrastructure"])
    expect([name, now.has(name) || (retiredOp(name)?.length ?? 0) > `${name} is gone. `.length]).toEqual([
      name,
      true,
    ]);
  expect([...now].filter((name) => retiredOp(name) !== null)).toEqual([]);
});

it("names no operation that is gone itself, and keeps the names from plugins", () => {
  for (const name of [...before, "infrastructure"])
    for (const [named] of (retiredOp(name) ?? "").replace(name, "").matchAll(/\b[a-z-]+\.[a-z_]+\b/g))
      expect([name, named, now.has(named)]).toEqual([name, named, true]);
  for (const kind of RETIRED_KINDS.keys()) expect(RECIPE_RESERVED_NAMES.has(kind)).toBe(true);
  expect(retiredOp("service.remove")).toBe(
    "service.remove is gone. Apps without Docker are gone since 3.0. Health and the card name the command that stops this one.",
  );
});
