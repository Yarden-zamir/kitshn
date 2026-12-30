// What a Compose deploy changes about its card besides the app itself, for the page of its request.
import type { NotUsed } from "../kernel/claims.ts";
import {
  PLACE_EDGE_ID,
  PRIVATE_ROOM_ID,
  addresses,
  decides,
  deciding,
  detail,
  details,
  hostAccessText,
  inside,
  joined,
  isRecord,
  line,
  newAppPage,
  parts,
  said,
  targetOf,
  wireText,
  type AskLine,
  type AskNames,
  type CardId,
  type MemberId,
  type ThingFacts,
  type InputLine,
  type NewApp,
  type NewAppWire,
  type Place,
  type Said,
  type Shows,
  refNames,
} from "@kitshn/core";
import { Option, Schema } from "effect";
import { bundleShows } from "../../../../daemon/src/v3/driver-contracts.ts";
import { ComposeBundleInput } from "../../../../daemon/src/v3/protocol.ts";
import type {
  RecipeActions,
  RecipePreviewLimits,
  Suggest,
  SuggestedWire,
} from "../../../../kitshn/src/v3/recipe.ts";
import { allActions } from "./action-shows.ts";

/** The host-access settings in the `workload` config of a Compose card. A deploy that names none keeps them. */
export const hostAccessIn = (
  config: Readonly<Record<string, unknown>> | null | undefined,
): readonly string[] => {
  const value = config?.["hostAccess"];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
};

interface DeployExtras {
  readonly actions?: typeof RecipeActions.Type;
  readonly previewLimits?: RecipePreviewLimits;
  readonly proxies?: readonly string[];
  readonly proxyAliases?: Readonly<Record<string, string>>;
  readonly hostAccess?: readonly string[];
}

/**
 * A setting that stands on the card, so the card says what is in force now. More than a deploy changes it: another
 * machine takes the rights on the old one away, for example. `now`: undefined when the call leaves it out.
 */
const onTheCard = (
  now: readonly Said[] | undefined,
  before: readonly Said[],
  words: Readonly<Record<"now" | "keeps" | "none", Said>>,
): readonly InputLine[] => {
  const after = now ?? before;
  const same = [after, before].map((all) =>
    all
      .map(({ text }) => text)
      .sort()
      .join("\n"),
  );
  if (same[0] === same[1])
    return after.length === 0 && now === undefined
      ? []
      : [
          {
            ...deciding(
              after.length === 0 ? said`${words.now}: ${words.none}` : said`${words.keeps}: ${after}`,
            ),
            compared: "same",
          },
        ];
  const was = before.length === 0 ? said`` : said` (before: ${before})`;
  return [
    { ...deciding(said`${words.now}: ${after.length === 0 ? words.none : after}${was}`), compared: "change" },
  ];
};

export const deployExtras: {
  readonly [K in keyof DeployExtras]-?: Place<DeployExtras[K] | undefined, unknown>;
} = {
  actions: allActions,
  hostAccess: parts((settings: readonly string[] | undefined, input: unknown, names) =>
    onTheCard(
      settings?.map(hostAccessText),
      hostAccessIn(names.config(targetOf(input), "workload")).map(hostAccessText),
      {
        now: said`Its containers may use of the machine`,
        keeps: said`Its containers keep what they may use of the machine`,
        none: said`nothing more than usual`,
      },
    ),
  ),
  proxies: parts((ids: readonly string[] | undefined, input: unknown, names) => {
    // It runs the code of a pull request, so `syncProxyLinks` gives it none.
    if (names.preview(targetOf(input)))
      return ids === undefined || ids.length === 0
        ? []
        : [deciding(said`It is a preview, so it gets none of the proxies of the app.`)];
    const called = (all: readonly string[]) => all.map((id) => names.card(id));
    return onTheCard(ids && called(ids), called(names.proxies(targetOf(input))), {
      now: said`Calls outside APIs through`,
      keeps: said`Keeps calling outside APIs through`,
      none: said`(none)`,
    });
  }),
  proxyAliases: parts((aliases: DeployExtras["proxyAliases"], input: unknown, names) =>
    (input as DeployExtras).proxies === undefined && names.proxies(targetOf(input)).length > 0
      ? [{ ...detail(said`The names for its proxies stay the same.`), keeps: true }]
      : Object.keys(aliases ?? {})
          .sort()
          .map((alias) => detail(said`Name for a proxy: ${alias} for ${names.card(aliases![alias]!)}`)),
  ),
  previewLimits: details("Limits of its previews", (limits: RecipePreviewLimits | undefined) =>
    limits === undefined
      ? null
      : said`${[
          ...(limits.cpus === undefined ? [] : [said`${limits.cpus} CPUs`]),
          ...(limits.memory === undefined ? [] : [said`${limits.memory} of memory`]),
        ]}`,
  ),
};

