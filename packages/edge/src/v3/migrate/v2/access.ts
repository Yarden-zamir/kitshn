import { type Circle, type Directory, type Member, isPerson, memberActor } from "./model.ts";
/** An Access rule, in the shape of the Cloudflare API. */
export type Rule =
  | { readonly email: { readonly email: string } }
  | { readonly email_domain: { readonly domain: string } }
  | { readonly ip: { readonly ip: string } }
  | { readonly service_token: { readonly token_id: string } }
  | { readonly everyone: Record<string, never> };

export interface PolicyBody {
  readonly name: string;
  readonly decision: "allow" | "bypass" | "non_identity";
  readonly include: ReadonlyArray<Rule>;
  readonly require: ReadonlyArray<Rule>;
  readonly exclude: ReadonlyArray<Rule>;
  readonly mfa_config?: {
    readonly allowed_authenticators: ReadonlyArray<"biometrics" | "security_key">;
    readonly session_duration: string;
  };
}

export const PASSKEY_MFA = {
  allowed_authenticators: ["biometrics", "security_key"],
  session_duration: "24h",
} as const;

/** Names of everything kitshn makes in Access start with this, so kitshn never touches other objects (K-408). */
export const ACCESS_NAME_PREFIX = "kitshn ";

export const peoplePolicyName = (circle: Pick<Circle, "name">) =>
  `${ACCESS_NAME_PREFIX}circle ${circle.name}`;
export const tokenPolicyName = (circle: Pick<Circle, "name">) =>
  `${ACCESS_NAME_PREFIX}circle ${circle.name} (devices and networks)`;
/**
 * K-1778: an actor that Access can see: one without conditions. Access sees only the machine token, so an agent actor
 * with conditions compiles to no rule (decision 5 of the actor design).
 */
const seenActor = (member: Member, directory: Directory) => {
  const actor = memberActor(member, directory);
  return actor && (actor.conditions ?? []).length === 0 ? actor : undefined;
};

/** The logins of a person actor, and an email domain. */
const personRules = (member: Member, directory: Directory): Array<Rule> => {
  if (member._tag === "domain") return [{ email_domain: { domain: member.domain } }];
  return (seenActor(member, directory)?.credentials ?? []).flatMap((credential) =>
    credential._tag === "login" ? [{ email: { email: credential.email } }] : [],
  );
};

/** A token or a machine is its service token (K-106, K-107). An unknown machine compiles to no rule. */
const tokenRules = (member: Member, directory: Directory): Array<Rule> =>
  (seenActor(member, directory)?.credentials ?? []).flatMap((credential): Array<Rule> => {
    if (credential._tag === "token") return [{ service_token: { token_id: credential.tokenId } }];
    if (credential._tag !== "machine") return [];
    const machine = directory.machines.get(credential.machineId);
    return machine ? [{ service_token: { token_id: machine.serviceTokenId } }] : [];
  });

const networkRules = (member: Member): Array<Rule> =>
  member._tag === "ip" ? [{ ip: { ip: member.range } }] : [];

/**
 * K-402: in an "all must match" circle each member is one rule: a person by its one login, any other actor by its one
 * token. Null when a member cannot be one rule, so the circle gets no policy (K-006).
 */
function allRules(circle: Circle, directory: Directory) {
  const people: Array<Rule> = [];
  const tokens: Array<Rule> = [];
  const networks: Array<Rule> = [];
  for (const member of circle.members) {
    if (member._tag === "everyone") continue;
    if (member._tag === "ip") networks.push(...networkRules(member));
    else if (member._tag === "domain") people.push(...personRules(member, directory));
    else {
      const actor = seenActor(member, directory);
      if (!actor) return null;
      const rules = isPerson(actor) ? personRules(member, directory) : tokenRules(member, directory);
      const [rule] = rules;
      if (!rule || rules.length !== 1) return null;
      (isPerson(actor) ? people : tokens).push(rule);
    }
  }
  return { people, tokens, networks };
}

/**
 * K-402: a circle becomes reusable policies. Access needs the Service Auth decision for service tokens and
 * networks without login, so a circle makes up to two policies: people (allow, with the passkey check of
 * K-103) and devices and networks (non_identity). "Everyone" makes one Bypass policy (K-403).
 */
export function circlePolicies(circle: Circle, directory: Directory): Map<string, PolicyBody> {
  const policies = new Map<string, PolicyBody>();
  const people = circle.members.flatMap((member) => personRules(member, directory));
  // K-1778: the passkey line. No token, machine or network holds a circle that needs a passkey, also a token of a person.
  const tokens = circle.needsPasskey ? [] : circle.members.flatMap((member) => tokenRules(member, directory));
  const networks = circle.needsPasskey ? [] : circle.members.flatMap(networkRules);
  const base = { exclude: [] as Array<Rule> };
  const mfa = circle.needsPasskey ? { mfa_config: PASSKEY_MFA } : {};
  const isPublic = circle.members.some((member) => member._tag === "everyone");

  if (circle.match === "any") {
    if (isPublic) {
      policies.set(`policy:${circle.id}:people`, {
        ...base,
        name: peoplePolicyName(circle),
        decision: "bypass",
        include: [{ everyone: {} }],
        require: [],
      });
      return policies;
    }
    if (people.length > 0) {
      policies.set(`policy:${circle.id}:people`, {
        ...base,
        ...mfa,
        name: peoplePolicyName(circle),
        decision: "allow",
        include: people,
        require: [],
      });
    }
    if (tokens.length + networks.length > 0) {
      policies.set(`policy:${circle.id}:tokens`, {
        ...base,
        name: tokenPolicyName(circle),
        decision: "non_identity",
        include: [...tokens, ...networks],
        require: [],
      });
    }
    return policies;
  }

  // "All must match": the first rule includes, the others require. "Everyone" adds nothing here.
  // A member that cannot become a require rule would widen the circle, so such a circle gets no
  // policy (K-006): an actor that Access cannot see, people with a token, or two tokens.
  const all = allRules(circle, directory);
  if (!all || (all.people.length > 0 && all.tokens.length > 0) || all.tokens.length > 1) return policies;
  if (all.people.length > 0) {
    const [first, ...rest] = all.people;
    if (first) {
      policies.set(`policy:${circle.id}:people`, {
        ...base,
        ...mfa,
        name: peoplePolicyName(circle),
        decision: "allow",
        include: [first],
        require: [...rest, ...all.networks],
      });
    }
    return policies;
  }
  if (circle.needsPasskey) return policies;
  const [first, ...rest] = [...all.tokens, ...all.networks];
  if (first) {
    policies.set(`policy:${circle.id}:tokens`, {
      ...base,
      name: tokenPolicyName(circle),
      decision: "non_identity",
      include: [first],
      require: rest,
    });
  }
  if (!first && isPublic) {
    policies.set(`policy:${circle.id}:people`, {
      ...base,
      name: peoplePolicyName(circle),
      decision: "bypass",
      include: [{ everyone: {} }],
      require: [],
    });
  }
  return policies;
}
