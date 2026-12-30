// The same projection goes to mobile, Desktop, CLI and web. A notification only asks them to refresh.
import { Schema } from "effect";
import { LINE_KINDS, THING_KINDS } from "./ask.ts";

export const RequestAction = Schema.Literals(["approve", "deny", "verify", "attest"]);
export type RequestAction = typeof RequestAction.Type;
export const RequestResponse = Schema.Struct({
  requestId: Schema.String,
  rowId: Schema.String,
  nonce: Schema.String,
  action: RequestAction,
  /** Only with an approval that can last (`canSayOnce`): it is for once, and no share comes from it. */
  without: Schema.optionalKey(Schema.Literal("shares")),
});
export type RequestResponse = typeof RequestResponse.Type;

export const RequestState = Schema.Literals([
  "pending",
  "ready",
  "denied",
  "cancelled",
  "stale",
  "expired",
  "consumed",
]);
export type RequestState = typeof RequestState.Type;

export const LineKindSchema = Schema.Literals(LINE_KINDS);
/** A newer kitshn can send another word. The screen shows it as something that it does not know. */
const loosely = <T extends string>(_known: readonly T[]) =>
  Schema.String as unknown as Schema.Literals<readonly T[]>;
export const ThingSchema = Schema.Struct({
  kind: loosely(THING_KINDS),
  name: Schema.String,
  short: Schema.String,
  group: loosely(["now", "runs"] as const),
  news: Schema.optionalKey(Schema.String),
  command: Schema.optionalKey(Schema.String),
});
export const SharedSchema = Schema.Struct({
  on: Schema.optionalKey(Schema.String),
  code: Schema.optionalKey(Schema.String),
});
export const ViewOfferSchema = Schema.Union([
  Schema.Struct({ name: Schema.String, cardId: Schema.String }),
  Schema.Struct({ name: Schema.String, roomId: Schema.String }),
]);
/** `AskDecision` of ask.ts on the wire. */
export const DecisionSchema = Schema.Struct({
  headline: Schema.NullOr(Schema.String),
  lines: Schema.Array(
    Schema.Struct({
      text: Schema.String,
      kind: LineKindSchema,
      of: Schema.optionalKey(Schema.Number),
      row: Schema.optionalKey(Schema.String),
    }),
  ),
  things: Schema.optionalKey(Schema.Array(ThingSchema)),
  shared: Schema.optionalKey(SharedSchema),
  undo: Schema.NullOr(
    Schema.Union([Schema.Literals(["history", "call", "nothing"]), Schema.Struct({ lost: Schema.String })]),
  ),
  access: Schema.NullOr(
    Schema.Union([
      Schema.Literals(["none", "forever"]),
      Schema.Struct({ until: Schema.Number }),
      Schema.Struct({ ms: Schema.Number }),
    ]),
  ),
  view: Schema.optionalKey(ViewOfferSchema),
});

export const CommandShown = Schema.Struct({
  argv: Schema.Array(Schema.String),
  /** The word `at` of `argv` is a whole script, which the machine starts as a file of this name. */
  script: Schema.optionalKey(Schema.Struct({ at: Schema.Int, name: Schema.String })),
  /** kitshn itself makes this HTTP call: `argv` is its method and address. */
  http: Schema.optionalKey(Schema.Literal(true)),
  /** It is a query on the data of an app: `argv` is its text, and `facts` are the values that go into it. */
  query: Schema.optionalKey(Schema.Literal(true)),
  /** It starts something that goes on, such as a service. The lines of the request say first what it can reach. */
  service: Schema.optionalKey(Schema.Literal(true)),
  /** The cron in UTC on which it runs by itself. The page adds when that is for its reader. */
  schedule: Schema.optionalKey(Schema.String),
  /** Where and with what it runs, one row for each. */
  facts: Schema.Array(Schema.Struct({ label: Schema.String, value: Schema.String })),
  /** The names of the variables that the caller sets. Their values never show, but the approval covers them. */
  variables: Schema.Array(Schema.String),
  /** What the command reads: nothing, what the caller types later, or bytes that the approval covers. */
  input: Schema.Union([
    Schema.Literals(["none", "typed"]),
    Schema.Struct({ bytes: Schema.Number, sha256: Schema.String }),
  ]),
});

