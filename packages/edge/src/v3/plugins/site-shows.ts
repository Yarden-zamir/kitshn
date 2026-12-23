// The Active Site features of a site on the page of a request (`site.configure`): who may do what, which app or address
// a hook calls, and what starts by itself stand on the first screen. Limits and storage details stand in Details.
import {
  addressText,
  deciding,
  decides,
  detail,
  details,
  fieldsOf,
  inside,
  leftOut,
  namesOf,
  parts,
  said,
  sizeText,
  spanText,
  targetOf,
  type AskLine,
  type AskNames,
  type Said,
  type Shows,
} from "@kitshn/core";
import {
  queryLevel,
  rulesOf,
  uploadRulesOf,
  type ActiveConfig,
  type CollectionConfig,
  type HookConfig,
  type InboundConfig,
  type OpButtonConfig,
  type QueryConfig,
  type UploadsConfig,
} from "@kitshn/core/active-site";

const IN_LINE = leftOut("The line of the feature says it.");
const MADE_HERE = leftOut("kitshn writes it itself and ignores what a caller sends.");

const WHO = {
  view: said`Whoever may open the app`,
  use: said`Whoever may use the app`,
  control: said`Whoever controls the app`,
  none: said`Nobody`,
  author: said`Whoever added it`,
  "author | control": said`Whoever added it or controls the app`,
};
type SecretRef = { readonly storeId: string; readonly key: string };
const keyOf = ({ storeId, key }: SecretRef, names: AskNames) =>
  said`the key ${key} of ${names.card(storeId)}`;
const rate = (limit: HookConfig["rateLimit"]) =>
  limit === undefined
    ? null
    : limit === false
      ? said`none`
      : said`${limit.max} in ${spanText(limit.windowSec * 1000)}`;
const size = (bytes: number | undefined) => (bytes === undefined ? null : sizeText(bytes));

function hookLine(name: string, { target, level = "use" }: HookConfig, names: AskNames): Said {
  const where =
    target.kind === "card"
      ? said`${names.card(target.cardId)} at the path ${addressText(target.path)}`
      : said`the address that ${keyOf(target.urlStore, names)} holds`;
  return said`Hook ${name}: ${WHO[level]} can make it send a ${target.method ?? "POST"} to ${where}`;
}
const hookShows: Shows<HookConfig> = {
  target: IN_LINE,
  level: IN_LINE,
  envelope: details("Sends", (what: HookConfig["envelope"]) =>
    what === undefined ? null : what === "raw" ? said`the data as it came` : said`the data with who sent it`,
  ),
  delivery: details("When the call fails", (how: HookConfig["delivery"]) =>
    how === undefined ? null : how === "queue" ? said`kitshn tries again` : said`the visitor sees it`,
  ),
  maxAttempts: details("Tries at most"),
  rateLimit: details("Calls of one visitor at most", rate),
  maxBodyBytes: details("Data at most", size),
  turnstile: details(
    "Checks visitors with Turnstile",
    (check: HookConfig["turnstile"], _input: unknown, names) =>
      check === undefined ? null : check === false ? said`no` : said`with ${keyOf(check.secretStore, names)}`,
  ),
  grantedBy: MADE_HERE,
};

function inboundLine(name: string, { auth, target }: InboundConfig, names: AskNames): Said {
  const who =
    auth === "wire" ? WHO.use : said`Whoever knows ${keyOf(auth.secretStore, names)}, also without a login,`;
  const what =
    target.kind === "collection"
      ? said`add entries to the collection ${target.collection}`
      : target.mode === "patch"
        ? said`change the key ${target.key}`
        : said`replace the key ${target.key}`;
  return said`Webhook ${name}: ${who} can ${what}`;
}
const inboundShows: Shows<InboundConfig> = {
  auth: IN_LINE,
  target: IN_LINE,
  maxBodyBytes: details("Data at most", size),
  rateLimit: details("Calls of one sender at most", rate),
  grantedBy: MADE_HERE,
};

