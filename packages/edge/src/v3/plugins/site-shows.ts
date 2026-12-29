// The Active Site features of a site on the page of a request (`site.configure` and a release): who may do what, which app
// or address a hook calls, and what starts by itself stand on the first screen. A call that changes a site shows what
// differs (`differenceOf`). Limits and storage details of a new feature stand in Details.
import {
  noDayLimit,
  Said,
  addressText,
  canonicalJson,
  deciding,
  fieldsOf,
  hiddenText,
  joined,
  line,
  lower,
  namesOf,
  newStarts,
  openApp,
  parts,
  said,
  sizeText,
  sorted,
  spanText,
  targetOf,
  visitorLimitsOf,
  visitorLimitsSaid,
  type InputLine,
  type AskNames,
  type VisitorLimits,
} from "@kitshn/core";
import {
  DEFAULT_HOOK_BODY_BYTES,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_NOTIFY_RATE_LIMIT,
  DEFAULT_PUBLIC_RATE_LIMIT,
  MAX_BODY_BYTES,
  envelopeOf,
  hasActiveFeatures,
  queryLevel,
  rulesOf,
  MACHINE_VISITORS,
  visitorsReachKitshn,
  uploadLimitsOf,
  uploadRulesOf,
  type ActiveConfig,
  type CollectionConfig,
  type CronConfig,
  type HookConfig,
  type InboundConfig,
  type NotifyConfig,
  type OpButtonConfig,
  type QueryConfig,
  type RateLimit,
  type UploadsConfig,
} from "@kitshn/core/active-site";
import {
  buttonName,
  hookName,
  keptOf,
  leftOutText,
  siteEntries,
  webhookName,
} from "../kernel/site-standing.ts";
import { valuesText } from "../kernel/things.ts";
import { differenceOf, part, stays, type Kind, type Part } from "./entry-shows.ts";

const WHO = {
  view: said`Whoever may open the app`,
  use: said`Whoever may use the app`,
  control: said`Whoever controls the app`,
  none: said`Nobody`,
  author: said`Whoever added it`,
  "author | control": said`Whoever added it or controls the app`,
};
type Who = keyof typeof WHO;
/** Who can do something now. The sentence starts with them, and the words for before stand inside of it. */
const who = <E>(value: (entry: E) => Who, can: Said): Part<E> => ({
  at: "line",
  value,
  words: (entry) => lower(WHO[value(entry)]),
  says: (words) => said`${words} can now ${can}`,
  access: true,
});
type SecretRef = { readonly storeId: string; readonly key: string };
const keyOf = ({ storeId, key }: SecretRef, names: AskNames) =>
  said`the key ${key} of ${names.card(storeId)}`;
const rate = ({ max, windowSec }: RateLimit) => said`${max} in ${spanText(windowSec * 1000)}`;
/** `usual`: the limit of a config that sets none. */
const limit = <E extends { readonly rateLimit?: RateLimit | false }>(
  whose: Said,
  usual: Said | RateLimit,
): readonly Part<E>[] => [
  {
    ...part(
      "detail",
      ({ rateLimit }: E) => rateLimit ?? (usual instanceof Said ? null : usual),
      (each) => (each === null ? (usual as Said) : each === false ? said`no limit` : rate(each)),
      whose,
    ),
    access: true,
  },
];
const size = <E>(label: Said, value: (entry: E) => number): readonly Part<E>[] => [
  part("detail", value, sizeText, label),
];
/** `site.configure` and a release write the caller here, and the entry reads its keys and apps with their access. */
const works = <E extends { readonly grantedBy?: string }>(reads: (entry: E) => boolean = () => true) => ({
  ...part(
    "detail",
    (entry: E) => (reads(entry) ? (entry.grantedBy ?? null) : null),
    (id, names) => (id === null ? said`whoever calls it` : names.member(id)),
    said`Works with the access of`,
  ),
  access: true as const,
});

const sendsTo = ({ target }: HookConfig, names: AskNames) =>
  said`a ${target.method ?? "POST"} to ${
    target.kind === "card"
      ? said`${names.card(target.cardId)} at the path ${addressText(target.path)}`
      : said`the address that ${keyOf(target.urlStore, names)} holds`
  }`;
const turnstileKey = ({ turnstile }: HookConfig, names: AskNames) =>
  turnstile ? said`with ${keyOf(turnstile.secretStore, names)}` : null;
