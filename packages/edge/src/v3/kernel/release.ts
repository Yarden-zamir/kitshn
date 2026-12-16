// A release records the approved intent before dispatch. The client resends the manifest at activation,
// so the command record holds digests and resource identities, never hook inputs or header values.
import {
  EVERYONE_MEMBER_ID,
  PLACE_EDGE_ID,
  RELEASE_TAG,
  RunOnTargetSchema,
  canonicalJson,
  capabilityConfig,
  cardTarget,
  effectiveAudience,
  evaluateAnswer,
  evaluateRule,
  getLeaf,
  jobSpecHash,
  machinePlace,
  placeIngress,
  previewLink,
  previewOf,
  roomTarget,
  siteFile,
  workloadDriver,
  type AskId,
  type Card,
  type CardId,
  type Graph,
  type JsonObject,
  type MemberId,
  type Requirement,
  type SiteRelease,
  type SiteArtifactFile,
} from "@kitshn/core";
import {
  activeConfigOf,
  hasActiveFeatures,
  ActiveConfigSchema,
  SiteSpaSchema,
  RESERVED_UPLOAD_PREFIX,
  UPLOADS_DIR,
  machineDataProblem,
  type ActiveConfig,
} from "@kitshn/core/active-site";
import { isRelativePath, siteFallback, hasSiteRewrite } from "@kitshn/core/paths";
import { Schema } from "effect";
import * as store from "../db/store.ts";
import { CardIdSchema, PluginError, callOp, type Plugin, type PluginCaller } from "../plugins/contract.ts";
import {
  defaultScriptName,
  validateWorkerScript,
  workerDeployment,
  retireApprovedWorker,
  type ReleaseAccount,
  type RetiredWorker,
} from "../plugins/cf-app.ts";
import { configureNeeds, siteGrants } from "../plugins/site-config.ts";
import { sqlCards, sqlCfKv, sqlWorkerScriptOwners } from "../plugins/sql.ts";
import { callerRepo, decodeSpec, repoRunOf } from "./asks.ts";
import { setCapability } from "./capability-hooks.ts";
import { Writer } from "./changes.ts";
import type { DeployPluginConfig } from "./deploy.ts";
import { loadGraph } from "./graph.ts";
import { configHostnames, daemonTunnels } from "./hosts.ts";
import { commit, gateDeployEnsure, PAUSED_MESSAGE, pauseModeOf, spendApproval } from "./op.ts";
import { deriveAppCardId, matchingPlaces } from "./placement.ts";
import {
  siteIngress,
  routeEvidence,
  activeSiteRevision,
  hasPendingRetirement,
  revisionPrefix,
  type ReleaseRow,
} from "./release-store.ts";

const Digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const File = Schema.Struct({
  path: Schema.String.check(Schema.isMaxLength(512)),
  sha256: Digest,
  contentType: Schema.String.check(Schema.isPattern(/^[ -~]{1,200}$/)),
});
const Manifest = Schema.Struct({
  key: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,31}$/)),
  move: Schema.Boolean,
  commit: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{7,40}$/))),
  files: Schema.Array(File).check(Schema.isMinLength(1)),
  hostnames: Schema.optionalKey(
    Schema.Array(
      Schema.String.check(
        Schema.isPattern(/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/),
      ),
    ).check(Schema.isMaxLength(5)),
  ),
  runsOn: Schema.optionalKey(RunOnTargetSchema),
  active: Schema.optionalKey(ActiveConfigSchema),
  spa: Schema.optionalKey(SiteSpaSchema),
  autoindex: Schema.optionalKey(Schema.Boolean),
  headers: Schema.optionalKey(
    Schema.Record(
      Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]{1,64}$/)),
      Schema.String.check(Schema.isMaxLength(1024)),
    ),
  ),
});
type Manifest = typeof Manifest.Type;
const ref = { cardId: CardIdSchema, revision: Schema.String.check(Schema.isPattern(RELEASE_TAG)) };
type Ref = typeof Ref.Type;
const Ref = Schema.Struct(ref);
type Retirement = RetiredWorker | { kind: "compose"; placeId: CardId; project: string; release: string };
interface Plan {
  fallback?: string;
  routedService?: string | null;
  placeId: CardId;
  tunnelId: string | null;
  runsOn?: Manifest["runsOn"];
  hostnames: string[];
  roomId: string;
  artifactDigest: string;
  managesData: boolean;
  previousMachineSite: string | null;
  before: string;
  retire: Retirement | null;
  requirements: Requirement[];
  approvalId: AskId | null;
  preview: boolean;
  repoId: string | null;
}
interface ReleaseConfig extends DeployPluginConfig {
  readonly tunnelOf: (placeId: CardId) => string | null;
  readonly account: () => ReleaseAccount | null;
  readonly bucket: Pick<R2Bucket, "put" | "list" | "get"> | null;
  readonly applyData: (id: CardId, active: ActiveConfig) => Promise<void>;
  readonly checkShapes: (
    id: CardId,
    place: CardId,
    caller: MemberId,
    active: ActiveConfig,
  ) => Promise<number>;
}

