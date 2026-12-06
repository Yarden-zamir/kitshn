// The WebCrypto key types that `session.ts` of `@kitshn/core` names. @types/node declares `crypto` and the `CryptoKey` value as
// globals, but not these types, and the DOM lib would bring a WebSocket without the `headers` that the CLI sends.
declare global {
  type CryptoKey = import("node:crypto").webcrypto.CryptoKey;
  type CryptoKeyPair = import("node:crypto").webcrypto.CryptoKeyPair;
}
export {};
