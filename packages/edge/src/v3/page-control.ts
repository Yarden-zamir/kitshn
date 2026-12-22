import { PUBLIC_ROOT } from "./public-page.ts";
import { digest } from "./identity/session.ts";

// Owner changes, stop and resume share one ETag. Neither a delayed resume nor an old
// owner list can overwrite a newer stop. Keep addresses out of the stored list.
export const controlKey = PUBLIC_ROOT + "stop";
export type Owners = { owners: string[]; signedOutAt: number };
export type Control = Owners & { id: string; ownersId: string; stopped: boolean };
export type ControlBucket = Pick<R2Bucket, "put" | "get">;
export function permits(owners: Owners, email: string, issuedAt: number) {
  return issuedAt > 0 && issuedAt * 1000 >= owners.signedOutAt && owners.owners.includes(digest(email));
}
export async function control(bucket: Pick<R2Bucket, "get"> | undefined) {
  const object = await bucket?.get(controlKey);
  if (!object) return null;
  const value = await object.json<Control>();
  if (
    typeof value.stopped !== "boolean" ||
    !Array.isArray(value.owners) ||
    !Number.isSafeInteger(value.signedOutAt) ||
    typeof value.id !== "string" ||
    !/^[a-f0-9-]{36}$/.test(value.id)
  )
    throw new Error("Unknown page control");
  return { value, etag: object.etag, changedAt: object.uploaded.getTime() };
}
export async function replaceControl(
  bucket: ControlBucket,
  prior: Awaited<ReturnType<typeof control>>,
  value: Omit<Control, "id">,
) {
  const next = {
    ...value,
    id: prior?.value.stopped === value.stopped ? prior.value.id : crypto.randomUUID(),
  };
  const onlyIf = prior ? { etagMatches: prior.etag } : { etagDoesNotMatch: "*" };
  return (await bucket.put(controlKey, JSON.stringify(next), { onlyIf })) ? next : null;
}