const hooks: Kind<HookConfig> = {
  called: (name) => said`Hook ${name}`,
  line(name, hook, names) {
    const key = turnstileKey(hook, names);
    const checks = key === null ? said`` : said`. It checks visitors with Turnstile, ${key}`;
    return said`Hook ${name}: ${WHO[hook.level ?? "use"]} can make it send ${sendsTo(hook, names)}${checks}`;
  },
  parts: {
    level: [who(({ level = "use" }) => level, said`start it`)],
    target: [
      {
        at: "line",
        value: ({ target }) => ({ ...target, method: target.method ?? "POST" }),
        words: sendsTo,
        says: (words) => said`It now sends ${words}`,
      },
    ],
    envelope: [
      part(
        "detail",
        ({ envelope }) => envelopeOf(envelope),
        (what) => (what === "raw" ? said`the data as it came` : said`the data with who sent it`),
        said`Sends`,
      ),
    ],
    delivery: [
      part(
        "detail",
        ({ delivery = "sync" }) => delivery,
        (how) => (how === "queue" ? said`kitshn tries again` : said`the visitor sees it`),
        said`When the call fails`,
      ),
    ],
    maxAttempts: [
      part(
        "detail",
        ({ maxAttempts = DEFAULT_MAX_ATTEMPTS }) => maxAttempts,
        (most) => said`${most}`,
        said`Tries at most`,
      ),
    ],
    rateLimit: limit(
      said`Calls of one visitor at most`,
      said`the limits of visitors, and ${rate(DEFAULT_PUBLIC_RATE_LIMIT)} for a Member while Everyone may use the app`,
    ),
    maxBodyBytes: size(said`Data at most`, ({ maxBodyBytes = DEFAULT_HOOK_BODY_BYTES }) => maxBodyBytes),
    turnstile: [
      {
        at: "line",
        value: ({ turnstile = false }) => turnstile,
        words(hook, names) {
          const key = turnstileKey(hook, names);
          return key === null ? said`no` : said`yes, ${key}`;
        },
        says: said`It checks visitors with Turnstile`,
        access: true,
      },
    ],
    grantedBy: [works()],
    // The page of the request says it (`entryLines`).
    approval: [],
    since: [],
  },
};

const callerOf = ({ auth }: InboundConfig, names: AskNames) =>
  auth === "wire" ? WHO.use : said`Whoever knows ${keyOf(auth.secretStore, names)}, also without a login,`;
const writes = ({ target }: InboundConfig) =>
  target.kind === "collection"
    ? said`add entries to the collection ${target.collection}`
    : target.mode === "patch"
      ? said`change the key ${target.key}`
      : said`replace the key ${target.key}`;
const inbound: Kind<InboundConfig> = {
  called: (name) => said`Webhook ${name}`,
  line: (name, webhook, names) => said`Webhook ${name}: ${callerOf(webhook, names)} can ${writes(webhook)}`,
  parts: {
    auth: [
      {
        at: "line",
        value: ({ auth }) => auth,
        words: (webhook, names) => lower(callerOf(webhook, names)),
        says: (words) => said`${words} can now call it`,
        access: true,
      },
    ],
    target: [
      {
        at: "line",
        value: ({ target }) => (target.kind === "kv" ? { ...target, mode: target.mode ?? "put" } : target),
        words: writes,
        says: (words) => said`its calls now ${words}`,
      },
    ],
    maxBodyBytes: size(said`Data at most`, ({ maxBodyBytes = DEFAULT_HOOK_BODY_BYTES }) => maxBodyBytes),
    rateLimit: limit(said`Calls of one sender at most`, DEFAULT_PUBLIC_RATE_LIMIT),
    grantedBy: [works(({ auth }) => auth !== "wire")],
    approval: [],
  },
};

