// The `device` kernel plugin ops (packages/edge/src/v3/kernel/devices.ts): `device.invite` makes a one-time link that
// pairs a phone or desktop app, and `device.revoke` removes a token Member and, for an invite token, its Access token.
import type { MemberId } from "@kitshn/core/client";
import { isRecord } from "../lib/kernel.ts";
import { pluginData } from "../lib/op.ts";
import { callPluginOpWithPasskey } from "../lib/op-passkey.ts";

/** The output of `device.invite`. */
export interface DeviceInvite {
  readonly code: string;
  /** null: kitshn does not know its admin host, so only the code works. */
  readonly link: string | null;
  readonly name: string;
  readonly memberSetId: MemberId;
  readonly memberSetName: string;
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
}

export function decodeDeviceInvite(value: unknown): DeviceInvite {
  if (
    !isRecord(value) ||
    typeof value.code !== "string" ||
    !(value.link === null || typeof value.link === "string") ||
    typeof value.name !== "string" ||
    typeof value.memberSetId !== "string" ||
    typeof value.memberSetName !== "string" ||
    typeof value.expiresAt !== "number"
  )
    throw new Error("device.invite: the answer is not an invite");
  return {
    code: value.code,
    link: value.link,
    name: value.name,
    memberSetId: value.memberSetId as MemberId,
    memberSetName: value.memberSetName,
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
        await callPluginOpWithPasskey(
          "device.invite",
          memberSetId === null ? { name } : { name, memberSetId },
        ),
      ),
    ),
  revoke: async (memberId) =>
    decodeDeviceRevoke(pluginData(await callPluginOpWithPasskey("device.revoke", { memberId }))),
};
