// `kitshn share <port>` with no --card: shares a local port for as long as the command runs. It makes a `local-port`
// card on the machine, starts its exposure (`localhost.share`), and deletes the card on Ctrl-C, SIGTERM or at the end
// of --ttl. With --public, a Wire of `everyone` that ends at the same time lets anyone open it.
import { HOSTNAME, isIncluded, zoneCardId, zoneOfCard, type CardId } from "@kitshn/core/client";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ASK_RECOVERY_LIMIT, EACH_ASKS } from "@kitshn/core/client";
import { askLink } from "./client.ts";
import { CliError, errorText, fail } from "../cli-error.ts";
import {
  AskedError,
  EXIT,
  askStaysOpen,
  callData,
  dataOf,
  isRecord,
  nameWithId,
  pickNamed,
  usage,
  type CliIo,
} from "./common.ts";
import { shareTtlOf } from "./syntax.ts";
import { runApproved, stoppedText } from "./approval.ts";
import { clockTime, findPlace, readState, type Place, type Remote } from "./remote.ts";

const DEFAULT_TTL = "1h";

export interface EphemeralShare {
  readonly approvalMs?: number;
  readonly port: number;
  readonly ttl: string | undefined;
  readonly room: string | undefined;
  readonly machine: string | undefined;
  readonly hostname: string | undefined;
  readonly public: boolean;
}

/** The port of `5173` or `localhost:5173`, or null for anything else (a file). */
export function portOf(target: string): number | null {
  const text = target.startsWith("localhost:") ? target.slice("localhost:".length) : target;
  if (text === "" || ![...text].every((char) => char >= "0" && char <= "9")) return null;
  const port = Number(text);
  return port >= 1 && port <= 65535 ? port : usage(`${target} names no port from 1 to 65535.`);
}

/** Where the daemon of this user keeps machine.json: the same paths as `pathsFor` of the daemon. */
export function machineConfigPath(
  env: Readonly<Record<string, string | undefined>>,
  platform = process.platform,
) {
  const home = env["HOME"] || homedir();
  if (platform === "win32")
    return join(env["LOCALAPPDATA"] || join(home, "AppData", "Local"), "kitshn", "machine.json");
  if (platform === "darwin") return join(home, "Library", "Application Support", "kitshn", "machine.json");
  return join(env["XDG_CONFIG_HOME"] || join(home, ".config"), "kitshn", "machine.json");
}

/** The place card id of this machine, when this user can read the machine.json of its daemon. */
function localMachineId(env: Readonly<Record<string, string | undefined>>): string | null {
  const file = machineConfigPath(env);
  try {
    if (!existsSync(file)) return null;
    const config: unknown = JSON.parse(readFileSync(file, "utf8"));
    return isRecord(config) && typeof config["machineId"] === "string" ? config["machineId"] : null;
  } catch {
    // A machine.json of another user (mode 0600) is no answer: the sole online machine may still be.
    return null;
  }
}

/** The machine of `kitshn apply`: `--machine`, else this machine when it joined kitshn. */
export async function applyMachine(remote: Remote, wanted: string | undefined): Promise<Place> {
  const { places } = await readState(remote.client);
  if (wanted !== undefined)
    return findPlace(places, wanted) ?? usage(`No machine is named ${wanted}: name one with --machine.`);
  const local = localMachineId(remote.io.env);
  return (
    places.find((place) => place.placeId === local) ??
    usage("this machine has not joined kitshn, or you cannot read its machine.json: name one with --machine.")
  );
}

/** The machine of the share: --machine, else this machine when it joined, else the only connected machine. */
function machineOf(places: readonly Place[], wanted: string | undefined, env: CliIo["env"]): Place {
  const names = places.map((place) => nameWithId(place.name, place.placeId)).join(", ") || "none";
  if (wanted !== undefined)
    return (
      findPlace(places, wanted) ??
      usage(`No machine is named ${wanted}. The machines that you reach: ${names}.`)
    );
  const local = localMachineId(env);
  const here = places.find((place) => place.placeId === local);
  if (here !== undefined) return here;
  const online = places.filter((place) => place.connected);
  if (online.length === 1) return online[0]!;
  return usage(`name the machine that runs the port with --machine. The machines that you reach: ${names}.`);
}

/** A machine name as one DNS label: `My Box` → `my-box`. */
const labelOf = (text: string) =>
  text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((part) => part !== "")
    .join("-");

