import type { Approvers } from "./gives.ts";
import { operationSet } from "@kitshn/core/client";
import type { AskedApp } from "./first-deploy.ts";
import { PREVIEW_OP } from "./preview-access.ts";
import type { PastPage } from "../requests/past.ts";
import { ACCESS_WINDOW_MS } from "@kitshn/core/client";
import {
  type AskLine,
  approversIn,
  line,
  type PolicyWire,
  type WireGrant,
  type ChangeId,
  type OpInput,
  EVERYONE_MEMBER_ID,
  EACH_ASKS,
  isTerminal,
  lookMs,
  deployOperations,
  canonicalJson,
  cardTarget,
  DEFAULT_VERIFICATION_METHODS,
  evaluateRule,
  leavesOf,
  targetKey,
  type Requirement,
  jobExecution,
  isJsonObject,
  type AskId,
  type CardId,
  type OpenLook,
  type Graph,
  type MemberId,
  type VerificationMethod,
  refusalSentence,
  type OpOutput,
  type RequestView,
  type Refusal,
  movedBy,
  type Target,
  DEPLOY_SET_ID,
  PLACE_EDGE_ID,
  passOn,
  supportsVerification,
} from "@kitshn/core";
import {
  identitySnapshot,
  memberGeneration,
  toPolicyWire,
  type TrustSettings,
} from "../db/identity-store.ts";
import { signedOutSince } from "./content.ts";
import { askPerson, isPerson, loginsOf } from "./person-gate.ts";
import { policyMap } from "../sharing/map.ts";
import { addChange, getAsk, getJob, identityEnabled } from "../db/store.ts";
import { Refused, type Sessions } from "../identity/session.ts";
import type { StateSummary } from "../shared/reads.ts";
import {
  decisionOf,
  ASK_TTL_MS,
  COMPARES_MAP,
  askUrl,
  decodeSpec,
  fingerprint,
  repoRunOf,
  requestedGrant,
} from "./asks.ts";
import { isEnrollment } from "./share.ts";
import { awaitsRetry } from "../requests/lifecycle.ts";
import type { Command } from "./commands.ts";
import { requestAdapter, requestMaintenance, type Authenticated, type Kernel } from "../requests/adapter.ts";
import { methods } from "../requests/methods.ts";
import { decisionReasons, type Instead, type Source } from "../requests/planning.ts";
import {
  type Asker,
  changeReference,
  currentIdentity,
  operationReference,
  type Described,
  isDeploy,
  isMapOperation,
  isShareCall,
  lastYesMakes,
  projectIdentity,
  type Projection,
  readOnce,
  type RecipePart,
} from "./operation-references.ts";
import { graphEntities, loadGraph, nameOf, reviewGraph, type Titles, withTitles } from "./graph.ts";
import { askNames, heardNow } from "./ask-names.ts";
import { targetText } from "./crowd.ts";
import { type Hides, shownGraph, shownRequest } from "./shown-members.ts";
import { encodePatch } from "./changes.ts";
import { heardAs, versionChanged } from "./ask-state.ts";
import { siteState } from "./release-store.ts";
import { newerRun } from "./first-deploy.ts";
import { dropClaim } from "./claims.ts";
import { codeOf, endCode } from "./join.ts";
import { recipeLine } from "./run-approvals.ts";
import { readsOf, reviewedFor } from "./member-page.ts";
import type { Reviewed, Found } from "../plugins/contract.ts";
import { allOf, provenBy, type Basis, type RunsOn } from "./passes.ts";
import { connectedAgain, keepReason } from "./same-computer.ts";
import { bindsOf } from "./ask-binds.ts";
import { clientStands } from "./client-grants.ts";
import { timeRests } from "./site-go-back.ts";
import { timeChangeOf } from "../plugins/site-time.ts";
import { dailyLimit } from "../plan-limit.ts";
import { hasStart } from "./starts.ts";
import { findCardByRepoKey, resolveRunOn } from "./placement.ts";
import { lookOpens, openLooks, endOf } from "./looks.ts";
import { noteNo, noteShares } from "./noes.ts";
import { keptRequests } from "./standing.ts";
import { saidYesNow } from "./acting.ts";
import { viewStillMay } from "./through-view.ts";
import {
  awaitsCall,
  endRestart,
  oweRestart,
  owePress,
  pressOf,
  restartOf,
  runState,
  type Run,
} from "./run-restarts.ts";
import {
  GONE_MESSAGE,
  NO_ASK_MESSAGE,
  OpFailure,
  pauseModeOf,
  NEWER_RUN_ASKS,
  MoreThanHeld,
  NO_ASK_HINT,
  describeAsk,
  endOlder,
  olderOf,
  type Describing,
  type Caller,
  type Gated,
  PAUSED_ASK_MESSAGE,
  pageOf,
  peopleOf,
  pickApprover,
  refused,
} from "./op.ts";

export interface OperationHooks {
  sessions: Sessions;
  enabled: Kernel["enabled"];
  stage: Kernel["stage"];
  browser?: Kernel["browser"];
  /** For a call that runs and only takes access away: a Pause does not end its approvals. */
  goesOnPaused?: boolean;
  /** The deploy of the request is live, so the app is not as it was before. A Pause ends nothing of it either. */
  live?: boolean;
  /** Current Sessions authority digest, including the membership generation. Null disables device methods. */
  keyAuthority?(leaf: MemberId): string | null;
  /** Resolve only explicitly authorized provider Members for these exact parameters. */
  providerLeaf?(id: string, ...args: Parameters<Source["providers"]>): MemberId | null;
}
export interface OperationRequest extends OperationHooks {
  login: Authenticated["login"];
  parentId?: string;
  /** A call of the map. Its page confirms a passkey by itself, so only an approval that is missing makes a request. */
  page?: true;
}

const MAKES_APP = "deploy.ensure_card";
const MAKES_BUILDS = "subscriptions.replace";
type Wanted = {
  readonly needs: readonly Requirement[];
  readonly who: MemberId | null;
  readonly gaps: readonly Requirement[];
};
/** For what can take data away for good, each approver verifies, and at the moment of their yes. */
const PROVES = {
  kind: "verification" as const,
  methods: [...DEFAULT_VERIFICATION_METHODS],
  maxAgeMs: ACCESS_WINDOW_MS,
};
const sameNeed = (a: Requirement, b: Requirement) => canonicalJson(a) === canonicalJson(b);
/** What a deploy replaces. An app that does not exist yet has one state. */
const appState = (sql: SqlStorage, card: Parameters<typeof siteState>[1] | undefined) =>
  card ? siteState(sql, card) : "new";

/** What one person alone may do: `may` gets their login, and whether they proved themselves. */
export type May = (test: (leaf: MemberId, proved: boolean) => boolean) => boolean;
/**
 * Whether one of the people who must say yes can give this right alone (`deploys/new-app`). A right with a condition of
 * its own cannot be lent, so nobody counts as proved.
 */
export const lender =
  (graph: Graph, caller: MemberId, readers: readonly MemberId[]): May =>
  (test) =>
    readers.some(
      (id) =>
        id !== caller &&
        id !== EVERYONE_MEMBER_ID &&
        graph.members.has(id) &&
        leavesOf(graph, id).size > 0 &&
        [...leavesOf(graph, id)].every((leaf) => test(leaf, false)),
    );
const runs = (graph: Graph, caller: MemberId, passkey: boolean, need: Requirement, now: number) =>
  evaluateRule(graph, { caller, passkey, requirements: [need] }, now).verdict === "run";
export const lends = (may: May, graph: Graph, need: Requirement, now: number) =>
  may((leaf, proved) => runs(graph, leaf, proved, need, now));

/**
 * Whether the people whom the shares ask can say yes to all of a new app. Several of them can lend an address or a machine
 * that no share covers, never the Room. It looks only at the fewest people who can say yes to the
 * rest: if one person can, a second share that asks them with somebody who could lend does not count.
 */
export function giveTogether(
  asked: (needs: readonly Requirement[]) => readonly MemberId[],
  graph: Graph,
  caller: MemberId,
  needs: readonly Requirement[],
  now: number,
): boolean {
  const lent = needs.filter(
    (need) =>
      need.targetKind === "card" &&
      need.op !== "exec.run" &&
      !runs(graph, caller, false, need, now) &&
      asked([need]).length === 0,
  );
  const group = [...new Set(asked(needs.filter((need) => !lent.includes(need))))];
  if (lent.length === 0) return group.length > 0;
  return group.length > 1 && lent.every((need) => lends(lender(graph, caller, group), graph, need, now));
}

/** What several people read holds neither why the caller asks nor how they signed in. */
const everybodyReads = (caller: Asker): Caller => ({
  ...caller,
  plugin: null,
  passkey: false,
  ask: NO_ASK_HINT,
});
const exists = (graph: Pick<Graph, "cards" | "rooms">, need: Requirement) =>
  need.targetKind === "card" ? graph.cards.has(need.targetId) : graph.rooms.has(need.targetId);

interface Page {
  readonly effects?: readonly string[] | undefined;
  readonly kinds?: readonly string[] | undefined;
  readonly things?: unknown;
  readonly shared?: unknown;
  readonly headline?: unknown;
  readonly access?: unknown;
  readonly passing?: readonly string[] | undefined;
}
/** What a page says, whatever the order of its lines: a new share gets another id with each try, and stands elsewhere. */
export const saysOnPage = ({
  effects = [],
  kinds = [],
  things,
  shared,
  headline,
  access,
  passing = [],
}: Page) =>
  canonicalJson([
    headline ?? null,
    access ?? null,
    things ?? null,
    shared ?? null,
    effects.flatMap((text, at) => (passing.includes(text) ? [] : [`${kinds[at]} ${text}`])).sort(),
  ]);
/** A page without the lines that may change after the yes. */
const lasting = (review: Projection["review"]) => {
  const { passing = [], effects, kinds, forGood: _forGood, ...spec } = review.spec;
  const stays = (_: unknown, at: number) => !passing.includes(effects[at]!);
  return { ...review, spec: { ...spec, effects: effects.filter(stays), kinds: kinds.filter(stays) } };
};
/** The run gave another map than the one that people approved. */
export class OtherMap extends Error {}
type Start = {
  projection: Projection;
  /** The projection with what the finished map shows, for a new request. */
  finish?: (() => Projection) | undefined;
  asker?: Kernel["asker"];
  onAsk?: SeveralCall["onAsk"];
};

export function operationSource(hooks: OperationHooks): Source {
  const { sessions: s } = hooks;
  const { wires, trust, ...rows } = identitySnapshot(s.sql);
  return {
    input: { ...graphEntities(rows), wires: wires.map(toPolicyWire) },
    settings: {
      defaultAgeMs: trust.defaultAgeMs,
      methods(leaf) {
        const available: VerificationMethod[] = [];
        if (s.canPlanPasskey()) available.push(CLOUDFLARE_PASSKEY);
        const authority = hooks.keyAuthority?.(leaf);
        if (authority) {
          const keys = s.sql.exec<{ method: string }>(
            "SELECT DISTINCT method FROM verification_keys WHERE member=? AND authority=? AND revoked=0 ORDER BY method",
            leaf,
            authority,
          );
          for (const { method } of keys)
            if (method === "native" || (method === "browser" && hooks.browser))
              available.push({ id: methods[method], assurance: "verified-time", actionBound: true });
        }
        return available;
      },
    },
    providers(row, locator) {
      return trust.providers
        .flatMap((pin) => {
          if (!row.issuers.includes(pin.id) || row.predicate !== pin.predicate || row.subject !== pin.subject)
            return [];
          const leaf = hooks.providerLeaf?.(pin.id, row, locator);
          return leaf ? [{ ...pin, leaf, revision: trust.revision }] : [];
        })
        .sort((a, b) => (a.id < b.id ? -1 : 1));
    },
  };
}

