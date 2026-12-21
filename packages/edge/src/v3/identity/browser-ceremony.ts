import {
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { decodeAttestationObject, decodeClientDataJSON, isoBase64URL } from "@simplewebauthn/server/helpers";
import type { BrowserCeremony, BrowserVerifier } from "./enrollment.ts";
import { IdentityUnavailable, requireValid } from "./session.ts";

function expected(ceremony: BrowserCeremony, response: { clientDataJSON: string }) {
  const data = decodeClientDataJSON(response.clientDataJSON);
  requireValid(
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
      requireValid(object.get("fmt") === "none");
      const result = await verifyRegistrationResponse({
        response,
        ...expected(ceremony, response.response),
        requireUserPresence: true,
      });
      requireValid(result.verified && result.registrationInfo.userVerified);
      const { id, publicKey, counter } = result.registrationInfo.credential;
      requireValid(id === response.id);
      return {
        credentialId: id,
        material: JSON.stringify({ id, publicKey: isoBase64URL.fromBuffer(publicKey) }),
        counter,
      };
    } catch {
      throw new IdentityUnavailable("Browser enrollment could not be verified");
    }
  },
  async assert(ceremony, material, input) {
    try {
      const response = input as AuthenticationResponseJSON;
      const { id, publicKey } = JSON.parse(material) as { id: string; publicKey: string };
      requireValid(id && id === response.id);
      const result = await verifyAuthenticationResponse({
        response,
        ...expected(ceremony, response.response),
        // The current counter is checked and advanced atomically in prove after signature validation.
        credential: { id, publicKey: isoBase64URL.toBuffer(publicKey), counter: 0 },
      });
      requireValid(result.verified && result.authenticationInfo.userVerified);
      return result.authenticationInfo.newCounter;
    } catch {
      throw new IdentityUnavailable("Browser verification failed");
    }
  },
};