const runs = ({ op, cardId }: OpButtonConfig, names: AskNames) => said`${op} on ${names.card(cardId)}`;
const ops: Kind<OpButtonConfig> = {
  called: (name) => said`Button ${name}`,
  line: (name, button, names) =>
    said`Button ${name}: ${WHO[button.level ?? "use"]} and has the access for it can run ${runs(button, names)}`,
  parts: {
    level: [who(({ level = "use" }) => level, said`use it`)],
    cardId: [
      {
        at: "line",
        value: ({ cardId, op }) => ({ cardId, op }),
        words: runs,
        says: (words) => said`it now runs ${words}`,
      },
    ],
    // The part of the card says it.
    op: [],
    // On the first screen: it is what the button does, and the names say which part is set.
    fixedInput: [
      part(
        "decides",
        ({ fixedInput = {} }) => fixedInput,
        // Whoever sees the card reads them there too. They can be the whole point of a button.
        (input) => (Object.keys(input).length === 0 ? null : valuesText(input)),
        said`Always sends`,
      ),
    ],
    allowInputKeys: [
      part(
        "decides",
        ({ allowInputKeys = [] }) => sorted(allowInputKeys),
        (keys) => (keys.length === 0 ? null : said`${keys}`),
        said`The visitor chooses`,
      ),
    ],
    // A press runs with the access of whoever presses it, and only while this one holds the call too
    // (`siteButtonRefusal`).
    grantedBy: [
      {
        ...part<OpButtonConfig, string | null>(
          "detail",
          ({ grantedBy = null }) => grantedBy,
          (id, names) => (id === null ? said`nobody` : names.member(id)),
          (words) => said`Works only while ${words} may do it too`,
        ),
        access: true,
      },
    ],
    approval: [],
  },
};

const shapeOf = ({ shape }: CollectionConfig) =>
  shape === undefined
    ? null
    : {
        extra: shape.allowExtra === true,
        fields: Object.fromEntries(
          Object.entries(shape.fields).map(([name, { type, optional, nullable }]) => [
            name,
            { type, optional: optional === true, nullable: nullable === true },
          ]),
        ),
      };
const collections: Kind<CollectionConfig> = {
  called: (name) => said`Collection ${name}`,
  line(name, collection) {
    const { read, create, update, delete: remove } = rulesOf(collection);
    return said`Collection ${name}: ${WHO[read]} can read an entry. ${WHO[create]} can add one. ${WHO[update]} can change one. ${WHO[remove]} can delete one.`;
  },
  parts: {
    rules: [
      who((collection) => rulesOf(collection).read, said`read an entry`),
      who((collection) => rulesOf(collection).create, said`add an entry`),
      who((collection) => rulesOf(collection).update, said`change an entry`),
      who((collection) => rulesOf(collection).delete, said`delete an entry`),
    ],
    shape: [
      part(
        "detail",
        shapeOf,
        (shape) =>
          shape === null
            ? said`any`
            : said`${[
                ...sorted(Object.keys(shape.fields)).map((name) => {
                  const { type, optional, nullable } = shape.fields[name]!;
                  return said`${name} (${type}${optional ? said`, may be missing` : said``}${nullable ? said`, may be empty` : said``})`;
                }),
                ...(shape.extra ? [said`and any other`] : []),
              ]}`,
        said`Fields`,
      ),
    ],
    indexes: [
      part(
        "detail",
        ({ indexes = [] }) => sorted(indexes),
        (fields) => (fields.length === 0 ? null : said`${fields}`),
        said`Sorts fast by`,
      ),
    ],
    compoundIndexes: [
      part(
        "detail",
        ({ compoundIndexes = [] }) => compoundIndexes,
        (indexes) =>
          indexes.length === 0
            ? null
            : joined(
                indexes.map(
                  ({ where, sort }) =>
                    said`${where}, by the time of ${sort === "createdAt" ? said`adding` : said`the last change`}`,
                ),
                "; ",
              ),
        said`Finds fast by`,
      ),
    ],
    // `false` and no limit are the same here (`site-router.ts`).
    createRateLimit: [
      part(
        "detail",
        ({ createRateLimit = false }) => createRateLimit,
        (each) => (each === false ? said`no limit` : rate(each)),
        said`New entries of one visitor at most`,
      ),
    ],
    maxCreateBodyBytes: size(
      said`Entry at most`,
      ({ maxCreateBodyBytes = MAX_BODY_BYTES }) => maxCreateBodyBytes,
    ),
  },
};

const queries: Kind<QueryConfig> = {
  called: (name) => said`Query ${name}`,
  // The rules of a collection do not filter it, so its SQL says what its readers get. Last, as the command of an Action.
  line: (name, query) =>
    said`Query ${name}: ${WHO[queryLevel(query)]} can run it and read what it finds. SQL: ${query.sql}`,
  parts: {
    level: [who(queryLevel, said`run it and read what it finds`)],
    params: [
      part(
        "detail",
        ({ params = [] }) => sorted(params),
        (params) => (params.length === 0 ? null : said`${params}`),
        said`Params`,
      ),
    ],
    sql: [
      {
        ...part<QueryConfig, string>(
          "line",
          ({ sql }) => sql,
          (sql) => said`${sql}`,
          said`It now runs the SQL`,
        ),
        // It decides what its readers get.
        access: true,
      },
    ],
  },
};

