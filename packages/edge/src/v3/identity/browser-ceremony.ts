import {
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { decodeAttestationObject, decodeClientDataJSON, isoBase64URL } from "@simplewebauthn/server/helpers";
import type { BrowserCeremony, BrowserVerifier } from "./enrollment.ts";
import { Refused, steady } from "./session.ts";

function expected(ceremony: BrowserCeremony, response: { clientDataJSON: string }) {
  const data = decodeClientDataJSON(response.clientDataJSON);
  steady(
    !data.crossOrigin &&
      !data.topOrigin &&
      ceremony.challenge &&
      new URL(ceremony.origin).hostname === ceremony.rpId,
  );
  return {
    expectedOrigin: ceremony.origin,
    expectedRPID: ceremony.rpId,
    expectedChallenge: ceremony.challenge,
    requireUserVerification: true,
  };
}

// A browser credential proves the person after Access login. No device attestation is requested.
export const browserVerifier: BrowserVerifier = {
  async register(ceremony, input) {
    try {
      const response = input as RegistrationResponseJSON;
      const object = decodeAttestationObject(isoBase64URL.toBuffer(response.response.attestationObject));
      steady(object.get("fmt") === "none");
      const result = await verifyRegistrationResponse({
        response,
        ...expected(ceremony, response.response),
        requireUserPresence: true,
      });
      steady(result.verified && result.registrationInfo.userVerified);
      const { id, publicKey, counter } = result.registrationInfo.credential;
      steady(id === response.id);
      return {
        credentialId: id,
        material: JSON.stringify({ id, publicKey: isoBase64URL.fromBuffer(publicKey) }),
        counter,
      };
    } catch {
      throw new Refused({ reason: "wrong-key" });
    }
  },
  async assert(ceremony, material, input) {
    try {
      const response = input as AuthenticationResponseJSON;
      const { id, publicKey } = JSON.parse(material) as { id: string; publicKey: string };
      steady(id && id === response.id);
      const result = await verifyAuthenticationResponse({
        response,
        ...expected(ceremony, response.response),
        // The current counter is checked and advanced atomically in prove after signature validation.
        credential: { id, publicKey: isoBase64URL.toBuffer(publicKey), counter: 0 },
      });
      steady(result.verified && result.authenticationInfo.userVerified);
      return result.authenticationInfo.newCounter;
    } catch {
      throw new Refused({ reason: "wrong-key" });
    }
  },
};