const buttonLine = (name: string, { cardId, op, level = "use" }: OpButtonConfig, names: AskNames): Said =>
  said`Button ${name}: ${WHO[level]} and has the access for it can run ${op} on ${names.card(cardId)}`;
const buttonShows: Shows<OpButtonConfig> = {
  cardId: IN_LINE,
  op: IN_LINE,
  level: IN_LINE,
  // On the first screen: it is what the button does, and the names say which part is set.
  fixedInput: parts((input: OpButtonConfig["fixedInput"]) =>
    fieldsOf("Always sends", input).map((line) => deciding(line)),
  ),
  allowInputKeys: decides("The visitor chooses"),
  grantedBy: MADE_HERE,
};

function collectionLine(name: string, collection: CollectionConfig): Said {
  const { read, create, update, delete: remove } = rulesOf(collection);
  return said`Collection ${name}: ${WHO[read]} can read an entry. ${WHO[create]} can add one. ${WHO[update]} can change one. ${WHO[remove]} can delete one.`;
}
const collectionShows: Shows<CollectionConfig> = {
  rules: IN_LINE,
  shape: details("Fields", (shape: CollectionConfig["shape"]) =>
    shape === undefined
      ? null
      : said`${[
          ...Object.keys(shape.fields)
            .sort()
            .map((name) => said`${name}`),
          ...(shape.allowExtra === true ? [said`and any other`] : []),
        ]}`,
  ),
  indexes: details("Sorts fast by"),
  compoundIndexes: details("Finds fast by", (indexes: CollectionConfig["compoundIndexes"]) =>
    (indexes ?? []).map(({ where }) => said`${where}`),
  ),
  createRateLimit: details("New entries of one visitor at most", rate),
  maxCreateBodyBytes: details("Entry at most", size),
};

const queryLine = (name: string, query: QueryConfig): Said =>
  said`Query ${name}: ${WHO[queryLevel(query)]} can run it and read what it finds`;
const queryShows: Shows<QueryConfig> = {
  level: IN_LINE,
  params: details("Params"),
  sql: details("SQL"),
};

const uploadShows: Shows<UploadsConfig> = {
  enabled: IN_LINE,
  read: IN_LINE,
  create: IN_LINE,
  delete: IN_LINE,
  maxBytes: details("File at most", size),
  maxTotalBytes: details("All files at most", size),
  keepLocation: parts((keep: UploadsConfig["keepLocation"]) =>
    keep === true
      ? [deciding(said`Photos and videos of visitors keep the place where they were taken.`)]
      : [detail(said`kitshn removes the place where they were taken from photos and videos of visitors.`)],
  ),
};

/** One line for each entry of a record of features, and its other settings in Details. */
const each = <V extends object>(
  noun: Said,
  main: (name: string, value: V, names: AskNames) => Said,
  shows: Shows<V>,
) =>
  parts((record: Readonly<Record<string, V>> | undefined, _input: unknown, names) => {
    const all = Object.keys(record ?? {}).sort();
    return [
      ...all.map((name) => deciding(main(name, record![name]!, names))),
      ...all.flatMap((name) => inside(said`${noun} ${name}`, shows, record![name]!, names)),
    ];
  });

/** The features that a call only turns on or off, with who can do what then (`site-router.ts` checks the same). */
const SWITCHES = {
  state: {
    on: said`Shared document: ${WHO.view} can read it. ${WHO.use} can change it.`,
    off: said`The app keeps no shared document.`,
  },
  kv: {
    on: said`Named values: ${WHO.view} can read the shared ones. ${WHO.use} can change them and keep some of their own.`,
    off: said`The app keeps no named values.`,
  },
  live: {
    on: said`Live pages: ${WHO.view} sees changes at once, and who else has the page open.`,
    off: said`The pages do not show changes at once.`,
  },
  visitorChoices: {
    on: said`Choices: ${WHO.view} can share a choice with the others on a page.`,
    off: said`Visitors cannot share a choice with each other.`,
  },
};
const onOff = (feature: keyof typeof SWITCHES) =>
  decides.line((on: boolean | undefined) => (on === undefined ? null : SWITCHES[feature][on ? "on" : "off"]));

