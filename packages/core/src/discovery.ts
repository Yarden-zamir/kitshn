// Pure reads over a single caller's snapshot. A match says nothing about authority to run an operation.
import { ACTION_NAME, externalPluginOf, isJsonObject } from "./card.ts";
import { addressConfigs, cardLook, configHostnames, hostOf } from "./card-look.ts";
import { HIDDEN_PLACE, HIDDEN_PLACE_ID, PLACE_EDGE_ID } from "./model.ts";
import type { HasCapabilities } from "./card.js";

/** The refusal of a passive read for an identity that never called an op. The plain read makes its Member, without a request. */
export const NOT_REGISTERED =
  "Run kitshn op state.read with this same identity to register it as a Member, then repeat your search. Discovery alone cannot register you.";

type Named = { readonly id: string; readonly name: string };
type VisibleCard = {
  readonly id: string;
  readonly roomId: string;
  readonly placeId: string | null;
  /** No file arrived yet. `publish`: the caller may publish one. */
  readonly empty?: "publish" | "view" | undefined;
  /** The live version of a Site on the edge. */
  readonly release?: string | undefined;
} & (
  | (Named & HasCapabilities & { readonly look?: string })
  | { readonly title: string; readonly look: string; readonly configs: Readonly<Record<string, unknown>> }
);

/** The common fields of state.read, the map snapshot and the CLI's readState projection. */
export interface VisibleState {
  readonly cards: readonly VisibleCard[];
  readonly rooms: readonly Named[];
  readonly places?: readonly { readonly placeId: string; readonly name: string }[];
  readonly members?: readonly Named[];
}

type Label = { readonly id: string; readonly label: string };
type Context = {
  readonly room: Label | null;
  readonly place: Label | null;
};
type CardMatch = Label & Context & { readonly kind: "card"; readonly look: string };
/** An Action's id is its name on this card. */
type ActionMatch = Label &
  Context & {
    readonly kind: "action";
    readonly cardId: string;
    readonly cardLabel: string;
  };
export type DiscoveryTarget = CardMatch | ActionMatch | (Label & { readonly kind: "room" | "member" });

export interface TargetQuery {
  readonly text?: string;
  readonly kind?: DiscoveryTarget["kind"];
  readonly cardId?: string;
  readonly roomId?: string;
  readonly placeId?: string;
  readonly cursor?: number | null;
  /** At most 100, and 25 by default. */
  readonly limit?: number | "all";
}

export interface TargetPage {
  readonly matches: readonly DiscoveryTarget[];
  readonly cursor: number | null;
  /** How many match in all, independent of the page. */
  readonly total: number;
  readonly resolution: "none" | "ambiguous" | "exact";
  /** Resolved over the entire filtered snapshot, independent of the page. */
  readonly exact: DiscoveryTarget | null;
}

export type DiscoveryParam =
  | { readonly type: "enum"; readonly values: readonly string[] }
  | { readonly type: "int"; readonly min: number; readonly max: number }
  | { readonly type: "string"; readonly pattern: string; readonly maxLength?: number };

type ActionDescription = ActionMatch & {
  readonly actionKind: "command" | "http";
  readonly hidden: boolean;
  readonly level: "use" | "control";
  readonly params: Readonly<Record<string, DiscoveryParam>>;
};
type CardDescription = CardMatch & {
  readonly empty?: "publish" | "view";
  readonly release?: string;
  readonly hosts: readonly string[];
  readonly actions: readonly ActionMatch[];
};
export type TargetDescription =
  CardDescription | ActionDescription | (Label & { readonly kind: "room" | "member" });

const folded = (text: string) => text.normalize("NFC").toLowerCase();

/**
 * A name as one plain word, such as `climbing-log`. Separators, punctuation and emoji may go. Empty for a name with a
 * letter or a digit that would be lost, so `caf` never stands for Café: such a name goes by its whole text or its id.
 */
export function slugOf(text: string): string {
  const lower = folded(text);
  if (/(?![a-z0-9])[\p{L}\p{N}]|(?<=[a-z0-9])(?!\p{Variation_Selector})\p{M}/u.test(lower)) return "";
  return lower
    .split(/[^a-z0-9]+/)
    .filter((part) => part !== "")
    .join("-");
}

