// `kitshn access grant <card> <address>...`: shares a card with people in one change (`wire.share`), and creates a guest
// for each address that nobody has.
import {
  endText,
  localTimeZone,
  UNSEEN_RECIPIENT,
  type CardId,
  type MemberId,
  type OpInput,
  type OpOutput,
} from "@kitshn/core/client";
import { fail, usage } from "../cli-error.ts";
import { exact, machineOf, type AccessCommand } from "./access.ts";
import type { WaitForApproval } from "./access-cli.ts";
import { askLink, UnconfirmedCommandError, type OpAnswer, type OpClient } from "./client.ts";
import { AskedError, dataOf, EXIT, safeText, type CliIo } from "./common.ts";
import type { readState } from "./remote.ts";
import { exactUntil, repeatHint } from "./until.ts";

type Share = Extract<AccessCommand, { kind: "share" }>;
type Recipient = OpInput<"wire.share">["who"][number];
type State = Awaited<ReturnType<typeof readState>>;
interface ShareFlags {
  readonly json?: boolean;
  readonly until?: string;
  readonly "wait-for-approval"?: string;
}

/** An address that the caller can see goes by its Member, which needs no right to add people. */
function recipientOf(state: State, who: string): Recipient {
  const machine = machineOf(who);
  if (machine !== null) return { machine: exact(state, "card", machine) as CardId };
  if (!who.includes("@")) return { memberId: exact(state, "member", who) as MemberId };
  const member = state.members.find((each) => each.address === who);
  return member ? { memberId: member.id as MemberId } : { create: { verifier: "person", externalId: who } };
}

export function shareInput(command: Share, state: State): OpInput<"wire.share"> {
  const { level, ops, endsAt, approver, needsPasskey } = command.change;
  const who = command.who.map((each) => recipientOf(state, each));
  const ids = who.flatMap((each) => ("memberId" in each ? [each.memberId] : []));
  const twice = ids.find((id, index) => ids.indexOf(id) !== index);
  if (twice !== undefined) return usage(`${twice} is there twice, by address and by ID.`);
  const timeZone = localTimeZone();
  return {
    targetKind: "card",
    targetId: exact(state, "card", command.target) as CardId,
    who,
    level,
    ops: ops ?? null,
    endsAt,
    asks: approver ? (exact(state, "member", approver) as MemberId) : null,
    needsPasskey: needsPasskey ?? false,
    ...(timeZone === undefined ? {} : { timeZone }),
  };
}

export async function shareAccess(
  client: OpClient,
  io: CliIo,
  command: Share,
  state: State,
  flags: ShareFlags,
  waitForApproval: WaitForApproval,
): Promise<number> {
  const input = shareInput(command, state);
  const end = endText(input.endsAt, input.timeZone);
  const server = new URL(client.server).origin;
  const context = {
    server,
    viewerId: state.viewerId,
    cardId: input.targetId,
    level: input.level,
    endsAt: input.endsAt === null ? null : new Date(input.endsAt).toISOString(),
    timeZone: input.timeZone ?? null,
    until: end,
  };
  const line = (text: string) => {
    if (!flags.json) io.out(safeText(text));
  };
  const json = (value: object) => {
    if (flags.json) io.out(JSON.stringify({ ...context, ...value }, null, 2));
  };

  line(`${state.viewerId} on ${server}`);
  line(
    [
      `Share ${input.targetId}`,
      input.level,
      input.ops?.join(", ") ?? "every operation at this level",
      ...(input.asks === null ? [] : [`approval by ${input.asks}`]),
      ...(input.needsPasskey ? ["passkey required"] : []),
      end,
    ].join(" · "),
  );
  const recipients = command.who.map((who, index) => {
    const recipient = input.who[index]!;
    if ("machine" in recipient) {
      const name = state.cards.find((card) => card.id === recipient.machine)?.title ?? null;
      return { who, machine: recipient.machine, memberId: null, name };
    }
    const member =
      "memberId" in recipient ? state.members.find((each) => each.id === recipient.memberId) : undefined;
    return { who, memberId: member?.id ?? null, name: member?.name ?? null };
  });
  for (const { who, machine, memberId, name } of recipients)
    line(
      machine !== undefined
        ? `  ${who} · ${name} (${machine}). Whoever can run commands on it gets this access too.`
        : memberId !== null
          ? `  ${who} · ${name} (${memberId})`
          : `  ${who} · ${who.includes("@") ? "you see no Member with this address. A new person becomes a guest." : UNSEEN_RECIPIENT}`,
    );
  if (command.preview) {
    line("Preview only. Nothing submitted.");
    json({ kind: "preview", people: recipients });
    return EXIT.ok;
  }

  let requestId = crypto.randomUUID();
  let answer: OpAnswer<OpOutput<"wire.share">>;
  try {
    answer = await client.call("wire.share", input, { requestId });
    if (!answer.ok && "askId" in answer && !answer.identityRequest) {
      const open = (askId: string) => {
        const link = askLink(client.server, askId);
        json({ kind: "asked", askId, link });
        io.err("One approval covers the people and their access. Nothing is shared yet.");
        const hint = repeatHint(flags.until, input.endsAt);
        if (hint !== null) io.err(hint);
      };
      const waitMs = Number(flags["wait-for-approval"] ?? 0) * 1000;
      if (waitMs > 0) {
        let last = answer.askId;
        try {
          answer = await waitForApproval("wire.share", answer, {
            ms: waitMs,
            waiting: (askId) => {
              last = askId;
              io.err(`Waiting for approval: ${askLink(client.server, askId)}`);
            },
            send: () => {
              // A call of its own, so its receipt tells what became of the share and not of the Ask.
              requestId = crypto.randomUUID();
              return client.call("wire.share", input, { requestId });
            },
          });
        } catch (error) {
          if (error instanceof AskedError) open(last);
          throw error;
        }
      } else open(answer.askId);
    }
  } catch (error) {
    if (!(error instanceof UnconfirmedCommandError)) throw error;
    // The client already looked for the receipt. The same share again writes nothing when this one arrived.
    const change = exactUntil(flags.until, input.endsAt);
    io.err(
      `The reply was lost. Run the same command again${change ? ` ${change}` : ""}. It changes nothing if the share is already there.`,
    );
    io.err(`Request ${requestId}`);
    json({ kind: "unknown", requestId });
    return EXIT.failed;
  }
  if (!answer.ok && "error" in answer && answer.error.message === "No op wire.share.")
    return fail(
      "This kitshn cannot share by address yet. Update it first, or use the Member ID of somebody who is already there.",
    );
  const shared = dataOf(client, "wire.share", answer) as OpOutput<"wire.share">;

  const changed = shared.wires.some((wire) => !wire.existing);
  line(
    changed
      ? `Shared ${end}. Undo takes back what this command shared (change ${shared.changeId}).`
      : `Nothing changed. This share is already there, ${end}.`,
  );
  for (const [index, { address, memberId, created, existing, invitation }] of shared.wires.entries()) {
    const machine = recipients[index]?.machine === undefined ? null : recipients[index].name;
    line("");
    line(
      `${address ?? machine ?? memberId}${created ? " is a new guest" : existing ? " already has this access" : ""}`,
    );
    if (invitation !== null) {
      line("Send them this invitation. kitshn sends no email.");
      for (const text of invitation.split("\n")) line(`  ${text}`);
    }
  }
  json({
    kind: "shared",
    changeId: changed ? shared.changeId : null,
    link: shared.link,
    people: shared.wires,
  });
  return EXIT.ok;
}