/**
 * The map as this call would leave it. It runs once and is taken back. Throws why it cannot work now, so that nobody is
 * asked for it.
 */
export function tryOut(store: Pick<Storage, "sql" | "transactionSync">, execute: () => unknown): Graph {
  let finished: Graph | undefined;
  const done = new Error("Taken back");
  try {
    store.transactionSync(() => {
      execute();
      finished = loadGraph(store.sql);
      throw done;
    });
  } catch (error) {
    if (error !== done) throw error;
  }
  return finished!;
}

/** Its page said what a no does: the card does not name the repository any more, which then asks for one of its own. */
function saidNo(sql: SqlStorage, id: string, now: number): void {
  const gives = operationReference(sql, id)?.review.gives;
  if (gives === undefined) return;
  const [no] = sql
    .exec<{ who: MemberId }>(
      `SELECT principal AS who FROM request_answers JOIN request_parents ON id=parent
        WHERE parent=? AND closed='denied' AND json_extract(decision,'$.action')='deny'`,
      id,
    )
    .toArray();
  if (no) dropClaim(sql, gives, no.who, now);
}

function operationKernelFor(hooks: OperationHooks, start?: Start) {
  const { sessions: s } = hooks;
  const stored = (id: string) => operationReference(s.sql, id);
  const enabled = () => hooks.enabled() && identityEnabled(s.sql);
  const kernel: Kernel = {
    enabled,
    ...(hooks.browser ? { browser: hooks.browser } : {}),
    source: () => operationSource(hooks),
    paused: () => pauseModeOf(s.sql) !== "off",
    ...(start?.asker ? { asker: start.asker } : {}),
    kept: () => keptRequests(s.sql),
    past(id) {
      const { takenBackBy, job, review } = stored(id) ?? {};
      const place =
        review?.op === MAKES_APP && review.spec.requirements.find((need) => need.targetKind === "room");
      return {
        ...(place ? { room: targetKey(place) } : {}),
        ...requestCommand(s.sql, id),
        ...(takenBackBy === undefined ? {} : { takenBackBy }),
        ...(job === undefined ? {} : { job }),
      };
    },
    stage(change) {
      if (change.closed) {
        keepReason(s.sql, loadGraph(s.sql), change.requestId);
        noteNo(s.sql, change.requestId);
      }
      const saved = change.ready ? stored(change.requestId) : undefined;
      if (saved?.shares)
        noteShares(s.sql, saved.shares, change.requestId, { caller: saved.identity.memberId, at: s.now() });
      if (change.closed) saidNo(s.sql, change.requestId, s.now());
      const run = saved?.run ?? (saved?.start && { ...saved.start, caller: saved.identity });
      if (run) oweRestart(s.sql, change.requestId, run, s.now());
      else if (change.ready) owePress(s.sql, change.requestId, s.now());
      return hooks.stage(change);
    },
    identity({ id, origin }) {
      const projection = stored(id);
      return projection?.identity.memberId === origin.caller
        ? currentIdentity(s.sql, projection.identity)
        : null;
    },
    operation({ id, op, origin, scope, started, needs, paused }) {
      const saved = stored(id);
      const projection = saved ?? start?.projection;
      if (
        !projection ||
        projection.review.op !== op ||
        projection.identity.memberId !== origin.caller ||
        !currentIdentity(s.sql, projection.identity) ||
        !sameProof(loadGraph(s.sql), projection) ||
        (!started && connectedAgain(loadGraph(s.sql), projection.review.spec) !== null) ||
        // It would start by itself, for a login that its person ended or for somebody else.
        (!started && saved?.start && startsForNobody(s.sql, id, origin.caller, saved.start.generation)) ||
        (!paused && !hooks.goesOnPaused && !hooks.live && pauseModeOf(s.sql) !== "off")
      )
        return null;
      const { spec, readers, app, lent = [] } = projection.review;
      if (!scope.checkK105(s.now()).ok || !(needs ?? spec.requirements).every((need) => exists(scope, need)))
        return null;
      // A deploy that started goes on, whatever became of the app since. So do the Actions that it brought.
      if (
        app &&
        !hooks.live &&
        !saved?.stands &&
        appState(s.sql, scope.cards.get(app.cardId)) !== app.before &&
        !(bindsOf(op).untilStart && hasStart(s.sql, id))
      )
        return null;
      const graph = loadGraph(s.sql);
      // The view through which they asked lost its share, so nobody answers for what it may not do.
      const through = { memberId: origin.caller as MemberId, view: projection.view };
      const viewNeeds = { requirements: spec.requirements, grant: requestedGrant(spec) };
      const how = { asked: projection.forView, said: projection.said !== undefined };
      if (!started && !viewStillMay(graph, through, viewNeeds, s.now(), how)) return null;
      // Somebody who read it left kitshn, so nobody can answer it as it was asked.
      if (!started && !readers.every((id) => graph.members.has(id))) return null;
      const caller = origin.caller as MemberId;
      const may = lender(graph, caller, readers);
      if (!needs && !lent.every((need) => lends(may, graph, need, s.now()))) return null;
      // Somebody made the app meanwhile, as another card.
      const [repoId, ...key] = (projection.makes ?? projection.newApp?.key)?.split(":") ?? [];
      if (!started && op === MAKES_APP && repoId && findCardByRepoKey(graph, repoId, key.join(":")))
        return null;
      // The page names the machine, and new apps may not go there any more.
      const { place = PLACE_EDGE_ID } = projection.review;
      if (!started && place !== PLACE_EDGE_ID) {
        const machines = resolveRunOn(graph, undefined, DEPLOY_SET_ID);
        if (!("places" in machines && machines.places.includes(place))) return null;
      }
      // The app that asks does not wait any more, or what it would get changed.
      if (!started && spec.client && !clientStands(s.sql, graph, spec.client.id, s.now())) return null;
      // It deletes files, and another version is live now.
      if (!app && versionChanged(s.sql, spec)) return null;
      const { time } = projection.review;
      if (!started && time) {
        const { targetId } = spec.requirements[0]!;
        if (timeRests(s.sql, targetId as CardId, time.change, s.now()) !== time.rests) return null;
      }
      const gives = requestedGrant(spec);
      const { instead } = projection.review;
      if (!started && instead?.only && (op === MAKES_APP || op === MAKES_BUILDS)) {
        // A share of the repository names somebody now, so an owner is not in the place of anybody any more.
        const open = spec.requirements.filter((need) => !runs(graph, caller, false, need, s.now()));
        if (open.length === 0 || open.some((need) => scope.readers(caller, [need], s.now()) !== null))
          return null;
      } else if (!started && instead && op === MAKES_APP) {
        const { who, needs: gaps } = instead.passes ?? instead;
        const theirs = spec.requirements.filter((need) => !gaps?.some((each) => sameNeed(each, need)));
        /** As the call looked for them (`readers` of `deployRequests`). */
        const find = (needs: readonly Requirement[]) =>
          scope.readers(caller, needs, s.now(), undefined, undefined, undefined, !instead.verifies);
        const asked = theirs.length > 0 ? find(theirs) : null;
        if (!asked) return null;
        // Whoever calls stands there if they have to verify.
        const people = [...new Set(asked)].filter((id) => id !== caller);
        // The shares ask somebody else now, or those whom they ask can give all of it. Without one whom they ask alone,
        // several can still give a part of it together.
        if (who === null ? people.length === 1 : people.join() !== who) return null;
        const able = (they: Instead) => scope.givers(caller, spec.requirements, they, s.now()).length > 0;
        if (who !== null && instead.passes && able({ who, needs: gaps })) return null;
        const ask = (needs: readonly Requirement[]) => (find(needs) ?? []).filter((id) => id !== caller);
        if (instead.passes && giveTogether(ask, graph, caller, spec.requirements, s.now())) return null;
      } else if (!started && instead?.only && spec.owner) {
        // They gave more than they hold. Without the right to do it, or to ask somebody for it, they ask no owner.
        const { requirements } = spec;
        if (
          evaluateRule(graph, { caller, passkey: true, requirements }, s.now()).verdict === "refuse" &&
          !scope.readers(caller, requirements, s.now())?.length
        )
          return null;
      } else if (!started && instead?.only) {
        // An owner says yes to what the caller could do alone. Without that, this caller may not ask an owner.
        const { proved } = projection;
        if (!spec.requirements.every((need) => runs(graph, caller, proved !== undefined, need, s.now())))
          return null;
        // The closest person has to be able to decide it still. For a view, its share says who (above).
        const also = spec.approverHolds as readonly Requirement[] | undefined;
        const { pending } = askPerson(graph, spec.requirements, s.now(), also);
        if (
          instead.needs &&
          !projection.forView &&
          !pending.every(({ approvers }) => approvers.includes(instead.who))
        )
          return null;
      } else if (!started && instead) {
        const { requirements, share, gains } = spec;
        const call = { requirements, share, gaining: gains as readonly MemberId[] | undefined };
        // Somebody of the shares can give it now, or the caller may not ask for it any more.
        const now = peopleFor(scope.readers, graph, caller, { ...call, gives }, s.now());
        if (now.asks !== "an owner" || (now.named?.who ?? null) !== (instead.needs ? instead.who : null))
          return null;
      }
      // A share never lasts longer because its approval came late.
      if (!started && gives && gives.endsAt !== null && gives.endsAt <= s.now()) return null;
      const { names } = spec;
      const heard = () =>
        heardNow(s.sql, withTitles(graph, spec.titles), readers, s.now(), caller, names!.asked);
      if (!started && names && heardAs({ argsHash: op }, heard()) !== names.heard) return null;
      return {
        target: targetKey(app ? cardTarget(app.cardId) : spec.requirements[0]!),
        ...(app ? { replaces: deployOperations } : {}),
        completion: "retry",
        ...(projection.window ? { alone: true } : {}),
        ...(time || spec.provers ? { approversProve: PROVES } : {}),
        ...(!time && spec.provers ? { provers: spec.provers as readonly MemberId[] } : {}),
        revision: "one-description",
        lent,
        readers,
        instead,
        // A deploy to an app that exists says only what else opens (`names`), but a page names everybody.
        audience: isDeploy(op) && op !== MAKES_APP && !spec.publish ? false : undefined,
        requestedWire: gives,
        approversGive: true,
        spec,
      };
    },
    reserve({ id }) {
      if (!start) throw new OpFailure("approval", NO_ASK_MESSAGE);
      s.sql.exec(
        "INSERT INTO request_operation_refs(parent,projection) VALUES(?,?)",
        id,
        JSON.stringify(start.finish?.() ?? start.projection),
      );
      start.onAsk?.(id);
      return undefined;
    },
    commit({ id, op }) {
      endRestart(s.sql, id);
      // Only a change of the map is done in this transaction. Anything else starts here.
      return isMapOperation(op) || op === MAKES_APP ? "confirmed" : "committed";
    },
  };
  return kernel;
}

/** For answer, inbox and maintenance. These contexts can never execute an originating call. */
export function operationKernel(hooks: OperationHooks): Kernel {
  return operationKernelFor(hooks);
}