function changed(): never {
  throw new PluginError("refused", "The release, authority or predecessor changed. Plan a new release.");
}
const planOf = (row: ReleaseRow) => JSON.parse(row.plan) as Plan;
const identity = (row: ReleaseRow) => ({
  revision: row.revision,
  manifestDigest: row.manifest,
  artifactDigest: planOf(row).artifactDigest,
});
const outcome = (row: ReleaseRow): SiteRelease => ({
  ...identity(row),
  state: row.state,
  placeId: planOf(row).placeId,
});
const gate = { level: "control" as const, gate: "handler" as const, requires: () => [] };
const OP = "release.deploy";

function validateFiles(files: Manifest["files"]) {
  if (new TextEncoder().encode(JSON.stringify(files)).length > 1024 * 1024)
    throw new PluginError("invalid", "The Site file manifest exceeds 1 MiB.");
  let previous = "";
  for (const { path } of files) {
    if (
      path <= previous ||
      !isRelativePath(path) ||
      path.split("/").some((segment) => segment.startsWith(".")) ||
      path.startsWith(RESERVED_UPLOAD_PREFIX) ||
      path.startsWith(UPLOADS_DIR)
    )
      throw new PluginError(
        "invalid",
        "Use unique, sorted, visible Site paths outside reserved directories.",
      );
    previous = path;
  }
}

function target(config: ReleaseConfig, graph: Graph, card: Card, caller: PluginCaller, manifest: Manifest) {
  const from = workloadDriver(card);
  if (from === "site" && !siteFile(card)) return card.placeId ?? PLACE_EDGE_ID;
  if (!manifest.move || (from !== "compose" && from !== "cf-worker") || caller.preview)
    throw new PluginError("invalid", "Name a Site card or remove card from the recipe to move an app.");
  const repo = callerRepo(graph, caller.memberId);
  const repoId = capabilityConfig(card, "workload")?.["repoId"];
  if (
    repo &&
    (!caller.oidcRepoId ||
      (repoId !== caller.oidcRepoId &&
        !(repoId === undefined && deriveAppCardId(caller.oidcRepoId, repo, manifest.key) === card.id)))
  )
    throw new PluginError("refused", "This is not a card that this repo deployed.");
  if ([...graph.cards.values()].some((each) => previewOf(each) === card.id))
    throw new PluginError("invalid", `${card.id} has open previews. Close them before the move.`);
  if (manifest.runsOn === undefined) return PLACE_EDGE_ID;
  const machine = machinePlace(card);
  if (
    from !== "compose" ||
    !machine ||
    !matchingPlaces(graph, manifest.runsOn, config.machineStatus).some((place) => place.id === machine)
  )
    throw new PluginError("invalid", "Only the current Compose machine can host this Site.");
  return machine as CardId;
}

function workerNamespaces(sql: SqlStorage, id: CardId) {
  return sqlCfKv(sql)
    .list(id)
    .toSorted((a, b) => a.name.localeCompare(b.name));
}

async function predecessor(
  config: ReleaseConfig,
  card: Card,
  caller: PluginCaller,
): Promise<Retirement | null> {
  const body = capabilityConfig(card, "workload") ?? {};
  if (workloadDriver(card) === "cf-worker") {
    const script = validateWorkerScript(
      card.id,
      body["script"] ?? defaultScriptName(card.id),
      sqlWorkerScriptOwners(config.sql),
    );
    const api = config.account();
    if (!api) throw new PluginError("offline", "Cloudflare cannot identify the previous Worker.");
    const deployment = await workerDeployment(api, script);
    if (!deployment) throw new PluginError("invalid", "The previous Worker has no deployment.");
    return {
      kind: "cf-worker",
      script,
      deployment,
      accountId: api.accountId,
      namespaces: workerNamespaces(config.sql, card.id),
    };
  }
  if (workloadDriver(card) === "compose") {
    const placeId = machinePlace(card);
    if (!placeId || (body["project"] !== undefined && body["project"] !== card.id)) changed();
    const deployed = body["deploy"] as JsonObject | undefined;
    const slot = deployed?.["slot"];
    const release = deployed?.["activeRelease"];
    let project = card.id + (slot === "b" || slot === "g" ? "-" + slot : "");
    let tag = typeof release === "string" ? release : null;
    if (config.machineStatus(placeId as CardId).online && config.bridge) {
      const identity = (await config.bridge.machineCall(
        placeId as CardId,
        card.id,
        "compose.release_identity",
        caller.memberId,
        {},
      )) as { project?: string; release?: string };
      if (
        !identity ||
        !identity.project ||
        ![card.id, card.id + "-b", card.id + "-g"].includes(identity.project) ||
        !identity.release ||
        !RELEASE_TAG.test(identity.release) ||
        (tag !== null && tag !== identity.release)
      )
        changed();
      project = identity.project;
      tag = identity.release;
    }
    if (!tag || !RELEASE_TAG.test(tag))
      throw new PluginError(
        "refused",
        "Connect the machine to identify the Compose release before the move.",
      );
    return { kind: "compose", placeId: placeId as CardId, project, release: tag };
  }
  return null;
}

