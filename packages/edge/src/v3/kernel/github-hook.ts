// kitshn sets up the webhook of its GitHub App itself (docs/internals/events.md K-2118). No call of GitHub ticks an
// event or a permission, so the deploy and Health name what only a person can do. `meta` keeps what GitHub said, and
// each reader works out what its own subscriptions lack: an entry ends with its subscription, and a deploy never names
// the repo of somebody else.
import {
  capabilityConfig,
  coversCard,
  type Card,
  type CardId,
  type EventType,
  type Graph,
  type MemberId,
  type SubscriptionSpec,
} from "@kitshn/core";
import { Option, Schema } from "effect";
import * as store from "../db/store.ts";
import { AppAnswer, setUpWebhook, type GitHubApp, type Grants } from "../plugins/github-app.ts";
import { GITHUB_WEBHOOK_PATH, webhookSecret } from "../plugins/github-webhook.ts";
import type { InstallationRead } from "../shared/reads.ts";
import type { Subscription } from "./pubsub.ts";

const DAY = 24 * 60 * 60_000;
const RETRY_MS = 60 * 60_000;
/** Health asks again this soon while something is missing, so what a person just repaired goes away. */
export const LOOK_AGAIN_MS = 60_000;
/** One call for each repo. The free plan allows 50 for each wake. */
const MAX_REPOS = 40;

/** A sentence that ends before its link. */
type Gap = InstallationRead["github"][number];