const CLOUDFLARE_PASSKEY = {
  id: methods.access,
  assurance: "access-session",
  boundsConfirmed: true,
} as const satisfies VerificationMethod;
/** Whom a call asks at this moment. */
export interface Whom {
  readonly rows: readonly {
    readonly kind: string;
    readonly label: string;
    /** The caller verifies, and a passkey login of this moment is enough for it. */
    readonly passkey?: boolean;
  }[];
  /** The caller does not hold it themselves under the conditions of their share, so these people give it. */
  readonly proposes: boolean;
}
export const ASKS_NOBODY: Whom = { rows: [], proposes: false };

/** A call that several people can be asked for. */
export type SeveralCall = Describing & {
  readonly tryOut?: (() => Graph) | undefined;
  readonly beforeAsk?: ((asks: boolean) => void) | undefined;
  /** What to keep with a new request, in its transaction. */
  readonly onAsk?: ((id: string) => void) | undefined;
  /** What the page says about a call of its own kind, and whom it names (`callOp`). Only after somebody can be asked. */
  readonly oneTimeReview?: (() => Reviewed) | undefined;
  readonly joins?: (() => readonly MemberId[]) | undefined;
  /** For a call that only reads stored values: their version now, and where they come from (`OpBase.readsValues`). */
  readonly reads?: (() => { readonly revision: string; readonly sources: string }) | undefined;
  /** Only the person who calls is asked, to verify: `Projection.window`. */
  readonly window?: true;
  /**
   * What the page says, for those who read it. It throws why the call cannot work. Only somebody who has to ask hears
   * that: a call that runs on an ordinary share goes on as without combined approvals.
   */
  readonly finds?: ((readers: readonly MemberId[]) => Found) | undefined;
  /** The command that starts by itself after the last approval. */
  readonly run?: { readonly op: string; readonly input: unknown } | undefined;
  readonly wireChange?: OpInput<"wire.set"> | undefined;
  /** The same for a call that is no command, so its page says nothing of a Job. */
  readonly starts?: { readonly op: string; readonly input: unknown } | undefined;
  /** What the caller lacks, and one of the people who must say yes can give alone. */
  readonly lent?: readonly Requirement[] | undefined;
  /** The workflow run that asks starts again after the last approval, also where the call is no deploy (`deploys`). */
  readonly restartsRun?: true;
  /** `Projection.recipe` */
  readonly recipe?: RecipePart | undefined;
  /** The caller could do it alone, and a person has to say yes: one owner. */
  readonly asksOwner?: true | undefined;
  /** In place of an owner: the closest person who may decide (`askPerson`). */
  readonly nearest?: MemberId | undefined;
  /** Nobody is asked: `tell` hears what the page would say to the caller, and the open request of exactly this call. */
  readonly describes?:
    | {
        readonly finished: Graph | undefined;
        readonly tell: (spec: ReturnType<typeof describeAsk>, open: string | null) => void;
      }
    | undefined;
  /** Nobody is asked and nothing is written: `looks` hears whom this call would ask. */
  readonly looks?: ((whom: Whom) => void) | undefined;
  /** In place of an owner: whom the share of a view asks (`Projection.forView`). */
  readonly forView?: MemberId | undefined;
  /** It gives more than its caller holds, so the people who approve it have to hold it. */
  readonly approvers?: Approvers | undefined;
  /** Whose yes counts only with a passkey. */
  readonly proves?: Approvers["provers"] | undefined;
  /** What a repository asked for, so that a no to it holds for its next push. */
  readonly asked?: AskedApp | undefined;
  /** Somebody outside of the shares can be asked, if those of the shares hold too little. */
  readonly ownerInstead?: boolean | undefined;
  /** The app of a deploy. */
  readonly deploys?:
    | (Pick<Described, "lent" | "place" | "instead"> & {
        readonly cardId: CardId;
        readonly newApp?: AskedApp | undefined;
        /** `Projection.makes` */
        readonly makes?: string | undefined;
        readonly gives?: CardId | undefined;
        /** A line that may change after the yes, such as how many apps the repository has here by now. */
        readonly passing?: string | undefined;
        readonly shares?: string | undefined;
      })
    | undefined;
};
type Asking = Asker &
  Partial<
    Pick<
      Caller,
      | "over"
      | "ask"
      | "device"
      | "lately"
      | "login"
      | "onlyOn"
      | "passkey"
      | "passkeyAt"
      | "pressed"
      | "siteButton"
      | "view"
    >
  > & {
    asItself?: true;
    noAsk?: boolean;
    repeats?: boolean;
    oidcRunAttempt?: string | null;
    /** `PluginCaller.session` */
    session?: Authenticated["login"];
  };

/** Whether combined approvals keep an open request of exactly this call. They answer it, whatever changed since. */
export function severalWaits(hooks: OperationRequest, caller: Asking, call: SeveralCall): boolean {
  const { sessions: s, login } = hooks;
  const identity = projectIdentity(caller, call.op);
  if (!hooks.enabled() || !currentIdentity(s.sql, identity)) return false;
  return requestAdapter(s, operationKernel(hooks), { identity, login }).waits({
    op: call.op,
    argsHash: call.hash,
  });
}

/** The new request that took the place of an older one, for whoever may read it. */
export function newRequestFor(
  sql: SqlStorage,
  { spec }: { readonly spec: Parameters<typeof decodeSpec>[0] },
  viewer: MemberId,
): AskId | null {
  const { newer } = decodeSpec(spec);
  const next = newer ? operationReference(sql, newer) : null;
  return next && (next.identity.memberId === viewer || next.review.readers.includes(viewer))
    ? (newer as AskId)
    : null;
}

/** The one thing that a call or its request is about: the app of a deploy, else its first target. */
const targetOf = (
  { requirements }: { readonly requirements: readonly Requirement[] },
  app: { readonly cardId: CardId } | undefined,
) => app?.cardId ?? requirements[0]!.targetId;

/**
 * Whether kitshn started this attempt of a workflow run on approvals for the same thing that somebody took back since.
 * A person who starts the run again makes another attempt, and that one asks as usual.
 */
const startedOnTakenBack = (
  sql: SqlStorage,
  { repoId, runId, attempt }: Run,
  op: string,
  target: string,
  part: RecipePart | undefined,
) =>
  attempt !== undefined &&
  sql
    .exec<{ projection: string }>(
      `SELECT projection FROM run_restarts JOIN request_operation_refs ON parent=request
        WHERE json_extract(run,'$.repoId')=? AND json_extract(run,'$.runId')=?
          AND json_extract(restart,'$.attempt')=? AND json_extract(projection,'$.takenBackBy') IS NOT NULL`,
      repoId,
      runId,
      attempt,
    )
    .toArray()
    .some(({ projection }) => {
      const { review, recipe } = JSON.parse(projection) as Projection;
      // Two apps of one recipe can have the same target, such as the machine of their functions.
      const another = part && recipe && !(part.key === recipe.key && sameNames(recipe, part));
      return !another && review.op === op && targetOf(review.spec, review.app) === target;
    });

/**
 * Whom a call asks by the shares of its caller. `lent`: the right to add people, which one of them lends for a new
 * address. `named`: the group whom the share asks, where only some of its people can add somebody. `asks`: whether one
 * owner takes their place, because nobody of them can give it.
 */
function peopleFor(
  ask: ReturnType<typeof requestMaintenance>["readers"],
  graph: Graph,
  caller: MemberId,
  call: {
    readonly requirements: readonly Requirement[];
    readonly share?: Describing["share"] | undefined;
    readonly gaining?: readonly MemberId[] | undefined;
    readonly gives: ReturnType<typeof requestedGrant>;
  },
  now: number,
) {
  const { requirements, share, gaining, gives } = call;
  const people = (needs: readonly Requirement[], given: typeof gives) =>
    needs.every((need) => exists(graph, need)) ? ask(caller, needs, now, gaining, given) : null;
  let readers = people(requirements, gives);
  let lent: readonly Requirement[] = [];
  let named: Instead | undefined;
  // A new address needs a right of its own. Whoever approves the share can lend it.
  const enrolls = readers ? [] : requirements.filter((need) => share && isEnrollment(need));
  const rest = requirements.filter((need) => !enrolls.includes(need));
  if (enrolls.length > 0) {
    const others = people(rest, gives);
    const may = lender(graph, caller, others ?? []);
    const [who, another] = new Set(others);
    if (enrolls.every((need) => lends(may, graph, need, now))) [readers, lent] = [others, enrolls];
    else if (who !== undefined && another === undefined && who !== caller) {
      const alone = { who, needs: enrolls };
      if (ask(caller, requirements, now, gaining, gives, alone)?.length === 1) named = alone;
    }
  }
  // The caller holds the rest, or one of their shares asks one person for all of it, also beside a share that asks several.
  // Without that, no owner is asked for them. A new app follows the same rule (`asksOne` in deploy.ts).
  const one = gives ? people(rest, undefined) : null;
  const rule = one ? evaluateRule(graph, { caller, passkey: false, requirements: rest }, now) : null;
  const mayAsk =
    one !== null &&
    (new Set(one).size <= 1 || (rule?.verdict === "ask" && pickApprover(rule.pending) !== null));
  return {
    readers,
    lent,
    named,
    holdLess: !readers?.length && !!people(requirements, undefined)?.length,
    asks: mayAsk && !readers?.length ? ("an owner" as const) : ("them" as const),
  };
}

/** What a request says to whoever asks: with the names that their own map shows. */
function saidToAsker(
  s: Sessions,
  graph: Graph,
  caller: Asking,
  call: SeveralCall,
  finished: Graph | undefined,
  facts = call.finds?.([caller.memberId]),
) {
  const { op } = call;
  const readers = [caller.memberId];
  const now = s.now();
  const reads = () => readsOf(s.sql, graph, { op, readers, caller: caller.memberId }, now);
  const lines = [...(call.lines ?? []), ...reviewedFor(call.oneTimeReview?.(), reads)];
  const said = { ...call, lines, ...(facts && { found: facts }) };
  return describeAsk(s.sql, graph, everybodyReads(caller), said, readers, op, now, finished);
}

/** What a request about this call would say, for its caller alone (`SeveralCall.describes`). */
function describeToCaller(
  hooks: OperationRequest,
  graph: Graph,
  caller: Asking,
  call: SeveralCall,
  { finished, tell }: NonNullable<SeveralCall["describes"]>,
): void {
  const { sessions: s, login } = hooks;
  const { op } = call;
  const spec = saidToAsker(s, graph, caller, call, finished);
  const identity = projectIdentity(caller, call.op);
  const known = hooks.enabled() && currentIdentity(s.sql, identity);
  const adapter = known && requestAdapter(s, operationKernel(hooks), { identity, login });
  tell(spec, adapter ? adapter.open({ op, argsHash: call.hash }) : null);
}

