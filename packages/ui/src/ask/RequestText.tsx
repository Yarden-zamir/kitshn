// Keep direction changes and invisible controls out of identifiers and caller-supplied copy.
export const plain = (value: string) =>
  value.replace(/[\p{Bidi_Control}\p{Cc}]/gu, (c) => (c === "\n" ? c : "�"));
export function RequestText({ value }: { readonly value: string }) {
  return <bdi>{plain(value)}</bdi>;
}