/** Whether `word` is the name `label`, in any case or as one plain word. */
const isName = (label: string, word: string) =>
  folded(label) === folded(word) || (slugOf(word) !== "" && slugOf(label) === slugOf(word));

/** What `word` names among `things`: the one with that id, else each one with that name. Several are no answer. */
export function named<T extends Label>(things: readonly T[], word: string): readonly T[] {
  const byId = things.find((thing) => thing.id === word);
  return byId === undefined ? things.filter((thing) => isName(thing.label, word)) : [byId];
}

/** The word that a person reads and that `named` takes for each thing: its name, or its id when the name is not its own. */
export function wordsFor<T extends Label>(things: readonly T[]): ReadonlyMap<T, string> {
  const ids = new Set(things.map((thing) => thing.id));
  const count = new Map<string, number>();
  const keys = (thing: T) => new Set([folded(thing.label), slugOf(thing.label)]);
  for (const thing of things) for (const key of keys(thing)) count.set(key, (count.get(key) ?? 0) + 1);
  return new Map(
    things.map((thing) => {
      const { id, label } = thing;
      const own = [...keys(thing)].every((key) => key === "" || count.get(key) === 1);
      const word = /^[A-Za-z0-9][\w.-]*$/.test(label) ? label : slugOf(label) || label;
      const plain = word !== "" && !/^-|[\p{Cc}\p{Cf}]/u.test(word) && (word === id || !ids.has(word));
      return [thing, own && plain ? word : id] as const;
    }),
  );
}

const title = (card: VisibleCard) => ("title" in card ? card.title : card.name) || card.id;

function contextOf(visible: VisibleState) {
  const rooms = new Map(visible.rooms.map(({ id, name }) => [id, { id, label: name }]));
  const places = new Map((visible.places ?? []).map(({ placeId: id, name }) => [id, { id, label: name }]));
  if (!places.has(PLACE_EDGE_ID)) places.set(PLACE_EDGE_ID, { id: PLACE_EDGE_ID, label: "Cloudflare edge" });
  // The map has no separate list of places. state.read lists only machines there, excluding the edge.
  for (const card of visible.cards) {
    if ("configs" in card ? card.look === "place" : card.capabilities.place !== undefined)
      places.set(card.id, { id: card.id, label: title(card) });
  }
  return (card: VisibleCard): CardMatch => ({
    kind: "card",
    id: card.id,
    label: title(card),
    look: "configs" in card ? card.look : (card.look ?? cardLook(card)),
    room: rooms.get(card.roomId) ?? null,
    // A caller can have an app and not the card of its machine (`map/hidden-machine`).
    place:
      card.placeId === null
        ? null
        : (places.get(card.placeId) ?? { id: HIDDEN_PLACE_ID, label: HIDDEN_PLACE }),
  });
}

export function hostsOf(card: VisibleCard): string[] {
  const configs =
    "configs" in card
      ? Object.keys(card.configs)
          .filter((key) => key === "workload" || externalPluginOf(key) !== null)
          .map((key) => card.configs[key])
      : addressConfigs(card);
  // Legacy bare addresses may include paths or credentials. Publish hostnames only.
  return [
    ...new Set(
      configs
        .flatMap(configHostnames)
        .filter((host) => /^[a-z0-9._-]+$/.test(host) || /^\[[a-f0-9:]+\]$/.test(host)),
    ),
  ];
}

function paramOf(value: unknown): DiscoveryParam | null {
  if (!isJsonObject(value)) return null;
  const { type, min, max, values, pattern, maxLength } = value;
  if (
    type === "int" &&
    typeof min === "number" &&
    typeof max === "number" &&
    Number.isSafeInteger(min) &&
    Number.isSafeInteger(max) &&
    min <= max
  )
    return { type, min, max };
  if (
    type === "enum" &&
    Array.isArray(values) &&
    values.length > 0 &&
    values.length <= 50 &&
    values.every((item): item is string => typeof item === "string" && item.length > 0 && item.length <= 256)
  )
    return { type, values: [...values] };
  if (type === "string" && typeof pattern === "string" && pattern.length > 0 && pattern.length <= 256) {
    if (maxLength === undefined) return { type, pattern };
    if (typeof maxLength === "number" && Number.isInteger(maxLength) && maxLength >= 1 && maxLength <= 1024)
      return { type, pattern, maxLength };
  }
  return null;
}