/** `gate` for the people whom only combined approvals can ask. null: no share of theirs covers the call. */
export function gateSeveral(
  hooks: OperationRequest,
  caller: Asking,
  call: SeveralCall,
  command?: Command,
): Gated | null {
  const { sessions: s } = hooks;
  const { sql } = s;
  // kitshn was about to start it. Without this, the same call would ask everybody anew.
  const cancelled = () => refused({ reason: "request-closed", state: "cancelled" });
  if (caller.onlyOn && operationReference(sql, caller.onlyOn)?.takenBackBy) throw cancelled();
  const graph = loadGraph(sql);
  if (call.describes) {
    describeToCaller(hooks, graph, caller, call, call.describes);
    return null;
  }
  const { op, deploys } = call;
  const app = deploys && { cardId: deploys.cardId, before: appState(sql, graph.cards.get(deploys.cardId)) };
  if (app && (app.before === "new") !== (op === MAKES_APP)) return null;
  // The same answer for a Card that does not exist and for one that the caller cannot reach.
  const maintenance = requestMaintenance(s, operationKernel(hooks));
  // Also where the caller holds it: the approvers give it.
  if (call.wireChange) call = { ...call, requestedWire: call.wireChange };
  const gives = requestedGrant(call);
  const change = timeChangeOf(op, call.typed);
  /** A call without a login cannot verify, so it looks first at the shares that need no passkey. */
  const ask: typeof maintenance.readers = (who, needs, at, gains, given, owner) =>
    maintenance.readers(
      who,
      needs,
      at,
      gains,
      given,
      owner,
      !hooks.login,
      change ? PROVES : undefined,
      call.client?.wires,
    );
  let people = peopleFor(ask, graph, caller.memberId, { ...call, gives }, s.now());
  const weak =
    !!people.readers?.length && call.approvers?.enough(people.readers, call.requirements) === false;
  const { approvers } = call;
  if (weak && approvers) {
    // Whoever of a group says yes has to hold it, so only those who do are asked.
    call = { ...call, gaining: [...(call.gaining ?? []), ...approvers.tooLittle] };
    people = peopleFor(ask, graph, caller.memberId, { ...call, gives }, s.now());
    // Only the caller is left, whose passkey does not give it. An owner decides, before they verify for nothing.
    if (people.readers?.length && !approvers.enough(people.readers, call.requirements))
      throw new MoreThanHeld(approvers.gifts);
  }
  let { readers } = people;
  let instead: Instead | undefined = deploys?.instead;
  if (call.asksOwner) {
    // The owner takes the place of whoever could say yes, and helps nobody whose own share leads nowhere.
    const alone = { caller: caller.memberId, passkey: false, requirements: call.requirements };
    if (
      call.owner &&
      evaluateRule(graph, alone, s.now()).verdict === "ask" &&
      !ask(caller.memberId, call.requirements, s.now())?.length
    )
      throw refused({ reason: "approvals-missing" });
    const { nearest, forView } = call;
    const owners = maintenance.owners(s.now());
    // Whoever asks may not know who the owners are, so an owner is asked as one.
    const able: readonly Instead[] = forView
      ? [{ who: forView, needs: call.requirements, only: true }]
      : nearest && !loginsOf(graph, nearest).every((id) => owners.includes(id))
        ? [{ who: nearest, needs: call.requirements, only: true }]
        : owners.map((who) => ({ who, only: true }));
    instead = able.find(
      (owner) => ask(caller.memberId, call.requirements, s.now(), undefined, undefined, owner)?.length === 1,
    );
    if (!instead) throw refused({ reason: "approvals-missing" });
    readers = [instead.who];
    // One owner is enough, where no single person of the shares can give it.
  } else if (gives && call.ownerInstead && people.asks === "an owner") {
    instead =
      people.named ??
      maintenance
        .owners(s.now())
        .map((who) => ({ who }))
        .find(
          (owner) =>
            ask(caller.memberId, call.requirements, s.now(), call.gaining, gives, owner)?.length === 1,
        );
    readers = instead ? [instead.who] : [];
  } else if (instead)
    readers = maintenance.readers(
      caller.memberId,
      call.requirements,
      s.now(),
      call.gaining,
      undefined,
      instead,
    );
  else if (people.lent.length > 0)
    call = {
      ...call,
      requirements: call.requirements.filter((need) => !people.lent.includes(need)),
      lent: people.lent,
    };
  if (gives && !readers?.length && (call.ownerInstead || people.holdLess))
    throw new OpFailure("refused", refusalSentence({ reason: "approvers-hold-less" }));
  // Another share of the caller can ask somebody else for the same thing.
  if (readers && call.window) readers = [caller.memberId];
  if (
    call.gaining?.length &&
    !readers?.length &&
    maintenance.readers(caller.memberId, call.requirements, s.now())?.length
  )
    throw weak && call.approvers
      ? new MoreThanHeld(call.approvers.gifts)
      : new OpFailure("refused", ONLY_GAINERS);
  if (!readers) return null;
  if (pauseModeOf(sql) !== "off") throw new OpFailure("paused", PAUSED_ASK_MESSAGE);
  call.beforeAsk?.(true);
  // A command starts by itself. For anything else, the run that asked goes on after the approval.
  const asks = call.run ? undefined : repoRunOf(graph, caller);
  const deployed = app?.cardId;
  /** The requests from before combined approvals that a deploy takes the place of. */
  const older = (hash: string) =>
    isDeploy(op)
      ? olderOf(
          sql,
          caller.memberId,
          { op, hash, app: deploys?.makes ?? call.asked?.key, on: call.requirements[0]! },
          s.now(),
        )
      : [];
  const ofNewerRun = (id: string) => {
    const { repoRun } = decodeSpec(getAsk(sql, id)!.spec);
    return repoRun !== undefined && repoRun.runId !== asks!.runId && newerRun(repoRun, asks!);
  };
  if (asks && deployed && (newerAsks(sql, deployed, asks) || older(call.hash).some(ofNewerRun)))
    throw new OpFailure("refused", NEWER_RUN_ASKS);
  if (asks && call.recipe && newerAsks(sql, null, asks, call.recipe))
    throw new OpFailure(
      "refused",
      `Refused: a newer run of this repository already asks ${op === PREVIEW_OP ? "for this preview" : "about the same functions or commands"}.`,
    );
  // Another attempt of the run is the same request.
  const { attempt: _attempt, ...run } = asks ?? {};
  // `before` compares the parts of the card, and only until the deploy starts.
  const reads = call.reads?.();
  const values = reads && reads.revision + " " + reads.sources;
  let cannot: unknown;
  const found = () => {
    try {
      return call.finds?.(readers);
    } catch (error) {
      cannot = error;
      return undefined;
    }
  };
  const facts = found();
  const provers = instead ? [] : (call.proves?.(readers, call.requirements) ?? []);
  const said = {
    ...call,
    provers,
    ...(facts ? { found: facts } : {}),
    ...(reads ? { sources: reads.sources } : {}),
    lines: [
      ...(call.lines ?? []),
      ...reviewedFor(call.oneTimeReview?.(), () =>
        readsOf(sql, graph, { op, readers, caller: caller.memberId }, s.now()),
      ),
      ...recipeLine(op, asks),
      ...(gives && !instead
        ? easierLine(
            graph,
            readers.filter((id) => id !== caller.memberId),
            gives,
            maintenance.asksLess(caller.memberId, call.requirements, s.now(), call.gaining, gives),
          )
        : []),
      // Whoever decides in the place of its approvers has to see that too.
      ...(gives &&
      instead &&
      maintenance.asksLess(caller.memberId, call.requirements, s.now(), call.gaining, gives, true)
        ? [line.decides("What this share allows later needs less than the share of whoever asks for it.")]
        : []),
    ],
    ...(call.share ? { subjects: peopleOf(call.share) } : {}),
    ...(call.wireChange ? { subjects: [call.wireChange.who, ...approversIn(call.wireChange)] } : {}),
    ...(call.joins ? { subjects: call.joins() } : {}),
    oneUse: true,
    ...(app && bindsOf(op).untilStart ? { fields: [] } : {}),
  };
  const rests = change && timeRests(sql, call.requirements[0]!.targetId as CardId, change, s.now());
  // `oneTimeReview` said already why it cannot run. Without this, nobody would have to verify for the request.
  if (change && rests === null) throw refused({ reason: "interrupted" });
  const starts = call.run ?? call.starts;
  const newApp = deploys?.newApp ?? call.asked;
  const lent = deploys?.lent ?? call.lent;
  const project = (finished?: Graph, titles?: Titles): Projection => ({
    identity: projectIdentity(caller, op),
    ...(caller.asItself && { asItself: true as const }),
    review: {
      op,
      spec: {
        ...describeAsk(sql, graph, everybodyReads(caller), said, readers, op, s.now(), finished, titles),
        ...(deploys?.passing ? { passing: [deploys.passing] } : {}),
      },
      readers,
      ...(app ? { app } : {}),
      ...(lent ? { lent } : {}),
      ...(instead ? { instead } : {}),
      ...(deploys?.place ? { place: deploys.place } : {}),
      ...(deploys?.gives ? { gives: deploys.gives } : {}),
      ...(change && rests ? { time: { change, rests } } : {}),
    },
    ...(asks ? { run: run as Omit<Run, "attempt"> } : {}),
    ...(newApp ? { newApp } : {}),
    ...(deploys?.makes ? { makes: deploys.makes } : {}),
    ...(deploys?.shares ? { shares: deploys.shares } : {}),
    ...(starts
      ? {
          start: {
            op: starts.op,
            input: starts.input,
            provenBy: provenBy(graph, caller.memberId),
            generation: memberGeneration(sql, caller.memberId),
          },
        }
      : {}),
    ...(call.window ? { window: call.window } : {}),
    // Whoever answers in the place of the shares says nothing about the passkey that one of them needs.
    ...(caller.passkey && {
      proved: {
        ...(caller.passkeyAt !== undefined && { passkeyAt: caller.passkeyAt }),
        ...(caller.lately && { lately: caller.lately }),
        ...(caller.device && { device: caller.device }),
      },
    }),
    ...(call.recipe ? { recipe: call.recipe } : {}),
    provenBy: provenBy(graph, caller.memberId),
    ...(caller.view ? { view: caller.view } : {}),
    ...(call.forView ? { forView: call.forView } : {}),
    ...(saidYesNow() ? { said: caller.view ?? caller.memberId } : {}),
    // In the words of the caller, which nobody checked.
    ...(caller.ask?.intent ? { intent: caller.ask.intent } : {}),
  });
  const projection = project();
  // Another version can go live between two calls with one ID, so a deploy is known by its plan only.
  const reference = app ? null : command?.requestReference();
  const { tryOut, onAsk } = call;
  let finished: Graph | undefined;
  const finish =
    tryOut &&
    (() => {
      finished = tryOut();
      // A share says all of it from its call, and only what somebody may not give alone needs the finished map.
      return isShareCall(op) && !caller.over ? projection : project(finished);
    });
  const asker = () => {
    const spec = saidToAsker(s, graph, caller, call, finished);
    return {
      effects: spec.effects,
      decision: decisionOf(spec),
      ...(spec.forGood ? { forGood: spec.forGood } : {}),
    };
  };
  const kernel = operationKernelFor(hooks, { projection, finish, onAsk, asker });
  if (!kernel.enabled() || !currentIdentity(sql, projection.identity))
    throw new OpFailure("refused", "Identity operations are unavailable.");
  const adapter = requestAdapter(s, kernel, {
    identity: projection.identity,
    login: hooks.login,
    sentBy: caller.login,
  });
  if (call.looks) {
    const plan = adapter.would({ op, argsHash: call.hash });
    if (!plan.decision) throw refused({ reason: decisionReasons[plan.refused] });
    call.looks({
      rows: plan.requirements.map((asked) => {
        const row = plan.rows.get(asked.id);
        return {
          ...asked,
          passkey:
            row?.kind === "verification" &&
            supportsVerification(row, CLOUDFLARE_PASSKEY, plan.settings.defaultAgeMs),
        };
      }),
      proposes: !!instead || (!!gives && !maintenance.staysWithin(caller.memberId, gives, s.now())),
    });
    return { kind: "run", id: null, approval: null, page: null, use: () => {}, again: () => null };
  }
  if (values !== undefined && caller.memberId !== EVERYONE_MEMBER_ID) {
    const id = adapter.ran({ op, argsHash: call.hash });
    const ran = id && operationReference(sql, id);
    // They have these values already, so nobody learns more.
    if (
      ran &&
      mayGoOn(s, id, hooks.login) &&
      ran.values === values &&
      canonicalJson(ran.review.spec.requirements) === canonicalJson(call.requirements)
    )
      return { kind: "run", id, approval: null, page: null, use: () => {}, again: () => null };
  }
  if (isTerminal(op)) {
    // The same terminal again within its hour.
    const id = adapter.ran({ op, argsHash: call.hash });
    const open = id && operationReference(sql, id);
    if (
      open &&
      mayGoOn(s, id, hooks.login) &&
      !open.ended &&
      open.until !== undefined &&
      open.until > s.now() &&
      connectedAgain(graph, open.review.spec) === null
    )
      return { kind: "run", id, approval: null, page: null, use: () => {}, again: () => null };
  }
  const page = pageOf(caller);
  /** A request that the call found and that ended by it. */
  let ended: string | undefined;
  const begin = () =>
    s.store.transactionSync(() => {
      const started = adapter.start(
        {
          op,
          // A deploy asks for its page as well: another live version is another request.
          argsHash: app ? fingerprint(call.hash, lasting(projection.review)) : call.hash,
          ...(reference ? { command: reference } : {}),
          ...(page === undefined ? {} : { page }),
        },
        hooks.parentId,
        caller.repeats || caller.ask?.repeats,
      );
      if (started.state === "stale") ended = started.id;
      if (started.state === "gone") throw new OpFailure("approval", GONE_MESSAGE);
      if (
        started.state === "pending" &&
        asks &&
        startedOnTakenBack(sql, asks, op, targetOf(call, app), call.recipe)
      )
        throw cancelled();
      if (started.state !== "direct" && cannot !== undefined) throw cannot;
      if (started.state !== "direct" && (caller.noAsk || caller.ask?.noAsk))
        // Whoever only has to verify needs nobody else.
        throw new OpFailure("approval", call.window ? NO_ASK_MESSAGE : EACH_ASKS);
      return started;
    });
  const outcome = explained(() => {
    try {
      return begin();
    } catch (error) {
      // A call that asks nobody leaves nothing behind. Only this look stays, in a transaction of its own.
      if (ended !== undefined) adapter.promptView(ended);
      const linked = hooks.parentId ?? command?.askId;
      // Their own request is there, and this call does something else by now, such as leave a Folder that is not empty.
      if (
        error instanceof Error &&
        error.message === UNAVAILABLE &&
        linked !== undefined &&
        operationReference(sql, linked)?.identity.memberId === caller.memberId
      )
        throw refused({ reason: "request-closed", state: "stale" });
      throw error;
    }
  });
  if (outcome.state === "direct")
    return { kind: "run", id: null, approval: null, page: null, use: () => {}, again: () => null };
  if (outcome.state === "refused" && call.window) return null;
  if (outcome.state === "refused") throw refused({ reason: decisionReasons[outcome.reason] });
  if (outcome.state === "often") {
    const older = call.recipe ? openOfRecipe(sql, caller.memberId, call.recipe, "") : [];
    for (const other of older) s.store.transactionSync(() => maintenance.stale(other));
    throw refused(outcome.refusal);
  }
  const { id, state } = outcome;
  const open = state === "ready" || state === "pending";
  const again = () => {
    if (open) s.store.transactionSync(() => maintenance.stale(id));
    command?.startAnew();
    const { parentId: _ended, ...rest } = hooks;
    return gateSeveral(rest, caller, call, command);
  };
  const others = call.recipe ? openOfRecipe(sql, caller.memberId, call.recipe, id) : [];
  // Another deploy took the place of this one, or another version is live.
  const anew = state === "stale" && !app && others.length === 0 ? again() : null;
  if (anew) return anew;
  if (!open) throw refused({ reason: "request-closed", state });
  const { spec } = operationReference(sql, id)!.review;
  const same =
    canonicalJson(spec.requirements) === canonicalJson(call.requirements) &&
    spec.sources === reads?.sources &&
    // The run compares such a change of the map with what it really did.
    canonicalJson(spec.command ?? null) === canonicalJson(projection.review.spec.command ?? null) &&
    (COMPARES_MAP.has(op) || saysOnPage(spec) === saysOnPage(project(undefined, spec.titles).review.spec));
  if (!same) return again();
  // A yes starts the newest run that asks for exactly this.
  const { run: earlier } = operationReference(sql, id)!;
  if ((op === MAKES_APP || op === MAKES_BUILDS) && asks && earlier && newerRun(asks, earlier))
    changeReference(sql, id, "json_set(projection,'$.run',json(?))", JSON.stringify(run));
  // The newer deploy ends the older request, or its approvals would be lost once the older one goes first.
  for (const other of others) s.store.transactionSync(() => maintenance.stale(other));
  // So does one from before combined approvals.
  endOlder(sql, older(call.hash), id);
  if (state === "pending")
    return {
      kind: "ask",
      outcome: {
        ...(outcome.named ? { storedAskReference: true as const } : {}),
        result: {
          ok: false,
          identityRequest: true,
          ...(waitsForCaller(sql, id) ? { onlyCaller: true as const } : {}),
          // Whoever shares sends the call again and reads what it made. This is for a command, which has a Job.
          ...(call.run ? { startsItself: true as const } : {}),
          askId: id as AskId,
        },
        events: [],
      },
    };
  return {
    kind: "run",
    id,
    approval: null,
    page: { spec, readers },
    use() {
      explained(() => adapter.take(id));
      if (hooks.login)
        changeReference(
          sql,
          id,
          "json_set(projection,'$.usedBy',?)",
          s.starter(hooks.login.sessionRef).login,
        );
      if (values !== undefined) changeReference(sql, id, "json_set(projection,'$.values',?)", values);
    },
    again,
  };
}
/** Whether a share that somebody made by a call is still as that call left it. */
function stillThere({ wires }: Graph, made: object): boolean {
  const { wireId, wires: all } = made as {
    readonly wireId?: string;
    readonly wires?: readonly { readonly wireId: string }[];
  };
  const ids = all?.map((each) => each.wireId) ?? (wireId === undefined ? [] : [wireId]);
  return ids.every((id) => wires.has(id));
}
/** Cloudflare does not answer, so nobody can tell whether a passkey login still counts. */
const WAITS: readonly Refusal["reason"][] = ["provider-unreachable", "approval-waits"];
const WAIT_TEXTS = [
  refusalSentence({ reason: "provider-unreachable" }),
  refusalSentence({ reason: "approval-waits" }),
];
/** Why a call that starts by itself is "offline" now, for the page of its request. */
export const startsLater = (message: string) =>
  WAIT_TEXTS.includes(message)
    ? "kitshn can't reach Cloudflare to check an approval. It starts when kitshn can, for up to an hour."
    : "Its machine is offline. It starts when the machine is back, for up to an hour.";
