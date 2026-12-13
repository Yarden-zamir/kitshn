import type { IconName } from "../primitives/Icons.tsx";

export const ICON_SYMBOLS = [
  "bolt",
  "globe",
  "cloud",
  "bot",
  "game",
  "sun",
  "stack",
  "database",
  "machine",
  "branch",
  "key",
  "box",
] as const satisfies readonly IconName[];

export const ICON_COLORS = ["yellow", "green", "blue", "pink", "orange", "violet"] as const;
