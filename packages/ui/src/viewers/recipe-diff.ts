// The diffs of the Recipe tab: a line diff of the compiled JSON, folded to the changes and 3 lines around them, and
// the changes of the env schema of one app. Pure.
import type { EnvSpec } from "@kitshn/edge/store-env";

export type DiffLine =
  | { readonly kind: "same" | "add"; readonly text: string; readonly line: number }
  | { readonly kind: "del"; readonly text: string }
  | { readonly kind: "gap"; readonly count: number };

/**
 * The longest-common-subsequence diff of two texts by line. Known limit: it is quadratic in lines, fine for a recipe
 * of a few hundred lines (the Worker caps a stored recipe); revisit if recipes grow past a few thousand lines.
 */
export function lineDiff(before: readonly string[], after: readonly string[]): DiffLine[] {
  const n = before.length;
  const m = after.length;
  const table = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      table[i]![j] =
        before[i] === after[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && before[i] === after[j]) {
      out.push({ kind: "same", text: after[j]!, line: j + 1 });
      i++;
      j++;
    } else if (j >= m || (i < n && table[i + 1]![j]! >= table[i]![j + 1]!)) {
      out.push({ kind: "del", text: before[i]! });
      i++;
    } else {
      out.push({ kind: "add", text: after[j]!, line: j + 1 });
      j++;
    }
  }
  return out;
}

/** Keeps the changed lines and `context` lines around each; the rest folds into gaps. */
export function foldDiff(lines: readonly DiffLine[], context = 3): DiffLine[] {
  const near = new Set<number>();
  lines.forEach((line, at) => {
    if (line.kind === "add" || line.kind === "del")
      for (let d = -context; d <= context; d++) near.add(at + d);
  });
  const out: DiffLine[] = [];
  let gap = 0;
  lines.forEach((line, at) => {
    if (!near.has(at)) {
      gap++;
      return;
    }
    if (gap > 0) out.push({ kind: "gap", count: gap });
    gap = 0;
    out.push(line);
  });
  if (gap > 0) out.push({ kind: "gap", count: gap });
  return out;
}

export interface EnvChange {
  readonly key: string;
  readonly change: "same" | "add" | "del" | "chg";
  readonly spec: EnvSpec;
  readonly was: EnvSpec | null;
}

/** Each key of the env schema with how it changed since the previous deploy, the removed ones last. */
export function envChanges(
  current: Readonly<Record<string, EnvSpec>>,
  previous: Readonly<Record<string, EnvSpec>> | null,
): EnvChange[] {
  const out: EnvChange[] = Object.entries(current).map(([key, spec]) => {
    const was = previous?.[key] ?? null;
    const change =
      previous === null
        ? "same"
        : was === null
          ? "add"
          : JSON.stringify(was) === JSON.stringify(spec)
            ? "same"
            : "chg";
    return { key, change, spec, was };
  });
  for (const [key, spec] of Object.entries(previous ?? {}))
    if (!Object.hasOwn(current, key)) out.push({ key, change: "del", spec, was: spec });
  return out;
}

/** The rules of a key in one short text, such as `min 16 · default info`. */
export function specText(spec: EnvSpec): string {
  if (spec.kind === "literal") return JSON.stringify(spec.value);
  const parts: string[] = [];
  if (spec.minLength !== undefined) parts.push(`min ${spec.minLength}`);
  if (spec.pattern !== undefined) parts.push(spec.pattern);
  if (spec.kind === "value") {
    if (spec.min !== undefined || spec.max !== undefined) parts.push(`${spec.min ?? ""}..${spec.max ?? ""}`);
    if (spec.values !== undefined) parts.push(spec.values.join(" | "));
    if (spec.maxLength !== undefined) parts.push(`max ${spec.maxLength}`);
    if (spec.default !== undefined) parts.push(`default ${spec.default}`);
  }
  if (spec.optional === true) parts.push("optional");
  return parts.join(" · ") || "—";
}