/** The engine says in its own words why it cannot go on. */
const UNAVAILABLE = "Request unavailable";
function explained<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof Refused)
      // "offline": whatever waits for this request tries again.
      throw WAITS.includes(error.refusal.reason)
        ? new OpFailure("offline", refusalSentence(error.refusal))
        : refused(error.refusal);
    if (error instanceof Error && error.message === UNAVAILABLE) throw refused({ reason: "request-gone" });
    throw error;
  }
}

/** Whether the person who asked signed out everywhere since, or was deleted. */
function startsForNobody(sql: SqlStorage, id: string, caller: string, generation?: string | null) {
  if (generation !== undefined && generation !== memberGeneration(sql, caller)) return true;
  // null: it is being made now.
  const at = requestedAt(sql, id);
  return at !== null && isPerson(loadGraph(sql), caller) && signedOutSince(sql, at);
}
/** Whether the login or the computer that asked still proves the caller. A request from before kitshn kept that goes on. */
const sameProof = (graph: Graph, { provenBy: asked, identity }: Projection) =>
  asked === undefined || asked === provenBy(graph, identity.memberId);

/**
 * Whether this login may go on with approvals that are used already. Where the caller had to verify, only the login
 * that did: another one of the same person proved nothing, and asks anew.
 */
function mayGoOn(s: Sessions, id: string, login: OperationRequest["login"]) {
  const verified = s.sql
    .exec(
      "SELECT 1 FROM request_rows WHERE parent=? AND json_extract(requirement,'$.kind')='verification'",
      id,
    )
    .toArray().length;
  return (
    !verified ||
    (login !== null && operationReference(s.sql, id)?.usedBy === s.starter(login.sessionRef).login)
  );
}

/** Nobody approves what gives them more. Said before anybody is asked. */
export const ONLY_GAINERS =
  "Refused: everybody who could approve this would get more by it themselves. Ask somebody who controls all of kitshn.";
/** How long the approvals of a copy let its caller read the files in it, as for values that they got (`ran`). */
const COPY_READ_MS = 24 * 60 * 60 * 1000;

/**
 * Before a call. The look at the passkey login takes most of a second, and only what rests on a passkey needs it: the
 * proof of a login that still counts, whether it is of this caller or of somebody who approved. Without any, the call
 * goes on and the look follows. After a look that found no passkey login every call waits: it can be back since,
 * and nobody could be asked for a passkey.
 *
 * A change of shares or of the settings for verification waits too, because the look says who can still get in. An Undo of a share,
 * `member.set` and `member.delete` can take a way in as well, but nothing in them asks the look, so they do not wait.
 */
export async function prepareCall(sessions: Sessions, name: string): Promise<void> {
  const counts = () =>
    sessions.sql
      .exec("SELECT 1 FROM verification_proofs WHERE expires>? AND method='access' LIMIT 1", sessions.now())
      .toArray().length > 0;
  if (lastYesMakes(name) || name.startsWith("identity.") || !sessions.canPlanPasskey() || counts())
    await sessions.preparePlanning();
  else sessions.lookAhead();
}

/**
 * Waits for the login settings from Cloudflare, but not for long. Without them `holds` says itself what it cannot know,
 * and other work goes on.
 */
export async function inTime(prepared: Promise<unknown> | undefined): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise((resolve) => (timer = setTimeout(resolve, 5000)));
  await Promise.race([prepared, late])
    .catch((error: unknown) => console.error("v3 login settings not read", error))
    .finally(() => clearTimeout(timer));
}

type Stands = NonNullable<Projection["stands"]>[number];
/** The needs of each, as the request asked for them. What it did not ask for, whoever set it up holds alone. */
const partsIn = ({ review }: Projection, all: readonly Stands[]) =>
  all.map((each) => {
    const own = new Set(each.needs?.map((need) => each.askedAs?.[need] ?? need));
    return { ...each, needs: review.spec.requirements.filter((need) => own.has(canonicalJson(need))) };
  });

/**
 * Who says yes now and is not asked again: the new share is easier than the one that asks them. They have to see that
 * before they say yes.
 */
function easierLine(
  graph: Graph,
  asked: readonly MemberId[],
  gives: WireGrant,
  asksLess: boolean,
): AskLine[] {
  const next = approversIn(gives);
  // Whether each of them exists is checked with the change itself.
  const later = new Set(next.flatMap((id) => [...(graph.leavesOf.get(id) ?? [])]));
  if (asked.every((id) => later.has(id)))
    return asksLess
      ? [line.decides("What this share allows later needs less than the share that asks you now.")]
      : [];
  // Without names: whoever answers for a group learns nobody else in it.
  const who = next.length === 0 ? "Nobody approves" : "Not everybody who approves this now approves";
  return [line.decides(`${who} what this share allows later. It is easier than the one that asks you.`)];
}

