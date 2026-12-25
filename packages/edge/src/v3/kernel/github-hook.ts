// kitshn sets up the webhook of its GitHub App itself (docs/internals/events.md K-2118). No call of GitHub ticks an
// event or a permission, so the deploy and Health name what only a person can do. `meta` keeps what GitHub said, and
// each reader works out what its own subscriptions lack: an entry ends with its subscription, and a deploy never names
// the repo of somebody else.
import {
  capabilityConfig,
  coversCard,
  repoIdOf,
  type Card,
  type CardId,
  type EventType,
  type Graph,
  type MemberId,
  type SubscriptionSpec,
} from "@kitshn/core";
import { oneChance } from "@kitshn/core/subscription-rules";
import { Option, Schema } from "effect";
import * as store from "../db/store.ts";
import { AppAnswer, setUpWebhook, type GitHubApp, type Grants } from "../plugins/github-app.ts";
import { GITHUB_WEBHOOK_PATH, webhookSecret } from "../plugins/github-webhook.ts";
import type { InstallationRead } from "../shared/reads.ts";
import { sha256Hex } from "../shared/sha256.ts";
import { cardTitle, repoNumberOf } from "./graph.ts";
import { approvedOf, repoProblem, type Subscription } from "./pubsub.ts";
import { visibleGraph } from "./state.ts";

const DAY = 24 * 60 * 60_000;
const RETRY_MS = 60 * 60_000;
/** Health asks again this soon while something is missing, so what a person just repaired goes away. */
export const LOOK_AGAIN_MS = 60_000;
/** Right after a setup nobody pushed yet, so silence says nothing. */
const QUIET_MS = 10 * 60_000;
/** How long GitHub lists what it sent, and can send it again. */
const LISTED_MS = 3 * DAY;
/** One call for each repo. The free plan allows 50 for each wake, so the next check goes on with the others. */
const MAX_REPOS = 40;

type Gap = InstallationRead["github"][number];
const NO_APP: Gap = {
  text: "kitshn has no GitHub App, so GitHub tells it nothing. Run the installer with KITSHN_GITHUB_APP_ID and KITSHN_GITHUB_APP_KEY.",
  url: null,
};
const said = ({ text, url }: Gap) => (url === null ? text : `${text} ${url}.`);

/** `failed`: GitHub gave no answer, and `app` is the last one that it gave. `refused`: it does not take the key. */
const State = Schema.Struct({
  at: Schema.Number,
  outcome: Schema.Literals(["ok", "failed", "refused"]),
  /** Since when this address and this secret are in place, and what tells them from others. */
  since: Schema.NullOr(Schema.Number),
  setup: Schema.String,
  app: Schema.NullOr(AppAnswer),
  /** When GitHub last answered for each repo. */
  asked: Schema.Record(Schema.String, Schema.Number),
});
type State = typeof State.Type;
const decodeState = Schema.decodeUnknownOption(Schema.fromJsonString(State));

/** What a subscription needs of the App: a permission, and for an event also its box. */
interface Need {
  readonly permission: string;
  readonly label: string;
  readonly write: boolean;
  /** `event`: its name in the API. `box`: on the page of the App. `about`: what GitHub then tells kitshn about. */
  readonly tick?: { readonly event: string; readonly box: string; readonly about: string };
  /** What the App may not do without the permission. */
  readonly may?: string;
}
const PUSH: Need = {
  permission: "contents",
  label: "Contents",
  write: false,
  tick: { event: "push", box: "Push", about: "pushes" },
};
const EVENT_NEEDS: Partial<Record<EventType, Need>> = {
  "github.pushed": PUSH,
  "github.tagged": PUSH,
  "github.pr_synced": {
    permission: "pull_requests",
    label: "Pull requests",
    write: false,
    tick: { event: "pull_request", box: "Pull request", about: "pull requests" },
  },
};
const OP_NEEDS: Readonly<Record<string, Need>> = {
  "github.set_check_run": { permission: "checks", label: "Checks", write: true, may: "write checks" },
  "github.dispatch": { permission: "actions", label: "Actions", write: true, may: "start workflows" },
};
const CHECKS = OP_NEEDS["github.set_check_run"]!;
const ACTIONS = OP_NEEDS["github.dispatch"]!;