export const RequestView = Schema.Struct({
  id: Schema.String,
  installation: Schema.String,
  caller: Schema.String,
  /** The login that started it, as it names itself. Only the person whose login it is reads it. */
  originDevice: Schema.NullOr(Schema.String),
  /**
   * When that login began, whether it is the one that reads this, and whether another one shares its Cloudflare sign-in
   * with it, so that signing it out ends both. `minutes`: how long a verification opens every share of that login that
   * takes a passkey. Without it, a verification counts for this request only. `ended`: it is signed out or over.
   * `ports`: what signing it out does not close: a port for one IP address until its time, and a local port, with no
   * `until`, until somebody stops it. `apps`: the names of the apps that it disconnects. `sites`: an Active Site asks this person to sign in, and that login stays too.
   */
  login: Schema.optionalKey(
    Schema.Struct({
      since: Schema.Number,
      current: Schema.Boolean,
      shared: Schema.Boolean,
      minutes: Schema.optionalKey(Schema.Number),
      ended: Schema.optionalKey(Schema.Literal(true)),
      ports: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            name: Schema.String,
            card: Schema.String,
            ip: Schema.optionalKey(Schema.String),
            until: Schema.NullOr(Schema.Number),
          }),
        ),
      ),
      apps: Schema.optionalKey(Schema.Array(Schema.String)),
      sites: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  op: Schema.String,
  target: Schema.String,
  /** `caller` and `target` as people know them. Missing from an older installation, which sends only the ids. */
  names: Schema.optionalKey(Schema.Struct({ caller: Schema.String, target: Schema.String })),
  /** A connected app asks (`AskingApp`). */
  app: Schema.optionalKey(
    Schema.Struct({
      host: Schema.NullOr(Schema.String),
      by: Schema.NullOr(Schema.String),
      you: Schema.Boolean,
      ends: Schema.Boolean,
    }),
  ),
  /** The person whose name it has said that they did not send it. */
  disowned: Schema.optionalKey(Schema.Literal(true)),
  /** A Pause ended it before it ran. Its state is `stale`, which an older reader knows. */
  endedByPause: Schema.optionalKey(Schema.Literal(true)),
  /** Why the caller asks, in its own words. */
  intent: Schema.optionalKey(Schema.String),
  /** A command, apart from the words around it, because it can hold any words itself. */
  command: Schema.optionalKey(CommandShown),
  /** How the command ended that this request started. Never what it wrote. `unsure`: the machine gave no answer. */
  ran: Schema.optionalKey(
    Schema.Literals([
      "waits",
      "starts",
      "runs",
      "well",
      "badly",
      "stopped",
      "unused",
      "refused",
      "lost",
      "unsure",
    ]),
  ),
  /** What became of the join code of a machine that this request gave. */
  code: Schema.optionalKey(Schema.Literals(["open", "used", "ended"])),
  /** Why a command that everybody approved did not start yet. */
  why: Schema.optionalKey(Schema.String),
  /** Who took it back before it ran, as this reader knows them. */
  takenBackBy: Schema.optionalKey(Schema.String),
  text: Schema.String,
  effects: Schema.Array(Schema.String),
  /** Missing from an older installation: nothing in it says what an approval leaves behind. */
  decision: Schema.optionalKey(DecisionSchema),
  expiresAt: Schema.Number,
  state: RequestState,
  /** The workflow run that asked, once everybody approved: what kitshn does to start it again. */
  run: Schema.optionalKey(
    Schema.Struct({
      state: Schema.Literals(["starts", "started", "waits", "retries", "failed", "byHand"]),
      why: Schema.NullOr(Schema.String),
      url: Schema.String,
    }),
  ),
  rows: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      kind: Schema.Literals(["approval", "verification", "signed-check"]),
      label: Schema.String,
      answered: Schema.Boolean,
      validUntil: Schema.NullOr(Schema.Number),
      actions: Schema.Array(RequestAction),
      nonce: Schema.NullOr(Schema.String),
      /** This approval leaves out the shares, so the new app gets none, whatever the others chose. */
      without: Schema.optionalKey(Schema.Literal("shares")),
      /** Somebody said yes here, and then everybody was signed out. So it does not count, and they can say it again. */
      again: Schema.optionalKey(Schema.Literal(true)),
    }),
  ),
});
export type RequestView = typeof RequestView.Type;