/** Waits for the end of `ms`, or for a local signal; answers which came first. */
async function waitForStop(io: CliIo, ms: number, signal: Promise<"signal">): Promise<"ttl" | "signal"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (io.sleep?.(ms) ?? new Promise<void>((done) => (timer = setTimeout(done, ms)))).then(
        () => "ttl" as const,
      ),
      signal,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function shareEphemeral(remote: Remote, share: EphemeralShare): Promise<number> {
  const { client, io } = remote;
  const ttlText = share.ttl ?? DEFAULT_TTL;
  const ttl = shareTtlOf(ttlText);
  const state = await readState(client);
  const machine = machineOf(state.places, share.machine, io.env);
  const roomId =
    share.room === undefined
      ? (state.cards.find((card) => card.id === machine.placeId)?.roomId ??
        usage(`kitshn does not show the Room of ${machine.name}: name one with --room.`))
      : roomOf(state.rooms, share.room);
  let hostname = share.hostname;
  if (hostname === undefined) {
    const zone = zoneOf(state);
    if (zone === null)
      return usage(
        "Sharing something from a machine needs a domain of your own, and kitshn shows none. Add one on the map, or name one with --hostname.",
      );
    hostname = `${share.port}-${labelOf(machine.name) || "machine"}.${zone}`;
  }
  if (!HOSTNAME.test(hostname)) return usage("Use a lowercase DNS name such as --hostname app.example.com.");
  // Interrupt approval reads on Ctrl-C. Never abandon a mutation in flight.
  const stop = new AbortController();
  let signalled = false;
  let resolveSignal = () => {};
  const signalPromise = new Promise<"signal">((done) => {
    resolveSignal = () => done("signal");
  });
  const stopSignal =
    io.onSignal?.(() => {
      signalled = true;
      stop.abort();
      resolveSignal();
    }) ?? (() => {});
  const name = `localhost:${share.port} on ${machine.name}`;
  let cardId: string | null = null;
  let exposed = false;
  // A thrown transport error can follow a commit. Compensate only a confirmed refusal.
  let keep = false;
  const setup = async (op: string, input: Record<string, unknown>) => {
    keep = true;
    const send = (noAsk?: true) =>
      client.call(op, input, {
        requestWait: { signal: stop.signal, timeoutMs: share.approvalMs },
        ...(noAsk ? { noAsk } : {}),
      });
    // Before the first step asks somebody: whether each of the steps would.
    let answer = await send(op === "card.create" || undefined);
    if (!answer.ok && "error" in answer && answer.error.code === "approval") {
      if (answer.error.message === EACH_ASKS) {
        keep = false;
        return fail(
          `This makes a card, opens its address and deletes the card again, and each step would ask for approvals. With a card that stays, it asks once: kitshn share localhost:${share.port} --card <card> --hostname ${hostname}`,
        );
      }
      answer = await send();
    }
    if (share.approvalMs !== undefined && !signalled) {
      const result = await runApproved(remote, op, answer, {
        ms: share.approvalMs,
        signal: stop.signal,
        waiting: (askId, recoveryLost) => {
          io.err(`kitshn: ${op} needs approval. Choose Once at ${askLink(client.server, askId)}`);
          if (recoveryLost) io.err(ASK_RECOVERY_LIMIT);
        },
        send: async () => {
          if (typeof input["endsAt"] === "number" && input["endsAt"] <= Date.now()) {
            keep = false;
            return fail("The public share expired while waiting for approval.");
          }
          return client.call(op, input);
        },
      });
      switch (result.stopped) {
        case null:
          answer = result.answer;
          break;
        case "aborted":
        case "pending":
          throw new AskedError(
            `Stopped waiting for ${op}. ${result.problem === undefined ? "" : askStaysOpen(result.problem) + " "}Check the Ask before continuing.`,
            result.askId,
          );
        case "verify":
          return fail(`Check the Ask and the target. The CLI did not retry ${op}.`);
        default:
          keep = false;
          return fail(stoppedText(op, result.stopped));
      }
    }
    keep =
      !answer.ok &&
      ("askId" in answer || answer.error.unconfirmed === true || answer.error.code === "internal");
    return dataOf(client, op, answer);
  };
  try {
    const created = await setup("card.create", {
      name,
      roomId,
      placeId: machine.placeId,
      capabilities: { workload: { driver: "local-port", hostname } },
    });
    cardId = isRecord(created) && typeof created["cardId"] === "string" ? created["cardId"] : null;
    if (!cardId) return fail("card.create answered with no cardId. Check the map before trying again.");
    const label = nameWithId(name, cardId);
    if (signalled) {
      io.err(`kitshn: stopping; removing ${label}.`);
      return (await removeCard(remote, cardId, name, exposed)) ? EXIT.ok : EXIT.failed;
    }
    const shared = await setup("localhost.share", { cardId, hostname, port: share.port });
    exposed = true;
    if (signalled) {
      io.err(`kitshn: stopping; removing ${label}.`);
      return (await removeCard(remote, cardId, name, exposed)) ? EXIT.ok : EXIT.failed;
    }
    // Several approvals open the address for a time of their own.
    const approvedEnd =
      isRecord(shared) && typeof shared["endsAt"] === "number" ? shared["endsAt"] : Infinity;
    const publicEnd = share.public ? Math.min(Date.now() + ttl, approvedEnd) : null;
    if (publicEnd !== null)
      await setup("wire.set", {
        wireId: null,
        targetKind: "card",
        targetId: cardId,
        who: "everyone",
        level: "view",
        ops: null,
        needsPasskey: false,
        asks: null,
        // The card goes when the command ends; the end of the Wire also holds if the command dies first.
        endsAt: publicEnd,
      });
    if (signalled) {
      io.err(`kitshn: stopping; removing ${label}.`);
      return (await removeCard(remote, cardId, name, exposed)) ? EXIT.ok : EXIT.failed;
    }
    const approvedFor = approvedEnd - Date.now();
    const remaining = Math.min(publicEnd === null ? ttl : publicEnd - Date.now(), approvedFor);
    if (remaining <= 0) return fail("The share expired during setup.");
    io.out(`https://${hostname}`);
    if (isRecord(shared) && shared["online"] === false)
      io.err(
        `kitshn: nothing listens on port ${share.port} yet; the address shows the offline page until it does.`,
      );
    const duration = ttl - remaining >= 1000 ? Math.ceil(remaining / 1000) + "s" : ttlText;
    const byApproval = approvedFor < ttl;
    const ends = byApproval ? `closes at ${clockTime(approvedEnd)}, as approved` : `expires in ${duration}`;
    io.err(`kitshn: Ctrl-C to stop; ${ends}.`);
    const reason = await waitForStop(io, remaining, signalPromise);
    io.err(
      `kitshn: ${reason === "ttl" ? `${byApproval ? "the approved time" : ttlText} passed` : "stopping"}; removing ${label}.`,
    );
    return (await removeCard(remote, cardId, name, exposed)) ? EXIT.ok : EXIT.failed;
  } catch (error) {
    if (keep) {
      const kept = cardId === null ? "" : `keeping temporary card ${nameWithId(name, cardId)}. `;
      io.err(`kitshn: ${kept}No cleanup timer is running. Check Activity and the map before trying again.`);
    } else if (cardId !== null) {
      await removeCard(remote, cardId, name, exposed);
    }
    if (!(error instanceof CliError)) return fail(`Share outcome unconfirmed. ${errorText(error)}`);
    throw error;
  } finally {
    stopSignal();
  }
}

