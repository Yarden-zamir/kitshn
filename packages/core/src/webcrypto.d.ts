// The WebCrypto key types that session.ts names. @types/node declares `crypto` and the `CryptoKey` value as globals,
// but not these types. Each program that imports the core declares them too: the DOM lib, workers-types, bun-types, or
// the same lines in the kitshn CLI.
declare global {
  type CryptoKey = import("node:crypto").webcrypto.CryptoKey;
  type CryptoKeyPair = import("node:crypto").webcrypto.CryptoKeyPair;
}
export {};
