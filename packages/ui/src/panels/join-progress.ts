// The live steps of a machine join in the join dialog, from the map's own live state: the place card that the trade of
// the code writes (`graph.changed`), then the daemon's first status (`place.status`). Nothing here polls.
import {
  type Card,
  type CardId,
  type Graph,
  type PlaceLive,
  isRecord,
  sshAgainSteps,
} from "@kitshn/core/client";

/**
 * `command`: the code exists and waits for the machine. `registered`: the machine traded it, so its place card is on
 * the map, and its daemon and tunnel start. `online`: the daemon connected and reported its status.
 */
export type JoinStage = "command" | "registered" | "online";

/**
 * The bar of each stage: it starts at `floor` and creeps toward `cap` while the stage waits (`progressAt`), so it
 * never stops dead and never moves back. A real step jumps to the next floor.
 */
export const JOIN_BAR: Readonly<
  Record<JoinStage, { readonly floor: number; readonly cap: number; readonly tauMs: number }>
> = {
  command: { floor: 0, cap: 20, tauMs: 25_000 },
  registered: { floor: 55, cap: 92, tauMs: 18_000 },
  online: { floor: 100, cap: 100, tauMs: 1 },
};

/** After this long without a connection, the dialog says what may hold it up. */
export const SLOW_CONNECT_MS = 35_000;
/** The daemon and tunnel install takes about this long after the trade, before the first connection try. */
const INSTALL_MS = 12_000;

/** The key of the computer that holds this machine card; null when none does. Each join brings a new key. */
export function machineKey(card: Card | undefined): string | null {
  const machine = card?.capabilities.place?.config["machine"];
  const key = isRecord(machine) && isRecord(machine.key) ? machine.key.publicKey : null;
  return typeof key === "string" ? key : null;
}

/** `oldKey`: the key of the computer before, when the machine connects again. */
export function joinStage(
  graph: Pick<Graph, "cards">,
  liveMachines: Readonly<Record<string, PlaceLive>> | undefined,
  placeId: CardId,
  oldKey?: string | null,
): JoinStage {
  if (oldKey !== undefined) {
    const key = machineKey(graph.cards.get(placeId));
    if (key === null || key === oldKey) return "command";
  }
  if (liveMachines !== undefined && Object.hasOwn(liveMachines, placeId)) return "online";
  return graph.cards.has(placeId) ? "registered" : "command";
}

/** The bar in percent after `ms` in a stage: `floor + (cap - floor) * (1 - e^(-ms / tau))`. */
export function progressAt(stage: JoinStage, ms: number): number {
  const { floor, cap, tauMs } = JOIN_BAR[stage];
  return floor + (cap - floor) * (1 - Math.exp(-Math.max(0, ms) / tauMs));
}

/** The status line of a stage after `ms` in it. */
export function joinStatus(stage: JoinStage, ms: number): string {
  if (stage === "online") return "Agent connected. Open the machine to check the Session route.";
  if (stage === "command") return "Access for this machine is warming up while you run the command.";
  if (ms < INSTALL_MS) return "Installing the daemon and the tunnel…";
  if (ms < SLOW_CONNECT_MS) return "Waiting for the first connection…";
  return "Still waiting on Cloudflare Access or the daemon start. You can close this dialog at any time: the machine joins anyway.";
}

/**
 * The command that makes the SSH server of the machine trust kitshn, and where to run it. The machine names it with its
 * data folder, so it works for each administrator. `own`: this is the fixed one, because the machine named none.
 */
export function sshInstallCommand(live: Pick<PlaceLive, "os" | "sshAgain" | "sshFirst">) {
  const { os } = live;
  if (os.startsWith("win32"))
    return {
      command: sshAgainSteps("", { windows: true }).there,
      where: "Run it once in an administrator PowerShell on the machine.",
      own: true,
    };
  const named = live.sshAgain ?? live.sshFirst;
  const command = named !== undefined && "command" in named ? named.command : null;
  const who = command === null ? "" : ", as root or as a user with sudo";
  const login = os.startsWith("darwin") ? " Turn on Remote Login in System Settings too, if it is off." : "";
  return {
    command: command ?? "sudo ~/.local/bin/kitshn ssh install",
    where: `Run it once on the machine${who}.${login}`,
    own: command === null,
  };
}