/** The approvals of several people. `login`: the one of the call, if it brings one. Its gate takes that of the caller. */
export function deployRequests(hooks: OperationHooks, login: OperationRequest["login"] = null) {
  const { sessions } = hooks;
  const requests = () => requestMaintenance(sessions, operationKernel(hooks));
  /** Whether a used request still counts at this time. */
  const holds = ({ request: id, part }: RunsOn, at = sessions.now(), goesOnPaused = false) => {
    const used = operationReference(sessions.sql, id);
    if (!used || used.ended || (used.until !== undefined && at >= used.until)) return false;
    // People approved the hour on the computer of then.
    if (used.until !== undefined && connectedAgain(loadGraph(sessions.sql), used.review.spec) !== null)
      return false;
    const own = part === undefined ? undefined : used.stands?.find(({ name }) => name === part);
    if (own?.part) return hooks.enabled() && requests().parts(id, partsIn(used, [own]), at)[0]!.part !== null;
    return requestMaintenance(sessions, operationKernel({ ...hooks, goesOnPaused })).holds(id, at);
  };
  /** Whether whoever approved a deploy that is live could approve it still. Only they may delete what it left. */
  const approversStay = (id: string, at: number) => {
    const used = operationReference(sessions.sql, id);
    const needs = used?.review.spec.requirements;
    const live = operationKernel({ ...hooks, live: true });
    return needs !== undefined && requestMaintenance(sessions, live).couldStill(id, needs, at);
  };
  const looks = (
    caller: Asking,
    cardId: string,
    covers: (look: OpenLook) => boolean = ({ terminal }) => terminal === undefined,
  ) => {
    const { sql } = sessions;
    const identity = projectIdentity(caller);
    if (!currentIdentity(sql, identity)) return [];
    return openLooks(sql, sessions.now()).filter(
      (look) =>
        look.caller === caller.memberId &&
        look.cardId === cardId &&
        covers(look) &&
        canonicalJson(operationReference(sql, look.id)!.identity) === canonicalJson(identity) &&
        mayGoOn(sessions, look.id, login) &&
        holds(allOf(look.id)),
    );
  };
  return {
    /** Gives a look its hour, or less (`endOf`). */
    openLook(id: string, from?: string) {
      const now = sessions.now();
      // A terminal opens again on the same approvals. Its end stays.
      const { until: had, review } = operationReference(sessions.sql, id)!;
      if (had !== undefined) return had;
      const until = endOf(loadGraph(sessions.sql), now, lookMs(review.op), (at) => holds(allOf(id), at));
      lookOpens(sessions.sql, id, until, from);
      return until;
    },
    /** The looks of this caller into this Card that count now. */
    looks,
    /** The look that covers this read now, or null. */
    look(caller: Asking, needs: readonly Requirement[]): string | null {
      const [first] = needs;
      if (!first) return null;
      const covers = ({ cardId, ops, terminal }: OpenLook) =>
        terminal === undefined &&
        needs.every(
          ({ targetKind, targetId, op }) =>
            targetKind === "card" && targetId === cardId && op !== null && ops.includes(op),
        );
      return looks(caller, first.targetId, covers)[0]?.id ?? null;
    },
    /** `name`: the operation, where it may go on without the look (`prepareCall`). */
    prepare: (name?: string) =>
      name === undefined ? sessions.preparePlanning() : prepareCall(sessions, name),
    gate: (caller: Asking, call: SeveralCall, command?: Command) =>
      gateSeveral({ ...hooks, login: caller.session ?? null }, caller, call, command),
    /** Whether the login of this call may go on with a request that is used already (`mayGoOn`). */
    goesOn: (caller: Pick<Asking, "session">, id: string) => mayGoOn(sessions, id, caller.session ?? null),
    /** Without a login the call looks first at the shares that need no passkey. */
    readers: (caller: MemberId, requirements: readonly Requirement[], session?: Authenticated["login"]) =>
      requests().readers(caller, requirements, sessions.now(), undefined, undefined, undefined, !session),
    /**
     * Whom a new app asks alone. The shares of its caller ask `who` for all but the `gaps`: then that one, if a login of
     * theirs can give all of it. Else the first owner who can, if `orOwner`. `leaves`: the logins that can say yes. The first option
     * wins. null: nobody can.
     */
    asksOne<Option extends Wanted>(
      caller: MemberId,
      options: readonly Option[],
      orOwner: boolean,
      session?: Authenticated["login"],
    ) {
      const now = sessions.now();
      const { givers, owners } = requests();
      const able = (option: Option, whom: Instead) => {
        const instead = session ? { ...whom, verifies: true as const } : whom;
        const leaves = givers(caller, option.needs, instead, now, !session);
        return leaves.length > 0 ? { ...option, instead, leaves } : null;
      };
      for (const option of options) {
        const { who, gaps: needs } = option;
        const found = who && able(option, { who, needs });
        if (found) return found;
      }
      for (const owner of options.length > 0 && orOwner ? owners(now) : [])
        for (const option of options) {
          const found = able(option, { who: owner, passes: { who: option.who, needs: option.gaps } });
          if (found) return found;
        }
      return null;
    },
    /** The first owner who can give all of an option, for a caller whom no share serves. The first option wins. */
    ownerFor<Option extends Wanted>(caller: MemberId, options: readonly Option[]) {
      const now = sessions.now();
      const { givers, owners } = requests();
      for (const who of options.length > 0 ? owners(now) : [])
        for (const option of options) {
          const instead: Instead = { who, only: true };
          const leaves = givers(caller, option.needs, instead, now, true);
          if (leaves.length > 0) return { ...option, instead, leaves };
        }
      return null;
    },
    /** `staysWithin` of the rule, for a change of a share that is there. */
    staysWithin: (caller: MemberId, gives: WireGrant) =>
      requests().staysWithin(caller, gives, sessions.now()),
    verifies: (caller: MemberId, requirements: readonly Requirement[]) =>
      requests().verifies(caller, requirements, sessions.now()),
    /**
     * A deploy of this recipe ran without asking anybody, so the open request of an older one is out of date. A run that
     * is older than the one that asks ends nothing.
     */
    endRecipe(caller: Asking, recipe: RecipePart) {
      const { sql, store } = sessions;
      const run = repoRunOf(loadGraph(sql), caller);
      if (run && newerAsks(sql, null, run, recipe)) return;
      for (const id of openOfRecipe(sql, caller.memberId, recipe, ""))
        store.transactionSync(() => requests().stale(id));
    },
    /**
     * What exactly this call made on its approvals, for whoever sends it again and could still ask for it. null: nothing,
     * or it is gone.
     */
    made(caller: Asking, call: Pick<SeveralCall, "op" | "hash" | "requirements">): object | null {
      const { sql } = sessions;
      const identity = projectIdentity(caller, call.op);
      if (!hooks.enabled() || !currentIdentity(sql, identity)) return null;
      const needs = call.requirements.filter((need) => !isEnrollment(need));
      if (needs.length > 0 && requests().readers(caller.memberId, needs, sessions.now()) === null)
        return null;
      const adapter = requestAdapter(sessions, operationKernel(hooks), { identity, login });
      const id = adapter.used({ op: call.op, argsHash: call.hash });
      const { made } = (id && operationReference(sql, id)) || {};
      return made && stillThere(reviewGraph(loadGraph(sql)), made) ? made : null;
    },
    /** Whether exactly this call has a request that still runs, also where the call does not need it any more. */
    asked(caller: Asking, call: Pick<SeveralCall, "op" | "hash">): boolean {
      const identity = projectIdentity(caller, call.op);
      if (!hooks.enabled() || !currentIdentity(sessions.sql, identity)) return false;
      const adapter = requestAdapter(sessions, operationKernel(hooks), { identity, login });
      return adapter.open({ op: call.op, argsHash: call.hash }) !== null;
    },
    keepMade: (id: string, made: object) =>
      changeReference(sessions.sql, id, "json_set(projection,'$.made',json(?))", JSON.stringify(made)),
    /** Whether this caller has the card on their map, also through a share with several approvals. */
    sees: (caller: MemberId, cardId: string) =>
      policyMap(identitySnapshot(sessions.sql), caller, sessions.now()).visible.cards.some(
        ({ id }) => id === cardId,
      ),
    /** Whether one of the people who approved it said once: nothing of it lasts. */
    once: (id: string | null) =>
      sessions.sql
        .exec(
          "SELECT 1 FROM request_answers WHERE parent=? AND json_extract(decision,'$.without')='shares'",
          id,
        )
        .toArray().length > 0,
    /** Where the open request of this caller puts the new app. */
    askedPlace: (caller: MemberId, cardId: CardId) =>
      sessions.sql
        .exec<{ place: CardId }>(
          `SELECT json_extract(projection,'$.review.place') AS place
            FROM request_operation_refs JOIN request_parents ON id=parent
            WHERE closed IS NULL AND expires_at>? AND json_extract(projection,'$.review.op')=?
              AND json_extract(projection,'$.review.app.cardId')=? AND json_extract(projection,'$.identity.memberId')=?`,
          sessions.now(),
          MAKES_APP,
          cardId,
          caller,
        )
        .toArray()[0]?.place,
    /** Whether a call that runs on this request, such as a deploy that started, may still go on. */
    /** Whether this caller got the copy `id` of this Card through `op`, within a day, on approvals that still hold. */
    copied: (caller: Asking, id: string, op: string, need: Requirement) => {
      const { sql } = sessions;
      const [row] = sql
        .exec<{ closed: string | null; at: number | null }>(
          "SELECT closed, closed_at AS at FROM request_parents WHERE id=?",
          id,
        )
        .toArray();
      const copy = row && operationReference(sql, id);
      return (
        !!copy &&
        !copy.ended &&
        currentIdentity(sql, projectIdentity(caller)) !== null &&
        row.closed === "consumed" &&
        row.at! > sessions.now() - COPY_READ_MS &&
        copy.review.op === op &&
        copy.review.spec.requirements.some((each) => targetKey(each) === targetKey(need)) &&
        canonicalJson(copy.identity) === canonicalJson(projectIdentity(caller)) &&
        mayGoOn(sessions, id, login) &&
        // The share that reached the copy must reach its files too.
        requests().readers(caller.memberId, [need], sessions.now()) !== null &&
        holds(allOf(id))
      );
    },
    holds,
    approversStay,
    /** What runs on this request and did not end, each with what it rests on now. `part: null`: on nothing any more. */
    parts(id: string, at: number) {
      const used = operationReference(sessions.sql, id);
      const all = used?.stands?.filter(({ ended }) => ended === undefined) ?? [];
      return hooks.enabled() && used
        ? readOnce(sessions.sql, () => requests().parts(id, partsIn(used, all), at))
        : null;
    },
    /**
     * Takes back a request that did not run, for the one who asked or an owner of what it is about. Runs in the
     * transaction of its call. null: kitshn knows no such request here. `passkey`: it would do it after the passkey.
     */
    takeBack(
      caller: Pick<Caller, "memberId" | "passkey" | "plugin" | "preview">,
      id: string,
    ): true | Refusal | { readonly text: string; readonly requirements: readonly Requirement[] } | null {
      const { sql } = sessions;
      if (!hooks.enabled()) return null;
      const { memberId, passkey } = caller;
      const now = sessions.now();
      // A pull request and a plugin act with less than their Member.
      const whole = caller.plugin === null && !caller.preview;
      const identity = { memberId, plugin: null, preview: false };
      const end = <No>(refuse: (mine: boolean) => No | null) =>
        requestAdapter(sessions, operationKernel(hooks), { identity, login: null }).takeBack(id, refuse);
      const noted = (by: MemberId, target: Target) =>
        addChange(sql, {
          at: now,
          member: memberId,
          summary: `request.cancel ${by} ${targetKey(target)} ${id}`,
          patch: encodePatch([]),
          undoes: null,
          undoBlocked: "The request is closed. Send it again instead.",
        });
      const asked = operationReference(sql, id);
      if (!asked) return null;
      const graph = loadGraph(sql);
      const { app, spec } = asked.review;
      const { targetKind, targetId } =
        app && graph.cards.has(app.cardId) ? cardTarget(app.cardId) : spec.requirements[0]!;
      const target = { targetKind, targetId } as Target;
      // All of the control, alone. A share that needs an approval is not in this map.
      const all: Requirement = { ...target, level: "control", op: null };
      const owns = (proved: boolean) => runs(graph, memberId, proved, all, now);
      const result = end((mine): Refusal | null =>
        whole && (mine || owns(passkey)) ? null : { reason: "not-yours-to-take-back" },
      );
      if (result !== true) {
        // It ran when it gave its join code. Until a computer uses that, taking it back still stops everything. Only
        // somebody who may take it back hears that it is closed.
        const unused =
          result.reason === "request-closed" && result.state === "consumed" && endCode(sql, id, now);
        if (result.reason === "request-closed" && !unused) return result;
        if (!unused) {
          // Before the passkey they are no owner yet. They hear of the request only if their map shows what it is about.
          const { cards, rooms } = policyMap(identitySnapshot(sql), memberId, now).visible;
          const sees = [...cards, ...rooms].some((each) => each.id === targetId);
          return whole && !passkey && sees && !owns(false) && owns(true)
            ? { text: `take back the request to ${spec.text}`, requirements: [all] }
            : result;
        }
      }
      endRestart(sql, id);
      changeReference(sql, id, "json_set(projection,'$.takenBackBy',?)", memberId);
      noted(asked.identity.memberId, target);
      return true;
    },
    confirm: (id: string) => requests().confirm(id),
    /** `why`: what its page and its caller read. */
    end: (id: string, why?: string) =>
      sessions.store.transactionSync(() => {
        if (why !== undefined) changeReference(sessions.sql, id, "json_set(projection,'$.endedFor',?)", why);
        requests().stale(id);
      }),
  };
}
export type DeployRequests = ReturnType<typeof deployRequests> & {
  /** `RequestTransport.checkConditions` */
  checkConditions?(member: MemberId, wire: PolicyWire, asked: boolean): void;
  /** `RequestTransport.checkTrust` */
  checkTrust?(change: OpInput<"verification.set">): TrustSettings;
  /** `RequestTransport.readsSame` */
  readsSame?(
    member: MemberId,
    review: unknown,
    askKey: Uint8Array,
    call: { readonly op: string; readonly input: unknown },
  ): boolean;
};

