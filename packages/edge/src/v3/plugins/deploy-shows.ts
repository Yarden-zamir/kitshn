// What a Compose deploy changes about its card besides the app itself, for the page of its request.
import {
  PLACE_EDGE_ID,
  PRIVATE_ROOM_ID,
  addresses,
  decides,
  details,
  inside,
  line,
  parts,
  said,
  targetOf,
  type AskLine,
  type AskNames,
  type Place,
  type Said,
  type Shows,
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

export const deployExtras: {
  readonly [K in keyof DeployExtras]-?: Place<DeployExtras[K] | undefined, unknown>;
} = {
  actions: allActions,
  hostAccess: decides.line((settings: readonly string[] | undefined, input: unknown, names: AskNames) => {
    if (settings !== undefined)
      return said`Its containers may use of the machine: ${settings.length === 0 ? said`nothing more than usual` : settings}`;
    const kept = hostAccessIn(names.config(targetOf(input), "workload"));
    return kept.length === 0 ? null : said`Its containers keep what they may use of the machine: ${kept}`;
  }),
  proxies: decides.line((ids: readonly string[] | undefined, input: unknown, names: AskNames) => {
    // It runs the code of a pull request, so `syncProxyLinks` gives it none.
    if (names.preview(targetOf(input)))
      return ids === undefined || ids.length === 0
        ? null
        : said`It is a preview, so it gets none of the proxies of the app.`;
    const cards = (ids ?? names.proxies(targetOf(input))).map((id) => names.card(id));
    if (ids !== undefined) return said`Calls outside APIs through: ${cards}`;
    return cards.length === 0 ? null : said`Keeps calling outside APIs through: ${cards}`;
  }),
  proxyAliases: details(
    "Name for a proxy",
    (aliases: DeployExtras["proxyAliases"], _input: unknown, names: AskNames) =>
      Object.keys(aliases ?? {})
        .sort()
        .map((alias) => said`${alias} for ${names.card(aliases![alias]!)}`),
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

const mayText = (
  { who, level, ops, needsPasskey, asks, expiresIn }: SuggestedWire,
  app = said`the preview`,
): Said => {
  const name =
    who.kind === "everyone"
      ? said`Anyone, also without a login,`
      : who.kind === "email"
        ? said`The person ${who.email}`
        : who.kind === "repo"
          ? said`The workflows of ${who.repo}`
          : said`${who.kind === "machine" ? said`The machine` : said`The person or group`} ${who.name}`;
  const what = { view: said`open`, use: said`use`, control: said`control` }[level];
  return said`${name} may ${what} ${app}${ops === undefined ? said`` : said`, only for ${ops}`}${expiresIn === undefined ? said`` : said`, for ${expiresIn}`}${asks === undefined ? said`` : said`, and asks ${asks} each time`}${needsPasskey === true ? said`, with a passkey` : said``}`;
};
/** The Room and the Wires of a new preview card. */
export const suggestShows: Shows<Suggest> = {
  room: decides("Room of a new preview", (room: string | undefined, _input: unknown, names) =>
    room === undefined ? names.room(PRIVATE_ROOM_ID) : said`${room}`,
  ),
  wires: decides.line((wires: Suggest["wires"]) => (wires ?? []).map((wire) => mayText(wire))),
};

/** A new app whose share needs several approvals. An ordinary approver chooses these on a screen of its own. */
export interface NewApp {
  readonly placeId: string;
  /** Whether its machine is awake and does not check Compose files. */
  readonly unguarded: boolean;
  readonly roomId: string;
  /** Whether anyone on the internet opens what is in the Room. */
  readonly openRoom: boolean;
  /** Who else opens it. */
  readonly viewers: readonly string[];
  readonly hostAccess: readonly string[];
  /** `open`: anyone can call it already. */
  readonly proxies: readonly { readonly id: string; readonly open: boolean }[];
  readonly hostnames: readonly string[];
  readonly env: readonly {
    readonly key: string;
    readonly kind: "secret" | "value" | "literal";
    readonly optional?: boolean;
  }[];
  /** `open`: it reaches everyone, also through a group. `isNew`: nobody has this address yet. */
  readonly wires: readonly (SuggestedWire & { readonly open: boolean; readonly isNew: boolean })[];
  readonly skipped: readonly string[];
  readonly lan: boolean;
  /** Whether a deploy to the new app needs an approval. */
  readonly asksAgain: boolean;
}
const VIEWERS_SHOWN = 20;
/** Who opens the new app through its Room. Whom somebody who reads this may not see only counts. */
function viewerLines({ roomId, openRoom, viewers }: NewApp, names: AskNames): readonly AskLine[] {
  if (openRoom)
    return [line.open(said`Anyone on the internet can open what is in the Room ${names.room(roomId)}.`.text)];
  const known = viewers.slice(0, VIEWERS_SHOWN).flatMap((id) => {
    const name = names.member(id);
    return name.text === id ? [] : [name];
  });
  const more = viewers.length - known.length;
  return viewers.length === 0
    ? []
    : [
        line.change(
          said`Who can open it through its Room: ${[...known, ...(more > 0 ? [said`${more} more`] : [])]}.`
            .text,
        ),
      ];
}
export const newAppLines = (app: NewApp, names: AskNames): readonly AskLine[] => [
  line.decides(
    (app.placeId === PLACE_EDGE_ID
      ? said`It runs on Cloudflare.`
      : said`It runs on the machine ${names.card(app.placeId)}.`
    ).text,
  ),
  ...(app.lan ? [line.decides("Only its own network reaches it. Cloudflare gets no address for it.")] : []),
  ...inside(null, { hostnames: addresses }, { hostnames: app.hostnames }, names),
  ...(app.hostAccess.length > 0
    ? [line.decides(said`Its containers may use of the machine: ${app.hostAccess}`.text)]
    : []),
  ...(app.unguarded
    ? [
        line.change(
          "This machine runs an older kitshn that does not check Compose files. The app could use anything on it.",
        ),
      ]
    : []),
  ...(app.proxies.length > 0
    ? [line.decides(said`Calls outside APIs through: ${app.proxies.map(({ id }) => names.card(id))}`.text)]
    : []),
  ...app.proxies.flatMap(({ id, open }) =>
    open ? [line.open(said`Anyone can already call ${names.card(id)} and spend its key.`.text)] : [],
  ),
  ...viewerLines(app, names),
  ...app.wires.map((wire) => {
    const may = mayText(wire, said`it`).text + (wire.isNew ? ", and is new here." : ".");
    if (!wire.open) return line.decides(may);
    return line.open(wire.who.kind === "everyone" ? may : `${may} That includes anyone without a login.`);
  }),
  ...app.skipped.map((what) => line.change(`Left out: ${what.replace(/\.$/, "")}.`)),
  ...app.env.map(({ key, kind, optional }) =>
    line.detail(said`Gets the ${said`${kind}`} ${key}`.text + (optional ? ", if it is set" : "")),
  ),
  ...(app.asksAgain
    ? [
        line.change("This makes the app without files. Its first deploy asks again, for the files."),
        line.change("The deployer gets no share of its own. The shares of the Room cover the new app."),
      ]
    : [
        line.change(
          "The deployer controls the Room already, so it can deploy to the new app without asking again.",
        ),
      ]),
];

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