/** A share as a recipe writes it. */
const recipeWire = ({ who, level, ops, needsPasskey, asks, expiresIn }: SuggestedWire): NewAppWire => ({
  whoKind: who.kind,
  label:
    who.kind === "everyone"
      ? ""
      : who.kind === "email"
        ? who.email
        : who.kind === "repo"
          ? who.repo
          : who.name,
  level,
  ops: ops ?? null,
  needsPasskey: needsPasskey === true,
  asksName: asks ?? null,
  expiresIn: expiresIn ?? null,
});
/** The Room and the Wires of a new preview card. Whoever is asked gives nothing that lasts longer than the run. */
export const previewShows: Shows<Suggest> = {
  room: decides("Room of a new preview", (room: string | undefined, _input: unknown, names) =>
    room === undefined ? names.room(PRIVATE_ROOM_ID) : said`${room}`,
  ),
  wires: decides.line((wires: Suggest["wires"]) => {
    const lasts = ({ who, level }: SuggestedWire) => level === "control" || who.kind === "repo";
    const all = wires ?? [];
    const out = all.filter(lasts).map((wire) => recipeWire(wire).label || "everyone");
    return [
      ...all.filter((wire) => !lasts(wire)).map((wire) => wireText(recipeWire(wire), said`the preview`)),
      ...(out.length === 0
        ? []
        : [
            said`Its recipe suggests a share for ${out} too. Nobody gets that, because it would outlive this run.`,
          ]),
    ];
  }),
};

/** What the page for several approvers says besides `newAppPage`. An ordinary approver still chooses there. */
export interface SettledApp extends NewApp {
  readonly placeId: string;
  readonly hostnames: readonly string[];
  readonly skipped: readonly string[];
  readonly lan: boolean;
  /** Whether the deployer can keep control of the new app. "already": they control its Room without an approval. */
  readonly keeps: boolean | "already";
  readonly deployer: Said;
  /** The deployer is a repository: its branches and tags that deploy. Whoever can push to them decides what runs. */
  readonly repo: readonly string[] | null;
  readonly several: boolean;
  readonly service: boolean;
  /** Its recipe has Actions. */
  readonly buttons: boolean;
  /** The titles of those that run a command on the machine. */
  readonly commands: readonly string[];
  /** What its builds get with it. `left`: nobody who says yes can give these, so the builds ask for them later. */
  readonly builds: {
    readonly machines: readonly CardId[];
    readonly keys: readonly CardId[];
    readonly left: readonly CardId[];
  } | null;
}
export function settledAppLines(app: SettledApp, names: AskNames): readonly AskLine[] {
  const { opens, reaches, gets } = newAppPage(app, names);
  return [
    line.decides(
      (app.placeId === PLACE_EDGE_ID
        ? said`It runs on Cloudflare.`
        : said`It runs on the machine ${names.card(app.placeId)}.`
      ).text,
    ),
    ...(app.lan ? [line.decides("Only its own network reaches it. Cloudflare gets no address for it.")] : []),
    ...inside(null, { hostnames: addresses }, { hostnames: app.hostnames }, names),
    ...reaches.map((text) => line.decides(`Outside its containers: ${text}`)),
    ...opens.map(line.open),
    ...gets,
    ...app.skipped.map((what) => line.change(`Left out: ${what.replace(/\.$/, "")}.`)),
    ...(app.keeps === "already"
      ? [
          line.change(
            "The deployer controls the Room already, so it can deploy to the new app without asking again.",
          ),
        ]
      : [
          ...(app.keeps ? keepsLines(app, names) : []),
          onceSays(
            `makes the app and lets one deploy go live within a day. It gives ${app.buttons ? "no shares and no buttons" : "no shares"}${app.builds ? ", and starts no builds" : ""}`,
          ),
        ]),
  ];
}

const NOT_USED: Record<NotUsed, Said> = {
  several: said`because it cannot tell which one the repository means`,
  repository: said`because another repository has it`,
  kind: said`because it is another kind of app than this recipe makes`,
  place: said`because it runs where a new card of this recipe could not go`,
  approver: said`because whoever approves this app must also control all of that card`,
};
/** An older card names the repository, and it still gets a new one. */
export function notUsedLine(
  { cards, why }: { readonly cards: readonly { readonly id: CardId }[]; readonly why: NotUsed },
  repo: Said,
  names: AskNames,
): AskLine {
  const all = cards.map(({ id }) => names.card(id));
  const [them, one, which] =
    all.length > 1
      ? [said`them`, said`one of them`, said`These cards name ${repo} already: ${all}`]
      : [said`it`, said`it`, said`The card ${all[0]!} names ${repo} already`];
  // The recipe cannot go to an app of another kind, and two repositories must not deploy to one card.
  const instead =
    why === "kind" || why === "repository"
      ? said``
      : said` To use ${one} instead, share its control with ${repo} and name it with card in the recipe.`;
  return line.change(said`${which}. kitshn does not use ${them}, ${NOT_USED[why]}.${instead}`.text);
}

