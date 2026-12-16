// The access levels and the verifiers of a Member. They live apart from the graph of model.ts because the `/ask`
// bundle imports them, and a module that it shares with the map carries every export that the map uses.

export const LEVELS = ["view", "use", "control"] as const;
export type Level = (typeof LEVELS)[number];

export const atLeast = (have: Level, need: Level) => LEVELS.indexOf(have) >= LEVELS.indexOf(need);
export const higherLevel = (a: Level, b: Level): Level => (atLeast(a, b) ? a : b);

/** Future SSO verifiers extend this union. `everyone` proves nothing: only the built-in `everyone` Member has it. */
export const STANDARD_VERIFIERS = ["person", "token", "repo", "place", "everyone"] as const;
export const VERIFIERS = [...STANDARD_VERIFIERS, "oauth"] as const;
export type Verifier = (typeof VERIFIERS)[number];
