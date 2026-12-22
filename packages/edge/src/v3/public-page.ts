import type { resolvePublicHost } from "./kernel/content.ts";

// Outside all card, release, upload, backup and library roots.
export const PUBLIC_ROOT = "kitshn-public/";
export const pageKey = (host: string) => PUBLIC_ROOT + "hosts/" + host;
export const HOST_TTL_MS = 5000;
export type PublicAnswer = Extract<
  ReturnType<typeof resolvePublicHost>,
  { kind: "public-site" | "public-file" }
>;
export type Publication = { id: string; answer: PublicAnswer; endsAt: number } | { id: string; answer: null };

export async function publishedPage(bucket: R2Bucket | undefined, host: string, now: () => number) {
  if (!bucket) return null;
  const object = await bucket.get(pageKey(host));
  if (!object) return null;
  const page = await object.json<Publication>();
  if (!page.answer || !(now() < page.endsAt)) return null;
  return { ...page.answer, endsAt: page.endsAt };
}
