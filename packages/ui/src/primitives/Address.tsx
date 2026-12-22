import { domainOf } from "@kitshn/core/client";

/** A whole email address, never shortened, with its domain in bold: the part that a wrong address gets wrong unseen. */
export function Address({ address }: { readonly address: string }) {
  const domain = domainOf(address);
  return (
    <bdi className="email-address">
      {address.slice(0, address.length - domain.length)}
      <strong>{domain}</strong>
    </bdi>
  );
}