/** A repository gets the card that a computer made for it, in place of a new one. */
export function givenCardLines(
  card: Pick<SettledApp, "placeId" | "deployer" | "repo" | "service" | "commands"> & {
    readonly cardId: CardId;
    readonly addresses: readonly string[];
    readonly controllers: readonly { readonly id: MemberId; readonly limited: boolean }[];
    readonly openers: readonly MemberId[];
    /** `onLan`: only the network of its machine reaches it. `joins`: the yes makes that so, for good. `port`: `lanPort`. */
    readonly network: { readonly onLan: boolean; readonly joins: boolean; readonly port: boolean };
  },
  names: AskNames,
): readonly AskLine[] {
  const { deployer, addresses: hosts, network } = card;
  // Whom somebody who reads this may not see only counts.
  const listed = (all: readonly { readonly id: MemberId; readonly limited?: boolean }[]) => {
    const known = all.flatMap(({ id, limited }) => {
      const name = names.member(id);
      return name.text === id ? [] : [limited ? said`${name} (limited)` : name];
    });
    const more = all.length - known.length;
    return [...known, ...(more > 0 ? [said`${more} more`] : [])];
  };
  const people = listed(card.controllers);
  const openers = listed(card.openers.map((id) => ({ id })));
  return [
    line.change(
      said`A computer made this card and said that it is ${deployer}. kitshn did not check that.`.text,
    ),
    line.decides(
      (card.placeId === PLACE_EDGE_ID
        ? said`It runs on Cloudflare.`
        : said`It runs on the machine ${names.card(card.placeId)}.`
      ).text,
    ),
    ...(hosts.length > 0 ? [line.decides(said`Its addresses: ${hosts}`.text)] : []),
    ...(network.onLan
      ? [line.decides(said`Only its own network reaches it, and so what ${deployer} deploys to it.`.text)]
      : []),
    ...(network.joins
      ? [
          line.decides(
            network.onLan
              ? "It stays on that network, also if its machine uses the tunnel again."
              : "After a yes, only its own network reaches it, as the recipe says. Cloudflare stops serving it. Its DNS records, its sign-in and its tunnel routes go.",
          ),
        ]
      : []),
    ...(network.port && (network.onLan || network.joins)
      ? [
          line.open(
            "An Everyone Wire can open the LAN port on every machine address, including public addresses.",
          ),
        ]
      : []),
    line.power(
      said`These control the card, and so what ${deployer} deploys to it and the keys there: ${people}.`.text,
    ),
    ...(openers.length > 0
      ? [line.power(said`These can open what ${deployer} deploys to it: ${openers}.`.text)]
      : []),
    ...keepsLines({ ...card, several: false, builds: null }, names),
    onceSays(
      said`gives ${deployer} the card and lets one deploy go live within a day. After that, it needs a share of the card${network.joins ? said`. The change to the network of its machine stays` : said``}`
        .text,
    ),
    line.choice(
      said`Deny: the card does not name ${deployer} any more, so the next deploy from a computer makes another one unless it names this card. The repository then asks for a card of its own${
        hosts.length > 0 ? said`, and cannot use an address that this card has` : said``
      }.`.text,
    ),
  ];
}

/** How somebody takes a yes that lasts back. */
export const forGood = line.choice(
  "Approve: for good. Take it back on the card of the app, under Who has access. What runs already goes on.",
);

/** What "Approve once" does. */
export const onceSays = (does: string) => line.choice(`Approve once: ${does}.`);
/** The code of a service on its machine. `repo`: whose code it is. */
export const runsSay = (repo: Said | null, machine: Said) =>
  line.power(
    said`Each new version of ${repo ? said`the code of ${repo}` : said`this app`} runs on the machine ${machine} as the user of kitshn, and can do what that user can.`
      .text,
  );
/** The buttons of a service run on its machine too, by the same right. */
export const buttonsSay = (titles: readonly string[]) =>
  line.power(
    (titles.length === 0
      ? said`Buttons that later versions bring run there too.`
      : said`Its buttons run there too: ${titles}. Also buttons that later versions bring.`
    ).text,
  );