/** Two apps of one recipe share no name, so the deploy of one says nothing about the other. */
const sameNames = (one: RecipePart, other: RecipePart) =>
  one.names.some((name) => other.names.includes(name));
/** The other open requests of this caller that change the same part of this recipe. */
const openOfRecipe = (sql: SqlStorage, caller: MemberId, recipe: RecipePart, except: string) =>
  sql
    .exec<{ id: string; part: string }>(
      `SELECT id, json_extract(projection,'$.recipe') AS part FROM request_parents JOIN request_operation_refs ON id=parent
        WHERE closed IS NULL AND caller=? AND json_extract(projection,'$.recipe.key')=? AND id<>?`,
      caller,
      recipe.key,
      except,
    )
    .toArray()
    .filter(({ part }) => sameNames(JSON.parse(part) as RecipePart, recipe))
    .map(({ id }) => id);

/** Whether an open request for this Card, or for this part of a recipe, comes from a later run of the same repository. */
const newerAsks = (sql: SqlStorage, cardId: string | null, run: Run, recipe: RecipePart | null = null) =>
  sql
    .exec<{ run: string; part: string | null }>(
      `SELECT json_extract(projection,'$.run') AS run, json_extract(projection,'$.recipe') AS part FROM request_operation_refs JOIN request_parents ON id=parent
        WHERE closed IS NULL AND json_extract(projection,'$.run.repoId')=? 
          AND CASE WHEN ? IS NULL
            THEN coalesce(json_extract(projection,'$.review.app.cardId'),json_extract(projection,'$.review.spec.requirements[0].targetId'))=?
            ELSE json_extract(projection,'$.recipe.key')=? END`,
      run.repoId,
      recipe?.key ?? null,
      cardId,
      recipe?.key ?? null,
    )
    .toArray()
    .filter(({ part }) => recipe === null || sameNames(JSON.parse(part!) as RecipePart, recipe))
    .some((row) => {
      const other = JSON.parse(row.run) as Run;
      return other.runId !== run.runId && newerRun(other, run);
    });

/** How many minutes the verification of a request opens for the login that started it. */
export const opensFor = (sql: SqlStorage, id: string) =>
  operationReference(sql, id)?.window ? { minutes: ACCESS_WINDOW_MS / 60_000 } : {};

/** What a request is about, in the names that this reader may see. An id stays where they may not. */
export function requestNames(sql: SqlStorage, reader: MemberId, now: number) {
  const graph = loadGraph(sql);
  const names = askNames(sql, reviewGraph(graph), reader, now, reader);
  const shown = shownGraph(graph, reader, now);
  return ({ caller, target }: Pick<RequestView, "caller" | "target">) => ({
    caller: nameOf(shown, caller),
    target: target
      .split(", ")
      .map((key) => targetText(names, key))
      .join(", "),
  });
}

/** Who took a request back, for this reader. Everybody knows who asked, and an owner stays unnamed where the map hides them. */
export function takenBack(sql: SqlStorage, reader: MemberId, id: string, now: number) {
  const stored = operationReference(sql, id);
  return stored?.takenBackBy === undefined
    ? {}
    : { takenBackBy: takerOf(sql, reader, stored.takenBackBy, stored.identity.memberId, now) };
}
export function takerOf(sql: SqlStorage, reader: MemberId, by: string, caller: string, now: number): string {
  const known =
    by === reader ||
    by === caller ||
    policyMap(identitySnapshot(sql), reader, now).visible.members.some((member) => member.id === by);
  return known ? nameOf(shownGraph(loadGraph(sql), reader, now), by) : "An owner";
}

/** Both ways, so the page finds the end of the Job, and the end finds the page. */
export function linkJob(sql: SqlStorage, basis: Basis, job: string) {
  if (basis.kind !== "request") return;
  changeReference(sql, basis.id, "json_set(projection,'$.job',?)", job);
  sql.exec(
    "UPDATE jobs SET progress=json_set(coalesce(progress,'{}'),'$.request',?) WHERE id=?",
    basis.id,
    job,
  );
}

function howItRan(sql: SqlStorage, id: string): NonNullable<RequestView["ran"]> | null {
  const job = getJob(sql, id);
  if (!job) return null;
  const { state } = jobExecution(job);
  const progress: Readonly<Record<string, unknown>> = isJsonObject(job.progress) ? job.progress : {};
  switch (state) {
    case "succeeded":
      return "well";
    case "lost":
      return progress["unconfirmed"] ? "unsure" : "lost";
    case "unconfirmed":
      return "unsure";
    case "failed":
      return job.exitCode === null && job.signal === null ? "refused" : "badly";
    case "canceled":
      return progress["stopped"] || progress["sessions"] ? "stopped" : "unused";
    case "queued":
      return sql.exec("SELECT 1 FROM passes WHERE job_id=? AND used_nonce IS NULL", id).toArray().length > 0
        ? "waits"
        : "starts";
    default:
      return "runs";
  }
}

const consumed = (sql: SqlStorage, id: string) =>
  sql.exec("SELECT 1 FROM request_parents WHERE id=? AND closed='consumed'", id).toArray().length > 0;
/** When somebody asked one person or several, or null for a request that is gone. */
export const requestedAt = (sql: SqlStorage, id: string): number | null => {
  const ask = getAsk(sql, id);
  if (ask !== null) return ask.createdAt;
  const [row] = sql.exec<{ end: number }>("SELECT expires_at AS end FROM request_parents WHERE id=?", id);
  return row === undefined ? null : row.end - ASK_TTL_MS;
};

/** How a request ran whose Job kitshn may have deleted since. Then nobody can say how one ended that ran on until then. */
export const howItEnded = (sql: SqlStorage, { job, ran }: Pick<PastPage, "job" | "ran">) =>
  (job === undefined ? null : howItRan(sql, job)) ??
  (ran === "runs" || ran === "starts" || ran === "waits" ? "unsure" : ran);

/** What became of the button press that made a request to one person or to several, whoever still has its page open. */
export function pressed(sql: SqlStorage, id: string): Pick<RequestView, "ran" | "why"> | null {
  const press = pressOf(sql, id);
  if (!press) return null;
  if (press.due !== undefined) {
    // Its next try is noted, but the approval can be over by now, as after a Pause.
    const ask = getAsk(sql, id);
    const now = Date.now();
    const waits = ask ? awaitsCall(ask, decodeSpec(ask.spec), now) : awaitsRetry(sql, id, now);
    if (!waits || pauseModeOf(sql) !== "off") return null;
  }
  const ran = press.job
    ? (howItRan(sql, press.job) ?? "unsure")
    : press.due !== undefined
      ? "starts"
      : press.unsure
        ? "unsure"
        : press.failed
          ? "badly"
          : press.started
            ? "well"
            : "refused";
  return { ran, ...(press.why ? { why: press.why } : {}) };
}

/** The command of a request as its page shows it, why the caller asks, and how it ended. */
export function requestCommand(
  sql: SqlStorage,
  id: string,
  /** How it stands for its reader. One that ended starts nothing any more, also if its next try is still noted. */
  state?: RequestView["state"],
): Pick<RequestView, "command" | "intent" | "ran" | "why" | "code"> & Pick<Hides, "typed"> {
  const stored = operationReference(sql, id);
  const { covers: _, ...command } = stored?.review.spec.command ?? { covers: "" };
  const typed = stored?.review.spec.typed ?? [];
  // One that somebody took back, or that its person did not send, never tried to start.
  const cancelled = () =>
    sql
      .exec(
        "SELECT 1 FROM request_parents WHERE id=? AND (closed='cancelled' OR json_extract(frozen,'$.disowned'))",
        id,
      )
      .toArray().length > 0;
  const restart = stored?.start && !stored.job && !cancelled() ? restartOf(sql, id) : undefined;
  const over = state === "stale" || state === "expired" || state === "denied";
  const last = stored && !cancelled() ? pressed(sql, id) : null;
  const press = over && last?.ran === "starts" ? null : last;
  const starts = !over && restart?.due !== undefined;
  const why =
    stored?.endedFor ??
    (over && restart?.due !== undefined ? null : restart?.why) ??
    press?.why ??
    stored?.why;
  const ran = stored?.job
    ? howItRan(sql, stored.job)
    : stored?.endedFor
      ? null
      : restart
        ? starts
          ? "starts"
          : // A change without a Job, such as a share, leaves nothing to look at. Its use of the approval says that it went.
            !why && consumed(sql, id)
            ? null
            : "refused"
        : (press?.ran ?? (why ? "refused" : null));
  return {
    ...("argv" in command ? { command } : {}),
    ...(typed.length > 0 ? { typed } : {}),
    ...(stored?.intent ? { intent: stored.intent } : {}),
    ...(ran ? { ran } : {}),
    ...(why ? { why } : {}),
    ...(GIVES_CODE.has(stored?.review.spec.op ?? "") && consumed(sql, id) ? { code: codeOf(sql, id) } : {}),
  };
}