/** The domain of a new address, or null when kitshn shows none. The included one is only for pages (`includedDomain`). */
export function zoneOf({ cards, zone }: Pick<Awaited<ReturnType<typeof readState>>, "cards" | "zone">) {
  const card = cards.find(
    (each) =>
      (each.look === "zone" || Object.hasOwn(each.configs, "zone")) &&
      !isIncluded(zoneOfCard(each.id as CardId)),
  );
  if (!card) return zone;
  const found = zoneOfCard(card.id as CardId);
  return found !== null && zoneCardId(found) === card.id ? found : null;
}

/** The Room id of --room: its id or its name. */
export function roomOf(
  rooms: readonly { readonly id: string; readonly name: string }[],
  wanted: string,
): string {
  const room = pickNamed(rooms, wanted, "Rooms", ({ id, name: label }) => ({ id, label }));
  return room?.id ?? usage(`No Room is named ${wanted}.`);
}

/** Stops the exposure and deletes the card. A failure names the card, so the caller can delete it by hand. */
async function removeCard(remote: Remote, cardId: string, name: string, exposed: boolean): Promise<boolean> {
  const { client, io } = remote;
  try {
    // Stopping first leaves the daemon no tunnel route for a card that is gone.
    if (exposed) await callData(client, "localhost.stop", { cardId });
  } catch (error) {
    io.err(`kitshn: localhost.stop failed (${errorText(error)}); deleting the card anyway.`);
  }
  try {
    const answer = await client.call("card.delete", { cardId });
    if (!answer.ok && "error" in answer && !answer.error.unconfirmed && answer.error.code !== "internal") {
      io.err(
        `kitshn: could not delete ${nameWithId(name, cardId)} (${answer.error.message}). Delete it with: kitshn op card.delete '{"cardId":"${cardId}"}'`,
      );
      return false;
    }
    dataOf(client, "card.delete", answer);
    return true;
  } catch (error) {
    io.err(
      `kitshn: could not delete ${nameWithId(name, cardId)} (${errorText(error)}). Check Activity and the map before trying again.`,
    );
    return false;
  }
}