/** For the `files` of a build. */
const RELEASE: Need = { permission: "contents", label: "Contents", write: true, may: "write releases" };

interface WantedRepo {
  /** null: nobody whom kitshn trusts with it said the name. */
  repo: string | null;
  /** The name of an app that it deploys. */
  readonly app: string;
  readonly needs: Set<Need>;
}
interface Wanted {
  readonly needs: Set<Need>;
  readonly repos: Map<string, WantedRepo>;
}

/** `cards`: those that the reader of the answer may see. Without a `reader` it is for an owner. */
function wantedBy(
  sql: SqlStorage,
  subs: readonly Pick<Subscription, "id" | "owner" | "spec" | "request">[],
  graph: Graph,
  cards: readonly Card[] = [...graph.cards.values()],
  reader?: MemberId,
): Wanted {
  const wanted: Wanted = { needs: new Set(), repos: new Map() };
  for (const sub of subs) {
    const { owner, spec } = sub;
    const approved = approvedOf(sql, sub);
    const member = graph.members.get(owner);
    const want = (need: Need, held: readonly Card[]) => {
      wanted.needs.add(need);
      for (const card of held) {
        const repoId = repoIdOf(card);
        // Whoever gets no event of this app learns nothing of its repository (`events/unlinked-app`).
        const about = { type: spec.on, subject: card.id };
        if (repoId === null || repoProblem(graph, owner, about, Date.now(), approved)) continue;
        const link = capabilityConfig(card, "repo")?.["repo"];
        const name =
          typeof link === "string"
            ? link
            : (reader ?? owner) === owner && member?.kind === "leaf" && repoNumberOf(member) === repoId
              ? member.externalId
              : null;
        const entry = wanted.repos.get(repoId) ?? { repo: null, app: cardTitle(card), needs: new Set() };
        wanted.repos.set(repoId, entry);
        entry.repo ??= name;
        entry.needs.add(need);
      }
    };
    const subjects = cards.filter((card) => coversCard(graph, card, spec.where.subject));
    const event = EVENT_NEEDS[spec.on];
    if (event) want(event, subjects);
    if (spec.files !== undefined) want(RELEASE, subjects);
    if (oneChance(spec)) want(CHECKS, subjects);
    if (spec.fallback !== undefined) want(ACTIONS, subjects);
    const need = spec.handler.kind === "op" ? OP_NEEDS[spec.handler.op] : undefined;
    if (spec.handler.kind !== "op" || !need) continue;
    const { cardId } = spec.handler.input as { readonly cardId?: unknown };
    want(need, graph.cards.has(cardId as CardId) ? cards.filter(({ id }) => id === cardId) : subjects);
  }
  return wanted;
}

const ticked = ({ events }: Grants, { tick }: Need) => !tick || events.includes(tick.event);
const allowed = ({ permissions }: Grants, { permission, write }: Need) =>
  (write ? ["write", "admin"] : ["read", "write", "admin"]).includes(permissions[permission] ?? "");
const and = (parts: readonly string[]) =>
  parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** What a person has to do, one entry for each page of GitHub. */