function paramsOf(action: Readonly<Record<string, unknown>>) {
  const raw = action["params"] === undefined ? {} : action["params"];
  if (!isJsonObject(raw)) return null;
  const params: Record<string, DiscoveryParam> = {};
  for (const [name, value] of Object.entries(raw)) {
    const param = paramOf(value);
    if (!ACTION_NAME.test(name) || !param) return null;
    params[name] = param;
  }
  return params;
}

/** Shared by the inspector and discovery. Only the declared Action fields leave this decoder. */
export function actionMetadata(id: string, action: unknown) {
  if (!ACTION_NAME.test(id) || !isJsonObject(action)) return null;
  const { title, hidden, level, kind } = action;
  if (hidden !== undefined && typeof hidden !== "boolean") return null;
  if (typeof title !== "string" || !title || (level !== "use" && level !== "control")) return null;
  if (kind !== undefined && kind !== "command" && kind !== "http") return null;
  const params = paramsOf(action);
  return params
    ? ({ title, level, hidden: hidden === true, params, kind: kind ?? "command" } as const)
    : null;
}

function* actionsOf(card: VisibleCard, target: CardMatch, directId?: string) {
  const config = "configs" in card ? card.configs.actions : card.capabilities.actions?.config;
  if (!isJsonObject(config)) return;
  for (const id of directId === undefined ? Object.keys(config) : [directId]) {
    const info = Object.hasOwn(config, id) && actionMetadata(id, config[id]);
    if (!info || (directId === undefined && info.hidden)) continue;
    const { title, level, params, kind, hidden } = info;
    const match: ActionMatch = {
      kind: "action",
      id,
      label: title,
      cardId: target.id,
      cardLabel: target.label,
      room: target.room,
      place: target.place,
    };
    yield { match, params, level, actionKind: kind, hidden } as const;
  }
}

/** Filter before paging. A suggestion, even the only one, never resolves a partial query. */
export function findTargets(visible: VisibleState, query: TargetQuery | string = {}): TargetPage {
  const {
    text = "",
    kind,
    roomId,
    placeId,
    cardId,
    cursor,
    limit,
  } = typeof query === "string" ? { text: query } : query;
  const start = cursor && Number.isSafeInteger(cursor) && cursor > 0 ? cursor : 0;
  const size =
    limit === "all"
      ? Infinity
      : limit && Number.isSafeInteger(limit) && limit > 0
        ? Math.min(limit, 100)
        : 25;
  const matches: DiscoveryTarget[] = [];
  const term = text.toLowerCase();
  const host = hostOf(text);
  let count = 0;
  let best = 0;
  let exact: DiscoveryTarget | null = null;
  function add(target: DiscoveryTarget, hosts: readonly string[] = []) {
    const id = target.id.toLowerCase();
    const label = target.label.toLowerCase();
    const byHost = host !== null && hosts.includes(host);
    // An Action title is presentation text. Only its declared name identifies it on the card.
    const byName = target.kind !== "action" && term !== "" && isName(target.label, text);
    if (
      !byHost &&
      !byName &&
      !id.includes(term) &&
      !label.includes(term) &&
      !hosts.some((item) => item.includes(term))
    )
      return;
    if (count++ >= start && matches.length < size) matches.push(target);
    if (!term) return;
    const rank = target.id === text ? 2 : byName || byHost ? 1 : 0;
    if (rank > best) {
      best = rank;
      exact = target;
    } else if (rank === best) exact = null;
  }
  if (!kind || kind === "card" || kind === "action") {
    const summarize = contextOf(visible);
    for (const card of visible.cards) {
      if (!card.id || (cardId !== undefined && card.id !== cardId)) continue;
      if (roomId !== undefined && card.roomId !== roomId) continue;
      if (placeId !== undefined && card.placeId !== placeId) continue;
      const match = summarize(card);
      if (kind !== "action") add(match, term ? hostsOf(card) : []);
      if (kind !== "card") for (const { match: action } of actionsOf(card, match)) add(action);
    }
  }
  if (roomId === undefined && placeId === undefined && cardId === undefined) {
    if (!kind || kind === "room")
      for (const { id, name } of visible.rooms) if (id) add({ kind: "room", id, label: name });
    if (!kind || kind === "member")
      for (const { id, name } of visible.members ?? []) if (id) add({ kind: "member", id, label: name });
  }
  return {
    matches,
    cursor: count > start + size ? start + size : null,
    total: count,
    resolution: best === 0 ? "none" : exact === null ? "ambiguous" : "exact",
    exact,
  };
}