const activeShows: Shows<ActiveConfig> = {
  hooks: each(said`Hook`, hookLine, hookShows),
  crons: parts((crons: ActiveConfig["crons"]) =>
    Object.keys(crons ?? {})
      .sort()
      .flatMap((name) => {
        const { schedule, hook, payload } = crons![name]!;
        return [
          deciding(said`Schedule ${name}: kitshn calls the hook ${hook} at ${schedule} (UTC)`),
          ...fieldsOf("Data that the schedule sends", payload).map((line) => detail(line)),
        ];
      }),
  ),
  inbound: each(said`Webhook`, inboundLine, inboundShows),
  ops: each(said`Button`, buttonLine, buttonShows),
  notify: parts((notify: ActiveConfig["notify"], _input: unknown, names) => {
    if (notify === undefined) return [];
    if (!notify.enabled) return [deciding(said`The app sends no notifications.`)];
    const limit = rate(notify.rateLimit);
    return [
      deciding(
        said`${WHO[notify.level ?? "use"]} can send notifications to: ${notify.recipients.map((id) => names.member(id))}`,
      ),
      ...(limit === null ? [] : [detail(said`Notifications of one visitor at most: ${limit}`)]),
    ];
  }),
  collections: each(said`Collection`, collectionLine, collectionShows),
  queries: each(said`Query`, queryLine, queryShows),
  uploads: parts((uploads: ActiveConfig["uploads"], _input: unknown, names) => {
    if (uploads === undefined) return [];
    if (!uploads.enabled) return [deciding(said`The app takes no uploads.`)];
    const { read, create, delete: remove } = uploadRulesOf(uploads);
    return [
      deciding(
        said`Uploads: ${WHO[read]} can read a file. ${WHO[create]} can add one. ${WHO[remove]} can delete one.`,
      ),
      ...inside(said`Uploads`, uploadShows, uploads, names),
    ];
  }),
  state: onOff("state"),
  kv: onOff("kv"),
  live: onOff("live"),
  visitorChoices: onOff("visitorChoices"),
};

const NAMED = {
  hooks: said`hooks`,
  crons: said`schedules`,
  inbound: said`webhooks`,
  ops: said`buttons`,
  collections: said`collections`,
  queries: said`queries`,
};
/** The call names the whole set of features, so say what goes with it. */
export const siteFeatures = parts((active: ActiveConfig, input: unknown, names) => {
  const workload = names.config(targetOf(input), "workload");
  const before = (workload?.["active"] ?? {}) as ActiveConfig;
  const gone = (Object.keys(NAMED) as (keyof typeof NAMED)[]).flatMap((feature) => {
    const removed = Object.keys(before[feature] ?? {})
      .filter((name) => !Object.hasOwn(active[feature] ?? {}, name))
      .sort();
    return removed.length === 0 ? [] : [deciding(said`Removes the ${NAMED[feature]}: ${removed}`)];
  });
  const switched = (["notify", "uploads"] as const).flatMap((feature) =>
    before[feature]?.enabled === true && active[feature] === undefined
      ? [
          deciding(
            feature === "notify" ? said`The app sends no notifications.` : said`The app takes no uploads.`,
          ),
        ]
      : [],
  );
  const off = (Object.keys(SWITCHES) as (keyof typeof SWITCHES)[]).flatMap((feature) =>
    before[feature] === true && active[feature] === undefined ? [deciding(SWITCHES[feature].off)] : [],
  );
  const lines: readonly AskLine[] = [
    ...inside(null, activeShows, active, names),
    ...gone,
    ...switched,
    ...off,
  ];
  return lines.length > 0 ? lines : [deciding(said`The site keeps no feature: it only shows its files.`)];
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