function gapsOf(state: State | null, { needs, repos }: Wanted, address: string): Gap[] {
  if (state?.outcome === "refused")
    return [
      {
        text: "GitHub refuses the ID or the key of the GitHub App. Check both on",
        url: "https://github.com/settings/apps",
      },
    ];
  const app = state?.app;
  if (!app || needs.size === 0) return [];
  const gaps: Gap[] = [];
  if (!app.active)
    gaps.push({
      text: `The webhook of the GitHub App is off. Tick Active, enter the Webhook URL ${address} and save on`,
      url: app.page,
    });
  const lacks = [...needs].filter((need) => !ticked(app, need) || !allowed(app, need));
  if (lacks.length > 0) {
    const about = lacks.flatMap(({ tick }) => tick?.about ?? []);
    const may = lacks.flatMap((need) => need.may ?? []);
    const todo = [
      ...lacks
        .filter(
          (need) =>
            !allowed(app, need) &&
            // One permission is set once, to the most that somebody needs.
            (need.write || !lacks.some((more) => more.write && more.permission === need.permission)),
        )
        .map(({ label, write }) => `set ${label} to ${write ? "Read and write" : "Read-only"}`),
      ...lacks.filter((need) => !ticked(app, need)).map(({ tick }) => `tick ${tick!.box}`),
    ];
    gaps.push({
      text: [
        ...(about.length > 0 ? [`GitHub does not tell kitshn about ${and(about)} yet.`] : []),
        ...(may.length > 0 ? [`The GitHub App may not ${and(may)} yet.`] : []),
        `${sentence(and(todo))} on`,
      ].join(" "),
      url: `${app.page}/permissions`,
    });
  }
  for (const [repoId, { repo, app: title, needs: own }] of repos) {
    const held = app.repos[repoId];
    if (held === undefined) continue;
    if (held === null)
      gaps.push({
        text: `The GitHub App has no access to ${repo ?? `the repository of ${title}`}. Give it access on`,
        url: app.install,
      });
    else if (held.suspended)
      gaps.push({ text: `The GitHub App is suspended for ${held.account}. Change that on`, url: held.page });
    // What the page of the App lacks too is in the entry above. Nobody can accept it yet.
    else if ([...own].some((need) => !lacks.includes(need) && (!ticked(held, need) || !allowed(held, need))))
      gaps.push({
        text: `The new permissions of the GitHub App wait for ${held.account}. Accept them on`,
        url: held.page,
      });
  }
  return [...new Map(gaps.map((gap) => [`${gap.text} ${gap.url}`, gap])).values()];
}

/** What became of the messages of GitHub. It names no repo, because the App sends for all of them. */
function silenceOf({ app, since }: State, repos: Wanted["repos"], heardAt: number): Gap | null {
  if (!app || since === null) return null;
  const { last, page } = app;
  const now = Date.now();
  const arrived = last != null && last.status >= 200 && last.status < 300;
  if (last && !arrived && now - last.at < LISTED_MS)
    return {
      text: `GitHub's last message ${last.status >= 300 ? `failed with ${last.status}` : "got no answer"}, so kitshn does not know what it said. Send it again under Recent Deliveries on`,
      url: `${page}/advanced`,
    };
  // What GitHub has to tell kitshn about. Without a box or a permission it is right to send nothing.
  const about = [...repos].flatMap(([id, { needs }]) => {
    const held = app.repos[id];
    if (!held || held.suspended) return [];
    return [...needs].flatMap((need) =>
      need.tick && [app, held].every((each) => ticked(each, need) && allowed(each, need))
        ? need.tick.about
        : [],
    );
  });
  if (about.length === 0 || heardAt >= since || now - since < QUIET_MS) return null;
  const [day, time] = new Date(since).toISOString().split("T");
  // Without the reason, people read the time as the one of a message that came.
  const setup = `since kitshn set up the webhook on ${day} at ${time!.slice(0, 5)} UTC`;
  if (arrived && last.at >= since)
    return {
      text: `GitHub says that its messages arrive, but none came here ${setup}. Look where they go under Recent Deliveries on`,
      url: `${page}/advanced`,
    };
  const knows = last !== undefined && now - since < LISTED_MS;
  return {
    text: `${!knows ? "Nothing came from GitHub" : "GitHub has not sent anything"} ${setup}. If there were ${and([...new Set(about)])} since then, tick Active under Webhook and save on`,
    url: page,
  };
}