const crons: Kind<CronConfig> = {
  called: (name) => said`Schedule ${name}`,
  line: (name, { hook, schedule }) =>
    said`Schedule ${name}: kitshn calls the hook ${hook} at ${schedule} (UTC)`,
  parts: {
    hook: [
      part(
        "line",
        ({ hook }) => hook,
        (hook) => said`${hook}`,
        said`Calls the hook`,
      ),
    ],
    schedule: [
      part(
        "line",
        ({ schedule }) => schedule,
        (schedule) => said`${schedule}`,
        said`Starts (UTC) at`,
      ),
    ],
    payload: [
      part(
        "detail",
        ({ payload = null }) => payload,
        (payload) => (payload === null ? null : hiddenText(payload)),
        said`Data that the schedule sends (values hidden)`,
      ),
    ],
  },
};

const recipients = ({ recipients: ids }: NotifyConfig, names: AskNames) =>
  said`${sorted(ids).map((id) => names.member(id))}`;
const notify: Kind<NotifyConfig> = {
  called: () => said`Notifications`,
  line: (_name, config, names) =>
    said`${WHO[config.level ?? "use"]} can send notifications to: ${recipients(config, names)}`,
  parts: {
    // One that is off is no entry (`on`).
    enabled: [],
    level: [who(({ level = "use" }) => level, said`send them`)],
    recipients: [
      {
        at: "line",
        value: (config) => sorted(new Set(config.recipients)),
        words: recipients,
        says: (words) => said`They now go to: ${words}`,
      },
    ],
    rateLimit: limit(said`Of one visitor at most`, DEFAULT_NOTIFY_RATE_LIMIT),
  },
};

/** Whoever can read a file can read the place in it (`photo-place.ts`). */
const placeOf = (config: UploadsConfig) =>
  config.keepLocation === true
    ? said`keep the place where they were taken, and ${lower(WHO[uploadRulesOf(config).read])} can read it`
    : said`lose the place where they were taken`;
const uploads: Kind<UploadsConfig> = {
  called: () => said`Uploads`,
  line(_name, config) {
    const { read, create, delete: remove } = uploadRulesOf(config);
    const place =
      config.keepLocation === true ? said` Photos and videos of visitors ${placeOf(config)}.` : said``;
    return said`Uploads: ${WHO[read]} can read a file. ${WHO[create]} can add one. ${WHO[remove]} can delete one.${place}`;
  },
  parts: {
    // Uploads that are off are no entry (`on`).
    enabled: [],
    read: [who((config) => uploadRulesOf(config).read, said`read a file`)],
    create: [who((config) => uploadRulesOf(config).create, said`add a file`)],
    delete: [who((config) => uploadRulesOf(config).delete, said`delete a file`)],
    keepLocation: [
      {
        at: "line",
        value: ({ keepLocation = false }) => keepLocation,
        words: placeOf,
        says: (words) => said`photos and videos of visitors now ${words}`,
      },
    ],
    maxBytes: size(said`File at most`, (config) => uploadLimitsOf(config).file),
    maxTotalBytes: [
      part(
        "detail",
        ({ maxTotalBytes = null }) => maxTotalBytes,
        (bytes) => (bytes === null ? said`no limit` : sizeText(bytes)),
        said`All files at most`,
      ),
    ],
  },
};

/** It gives somebody a right, or takes something away. */
const opens = (each: Said): InputLine => ({ ...deciding(each), open: true });
interface FeatureChange {
  readonly lines: readonly InputLine[];
  /** What stays, for the line of Details. */
  readonly same: readonly Said[];
}
type Feature<K extends keyof ActiveConfig> = (
  before: ActiveConfig[K],
  after: ActiveConfig[K],
  names: AskNames,
) => FeatureChange;

/** A feature with a name for each of its entries. */
const set =
  <E extends object>(plural: Said, kind: Kind<E>) =>
  (
    before: Readonly<Record<string, E>> | undefined,
    after: Readonly<Record<string, E>> | undefined,
    names: AskNames,
  ): FeatureChange => {
    const { lines, gone, same } = differenceOf(kind, before, after, names);
    return {
      lines: [...lines, ...(gone.length === 0 ? [] : [opens(said`Removes the ${plural}: ${gone}`)])],
      same: same.length === 0 ? [] : [said`the ${plural} ${same}`],
    };
  };
