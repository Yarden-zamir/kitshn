// Test helpers of the edge plugins: a card reader, one plugin call through the registry, and a real JWT signer.
import type { CardId, MemberId } from "@kitshn/core";
import { legacyCard } from "../db/testkit.ts";
import { toCard } from "../kernel/graph.ts";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, type JWTPayload } from "jose";
import type { CardReader, Plugin, PluginCard } from "./contract.ts";
import { createRegistry } from "./registry.ts";

/** A card of schema 8 (`kind` and `body`) as the card of capabilities that Schemas 9 and 10 make of it. */
export const pluginCard = (card: {
  id: string;
  kind: string;
  body: unknown;
  placeId?: string | null;
}): PluginCard => {
  return toCard(legacyCard({ placeId: null, roomId: "private", ...card }));
};

export const cardsOf = (
  ...list: readonly {
    id: string;
    kind: string;
    body: unknown;
    placeId?: string | null;
    links?: PluginCard["links"];
  }[]
): CardReader => ({
  get: (id) => {
    const found = list.find((card) => card.id === id);
    if (found === undefined) return null;
    const card = pluginCard(found);
    return found.links === undefined ? card : { ...card, links: found.links };
  },
});

export const cardId = (id: string) => id as CardId;

/** Runs one op of one plugin through the registry, as the kernel does after the one rule said Run. */
export async function callPlugin(
  plugin: Plugin,
  name: string,
  input: unknown,
  options: { readonly preview?: boolean; readonly body?: ReadableStream<Uint8Array> } = {},
): Promise<unknown> {
  const registry = createRegistry([plugin]);
  return registry.run(registry.prepare(name, input), {
    caller: { memberId: "caller" as MemberId, preview: options.preview ?? false },
    now: Date.now(),
    body: options.body ?? null,
  });
}

/** An RS256 key, its key set, and a signer of tokens with it. */
export async function jwtSigner() {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), alg: "RS256", kid: "test" }] });
  const sign = (claims: JWTPayload, issuer: string, audience: string) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: "test" })
      .setIssuer(issuer)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);
  return { keys, sign };
}
