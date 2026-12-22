import { addressNoteText, domainOf, type AddressNote } from "@kitshn/core/client";

/**
 * A whole email address, never shortened, with its domain in bold: the part that a wrong address gets wrong unseen.
 * The domain starts a line of its own where it does not fit, so that it breaks only when no line can hold it.
 */
export function Address({ address }: { readonly address: string }) {
  const domain = domainOf(address);
  return (
    <bdi className="email-address">
      {address.slice(0, address.length - domain.length)}
      <strong>{domain}</strong>
    </bdi>
  );
}

/** Why `address` may be the wrong one. Two addresses that look alike stand below each other, letter over letter. */
export function AddressCheck({ address, note }: { readonly address: string; readonly note: AddressNote }) {
  if (note.kind === "lookalike")
    return (
      <span className="address-check">
        <small>Already on this kitshn</small>
        <Address address={note.address} />
        <small>This request</small>
        <Address address={address} />
      </span>
    );
  const subject = note.kind === "new-domain" ? note.domain : address;
  const [before, after] = addressNoteText(address, note).split(subject);
  return (
    <span>
      {before}
      <Address address={subject} />
      {after}
    </span>
  );
}
