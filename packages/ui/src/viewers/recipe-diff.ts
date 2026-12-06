// The diffs of the Recipe tab: a line diff of the compiled JSON, folded to the changes and 3 lines around them, and
// the changes of the env schema of one app. Pure.
import type { EnvSpec } from "@kitshn/edge/store-env";

export type DiffLine =
  | { readonly kind: "same" | "add"; readonly text: string; readonly line: number }
  | { readonly kind: "del"; readonly text: string }
  | { readonly kind: "gap"; readonly count: number };

/** Cap the quadratic DP table so a large compiled recipe (up to 256 KB) never freezes the browser tab. */
const MAX_DIFF_CELLS = 400_000;

/**
 * The longest-common-subsequence diff of two texts by line. Common prefix and suffix trim in linear time; if the
 * differing middle still exceeds `MAX_DIFF_CELLS`, it falls back to a linear delete+add block instead of quadratic DP.
 */
export function lineDiff(before: readonly string[], after: readonly string[]): DiffLine[] {
  const n = before.length;
  const m = after.length;
  let prefix = 0;
  while (prefix < n && prefix < m && before[prefix] === after[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && before[n - 1 - suffix] === after[m - 1 - suffix])
    suffix++;

  const out: DiffLine[] = [];
  for (let k = 0; k < prefix; k++) out.push({ kind: "same", text: after[k]!, line: k + 1 });

  const bMid = before.slice(prefix, n - suffix);
  const aMid = after.slice(prefix, m - suffix);
  const bn = bMid.length;
  const am = aMid.length;
  if (bn * am > MAX_DIFF_CELLS) {
    for (let i = 0; i < bn; i++) out.push({ kind: "del", text: bMid[i]! });
    for (let j = 0; j < am; j++) out.push({ kind: "add", text: aMid[j]!, line: prefix + j + 1 });
  } else if (bn > 0 || am > 0) {
    const table = Array.from({ length: bn + 1 }, () => new Uint16Array(am + 1));
    for (let i = bn - 1; i >= 0; i--)
      for (let j = am - 1; j >= 0; j--)
        table[i]![j] =
          bMid[i] === aMid[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    let i = 0;
    let j = 0;
    while (i < bn || j < am) {
      if (i < bn && j < am && bMid[i] === aMid[j]) {
        out.push({ kind: "same", text: aMid[j]!, line: prefix + j + 1 });
        i++;
        j++;
      } else if (j >= am || (i < bn && table[i + 1]![j]! >= table[i]![j + 1]!)) {
        out.push({ kind: "del", text: bMid[i]! });
        i++;
      } else {
        out.push({ kind: "add", text: aMid[j]!, line: prefix + j + 1 });
        j++;
      }
    }
  }

  for (let k = 0; k < suffix; k++) {
    const index = m - suffix + k;
    out.push({ kind: "same", text: after[index]!, line: index + 1 });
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