const aboutGitHub = ({ on }: SubscriptionSpec) => Object.hasOwn(EVENT_NEEDS, on);

/** Whether a call of a subscription op asks for an event of GitHub. */
export function subscribesToGitHub(name: string, input: unknown): boolean {
  const { spec, specs } = input as { spec?: SubscriptionSpec; specs?: readonly SubscriptionSpec[] };
  switch (name) {
    case "subscriptions.create":
      return aboutGitHub(input as SubscriptionSpec);
    case "subscriptions.update":
      return aboutGitHub(spec!);
    case "subscriptions.replace":
      return specs!.some(aboutGitHub);
    default:
      return false;
  }
}

/** The newest answer for each repo that a subscription still names. */
const kept = <T>(
  repos: ReadonlyMap<string, unknown>,
  older: Readonly<Record<string, T>> = {},
  newer: Readonly<Record<string, T>> = {},
) => Object.fromEntries(Object.entries({ ...older, ...newer }).filter(([id]) => repos.has(id)));

interface Ports {
  readonly sql: () => SqlStorage;
  readonly app: () => GitHubApp | null;
  readonly host: () => string | null;
  readonly subscriptions: () => readonly Subscription[];
  readonly graph: () => Graph;
  /** false while a copy that came back waits for Resume: the other kitshn may still use the App. */
  readonly ready: () => boolean;
  /** Plans the next check, after one that the alarm did not make. */
  readonly plan: () => Promise<void>;
}

export class GitHubHook {
  /** One check at a time. */
  #turn: Promise<void> = Promise.resolve();
  /** The last try of this object, so a database that takes no write cannot spin the alarm. */
  #tried = 0;

  constructor(private readonly ports: Ports) {}

  #state = (): State | null =>
    Option.getOrNull(decodeState(store.getMeta(this.ports.sql(), store.GITHUB_WEBHOOK_KEY)));

  /** `also`: the ids of others that this Member manages. */
  #subs = (owner?: MemberId, also?: ReadonlySet<string>) =>
    this.ports
      .subscriptions()
      .filter(
        ({ id, ...sub }) => aboutGitHub(sub.spec) && (sub.owner === (owner ?? sub.owner) || also?.has(id)),
      );

  /** What a check needs, or null when kitshn has nothing to ask GitHub. */
  #setting() {
    const app = this.ports.app();
    const host = this.ports.host();
    if (app === null || !host || !this.ports.ready() || this.#subs().length === 0) return null;
    return { app, address: `https://${host}${GITHUB_WEBHOOK_PATH}` };
  }

  /** What is missing for this Member, who reads only names of cards that they may see. No Member: for everybody. */
  #gaps(owner?: MemberId, also?: ReadonlySet<string>): Gap[] {
    const subs = this.#subs(owner, also);
    if (subs.length === 0) return [];
    if (this.ports.app() === null) return [NO_APP];
    const setting = this.#setting();
    if (setting === null) return [];
    const graph = this.ports.graph();
    const cards = owner === undefined ? undefined : visibleGraph(graph, owner, Date.now()).cards;
    const state = this.#state();
    const wanted = wantedBy(this.ports.sql(), subs, graph, cards, owner);
    const gaps = gapsOf(state, wanted, setting.address);
    const silence = state === null ? null : silenceOf(state, wanted.repos, this.#heardAt());
    return silence === null ? gaps : [...gaps, silence];
  }

