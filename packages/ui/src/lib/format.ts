/** `1 card`, `3 cards`; `many` for a plural that takes more than an `s`. */
export const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

/** The full local time, such as for the tooltip of a relative time. */
export const fullTime = (at: number) =>
  new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" });
