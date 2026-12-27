// What an older command line can answer: only what it shows as a whole.
import { CLIENT_HEADER } from "@kitshn/core/client";
import { expect } from "vitest";
import { machineOf, scenario } from "./two-approvals.ts";

scenario("an older program denies a request about a command, and cannot approve it", async (f) => {
  machineOf(f);
  f.restart();
  f.changed();
  const command = await f.op("bot", "exec.run", { cardId: "box", argv: ["ls"], wait: true });
  const plain = await f.op("bot", "room.rename", { roomId: "garden", name: "Yard" });
  const logins = new Map<string, string>();
  const answer = async (who: string, version: string | null, requestId: string, action = "approve") => {
    if (!logins.has(who)) {
      const login = await f.post(who, "/api/identity/capabilities", JSON.stringify({ version: 1 }));
      logins.set(who, (await login.json<{ handle: string }>()).handle);
    }
    const row = (await f.view(who, requestId))?.rows.find(({ actions }) => actions.includes("approve"));
    const response = { requestId, rowId: row?.id ?? "row", nonce: row?.nonce ?? "nonce", action };
    const reply = await f.post(who, "/api/identity/respond", JSON.stringify({ response }), {
      "Kitshn-Login": logins.get(who)!,
      ...(version === null ? {} : { [CLIENT_HEADER]: version }),
    });
    return reply.json<{ accepted?: true; error?: { message: string; next: string } }>();
  };
  const link = `https://home.example.com/ask/${command.askId}?request=1 in your browser.`;
  expect(await answer("jo", "cli/1", command.askId!)).toMatchObject({
    error: {
      message: "This version of kitshn does not show the whole command that this request is about.",
      next: `Update kitshn on this computer, or open ${link}`,
    },
  });
  // It can be Kitshn Desktop, which shows the command.
  expect(await answer("jo", null, command.askId!)).toMatchObject({
    error: {
      message: "This program is too old to approve a command.",
      next: `Update Kitshn Desktop or kitshn on this computer, or open ${link}`,
    },
  });
  // Whoever may not see the request hears the same as of one that does not exist.
  expect(await answer("kim", "cli/1", command.askId!)).toEqual(
    await answer("kim", "cli/1", crypto.randomUUID()),
  );
  // No command: every program shows all of it. And everybody can say no.
  expect(await answer("jo", "cli/1", plain.askId!)).toEqual({ accepted: true });
  expect(await answer("jo", "cli/1", command.askId!, "deny")).toEqual({ accepted: true });
});