const on = <E extends { readonly enabled: boolean }>(config: E | undefined) =>
  config?.enabled === true ? { on: config } : {};
/** A feature with one config, which is there while it is on. */
const one =
  <E extends { readonly enabled: boolean }>(called: Said, off: Said, kind: Kind<E>) =>
  (before: E | undefined, after: E | undefined, names: AskNames): FeatureChange => {
    const { lines, gone, same } = differenceOf<E>(kind, on(before), on(after), names);
    return {
      lines: [...lines, ...(gone.length === 0 ? [] : [opens(off)])],
      same: same.length === 0 ? [] : [called],
    };
  };
/** A feature that is only on or off. The words say who can do what then (`site-router.ts` checks the same). */
const onOff =
  (called: Said, starts: Said, off: Said) =>
  (before: boolean = false, after: boolean = false): FeatureChange =>
    before === after
      ? { lines: [], same: after ? [called] : [] }
      : { lines: [opens(after ? starts : off)], same: [] };

const FEATURES: { readonly [K in keyof ActiveConfig]-?: Feature<K> } = {
  hooks: set(said`hooks`, hooks),
  crons: set(said`schedules`, crons),
  inbound: set(said`webhooks`, inbound),
  ops: set(said`buttons`, ops),
  notify: one(said`the notifications`, said`The app sends no notifications.`, notify),
  collections: set(said`collections`, collections),
  queries: set(said`queries`, queries),
  uploads: one(said`the uploads`, said`The app takes no uploads.`, uploads),
  state: onOff(
    said`the shared document`,
    said`Shared document: ${WHO.view} can read it. ${WHO.use} can change it.`,
    said`The app keeps no shared document.`,
  ),
  kv: onOff(
    said`the named values`,
    said`Named values: ${WHO.view} can read the shared ones. ${WHO.use} can change them and keep some of their own.`,
    said`The app keeps no named values.`,
  ),
  live: onOff(
    said`the live pages`,
    said`Live pages: ${WHO.view} sees changes at once, and who else has the page open.`,
    said`The pages do not show changes at once.`,
  ),
  visitorChoices: onOff(
    said`the shared choices`,
    said`Choices: ${WHO.view} can share a choice with the others on a page.`,
    said`Visitors cannot share a choice with each other.`,
  ),
  contact: (before, after) =>
    before === after
      ? { lines: [], same: after === undefined ? [] : [said`the contact`] }
      : {
          lines: [
            opens(
              after === undefined
                ? said`Strangers read no contact when sign-in is closed.`
                : said`Strangers read this contact when sign-in is closed: ${after}`,
            ),
          ],
          same: [],
        },
  leftOut: (before, after, names) => {
    const all = leftOutText(after, (id) => names.card(id));
    return all.length === 0 || canonicalJson(before) === canonicalJson(after)
      ? { lines: [], same: [] }
      : { lines: [deciding(said`Left out in previews: ${all}`)], same: [] };
  },
  visitorLimits: (before = {}, after = {}) => {
    const [was, is] = [before, after].map((visitorLimits) => visitorLimitsOf({ visitorLimits }));
    return canonicalJson(was) === canonicalJson(is)
      ? { lines: [], same: Object.keys(after).length === 0 ? [] : [said`the limits of visitors`] }
      : { lines: [limitsLine(is!, was)], same: [] };
  },
};
/** How much visitors can write now, and before. */
const limitsLine = (is: VisitorLimits, was?: VisitorLimits) =>
  opens(
    said`${visitorLimitsSaid(is)}${is.perDay === false ? said` ${noDayLimit}` : said``}${was ? said` Before: ${visitorLimitsSaid(was)}` : said``}`,
  );

