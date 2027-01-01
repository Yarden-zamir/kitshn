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
import { exact, machineOf, unseenIn, type AccessCommand } from "./access.ts";
import { UnconfirmedCommandError, type OpAnswer, type OpClient } from "./client.ts";
import { AskedError, dataOf, EXIT, safeText, type CliIo } from "./common.ts";
import type { readState } from "./remote.ts";
import { againHint, exactUntil, repeatHint } from "./until.ts";

type Share = Extract<AccessCommand, { kind: "share" }>;
type Recipient = OpInput<"wire.share">["who"][number];
type State = Awaited<ReturnType<typeof readState>>;
interface ShareFlags {
  readonly json?: boolean;
  readonly until?: string;
}

/** An address that the caller can see goes by its Member, which needs no right to add people. */
function recipientOf(state: State, who: string): Recipient {
  const machine = machineOf(who);
  if (machine !== null) {
    const missing = `You see no machine with the ID or the name ${machine}. List them with kitshn ls --kind machine.`;
    return { machine: exact(state, "card", machine, missing) as CardId };
  }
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
  unseenIn(state.members, { asks: input.asks }).forEach(line);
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

  let answer: OpAnswer<OpOutput<"wire.share">>;
  try {
    answer = await client.call("wire.share", input);
  } catch (error) {
    if (!(error instanceof UnconfirmedCommandError)) throw error;
    // The client already looked for the receipt. The same share again writes nothing when this one arrived.
    const change = exactUntil(flags.until, input.endsAt);
    io.err(
      `The reply was lost. Run the same command again${change ? ` ${change}` : ""}. It changes nothing if the share is already there.`,
    );
    io.err(`Request ${error.requestId}`);
    json({ kind: "unknown", requestId: error.requestId });
    return EXIT.failed;
  }
  if (!answer.ok && "error" in answer && answer.error.message === "No op wire.share.")
    return fail(
      "This kitshn cannot share by address yet. Update it first, or use the Member ID of somebody who is already there.",
    );
  let shared: OpOutput<"wire.share">;
  try {
    shared = dataOf(client, "wire.share", answer) as typeof shared;
  } catch (error) {
    if (!(error instanceof AskedError)) throw error;
    throw error.with(
      [
        "One approval covers the people and their access. Nothing is shared yet, and the access starts with the approval.",
        ...(command.who.some((who) => who.includes("@"))
          ? [
              "If somebody is here already, share by their name instead of their address. That needs no new person.",
            ]
          : []),
        repeatHint(flags.until, input.endsAt) ??
          "Run the same command again after the approval, or add --wait-for-approval to wait here.",
      ],
      context,
    );
  }

  const changed = shared.wires.some((wire) => !wire.existing);
  line(
    changed
      ? `Shared ${end}. Undo takes back what this command shared (change ${shared.changeId}).`
      : `Nothing changed. This share is already there, ${end}.`,
  );
  const again = changed ? againHint(flags.until, input.endsAt) : null;
  if (again !== null) line(again);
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