export function releasePlugin(config: ReleaseConfig): Plugin {
  const { sql, storage, bridge, bucket } = config;
  const notify = () => config.publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
  function requireNoRetirement(id: CardId) {
    if (hasPendingRetirement(sql, id))
      throw new PluginError(
        "refused",
        "Finish the current Site move with release.activate before another release.",
      );
  }
  function tunnelOf(graph: Graph, placeId: CardId) {
    if (placeId === PLACE_EDGE_ID) return null;
    const place = graph.cards.get(placeId);
    if (!place?.capabilities.place) changed();
    return placeIngress(place) === "lan" ? null : config.tunnelOf(placeId);
  }
  const grants = siteGrants({
    cards: sqlCards(sql),
    memberExists: (id) => store.getMember(sql, id) !== null,
  });
  async function machineSite(placeId: CardId, cardId: CardId, caller: PluginCaller) {
    const site = (await bridge?.machineCall(placeId, cardId, "site.releases", caller.memberId, {})) as
      { staging?: boolean; current?: string | null; configDigest?: string } | undefined;
    // An older daemon would publish immediately on receipt of a site.deploy_bundle Session.
    if (
      !site?.staging ||
      (site.current !== null && (typeof site.current !== "string" || !RELEASE_TAG.test(site.current)))
    )
      throw new PluginError("offline", "Update the daemon to stage Site releases before activation.");
    return site;
  }
  const findRow = (cardId: CardId, revision: string) =>
    sql
      .exec<ReleaseRow>("SELECT * FROM site_releases WHERE revision=? AND card_id=?", revision, cardId)
      .toArray()[0];
  const rowOf = ({ revision, cardId }: Ref) => {
    const row = findRow(cardId, revision);
    if (!row) throw new PluginError("not-found", "Unknown Site release.");
    return row;
  };
  function getCard(caller: PluginCaller, id: CardId) {
    if (pauseModeOf(sql) !== "off") throw new PluginError("paused", PAUSED_MESSAGE);
    const graph = loadGraph(sql);
    const card = graph.cards.get(id);
    if (
      !card ||
      caller.memberId === EVERYONE_MEMBER_ID ||
      (caller.preview && (!caller.oidcPr || previewLink(card)?.config["pr"] !== caller.oidcPr))
    )
      changed();
    return { graph, card };
  }
  function snapshot(graph: Graph, card: Card) {
    const machine = machinePlace(card);
    return canonicalJson({
      place: card.placeId,
      ingress: machine ? placeIngress(graph.cards.get(machine)!) : null,
      room: card.roomId,
      workload: card.capabilities.workload,
      data: card.capabilities.data,
      prior: activeSiteRevision(sql, card.id),
      audience: effectiveAudience(graph, cardTarget(card.id), Date.now()),
      namespaces: workloadDriver(card) === "cf-worker" ? workerNamespaces(sql, card.id) : [],
      previews:
        workloadDriver(card) === "site"
          ? []
          : [...graph.cards.values()].filter((each) => previewOf(each) === card.id).map((each) => each.id),
    });
  }
  function verify(caller: PluginCaller, row: ReleaseRow) {
    const { graph, card } = getCard(caller, row.card_id);
    const plan = planOf(row);
    if (
      row.caller !== caller.memberId ||
      caller.preview !== plan.preview ||
      (caller.oidcRepoId ?? null) !== plan.repoId ||
      tunnelOf(graph, plan.placeId) !== plan.tunnelId ||
      (plan.runsOn !== undefined &&
        !matchingPlaces(graph, plan.runsOn, config.machineStatus).some(
          (place) => place.id === plan.placeId,
        )) ||
      card.roomId !== plan.roomId
    )
      changed();
    const now = Date.now();
    const verdict = evaluateRule(
      graph,
      { caller: caller.memberId, passkey: caller.passkey ?? false, requirements: plan.requirements },
      now,
    );
    if (verdict.verdict === "refuse" || (verdict.verdict === "ask" && (!plan.approvalId || caller.noAsk)))
      changed();
    if (plan.approvalId) {
      const ask = store.getAsk(sql, plan.approvalId);
      if (!ask || ask.state !== "approved" || (!row.current && ask.expiresAt <= now)) changed();
      const spec = decodeSpec(ask.spec);
      if (
        !spec.answer ||
        spec.revoked ||
        spec.superseded ||
        (verdict.verdict === "ask" &&
          verdict.pending.some((p) => !p.approvers.includes(ask.approver as MemberId))) ||
        evaluateAnswer(
          graph,
          {
            approver: spec.answer.by as MemberId,
            passkey: spec.answer.passkey === true,
            ask: {
              caller: caller.memberId,
              approverId: ask.approver as MemberId,
              requirements: plan.requirements,
            },
            grant: null,
          },
          now,
        ).verdict !== "run"
      )
        changed();
    }
    if (row.current) {
      if (
        card.placeId !== plan.placeId ||
        workloadDriver(card) !== "site" ||
        activeSiteRevision(sql, card.id) !== row.revision ||
        routeEvidence(graph, card.id, now) !== row.activated
      )
        changed();
    }
    return { graph, card, plan };
  }
  const owned = (caller: PluginCaller, input: Ref) => {
    const row = rowOf(input);
    verify(caller, row);
    return row;
  };
  function stage(caller: PluginCaller, input: Ref) {
    const row = owned(caller, input);
    if (row.state !== "staging") changed();
    return row;
  }
  async function deploy(caller: PluginCaller, cardId: CardId, id: string | undefined, manifest: Manifest) {
    validateFiles(manifest.files);
    const fallback = siteFallback(manifest.spa);
    if (fallback && !manifest.files.some((file) => file.path === fallback))
      throw new PluginError("invalid", "The Site bundle lacks the navigation fallback " + fallback + ".");
    const digest = await jobSpecHash(manifest);
    const head = activeSiteRevision(sql, cardId);
    if (!id && head) {
      const active = findRow(cardId, head);
      if (
        active &&
        active.caller === caller.memberId &&
        active.request_id.startsWith("local-") &&
        active.manifest === digest &&
        active.state !== "confirmed"
      ) {
        verify(caller, active);
        return outcome(active);
      }
    }
    const prior =
      id &&
      sql
        .exec<ReleaseRow>(
          "SELECT * FROM site_releases WHERE caller=? AND card_id=? AND request_id=?",
          caller.memberId,
          cardId,
          id,
        )
        .toArray()[0];
    if (prior) {
      if (prior.manifest !== digest)
        throw new PluginError("invalid", "This request id already names another release.");
      if (!prior.current && prior.state !== "staging" && prior.state !== "activating") changed();
      verify(caller, prior);
      return outcome(prior);
    }
    const { graph, card } = getCard(caller, cardId);
    const need: Requirement = { ...cardTarget(cardId), level: "control", op: OP };
    if (
      evaluateRule(
        graph,
        { caller: caller.memberId, passkey: caller.passkey ?? false, requirements: [need] },
        Date.now(),
      ).verdict === "refuse"
    )
      changed();
    requireNoRetirement(cardId);
    const placeId = target(config, graph, card, caller, manifest);
    const body = capabilityConfig(card, "workload");
    const hostnames = [
      ...new Set(
        manifest.hostnames ??
          configHostnames(Array.isArray(body?.["hostnames"]) ? { hostnames: body["hostnames"] } : body),
      ),
    ];
    const moving = workloadDriver(card) !== "site";
    if ((moving || placeId !== PLACE_EDGE_ID) && !hostnames.length)
      throw new PluginError("invalid", "Give the replacement Site a hostname.");
    config.validateHostnames?.(cardId, hostnames);
    const requirements: Requirement[] = [
      need,
      ...(config.zoneRequirements?.({ cardId, hostnames }, OP) ?? []),
    ];
    if (manifest.active) {
      const problem = placeId === PLACE_EDGE_ID ? null : machineDataProblem(manifest.active);
      if (problem) throw new PluginError("invalid", problem);
      requirements.push(
        ...configureNeeds({ cardId, active: manifest.active }).map((n) => ({
          ...n,
          op: n.op ?? "site.configure",
        })),
      );
      grants(cardId, manifest.active, caller.memberId);
    }
    if (caller.preview && requirements.some((n) => n.level === "control" && n.targetId !== cardId)) changed();
    const before = snapshot(graph, card);
    const beforeDigest = await jobSpecHash(before);
    // A lost machine reply can leave the daemon ahead of the graph. Resume the dispatched
    // revision before asking the daemon for a new predecessor.
    if (!id && placeId !== PLACE_EDGE_ID) {
      const dispatched = sql
        .exec<ReleaseRow>(
          "SELECT * FROM site_releases WHERE caller=? AND card_id=? AND manifest=? AND state='activating' AND request_id LIKE 'local-%' AND json_extract(plan, '$.before')=?",
          caller.memberId,
          cardId,
          digest,
          beforeDigest,
        )
        .toArray()[0];
      if (dispatched) {
        verify(caller, dispatched);
        return outcome(dispatched);
      }
    }
    const retire = await predecessor(config, card, caller);
    if (retire) {
      requirements.push(
        { ...need, op: retire.kind === "compose" ? "compose.remove" : "cf-app.teardown" },
        { ...roomTarget(card.roomId), level: "control", op: OP },
      );
    }
    const artifactDigest = await jobSpecHash(
      manifest.files.map(({ path, sha256 }): SiteArtifactFile => ({ path, sha256 })),
    );
    const plan: Plan = {
      ...(fallback ? { fallback } : {}),
      managesData: manifest.active !== undefined,
      previousMachineSite:
        placeId === PLACE_EDGE_ID ? null : ((await machineSite(placeId, cardId, caller)).current ?? null),
      before: beforeDigest,
      tunnelId: tunnelOf(graph, placeId),
      ...(retire && manifest.runsOn !== undefined ? { runsOn: manifest.runsOn } : {}),
      hostnames,
      placeId,
      retire,
      artifactDigest,
      roomId: card.roomId,
      requirements,
      approvalId: null,
      repoId: caller.oidcRepoId ?? null,
      preview: caller.preview,
    };
    const transition = retire && {
      from: retire.kind,
      fromPlaceId: card.placeId,
      toPlaceId: placeId,
      hostnames,
      retire:
        retire.kind === "compose"
          ? `Compose project ${retire.project} (${retire.release})`
          : `Worker script ${retire.script} (${retire.deployment})`,
      deletes:
        retire.kind === "compose"
          ? []
          : [
              ...retire.namespaces.map((ns) => `KV namespace ${ns.name} (${ns.namespaceId})`),
              "any Durable Object data of the Worker",
            ],
    };
    const repoRun = repoRunOf(graph, caller);
    const gateResult = await gateDeployEnsure(
      storage,
      { memberId: caller.memberId, passkey: caller.passkey ?? false },
      {
        op: OP,
        askKey: await config.askKey(),
        requirements,
        now: Date.now(),
        deferUse: true,
        text: `${OP} ${cardId} in Room ${card.roomId}. ${transition ? `move from ${transition.from} on ${card.placeId} to site on ${placeId}, retire ${transition.retire}. ${transition.deletes.length ? "Delete " + transition.deletes.join(", ") + " (cannot be undone)." : "Keep volumes."}` : "Publish Site on " + placeId}. Hosts ${hostnames.join(", ")}. ${manifest.files.length} files, ${manifest.active ? "replace Active Site config" : "keep Active Site config"}. Manifest ${digest}. Artifact ${artifactDigest}.`,
        bind: { plan, digest, requestId: id ?? null },
        ...(repoRun ? { repoRun } : {}),
        ...(caller.noAsk ? { noAsk: true } : {}),
        ...(transition
          ? { deploy: { roomId: card.roomId, missingRoom: null, wires: [], envSummary: [], transition } }
          : {}),
      },
    );
    // A new approval after expiry must not resume the old approval's staging row.
    plan.approvalId = gateResult.approvalId ?? null;
    const requestId = id ?? "local-" + (await jobSpecHash({ digest, plan }));
    const fresh = getCard(caller, cardId);
    if (snapshot(fresh.graph, fresh.card) !== before) changed();
    requireNoRetirement(cardId);
    const revision =
      new Date().toISOString().replaceAll(/[^0-9]/g, "") +
      "-" +
      crypto.randomUUID().replaceAll("-", "").slice(0, 22);
    const staged = storage.transactionSync(() => {
      sql.exec(
        "INSERT INTO site_releases(revision,card_id,caller,request_id,manifest,state,plan,files) VALUES (?,?,?,?,?,'staging',?,?) ON CONFLICT(caller,card_id,request_id) DO NOTHING",
        revision,
        cardId,
        caller.memberId,
        requestId,
        digest,
        JSON.stringify(plan),
        JSON.stringify(manifest.files),
      );
      const row = sql
        .exec<ReleaseRow>(
          "SELECT * FROM site_releases WHERE caller=? AND card_id=? AND request_id=?",
          caller.memberId,
          cardId,
          requestId,
        )
        .one();
      if (row.manifest !== digest) changed();
      verify(caller, row);
      return outcome(row);
    });
    if (staged.revision === revision) notify();
    return staged;
  }

  async function ready(row: ReleaseRow, manifest: Manifest) {
    if (!bucket) throw new PluginError("offline", "No release bucket.");
    const prefix = revisionPrefix(row.card_id, row.revision);
    const missing = new Set(manifest.files.map((file) => prefix + file.path));
    let cursor: string | undefined;
    do {
      const page = await bucket.list({ prefix, ...(cursor ? { cursor } : {}) });
      for (const object of page.objects) if (!missing.delete(object.key)) changed();
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    if (missing.size) throw new PluginError("invalid", `The release still needs ${missing.size} files.`);
    // Read the verified config objects once, before switching the pointer. Never fetch them on a page view.
    const rules: Record<string, string> = {};
    for (const name of ["_headers", "_redirects"]) {
      if (!manifest.files.some((file) => file.path === name)) continue;
      const file = await bucket.get(prefix + name, { range: { length: 16385 } });
      if (!file || file.size > 16384) throw new PluginError("invalid", name + " must be at most 16 KiB.");
      rules[name] = await file.text();
      if (name === "_redirects" && hasSiteRewrite(rules[name]))
        throw new PluginError(
          "invalid",
          "Site redirects do not support 200 rewrites. Use spa for document navigation.",
        );
    }
    return rules;
  }
  async function activate(caller: PluginCaller, input: Ref, manifest: Manifest) {
    const row = rowOf(input);
    const { graph, card, plan } = verify(caller, row);
    if ((await jobSpecHash(manifest)) !== row.manifest) changed();
    const before = snapshot(graph, card);
    if ((await jobSpecHash(before)) !== plan.before) changed();
    const { placeId, hostnames } = plan;
    const check = () => {
      const current = rowOf(input);
      if (current.state !== "staging" && current.state !== "activating") changed();
      const fresh = verify(caller, current);
      requireNoRetirement(card.id);
      if (
        snapshot(fresh.graph, fresh.card) !== before ||
        target(config, fresh.graph, fresh.card, caller, manifest) !== placeId
      )
        changed();
      config.validateHostnames?.(card.id, hostnames);
      return fresh.card;
    };
    let socket: string | null = null;
    const rules = placeId === PLACE_EDGE_ID ? await ready(row, manifest) : {};
    let deadline = Infinity;
    const prepareShapes = async () => {
      if (!manifest.active) return;
      check();
      deadline = await config.checkShapes(card.id, placeId, caller.memberId, manifest.active);
    };
    if (plan.retire?.kind === "cf-worker") {
      const api = config.account();
      if (
        !api ||
        api.accountId !== plan.retire.accountId ||
        (await workerDeployment(api, plan.retire.script)) !== plan.retire.deployment
      )
        changed();
    }
    if (placeId !== PLACE_EDGE_ID) {
      if (!bridge) throw new PluginError("offline", "The machine cannot activate this release.");
      if (plan.retire && !plan.tunnelId)
        throw new PluginError("refused", "A move to a machine Site needs a tunnel to verify its route.");
      check();
      if (row.state === "staging") {
        const ready = (await bridge.machineCall(
          placeId,
          card.id,
          "site.release_ready",
          caller.memberId,
          identity(row),
        )) as { ready?: string };
        if (ready?.ready !== row.revision) throw new PluginError("invalid", "The Site bundle is not ready.");
      }
      await prepareShapes();
      check();
      if (Date.now() >= deadline) changed();
      if (
        sql.exec(
          "UPDATE site_releases SET state='activating' WHERE revision=? AND state='staging'",
          row.revision,
        ).rowsWritten
      )
        notify();
      const reply = (await bridge.machineCall(
        placeId,
        card.id,
        "site.activate_release",
        caller.memberId,
        identity(row),
      )) as Record<string, unknown>;
      if (
        !reply ||
        reply["revision"] !== row.revision ||
        reply["artifactDigest"] !== plan.artifactDigest ||
        reply["manifestDigest"] !== row.manifest ||
        typeof reply["socket"] !== "string"
      )
        changed();
      socket = reply["socket"];
    } else await prepareShapes();
    storage.transactionSync(() => {
      if (Date.now() >= deadline) changed();
      const fresh = check();
      const old = capabilityConfig(fresh, "workload") ?? {};
      const active = manifest.active && grants(card.id, manifest.active, caller.memberId);
      const next: Record<string, JsonObject[string]> = {
        ...(plan.retire ? {} : old),
        driver: "site",
        status: "online",
        appKey: old["appKey"] ?? manifest.key,
        ...(old["repoId"] || caller.oidcRepoId ? { repoId: old["repoId"] ?? caller.oidcRepoId! } : {}),
        hostnames,
        ...(hostnames[0] ? { address: hostnames[0] } : {}),
      };
      if (manifest.hostnames !== undefined) {
        delete next["hostname"];
        if (!hostnames.length) delete next["address"];
      }
      const now = Date.now();
      if (plan.approvalId) spendApproval(sql, plan.approvalId, now);
      const writer = new Writer(sql);
      if (placeId !== fresh.placeId) writer.cardRow(card.id, { ...fresh, placeId });
      writer.capability(card.id, "workload", {
        config: next,
        grantedBy: fresh.capabilities.workload?.grantedBy ?? null,
      });
      if (active)
        setCapability(sql, writer, card.id, "data", { config: active as JsonObject, grantedBy: null });
      const summary = plan.retire
        ? `${OP} ${card.id}: moved from ${plan.retire.kind} to site`
        : `${OP} ${card.id} ${row.revision}`;
      commit(
        sql,
        writer,
        caller.memberId,
        summary,
        now,
        null,
        "Deploy the previous files as a new release. Undo cannot restore a retired workload.",
      );
      const after = loadGraph(sql);
      const activated = routeEvidence(after, card.id, now);
      sql.exec("INSERT OR REPLACE INTO site_heads(card_id,revision) VALUES (?,?)", card.id, row.revision);
      sql.exec("UPDATE site_releases SET current=0 WHERE card_id=? AND current=1", card.id);
      sql.exec(
        "UPDATE site_releases SET current=1,state='routing',files=NULL,plan=?,activated=?,socket=? WHERE revision=?",
        JSON.stringify({ ...plan, ...rules }),
        activated,
        socket,
        row.revision,
      );
    });
    notify();
  }

  async function resume(caller: PluginCaller, input: Ref, manifest?: Manifest) {
    let row = owned(caller, input);
    if (row.state === "confirmed") {
      if (!row.current) changed();
      return outcome(row);
    }
    if (row.state === "staging" || row.state === "activating") {
      if (!manifest) throw new PluginError("invalid", "Resend the approved release manifest to activate.");
      await activate(caller, input, manifest);
      row = owned(caller, input);
    }
    const { plan, card } = verify(caller, row);
    if (!row.current) changed();
    const routed = (state: ReleaseRow) => state.routed_at !== null && Date.now() - state.routed_at < 60000;
    if (!routed(row)) {
      if (!row.data_ready) {
        if (plan.managesData) await config.applyData(card.id, card.capabilities.data!.config as ActiveConfig);
        if (!owned(caller, input).current) changed();
        sql.exec("UPDATE site_releases SET data_ready=1 WHERE revision=?", row.revision);
      }
      await config.scheduleReconcile();
      return { ...outcome(row), state: "routing" };
    }
    const check = () => {
      const live = rowOf(input);
      const { graph } = verify(caller, live);
      if (!live.current || !routed(live) || live.state === "confirmed") changed();
      config.validateHostnames?.(card.id, plan.hostnames);
      if (plan.retire?.kind === "cf-worker") {
        if (config.account()?.accountId !== plan.retire.accountId) changed();
        validateWorkerScript(card.id, plan.retire.script, sqlWorkerScriptOwners(sql));
      }
      if (live.socket && plan.tunnelId) {
        const endpoint = siteIngress(daemonTunnels(sql, graph), card.id, live.socket, plan.hostnames);
        if (!endpoint || endpoint !== planOf(live).routedService) changed();
      }
    };
    if (row.socket !== null) {
      const status = await machineSite(plan.placeId, card.id, caller);
      if (status.current !== row.revision) changed();
      const active = activeConfigOf(card);
      if (status.configDigest !== (await jobSpecHash(hasActiveFeatures(active) ? active : null)))
        return { ...outcome(row), state: "routing" };
    }
    check();
    if (plan.retire) {
      if (
        sql.exec(
          "UPDATE site_releases SET state='cleanup' WHERE revision=? AND state='routing'",
          row.revision,
        ).rowsWritten
      )
        notify();
      const old = plan.retire;
      try {
        if (old.kind === "cf-worker") {
          const api = config.account();
          if (!api) return outcome(rowOf(input));
          await retireApprovedWorker(api, sqlCfKv(sql), card.id, old, check);
        } else {
          if (!bridge || !old.release) return outcome(rowOf(input));
          check();
          const result = (await bridge.machineCall(
            old.placeId,
            card.id,
            "compose.retire_release",
            caller.memberId,
            { project: old.project, release: old.release },
          )) as { retired?: unknown };
          if (result?.retired !== old.release) return outcome(rowOf(input));
          check();
        }
      } catch {
        return outcome(rowOf(input));
      }
    }
    if (
      sql.exec(
        "UPDATE site_releases SET state='confirmed' WHERE revision=? AND current=1 AND state IN ('routing','cleanup')",
        row.revision,
      ).rowsWritten
    )
      notify();
    return outcome(rowOf(input));
  }

  const inFlight = new Set<CardId>();
  return {
    kind: "release",
    ops: {
      deploy: callOp({
        description: "Authorize an immutable Site release. Reuse the request id to recover its state.",
        ...gate,
        input: Schema.Struct({
          cardId: CardIdSchema,
          requestId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
          manifest: Manifest,
        }),
        output: Schema.Unknown,
        run: ({ caller }, input) => deploy(caller, input.cardId, input.requestId, input.manifest),
      }),
      upload: callOp({
        description: "Upload one approved file into an unpublished edge revision.",
        ...gate,
        input: Schema.Struct({ ...ref, path: File.fields.path }),
        output: Schema.Unknown,
        body: "bytes",
        async run({ caller, body }, input) {
          const row = stage(caller, input);
          if (!bucket || planOf(row).placeId !== PLACE_EDGE_ID)
            throw new PluginError("invalid", "This release needs a machine Session.");
          const file = (JSON.parse(row.files!) as Manifest["files"]).find((file) => file.path === input.path);
          if (!file) throw new PluginError("invalid", "Send one declared file with its body.");
          await bucket.put(revisionPrefix(row.card_id, row.revision) + file.path, body ?? new Uint8Array(0), {
            sha256: file.sha256,
            onlyIf: { etagDoesNotMatch: "*" },
            httpMetadata: { contentType: file.contentType },
          });
          return { path: file.path };
        },
      }),
      bundle: callOp({
        description: "Open a direct Session to stage the approved Site on its machine.",
        ...gate,
        input: Schema.Struct({ ...ref, key: Schema.String, manifest: Manifest }),
        output: Schema.Unknown,
        async run({ caller }, input) {
          const digest = await jobSpecHash(input.manifest);
          const row = stage(caller, input);
          const { placeId, hostnames, requirements, previousMachineSite, approvalId, before } = planOf(row);
          if (!bridge || placeId === PLACE_EDGE_ID || digest !== row.manifest) changed();
          if ((await machineSite(placeId, input.cardId, caller)).current !== previousMachineSite) changed();
          const { graph, card } = getCard(caller, input.cardId);
          const snapshotBefore = snapshot(graph, card);
          if ((await jobSpecHash(snapshotBefore)) !== before) changed();
          const current = rowOf(input);
          if (current.state !== "staging") changed();
          const fresh = verify(caller, current);
          if (snapshot(fresh.graph, fresh.card) !== snapshotBefore) changed();
          requireNoRetirement(card.id);
          config.validateHostnames?.(card.id, hostnames);
          const { spa, autoindex, headers, commit } = input.manifest;
          const leaf = getLeaf(fresh.graph, caller.memberId);
          const op = "site.deploy_bundle";
          const grant = await bridge.sessionOp(
            placeId,
            input.cardId,
            op,
            { key: input.key },
            {
              memberId: caller.memberId,
              passkey: caller.passkey ?? false,
              preview: caller.preview,
              jobKind: "deploy",
              ...(approvalId ? { approvalId } : {}),
              requirements,
              spec: {
                kind: "op",
                op,
                cardId: input.cardId,
                caller: { leafId: caller.memberId, verifier: leaf.verifier, externalId: leaf.externalId },
                input: {
                  release: identity(row),
                  previous: previousMachineSite,
                  hostnames,
                  spa,
                  autoindex,
                  headers,
                  commit,
                },
              },
            },
          );
          return { ...(grant as Record<string, unknown>), machine: placeId };
        },
      }),
      activate: callOp({
        description:
          "Verify the complete artifact, activate, and resume route verification or predecessor cleanup.",
        ...gate,
        input: Schema.Struct({ ...ref, manifest: Schema.optionalKey(Manifest) }),
        output: Schema.Unknown,
        async run({ caller }, input) {
          if (inFlight.has(input.cardId))
            throw new PluginError("invalid", "A release is in progress. Retry the same revision.");
          const task = resume(caller, input, input.manifest);
          inFlight.add(input.cardId);
          try {
            return await task;
          } finally {
            inFlight.delete(input.cardId);
          }
        },
      }),
    },
  };
}