/** `failed`: GitHub gave no answer, and `app` is the last one that it gave. `refused`: it does not take the key. */
const State = Schema.Struct({
  at: Schema.Number,
  outcome: Schema.Literals(["ok", "failed", "refused"]),
  /** Since when the address and the secret are in place. */
  since: Schema.NullOr(Schema.Number),
  app: Schema.NullOr(AppAnswer),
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

interface Wanted {
  readonly needs: Set<Need>;
  readonly repos: Map<string, { readonly repo: string; readonly needs: Set<Need> }>;
}

function wantedBy(specs: readonly SubscriptionSpec[], graph: Graph): Wanted {
  const wanted: Wanted = { needs: new Set(), repos: new Map() };
  const want = (need: Need, cards: Iterable<Card>) => {
    wanted.needs.add(need);
    for (const card of cards) {
      const { repo, repoId } = capabilityConfig(card, "repo") ?? {};
      if (typeof repo !== "string" || typeof repoId !== "string") continue;
      const held = wanted.repos.get(repoId) ?? { repo, needs: new Set<Need>() };
      wanted.repos.set(repoId, held);
      held.needs.add(need);
    }
  };
  for (const spec of specs) {
    const subjects = [...graph.cards.values()].filter((card) => coversCard(graph, card, spec.where.subject));
    const event = EVENT_NEEDS[spec.on];
    if (event) want(event, subjects);
    for (const each of [spec.handler, spec.fallback]) {
      const need = each && "op" in each ? OP_NEEDS[each.op] : undefined;
      if (!each || !("op" in each) || !need) continue;
      const card = graph.cards.get((each.input as { readonly cardId?: unknown }).cardId as CardId);
      want(need, card ? [card] : subjects);
    }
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
      text: `The webhook of the GitHub App is off. Tick Active and enter the Webhook URL ${address} on`,
      url: app.page,
    });
  const lacks = [...needs].filter((need) => !ticked(app, need) || !allowed(app, need));
  if (lacks.length > 0) {
    const about = lacks.flatMap(({ tick }) => tick?.about ?? []);
    const may = lacks.flatMap((need) => need.may ?? []);
    const todo = [
      ...lacks
        .filter((need) => !allowed(app, need))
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
  for (const [repoId, { repo, needs: own }] of repos) {
    const held = app.repos[repoId];
    if (held === undefined) continue;
    if (held === null)
      gaps.push({ text: `The GitHub App has no access to ${repo}. Give it access on`, url: app.install });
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

interface Ports {
  readonly sql: () => SqlStorage;
  readonly app: () => GitHubApp | null;
  readonly host: () => string | null;
  readonly subscriptions: () => readonly Subscription[];
  readonly graph: () => Graph;
  /** false while a copy that came back waits for Resume: the other kitshn may still use the App. */
  readonly ready: () => boolean;
}

export class GitHubHook {
  /** One check at a time. */
  #turn: Promise<void> = Promise.resolve();
  /** The last try of this object, so a database that takes no write cannot spin the alarm. */
  #tried = 0;

  constructor(private readonly ports: Ports) {}

  #state = (): State | null =>
    Option.getOrNull(decodeState(store.getMeta(this.ports.sql(), store.GITHUB_WEBHOOK_KEY)));

  #specs = (owner?: MemberId) =>
    this.ports
      .subscriptions()
      .filter((sub) => aboutGitHub(sub.spec) && (owner === undefined || sub.owner === owner))
      .map((sub) => sub.spec);

  /** What a check needs, or null when kitshn has nothing to ask GitHub. */
  #setting() {
    const app = this.ports.app();
    const host = this.ports.host();
    if (app === null || !host || !this.ports.ready() || this.#specs().length === 0) return null;
    return { app, address: `https://${host}${GITHUB_WEBHOOK_PATH}` };
  }

  #gaps(owner?: MemberId): Gap[] {
    const setting = this.#setting();
    if (setting === null) return [];
    return gapsOf(this.#state(), wantedBy(this.#specs(owner), this.ports.graph()), setting.address);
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
    this.#tried = Date.now();
    const { repos } = wantedBy(this.#specs(), this.ports.graph());
    const names = [...repos].slice(0, MAX_REPOS).map(([id, { repo }]) => [id, repo] as const);
    let answer: AppAnswer | "refused" | null = null;
    try {
      const secret = await webhookSecret(setting.app.key);
      answer = await setUpWebhook(setting.app, setting.address, secret, names);
    } catch (error) {
      console.error("v3 GitHub webhook not set up", error);
    }
    const before = this.#state();
    const at = Date.now();
    const next: State =
      answer === null
        ? { at, outcome: "failed", since: before?.since ?? null, app: before?.app ?? null }
        : answer === "refused"
          ? { at, outcome: "refused", since: null, app: null }
          : { at, outcome: "ok", since: answer.active ? (before?.since ?? at) : null, app: answer };
    store.putMeta(this.ports.sql(), store.GITHUB_WEBHOOK_KEY, JSON.stringify(next));
  }

  /** After a subscription op about GitHub: what is still missing for the subscriptions of this Member. */
  async subscribed(owner: MemberId, changed: boolean): Promise<string[]> {
    if (this.ports.app() === null)
      return [
        "kitshn has no GitHub App, so GitHub tells it nothing. Run the installer with KITSHN_GITHUB_APP_ID and KITSHN_GITHUB_APP_KEY.",
      ];
    if (changed || (this.nextDue() ?? Infinity) <= Date.now() || this.#gaps(owner).length > 0)
      await this.check();
    if (this.#setting() !== null && this.#state()?.outcome === "failed")
      return ["GitHub did not answer, so kitshn could not set up its webhook. It tries again in an hour."];
    return this.#gaps(owner).map(({ text, url }) => `${text} ${url}.`);
  }

  /** What Health shows. */
  async missing(): Promise<Gap[]> {
    if (this.#gaps().length > 0 && Date.now() - (this.#state()?.at ?? 0) >= LOOK_AGAIN_MS) await this.check();
    const gaps = this.#gaps();
    const state = this.#state();
    if (gaps.length > 0 || !state?.app || state.since === null || this.#setting() === null) return gaps;
    if (Date.now() - state.since < DAY || store.getMeta(this.ports.sql(), store.GITHUB_HEARD_KEY)) return [];
    return [
      {
        text: "Everything looks right on the page of the GitHub App, but kitshn never heard from GitHub. Check Active under Webhook, and Recent Deliveries under Advanced, on",
        url: state.app.page,
      },
    ];
  }

  /** A message with a correct signature came. At most one write a day. */
  heard(now: number): void {
    const sql = this.ports.sql();
    if (now - Number(store.getMeta(sql, store.GITHUB_HEARD_KEY) ?? 0) >= DAY)
      store.putMeta(sql, store.GITHUB_HEARD_KEY, String(now));
  }
}