/** `refs`: only these branches and tags count. Missing: each push counts, as for a build or a preview. */
export const pushersSay = (repo: Said, can: Said, refs?: readonly string[]) =>
  line.power(
    said`Everyone who can push to ${refs ? said`${refNames(refs)} of ${repo}` : repo} can ${can}.`.text,
  );
export const severalSay = (deployer: Said) =>
  line.power(said`After this, ${deployer} deploys this app without asking any of you.`.text);

/** The code of an app on a machine, and the keys that its builds get, in the words of each page. */
export function buildLines(
  { machines, keys }: { readonly machines: readonly CardId[]; readonly keys: readonly CardId[] },
  names: AskNames,
): readonly Said[] {
  const cards = (ids: readonly CardId[], between: string) =>
    joined(
      ids.map((id) => names.card(id)),
      between,
    );
  return [
    ...(machines.length === 0
      ? []
      : [
          said`Each new version is built on ${machines.length === 1 ? said`the machine` : said`one of these machines:`} ${cards(machines, ", ")}, as the user of kitshn. Its code can do there what that user can.`,
        ]),
    ...(keys.length === 0 ? [] : [said`Its builds get all keys of: ${cards(keys, " and ")}`]),
  ];
}

/** What a yes that lasts gives whoever deploys. None of it may fold away, so nobody says yes to what they did not see. */
function keepsLines(
  {
    deployer,
    several,
    service,
    repo,
    placeId,
    builds,
    commands,
  }: Pick<SettledApp, "deployer" | "several" | "service" | "repo" | "placeId" | "builds" | "commands">,
  names: AskNames,
): AskLine[] {
  return [
    line.power(
      said`${deployer} gets control of this one app, for good. It deploys new versions, runs commands in it, reads its keys, shares it and removes it, without asking.`
        .text,
    ),
    ...(repo ? [pushersSay(deployer, said`do all of this`, repo)] : []),
    ...(several ? [severalSay(deployer)] : []),
    ...(service ? [runsSay(repo ? deployer : null, names.card(placeId)), buttonsSay(commands)] : []),
    ...(builds ? buildLines(builds, names).map(({ text }) => line.power(text)) : []),
    ...(repo && builds ? [pushersSay(deployer, said`change what its builds run`)] : []),
    ...(builds && builds.left.length > 0
      ? [
          line.power(
            said`Its builds ask for these later, because whoever says yes here cannot give them: ${joined(
              builds.left.map((id) => names.card(id)),
              ", ",
            )}`.text,
          ),
        ]
      : []),
    forGood,
  ];
}

interface BundleCall {
  readonly bundle: Readonly<Record<string, unknown>>;
  readonly hostnames: readonly string[];
}
/** What the machine gets, and what the page reads. The preview fields come only from the card (`previewDeployOf`). */
export function bundleOf({ bundle, hostnames }: BundleCall): Readonly<Record<string, unknown>> {
  const { previewGroup: _group, previewLimits: _limits, ...own } = bundle;
  return { ...own, hostnames: [...hostnames] };
}
const decodeBundle = Schema.decodeUnknownOption(ComposeBundleInput);
/** The machine decodes the bundle, so here it can hold anything. What kitshn does not know shows by its name. */
export const bundlePlace = parts((_bundle: BundleCall["bundle"], call: BundleCall, names) => {
  const bundle = bundleOf(call);
  const known = Option.getOrNull(decodeBundle(bundle));
  return known === null
    ? inside(null, {}, bundle, names)
    : inside(null, bundleShows, { ...bundle, ...known }, names);
});

/** The rows of a Compose deploy: its addresses, and what the machine starts. */
export const addressThing = (hosts: readonly string[]): ThingFacts | null =>
  hosts.length === 0
    ? null
    : {
        kind: "settings",
        name: hosts.length === 1 ? "Address" : `${hosts.length} addresses`,
        short: said`${hosts}`.text,
        group: "now",
      };
export function bundleThing(bundle: Readonly<Record<string, unknown>>): ThingFacts {
  const { file, envNames, files, port } = bundle;
  const variables = Array.isArray(envNames) ? envNames.length : 0;
  const count = isRecord(files) && typeof files["count"] === "number" ? files["count"] : null;
  return {
    kind: "files",
    name: count === null ? "New version" : count === 1 ? "1 file" : `${count} files`,
    short: `Starts ${said`${typeof file === "string" ? file : "the app"}`.text}${typeof port === "number" ? `, at the port ${port} of the machine` : ""}${variables === 0 ? "" : `, with ${variables === 1 ? "1 variable" : `${variables} variables`}`}`,
    group: "now",
  };
}
