// Test helpers of the edge plugins: a card reader, one plugin call through the registry, and a real JWT signer.
import type { CardId, MemberId } from "@kitshn/core";
import { card } from "../db/testkit.ts";
import { toCard } from "../kernel/graph.ts";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, type JWTPayload } from "jose";
import type { CardReader, Plugin, PluginCard, Start } from "./contract.ts";
import { createRegistry } from "./registry.ts";

type CardParts = { readonly id: string } & Parameters<typeof card>[1];
export const pluginCard = ({ id, ...parts }: CardParts): PluginCard => toCard(card(id, parts));

export const cardsOf = (...list: readonly CardParts[]): CardReader => ({
  get: (id) => {
    const found = list.find((each) => each.id === id);
    return found === undefined ? null : pluginCard(found);
  },
});

export const cardId = (id: string) => id as CardId;

/** Runs one op of one plugin through the registry, as the kernel does after the one rule said Run. */
export async function callPlugin(
  plugin: Plugin,
  name: string,
  input: unknown,
  options: {
    readonly preview?: boolean;
    readonly body?: ReadableStream<Uint8Array>;
    readonly start?: Start;
    readonly authorized?: () => boolean;
  } = {},
): Promise<unknown> {
  const registry = createRegistry([plugin]);
  const call = registry.prepare(name, input);
  const caller = { memberId: "caller" as MemberId, preview: options.preview ?? false };
  const live = (await call.op.starts?.(call.input, caller))?.live ?? null;
  return registry.run(call, {
    caller,
    now: Date.now(),
    body: options.body ?? null,
    start: options.start ?? memoryStart(live),
    ...(options.authorized ? { authorized: options.authorized } : {}),
  });
}

/** A deploy that just started, as kernel/starts.ts keeps it. */
export function memoryStart(live: string | null = null): Start {
  let upload: ReturnType<Start["upload"]> = null;
  let open = true;
  return {
    job: "job-1",
    approved: false,
    live,
    seen: live,
    stopped: false,
    open: () => open,
    upload: () => upload,
    bring: () => {},
    keepUpload: (token, done) => void (upload = { token, done }),
    activate: () => open,
    back: () => void (upload = null),
    attempt: () => open,
    end: () => void (open = false),
  };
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