/** The Room that the card or Folder of this request goes to, or null. What moves is its first target. */
export function movesTo(sql: SqlStorage, { id, op }: Pick<RequestView, "id" | "op">): string | null {
  // Few requests move something, so the other ones read nothing.
  if (op !== "card.move" && op !== "room.move") return null;
  return (
    movedBy(op, (operationReference(sql, id)?.review.spec.requirements ?? []) as readonly Target[])
      ?.toRoomId ?? null
  );
}

/** What becomes of the workflow run that waits for this request, for whoever reads it. */
export function requestRun(sql: SqlStorage, { id, state }: Pick<RequestView, "id" | "state">) {
  const run = state === "ready" ? operationReference(sql, id)?.run : undefined;
  return run ? { run: runState(run, restartOf(sql, id)) } : {};
}

/** An open request as `state.read` lists it, in the shape of an ordinary one. */
export type OpenRequest = StateSummary["myAsks"][number];
/** The open requests of this person, and those that wait for their answer. `show` looks at each, and writes nothing. */
export function openRequests(
  sql: SqlStorage,
  viewer: MemberId,
  now: number,
  show: (id: string) => RequestView | null,
): { readonly mine: readonly OpenRequest[]; readonly toAnswer: readonly OpenRequest[] } {
  const mine: OpenRequest[] = [];
  const toAnswer: OpenRequest[] = [];
  const graph = loadGraph(sql);
  const shown = shownGraph(graph, viewer, now);
  const open = sql
    .exec<{ id: string; caller: string }>(
      "SELECT id, caller FROM request_parents WHERE closed IS NULL AND expires_at>? ORDER BY expires_at,id",
      now,
    )
    .toArray();
  // Somebody who read it can be gone by now.
  const isFor = (who: MemberId) => graph.members.has(who) && leavesOf(graph, who).has(viewer);
  const read = (id: string, caller: string) => {
    // A change of shares on the map has no call, and names its target itself.
    const { review, intent = null } = operationReference(sql, id) ?? {};
    if (review && caller !== viewer && !review.readers.some(isFor)) return;
    const view = show(id);
    if (view?.state !== "pending") return;
    const [kind, ...rest] = view.target.split(", ")[0]!.split(":");
    const { targetKind, targetId } = review?.app
      ? cardTarget(review.app.cardId)
      : (review?.spec.requirements[0] ?? { targetKind: kind, targetId: rest.join(":") });
    const request: OpenRequest = {
      id,
      callerName: nameOf(shown, view.caller),
      approverName: view.rows.map(({ label }) => label).join(" and "),
      op: view.op,
      text: view.text,
      effects: view.effects,
      cardId: targetKind === "card" ? targetId : null,
      roomId: targetKind === "room" ? targetId : null,
      intent,
      createdAt: view.expiresAt - ASK_TTL_MS,
      expiresAt: view.expiresAt,
    };
    if (caller === viewer) mine.push(request);
    else if (view.rows.some(({ actions }) => actions.length > 0)) toAnswer.push(request);
  };
  for (const { id, caller } of open)
    try {
      read(id, caller);
    } catch (error) {
      if (dailyLimit(error)) throw error;
      // One that does not read must not hide the map. An error can hold a name, so the log gets only its kind.
      console.error(`state.read skips the request ${id}: ${error instanceof Error ? error.name : "unknown"}`);
    }
  return { mine, toAnswer };
}

/** Whether all that is still missing is what the caller proves themselves. */
const waitsForCaller = (sql: SqlStorage, id: string) =>
  sql
    .exec<{ others: number }>(
      `SELECT count(*) AS others FROM request_rows WHERE parent=?1 AND json_extract(requirement,'$.kind')<>'verification'
        AND id NOT IN (SELECT row_id FROM request_answers WHERE parent=?1)`,
      id,
    )
    .one().others === 0;

/** A request through combined approvals for `ask.read`, in the words of an ordinary one. null: none that they see. */
export async function requestStatus(
  hooks: OperationHooks,
  viewer: MemberId,
  id: string,
  host: string | null,
  /** Looks, and writes nothing, also if it finds that the request ended. */
  still = false,
): Promise<OpOutput<"ask.read"> | null> {
  const { sessions } = hooks;
  if (!hooks.enabled() || !operationReference(sessions.sql, id)) return null;
  // Whoever only looks does not wait for Cloudflare.
  sessions.lookAhead();
  const identity = { memberId: viewer, plugin: null, preview: false };
  const page = requestAdapter(sessions, operationKernel(hooks), { identity, login: null }, still).promptView(
    id,
  );
  if (!page) return null;
  const graph = loadGraph(sessions.sql);
  const { code, why: ended, typed = [] } = requestCommand(sessions.sql, id, page.state);
  const view = shownRequest(graph, viewer, sessions.now())({ ...page, typed, ...(ended && { why: ended }) });
  const { op, text, effects, expiresAt } = view;
  const { start, job, made } = operationReference(sessions.sql, id)!;
  const ran = job === undefined ? null : getJob(sessions.sql, job);
  const { takenBackBy } = takenBack(sessions.sql, viewer, id, sessions.now());
  const callerName = nameOf(shownGraph(graph, viewer, sessions.now()), view.caller);
  const [state, next, nextAction]: (typeof STATUS)[RequestView["state"]] =
    // After its hour, only the caller can still start it.
    start &&
    (view.state === "pending" || (view.state === "ready" && restartOf(sessions.sql, id)?.due !== undefined))
      ? [
          STATUS[view.state][0],
          (view.state === "ready"
            ? "Everybody approved. kitshn starts it"
            : "Waiting for approval. The last one starts it") + " by itself, so do not send it again.",
          { kind: "wait", onApproval: lastYesMakes(op) ? "takesEffect" : "startJob" },
        ]
      : made
        ? [
            "approved",
            op === "wire.delete"
              ? "Approved. The access ended with the last approval, so do not send the call again."
              : op === "organize.createRoomAndMove"
                ? "Approved. The Room was made with the last approval, so do not send the call again."
                : op === "verification.set"
                  ? "Approved. The settings changed with the last approval, so do not send the call again."
                  : "Approved. The access started with the last approval, so do not send the call again.",
            { kind: "done" },
          ]
        : ran?.cardId
          ? [
              "approved",
              RAN[howItRan(sessions.sql, ran.id) ?? "unsure"],
              { kind: "followJob", cardId: ran.cardId as CardId, jobId: ran.id },
            ]
          : takenBackBy
            ? [
                STATUS.cancelled[0],
                `${takenBackBy} took this request back, so nothing ran. Send it again if you still need it.`,
                STATUS.cancelled[2],
              ]
            : view.endedByPause
              ? [STATUS.stale[0], closed("paused"), { kind: "stop", reason: "changed" }]
              : view.disowned && view.state !== "consumed"
                ? [
                    STATUS.cancelled[0],
                    "The person whose name this request has did not send it, so nothing ran.",
                    STATUS.cancelled[2],
                  ]
                : view.state === "stale" && view.why
                  ? [STATUS.stale[0], view.why, STATUS.stale[2]]
                  : code
                    ? [STATUS.consumed[0], codeText(op, code), STATUS.consumed[2]]
                    : view.state === "pending" && waitsForCaller(sessions.sql, id)
                      ? [
                          STATUS.pending[0],
                          `Waiting for a passkey. ${passOn("askUrl", callerName)} Then read this request again.`,
                          { kind: "wait", onApproval: "returnToClient", onlyCaller: true },
                        ]
                      : STATUS[view.state];
  const byName = view.rows.map(({ label }) => label).join(" and ");
  // The caller reads no effects, and hears it from the call itself.
  const bare = view.rows.find(({ without }) => without === "shares");
  return {
    askId: id as AskId,
    state,
    askUrl: askUrl(host, id),
    op,
    text,
    intent: operationReference(sessions.sql, id)?.intent ?? null,
    callerName,
    approverName: byName,
    requestedDuration: "once",
    createdAt: expiresAt - ASK_TTL_MS,
    expiresAt,
    answer: state === "approved" ? { byName, duration: "once" } : null,
    effects:
      bare && effects.length
        ? [`${bare.label} approved this once, so no share comes from it.`, ...effects]
        : effects,
    review: null,
    grants: null,
    job: job ?? null,
    used: view.state === "consumed",
    ...(state === "pending" ? { holds: true as const } : {}),
    // What an app shows as its receipt, as for a request to one person.
    ...(made && "changeId" in made ? { changeId: made.changeId as ChangeId } : {}),
    next,
    nextAction: viewer === view.caller || state === "pending" ? nextAction : { kind: "returnToClient" },
  };
}
type Status = OpOutput<"ask.read">;
/** The same for `GET /api/asks/<askId>`, which `ask-status` of the daemon reads. `request` tells `/ask/<askId>` that it has the page of combined approvals. */
export const requestAsAsk = ({ askId, answer, state, ...request }: Status) => ({
  request: true as const,
  id: askId,
  state,
  op: request.op,
  text: request.text,
  callerName: request.callerName,
  approverName: request.approverName,
  answeredBy: answer?.byName ?? null,
  answeredByName: answer?.byName ?? null,
  requestedDuration: request.requestedDuration,
  chosenDuration: answer?.duration ?? null,
  createdAt: request.createdAt,
  expiresAt: request.expiresAt,
});
/** The operations that give a code, which rests on its approval until somebody uses it. */
export const GIVES_CODE = operationSet("machine.join", "device.invite");
/** What became of the code that a request gave. */
export function codeText(op: string, code: NonNullable<RequestView["code"]>): string {
  const [what, who] = op === "device.invite" ? ["device", "device"] : ["machine", "computer"];
  return {
    open: `It gave a code for a ${what}. No ${who} has used the code yet.`,
    used: `It gave a code for a ${what}, and a ${who} used it.`,
    ended: `No ${who} joined with it, and it gives no way in any more. The next call asks again.`,
  }[code];
}
const RAN: Record<NonNullable<RequestView["ran"]>, string> = {
  waits: "Everybody approved. The one who asked has not started it yet.",
  starts: "Everybody approved. kitshn starts it now.",
  runs: "It runs. Its Job says how it goes.",
  well: "It ran and ended without an error.",
  badly: "It ran and ended with an error. Its Job says more.",
  stopped: "It ran until somebody stopped it.",
  unused: "The one who asked never started it. The next call asks again.",
  refused: "It could not start. The next call asks again.",
  lost: "It started, but kitshn lost track of it. Look at its Job before you send it again.",
  unsure: "It is not known whether it started. Look at its Job before you send it again.",
};
const closed = (state: "denied" | "cancelled" | "stale" | "paused" | "expired" | "consumed") =>
  refusalSentence({ reason: "request-closed", state });
const STATUS: Record<
  RequestView["state"],
  readonly [Status["state"], string, NonNullable<Status["nextAction"]>]
> = {
  pending: [
    "pending",
    `Waiting for approval. ${passOn("askUrl", null)} Then read this request again.`,
    { kind: "wait", onApproval: "returnToClient" },
  ],
  ready: [
    "approved",
    "Everybody approved. Send the exact same call again: it runs once.",
    { kind: "retryExact" },
  ],
  consumed: ["approved", closed("consumed"), { kind: "verify", reason: "consumed" }],
  denied: ["denied", closed("denied"), { kind: "stop", reason: "denied" }],
  cancelled: ["denied", closed("cancelled"), { kind: "stop", reason: "cancelled" }],
  stale: ["expired", closed("stale"), { kind: "resubmit", reason: "changed" }],
  expired: ["expired", closed("expired"), { kind: "stop", reason: "expired" }],
};
