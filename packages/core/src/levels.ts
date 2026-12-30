// The access levels and the verifiers of a Member. They live apart from the graph of model.ts because the `/ask`
// bundle imports them, and a module that it shares with the map carries every export that the map uses.

export const LEVELS = ["view", "use", "control"] as const;
export type Level = (typeof LEVELS)[number];

export const atLeast = (have: Level, need: Level) => LEVELS.indexOf(have) >= LEVELS.indexOf(need);
export const higherLevel = (a: Level, b: Level): Level => (atLeast(a, b) ? a : b);

/** Future SSO verifiers extend this union. `everyone` proves nothing: only the built-in `everyone` Member has it. */
export const STANDARD_VERIFIERS = ["person", "token", "repo", "place", "everyone"] as const;
export type StandardVerifier = (typeof STANDARD_VERIFIERS)[number];
export const RESTRICTED_VERIFIERS = ["proxy_token"] as const;
export type RestrictedVerifier = (typeof RESTRICTED_VERIFIERS)[number];
/** `oauth`: an app that a person connected. It holds Wires like every other Member, and only its connection makes it. */
export const CALLER_VERIFIERS = [...STANDARD_VERIFIERS, "oauth", ...RESTRICTED_VERIFIERS] as const;
/** What can stand behind a request that arrives. */
export type CallerVerifier = (typeof CALLER_VERIFIERS)[number];
/**
 * `view` (`access/view`): a view of kitshn, such as the Map. Nobody signs in as it. Its Wires limit what a person does
 * through it (`evaluateViewRule`), and give nobody anything.
 */
export const VERIFIERS = [...CALLER_VERIFIERS, "view"] as const;
export type Verifier = (typeof VERIFIERS)[number];

/** True for a verifier (`proxy_token`) that never enters the ordinary audience or sets. */
export const isRestrictedVerifier = (verifier: Verifier | null | undefined): verifier is RestrictedVerifier =>
  verifier === "proxy_token";

/** Whether a leaf with this verifier stays out of every set: a restricted one, and a view, which is nobody. */
export const joinsNoSet = (verifier: Verifier) => isRestrictedVerifier(verifier) || verifier === "view";

/**
 * Whether Access or a machine proves this login. What stands for somebody needs one: a Member that `member.set` writes,
 * a part of an account, and whoever approves a request.
 */
export const isStandardVerifier = (verifier: Verifier): verifier is StandardVerifier =>
  (STANDARD_VERIFIERS as readonly Verifier[]).includes(verifier);