/** The features as kitshn stores them (`siteGrants`): each entry with whoever sends the call, or as it was. */
function stored(before: ActiveConfig, active: ActiveConfig, by: string): ActiveConfig {
  const [was, is] = [siteEntries(before), siteEntries(active)];
  const stamped = <E extends object>(entries: Readonly<Record<string, E>>, key: (name: string) => string) =>
    Object.fromEntries(
      Object.entries(entries).map(([name, each]) => {
        const entry = is.get(key(name));
        return [name, { ...each, grantedBy: by, ...(entry && keptOf(was.get(key(name)), entry)) }];
      }),
    );
  return {
    ...active,
    ...(active.hooks && { hooks: stamped(active.hooks, hookName) }),
    ...(active.ops && { ops: stamped(active.ops, buttonName) }),
    ...(active.inbound && { inbound: stamped(active.inbound, webhookName) }),
  };
}
function changesOf(before: ActiveConfig, after: ActiveConfig, names: AskNames) {
  const all = (Object.keys(FEATURES) as (keyof ActiveConfig)[]).map((key) =>
    (FEATURES[key] as Feature<never>)(before[key] as never, after[key] as never, names),
  );
  return { lines: all.flatMap(({ lines }) => [...lines]), same: all.flatMap(({ same }) => [...same]) };
}
/** What a call changes about the features of a Site. `undefined`: it names none, so all of them stay. */
export function featureChanges(
  active: ActiveConfig | undefined,
  cardId: string,
  names: AskNames,
): FeatureChange {
  const before = names.features(cardId);
  const after = active === undefined ? before : stored(before, active, names.caller());
  const { lines, same } = changesOf(before, after, names);
  // They hold from the first feature on, also when nobody set them.
  if (!hasActiveFeatures(before) && hasActiveFeatures(after) && names.uses(cardId)) {
    const now = visitorLimitsOf(after);
    if (canonicalJson(now) === canonicalJson(visitorLimitsOf(before))) lines.push(limitsLine(now));
  }
  if (after.uploads?.enabled === true) {
    const { maxTotalBytes } = after.uploads;
    const { create } = uploadRulesOf(after.uploads);
    lines.push(...newStarts({ uploads: { cardId, create, maxTotalBytes } }, names));
  }
  const collections = Object.entries(after.collections ?? {});
  if (collections.length > 0) {
    const create = Object.fromEntries(collections.map(([name, each]) => [name, rulesOf(each).create]));
    lines.push(...newStarts({ rows: { cardId, create } }, names));
  }
  // The page of a first deploy says it too, before anybody knows the features.
  if (!visitorsReachKitshn(before) && visitorsReachKitshn(after) && names.onMachine(cardId))
    lines.push({ ...line.decides(MACHINE_VISITORS), open: true });
  return {
    lines: lines.length === 0 ? [] : [...lines, ...openApp(cardId, names)],
    same,
  };
}
/** The call names the whole set of features (`site.configure`). */
export const siteFeatures = parts((active: ActiveConfig | undefined, input: unknown, names) => {
  if (active === undefined) return [];
  const { lines, same } = featureChanges(active, targetOf(input), names);
  if (lines.length > 0) return [...lines, ...stays(same)];
  return same.length > 0
    ? [deciding(said`Changes nothing: the features of the app stay as they are.`), ...stays(same)]
    : [deciding(said`The site keeps no feature: it only shows its files.`)];
});

/** A hook, webhook or button once more, as whoever set it up wrote it. */
export const hookAgain = parts((key: string | undefined, input: unknown, names) => {
  if (key === undefined) return [];
  const {
    hooks: all = {},
    inbound: calls = {},
    ops: buttons = {},
    crons = {},
  } = names.features(targetOf(input));
  const [kind, name = ""] = key.split(":");
  const only = <E>(entries: Readonly<Record<string, E>>, of: string): Readonly<Record<string, E>> =>
    kind === of && Object.hasOwn(entries, name) ? { [name]: entries[name]! } : {};
  const [hook, webhook] = [only(all, "hook"), only(calls, "webhook")];
  const own = Object.entries(crons).filter(([, cron]) => Object.hasOwn(hook, cron.hook));
  const active = {
    hooks: hook,
    inbound: webhook,
    ops: only(buttons, "button"),
    crons: Object.fromEntries(own),
  };
  const { lines } = changesOf({}, stored({}, active, names.caller()), names);
  return lines.length === 0
    ? [deciding(said`Nothing of the app has this name: ${key}`)]
    : [opens(said`Starts this once more`), ...lines];
});

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null;
/**
 * A value of the shared store of a site. Every visitor who may open the app reads it, so a plain value shows. An object
 * shows its field names only.
 */
export const siteValue = (label: Said) =>
  parts((value: unknown) => [
    deciding(
      isObject(value)
        ? fieldsOf(label.text, value)[0]!
        : said`${label}: ${typeof value === "boolean" ? String(value) : ((value as string | number | null) ?? said`nothing`)}`,
    ),
  ]);
export const rowFields = parts((data: Readonly<Record<string, unknown>> | undefined) =>
  namesOf("Fields", data).map((line) => deciding(line)),
);
