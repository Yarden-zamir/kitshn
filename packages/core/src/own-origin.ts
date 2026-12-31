/**
 * Whether people may sign in and approve at this address: over HTTPS, or on this computer itself, where local
 * development runs. Browsers trust the same two.
 */
export const isPrivateOrigin = ({ protocol, hostname }: Pick<URL, "protocol" | "hostname">): boolean =>
  protocol === "https:" || (protocol === "http:" && (hostname === "localhost" || hostname === "127.0.0.1"));