  /** Asks GitHub again while something is missing, at most once a minute, so what a person just repaired goes away. */
  async #missing(owner?: MemberId, also?: ReadonlySet<string>): Promise<Gap[]> {
    const gaps = this.#gaps(owner, also);
    if (gaps.length === 0 || this.#setting() === null) return gaps;
    if (Date.now() - (this.#state()?.at ?? 0) < LOOK_AGAIN_MS) return gaps;
    await this.check();
    await this.ports.plan();
    return this.#gaps(owner, also);
  }

  /** The next check: a day after the last one, or an hour after GitHub gave no answer. null: nothing to check. */
  nextDue(): number | null {
    if (this.#setting() === null) return null;
    const state = this.#state();
    const wait = state?.outcome === "failed" ? RETRY_MS : DAY;
    return Math.max(state === null ? 0 : state.at + wait, this.#tried === 0 ? 0 : this.#tried + RETRY_MS);
  }

  /** Sets the address and the secret, and reads what the App may do. It never throws. */
  check(): Promise<void> {
    this.#turn = this.#turn
      .then(() => this.#check())
      .catch((error: unknown) => {
        console.error("v3 GitHub webhook not checked", error);
      });
    return this.#turn;
  }

  async #check(): Promise<void> {
    const setting = this.#setting();
    if (setting === null) return;
    // From before the calls, because GitHub can send its first message before it answers them.
    const started = Date.now();
    this.#tried = started;
    const { repos } = wantedBy(this.ports.sql(), this.#subs(), this.ports.graph());
    const asked = this.#state()?.asked ?? {};
    const next = [...repos]
      .map(([id, { repo }]) => [id, repo] as const)
      .sort(([a], [b]) => (asked[a] ?? 0) - (asked[b] ?? 0))
      .slice(0, MAX_REPOS);
    const secret = await webhookSecret(setting.app.key);
    const setup = await sha256Hex(`${setting.address} ${secret}`);
    let answer: AppAnswer | "refused" | null = null;
    try {
      answer = await setUpWebhook(setting.app, setting.address, secret, next);
    } catch (error) {
      console.error("v3 GitHub webhook not set up", error);
    }
    const before = this.#state();
    const at = Date.now();
    const state = { at, setup, since: null, app: null, asked: {} };
    this.#put(
      answer === null
        ? { ...state, ...before, at, outcome: "failed" }
        : answer === "refused"
          ? { ...state, outcome: "refused" }
          : {
              ...state,
              outcome: "ok",
              since: answer.active ? ((before?.setup === setup ? before.since : null) ?? started) : null,
              app: { ...answer, repos: kept(repos, before?.app?.repos, answer.repos) },
              asked: kept(
                repos,
                before?.asked,
                Object.fromEntries(Object.keys(answer.repos).map((id) => [id, at])),
              ),
            },
    );
  }

  #put = (state: State) => store.putMeta(this.ports.sql(), store.GITHUB_WEBHOOK_KEY, JSON.stringify(state));

  /** For the answer of a subscription op: what is still missing for the subscriptions of this Member. */
  async subscribed(owner: MemberId, changed: boolean): Promise<string[]> {
    if (this.#subs(owner).length === 0) return [];
    if (changed || (this.nextDue() ?? Infinity) <= Date.now()) {
      await this.check();
      await this.ports.plan();
    }
    return this.listed(owner);
  }

  /** The same for a list of subscriptions, which asks GitHub only while something is missing. `listed`: its ids. */
  async listed(owner: MemberId, listed?: ReadonlySet<string>): Promise<string[]> {
    const lines = (await this.#missing(owner, listed)).map(said);
    const asks = this.#subs(owner, listed).length > 0 && this.#setting() !== null;
    if (asks && this.#state()?.outcome === "failed")
      lines.push("GitHub did not answer, so kitshn could not check its webhook. It tries again in an hour.");
    return lines;
  }

  /** What Health shows. */
  missing = (): Promise<Gap[]> => this.#missing();

  #heardAt = () => Number(store.getMeta(this.ports.sql(), store.GITHUB_HEARD_KEY) ?? 0);

  /** A message with a correct signature came. At most one write a day, and one more for each new setup. */
  heard(now: number): void {
    const last = this.#heardAt();
    if (now - last >= DAY || last < (this.#state()?.since ?? 0))
      store.putMeta(this.ports.sql(), store.GITHUB_HEARD_KEY, String(now));
  }
}
