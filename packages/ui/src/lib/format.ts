/** `1 card`, `3 cards`; `many` for a plural that takes more than an `s`. */
export const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;
