// What the page of a terminal, a forwarded port or another open connection says before several people approve it. Nobody
// can read what happens in it, so the page names what it can reach.
import {
  cardTarget,
  line,
  machinePlace,
  workloadDriver,
  said,
  type AskLine,
  type Card,
  type Graph,
  type MemberId,
} from "@kitshn/core";
import type { Found } from "../plugins/contract.ts";
import type { Inputs } from "./ask-names.ts";
import { cardTitle, nameOf } from "./graph.ts";

const UNSEEN = line.decides("You do not see what happens in it.");
const decides = (text: string) => line.decides(text);

/** What stays with whoever worked on a machine as the user that kitshn runs as. */
export const keyStays = (who: string, machine: string) =>
  `${who} could copy the key of ${machine}. With it, ${who} can act as ${machine} later too, until an owner connects ${machine} again.`;

export interface Terminal {
  readonly found: (readers: readonly MemberId[]) => Found;
  /** What it says of other Cards, by name only where everybody who approves sees them. */
  readonly inputs?: Inputs;
}

export function terminalPage(
  graph: Graph,
  caller: MemberId,
  place: Card,
  to:
    | { readonly user: string | null }
    | { readonly port: number }
    | { readonly job: (readers: readonly MemberId[]) => string | null; readonly id: string },
): Terminal {
  const [who, machine] = [nameOf(graph, caller), cardTitle(place)];
  const often = decides(`${who} can open it as often as they like in this hour.`);
  if ("port" in to)
    return {
      found: () => ({
        says: [UNSEEN, often],
        lost: `What ${who} does over this connection stays.`,
      }),
      // The Card of a port can be open to people who do not see its machine.
      inputs: (names) => {
        const { text } = names.card(place.id);
        return [
          decides(
            `${who} reaches whatever answers on port ${to.port} of ${text}, as a program on ${text} does.`,
          ),
          decides("Such a program often asks for no password, because it expects nobody from outside."),
        ];
      },
    };
  if ("job" in to)
    return {
      found: (readers) => ({
        says: [
          UNSEEN,
          often,
          decides(said`The Job: ${to.job(readers) ?? to.id}`.text),
          decides(`${who} reads what it writes, and can type into it if it takes input.`),
          decides(`Whoever follows it now stops getting its output, and ${who} can stop it.`),
        ],
        lost: `What ${who} types stays done.`,
      }),
    };
  const user = to.user ?? "of kitshn";
  const apps = [...graph.cards.values()].filter(
    (card) =>
      card.id !== place.id &&
      machinePlace(card) === place.id &&
      ![null, "port"].includes(workloadDriver(card)),
  );
  return {
    found: () => ({
      says: [
        UNSEEN,
        often,
        decides(said`${who} can do everything there that the user ${user} can.`.text),
        decides(said`kitshn does not know whether ${user} can become administrator there.`.text),
        decides("What starts there can go on after the terminal is closed."),
      ],
      lost: `What ${who} does there stays. ${keyStays(who, machine)}`,
    }),
    inputs: (_names, _titled, sees): readonly AskLine[] => {
      if (apps.length === 0) return [];
      const named = apps.filter((card) => sees(cardTarget(card.id))).map(cardTitle);
      const rest = apps.length - named.length;
      const more = rest > 0 ? `${named.length > 0 ? " and " : ""}${rest} that not everybody here sees` : "";
      const read = said`That user also runs kitshn there, so ${who} can read the values of its apps: ${named}`;
      return [decides(read.text + more)];
    },
  };
}
