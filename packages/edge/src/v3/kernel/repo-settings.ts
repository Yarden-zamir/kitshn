// The settings of a GitHub repository: which branches and tags deploy, and whose previews ask nobody. They belong to the
// repository and not to a card. `github.link_repo` writes them to each card that is linked to it, by its number.
import {
  capabilityConfig,
  deployRefs,
  isRecord,
  type Card,
  type CardId,
  type JsonObject,
} from "@kitshn/core";
import {
  refCovers,
  repoPolicyFromBody,
  type PreviewTrustMode,
  type RepoPreviewPolicy,
} from "../plugins/github.ts";

export interface LinkedRepo {
  readonly cardId: CardId;
  readonly repo: string;
  readonly repoId: string;
  readonly policy: RepoPreviewPolicy;
}

/** What `DEPLOY_REPOSITORIES` says about one repository. */
export interface WorkerEntry {
  readonly repoId: string;
  readonly ref: string;
  readonly environment: string;
}
/** What the Worker says, for a repository whose cards say nothing. */
export interface RepoDefaults {
  readonly previewTrust: PreviewTrustMode;
  readonly entries: readonly WorkerEntry[];
}

/** Each card that names a repository with its number. One without a number counts for no repository. */
export function linkedRepos(cards: Iterable<Card>): LinkedRepo[] {
  return [...cards].flatMap((card) => {
    const config = capabilityConfig(card, "repo");
    const { repo, repoId } = config ?? {};
    if (typeof repo !== "string" || typeof repoId !== "string") return [];
    const policy = repoPolicyFromBody(config, { repo, repoId });
    return policy === null ? [] : [{ cardId: card.id, repo, repoId, policy }];
  });
}

const lower = (logins: readonly string[] = []) => logins.map((login) => login.toLowerCase());

/**
 * The one setting of a repository, from those of its cards. Cards that somebody linked before the setting belonged to
 * the repository can differ, and then only what all of them allow counts. Every write makes them equal, and
 * only an Undo that brings a deleted card back can make them differ again, which never allows more.
 */
export function settingsOf(policies: readonly RepoPreviewPolicy[]): {
  readonly policy: RepoPreviewPolicy;
  readonly differ: boolean;
} {
  const [first = {}, ...others] = policies;
  const same = (policy: RepoPreviewPolicy) =>
    JSON.stringify([
      [...deployRefs({ ...policy } as JsonObject)].sort(),
      policy.previewTrust,
      lower(policy.trustedActors).sort(),
      lower(policy.blockedActors).sort(),
    ]);
  if (others.every((each) => same(each) === same(first))) return { policy: first, differ: false };
  const lists = policies.map((each) => deployRefs({ ...each } as JsonObject));
  const trusted = policies.map((each) => lower(each.trustedActors));
  return {
    policy: {
      trustedRefs: [...new Set(lists.flat())].filter((ref) =>
        lists.every((list) => list.some((each) => refCovers(each, ref))),
      ),
      ...(policies.some((each) => each.previewTrust === "strict")
        ? { previewTrust: "strict" as const }
        : policies.every((each) => each.previewTrust)
          ? { previewTrust: "same-repo" as const }
          : {}),
      trustedActors: trusted[0]!.filter((login) => trusted.every((list) => list.includes(login))),
      blockedActors: [...new Set(policies.flatMap((each) => lower(each.blockedActors)))],
    },
    differ: true,
  };
}

/** Whether the setting of its repository becomes another one without this card. Then only `github.link_repo` may take it. */
export function keepsSettings(cards: Iterable<Card>, cardId: CardId): boolean {
  const linked = linkedRepos(cards);
  const own = linked.find((each) => each.cardId === cardId);
  if (own === undefined) return false;
  const all = linked.filter((each) => each.repoId === own.repoId);
  const rest = all.filter((each) => each !== own);
  const [now, then] = [all, rest].map((each) => {
    const { previewTrust, ...policy } = settingsOf(each.map((one) => one.policy)).policy;
    // Without a word the Worker decides, and it never asks less than `same-repo`.
    return previewTrust === "strict" ? { ...policy, previewTrust } : policy;
  });
  return settingsOf([now!, then!]).differ;
}

/**
 * Shows each repository card with the setting that counts, also where nobody set it. `differ`: the cards of the
 * repository say different things. `worker`: what `DEPLOY_REPOSITORIES` says besides.
 */
export function showsRepos(cards: () => Iterable<Card>, defaults: RepoDefaults): (card: Card) => Card {
  let linked: LinkedRepo[] | undefined;
  return (card) => {
    const capability = card.capabilities.repo;
    if (!isRecord(capability?.config) || typeof capability.config["repoId"] !== "string") return card;
    const { repoId } = capability.config;
    linked ??= linkedRepos(cards());
    const { policy, differ } = settingsOf(
      linked.filter((each) => each.repoId === repoId).map((each) => each.policy),
    );
    const entry = defaults.entries.find((each) => each.repoId === repoId);
    const config = {
      ...capability.config,
      ...policy,
      trustedRefs: policy.trustedRefs ?? (entry ? [entry.ref] : deployRefs({})),
      previewTrust: policy.previewTrust ?? defaults.previewTrust,
      ...(differ ? { differ } : {}),
      ...(entry ? { worker: { ref: entry.ref, environment: entry.environment } } : {}),
    } as JsonObject;
    return { ...card, capabilities: { ...card.capabilities, repo: { ...capability, config } } };
  };
}