export type DiscoveryRef =
  | { readonly kind: "card" | "room" | "member"; readonly id: string }
  | { readonly kind: "action"; readonly cardId: string; readonly id: string };

/** An exact card id, or a scoped reference. Only a direct card + Action name can describe a hidden Action. */
export function describeTarget(
  visible: VisibleState,
  id: string | { readonly kind: "card"; readonly id: string },
): CardDescription | null;
export function describeTarget(
  visible: VisibleState,
  id: Extract<DiscoveryRef, { kind: "action" }>,
): ActionDescription | null;
export function describeTarget(visible: VisibleState, id: string | DiscoveryRef): TargetDescription | null;
export function describeTarget(visible: VisibleState, id: string | DiscoveryRef): TargetDescription | null {
  const ref = typeof id === "string" ? ({ kind: "card", id } as const) : id;
  if (!ref.id) return null;
  if (ref.kind === "room" || ref.kind === "member") {
    const entry = (ref.kind === "room" ? visible.rooms : visible.members)?.find((item) => item.id === ref.id);
    return entry ? { kind: ref.kind, id: entry.id, label: entry.name } : null;
  }
  const cardId = ref.kind === "action" ? ref.cardId : ref.id;
  const card = visible.cards.find((item) => item.id === cardId);
  if (!card || !cardId) return null;
  const target = contextOf(visible)(card);
  if (ref.kind === "card")
    return {
      ...target,
      hosts: hostsOf(card),
      ...(card.empty ? { empty: card.empty } : {}),
      ...(card.release ? { release: card.release } : {}),
      actions: Array.from(actionsOf(card, target), ({ match }) => match),
    };
  if (ref.kind !== "action") return null;
  for (const { match, params, level, actionKind, hidden } of actionsOf(card, target, ref.id)) {
    return { ...match, level, actionKind, hidden, params };
  }
  return null;
}

type LookupParents = Pick<TargetQuery, "cardId" | "roomId" | "placeId">;
export type ChoiceInput =
  | DiscoveryParam
  | {
      readonly type: "target";
      readonly query: Omit<TargetQuery, keyof LookupParents> & { readonly kind: DiscoveryTarget["kind"] };
    }
  | { readonly type: "path" }
  | { readonly type: "unavailable" | "restricted" };

export type InputChoices =
  | { readonly kind: "enum"; readonly values: readonly string[] }
  | { readonly kind: "int"; readonly min: number; readonly max: number }
  | { readonly kind: "string"; readonly pattern: string; readonly maxLength: number }
  | (TargetPage & { readonly kind: "targets" })
  | { readonly kind: "path" | "unavailable" | "restricted" };

/** Static Action declarations need no snapshot. Paths stay on the originating device.
 * A target lookup only takes exact parent ids, never arbitrary form values or a previous selection. */
export function choicesFor<const T extends readonly string[]>(
  input: { readonly type: "enum"; readonly values: T },
  parents: LookupParents,
  visible: VisibleState | null,
): { readonly kind: "enum"; readonly values: T };
export function choicesFor(
  input: ChoiceInput,
  parents: LookupParents,
  visible: VisibleState | null,
): InputChoices;
export function choicesFor(
  input: ChoiceInput,
  parents: LookupParents,
  visible: VisibleState | null,
): InputChoices {
  switch (input.type) {
    case "enum":
      return { kind: "enum", values: input.values };
    case "int":
      return { kind: "int", min: input.min, max: input.max };
    case "string":
      return { kind: "string", pattern: input.pattern, maxLength: input.maxLength ?? 256 };
    case "target": {
      if (
        !visible ||
        (input.query.kind === "member" && !visible.members) ||
        (input.query.kind === "action" && !parents.cardId)
      )
        return { kind: "unavailable" };
      const { cardId, roomId, placeId } = parents;
      return {
        kind: "targets",
        ...findTargets(visible, {
          ...input.query,
          ...(cardId === undefined ? {} : { cardId }),
          ...(roomId === undefined ? {} : { roomId }),
          ...(placeId === undefined ? {} : { placeId }),
        }),
      };
    }
    case "path":
    case "restricted":
    case "unavailable":
      return { kind: input.type };
  }
}
