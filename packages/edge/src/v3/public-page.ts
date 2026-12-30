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
  try {
    const object = await bucket.get(pageKey(host));
    if (!object) return null;
    const page = await object.json<Publication>();
    if (!page.answer || !Number.isSafeInteger(page.endsAt) || !(now() < page.endsAt)) return null;
    if (
      page.answer.kind === "public-site"
        ? typeof page.answer.prefix !== "string" ||
          [
            page.answer.headersFile,
            page.answer.redirectsFile,
            page.answer.fallbackKey,
            page.answer.revision,
          ].some((value) => value !== undefined && typeof value !== "string") ||
          (page.answer.before !== undefined &&
            (typeof page.answer.before.prefix !== "string" ||
              !Number.isSafeInteger(page.answer.before.until)))
        : page.answer.kind !== "public-file" ||
          typeof page.answer.key !== "string" ||
          typeof page.answer.fileName !== "string"
    )
      return null;
    if (page.answer.view !== undefined && !Array.isArray(page.answer.view)) return null;
    return { ...page.answer, endsAt: page.endsAt };
  } catch {
    return null;
  }
}
