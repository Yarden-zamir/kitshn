// What the page of a terminal, a forwarded port or another open connection says before several people approve it. Nobody
// can read what happens in it, so the page names what it can reach.
import {
  cardTarget,
  line,
  machinePlace,
  workloadDriver,
  said,
  type Said,
  type AskLine,
  type Card,
  type CardId,
  type Graph,
  type MemberId,
} from "@kitshn/core";
import { shownName, utf8, type SshIdentity } from "../../../../kitshn/src/ssh-agent.ts";
import type { Found } from "../plugins/contract.ts";
import type { Inputs } from "./ask-names.ts";
import { cardTitle, nameOf } from "./graph.ts";

const UNSEEN = line.decides("You do not see what happens in it.");
const decides = (text: string) => line.decides(text);

/** What stays with whoever worked on a machine as the user that kitshn runs as. */
export const keyStays = (who: string, machine: string) =>
  `${who} could copy the key of ${machine}. With it, ${who} can act as ${machine} later too, until an owner connects ${machine} again.`;

/** What an open approval of `exec.ssh_key` signs: only this kind, with only this key. */
export const keyUse = (purpose: string, fingerprint: string) => `${purpose} ${fingerprint}`;

/** What the page of an SSH key says. A login and a signature are two different things to give away. */
export function sshKeySays(
  who: string,
  machine: string,
  purpose: "ssh-auth" | "sshsig",
  key: Pick<SshIdentity, "comment" | "fingerprint">,
): Found {
  const login = purpose === "ssh-auth";
  const both = [
    // Its owner wrote the name. A quote in it would end the quotation, and the rest would read like words of kitshn.
    decides(
      `The key: "${shownName(utf8(key.comment)).replaceAll('"', "'") || "no name"}", as its owner named it.`,
    ),
    line.detail(`Its fingerprint: ${key.fingerprint}`),
    decides(`It stays on ${machine}. ${who} gets single signatures, and never the key.`),
  ];
  return login
    ? {
        says: [
          ...both,
          decides(
            `With it, ${who} can log in to every server that knows this key, and do there what its owner can do. If GitHub knows it, that includes pushing code.`,
          ),
          decides("kitshn does not know which servers know it, and does not see what happens there."),
          decides(
            `If ${who} hands their SSH agent on to a server (ssh -A), that server can use the key in this time too.`,
          ),
          decides("Only for logins. To sign a commit is another request."),
        ],
        lost: `A login goes on after this time. On a server, ${who} can also leave a key of their own, and come back without this one.`,
      }
    : {
        says: [
          ...both,
          decides(`With it, ${who} can sign any commit, tag or file, and as many as they want in this time.`),
          decides("kitshn does not see what a signature is for, only that it is one for git or for a file."),
          decides("It opens no login. That is another request."),
        ],
        lost: "A signature stays good for ever. Whoever trusts this key takes it for one of its owner.",
      };
}

/** What a program can do that runs as the user of kitshn on a machine. `user`: null while the machine never said it. */
export const reachesAll = (machine: Said, user: string | null, it = "It", many = false) =>
  `${it} ${many ? "run" : "runs"} directly on ${machine.text}, not in a container. ${many ? "They" : "It"} ${reachesThere(user)}.`;
/** The same after other words about it. */
export const reachesThere = (user: string | null) =>
  `can do everything there that the user ${user === null ? "of kitshn" : said`${user}`.text} can`;

/** The other apps of a machine, whose values the user of kitshn there can read. */
export function appsThatItReads(
  graph: Graph,
  placeId: CardId,
  who: string,
  except: readonly CardId[],
  sees: (id: CardId) => boolean,
): readonly AskLine[] {
  const apps = [...graph.cards.values()].filter(
    (card) =>
      !except.includes(card.id) &&
      machinePlace(card) === placeId &&
      ![null, "port"].includes(workloadDriver(card)),
  );
  if (apps.length === 0) return [];
  const named = apps.filter(({ id }) => sees(id)).map(cardTitle);
  const rest = apps.length - named.length;
  const more = rest > 0 ? `${named.length > 0 ? " and " : ""}${rest} that not everybody here sees` : "";
  const read = said`That user also runs kitshn there, so ${who} can read the values of its apps: `.text;
  return [decides(`${read}${named.length > 0 ? said`${named}`.text : ""}${more}.`)];
}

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
    inputs: (_names, _titled, sees) =>
      appsThatItReads(graph, place.id, who, [place.id], (id) => sees(cardTarget(id))),
  };
}
