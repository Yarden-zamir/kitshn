// The `device` kernel plugin ops (packages/edge/src/v3/kernel/devices.ts): `device.invite` makes a one-time link that
// pairs a phone or desktop app, and `device.revoke` removes a token Member and, for an invite token, its Access token.
import { isRecord } from "@kitshn/core/client";
import type { MemberId } from "@kitshn/core/client";
import { callPluginOp, pluginData } from "../lib/plugin-op.ts";

/** The output of `device.invite`. */
export interface DeviceInvite {
  readonly code: string;
  /** null: kitshn does not know its admin host, so only the code works. */
  readonly link: string | null;
  readonly name: string;
  /** The set and the account that the device token joins; at least one is not null. */
  readonly memberSetId: MemberId | null;
  readonly memberSetName: string | null;
  readonly identityId: MemberId | null;
  readonly identityName: string | null;
  /** Epoch ms. The code works once until then (15 minutes). */
  readonly expiresAt: number;
}

export interface DeviceRevoke {
  readonly changeId: string;
  /** false: the token was not made by an invite, or Cloudflare kept it. Its Access token then stays. */
  readonly serviceTokenDeleted: boolean;
}

export interface DevicesSource {
  /** null `memberSetId`: the set that holds the inviter. */
  readonly invite: (name: string, memberSetId: MemberId | null) => Promise<DeviceInvite>;
  readonly revoke: (memberId: MemberId) => Promise<DeviceRevoke>;
  /** `deploy.ask_again`: the no to this request ends, so the repository can ask again. */
  readonly askAgain: (request: string) => Promise<void>;
}

const stringOrNull = (value: unknown): value is string | null => value === null || typeof value === "string";

export function decodeDeviceInvite(value: unknown): DeviceInvite {
  if (
    !isRecord(value) ||
    typeof value.code !== "string" ||
    !stringOrNull(value.link) ||
    typeof value.name !== "string" ||
    !stringOrNull(value.memberSetId) ||
    !stringOrNull(value.memberSetName) ||
    // A Worker from before accounts sends no identity fields.
    !stringOrNull(value.identityId ?? null) ||
    !stringOrNull(value.identityName ?? null) ||
    typeof value.expiresAt !== "number"
  )
    throw new Error("device.invite: the answer is not an invite");
  return {
    code: value.code,
    link: value.link,
    name: value.name,
    memberSetId: value.memberSetId as MemberId | null,
    memberSetName: value.memberSetName,
    identityId: (value.identityId ?? null) as MemberId | null,
    identityName: (value.identityName ?? null) as string | null,
    expiresAt: value.expiresAt,
  };
}

function decodeDeviceRevoke(value: unknown): DeviceRevoke {
  if (
    !isRecord(value) ||
    typeof value.changeId !== "string" ||
    typeof value.serviceTokenDeleted !== "boolean"
  )
    throw new Error("device.revoke: the answer has no change");
  return { changeId: value.changeId, serviceTokenDeleted: value.serviceTokenDeleted };
}

export const httpDevices: DevicesSource = {
  invite: async (name, memberSetId) =>
    decodeDeviceInvite(
      pluginData(
        await callPluginOp("device.invite", memberSetId === null ? { name } : { name, memberSetId }),
      ),
    ),
  revoke: async (memberId) =>
    decodeDeviceRevoke(pluginData(await callPluginOp("device.revoke", { memberId }))),
  askAgain: async (request) => void pluginData(await callPluginOp("deploy.ask_again", { request })),
};
