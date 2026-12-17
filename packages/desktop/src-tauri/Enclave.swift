import CryptoKit
import Foundation
import LocalAuthentication

// The data representation is wrapped by the Secure Enclave. Require a fresh
// authentication context for every signature, including proof of possession.
@_cdecl("kitshn_enclave")
public func enclave(_ wrapped: UnsafePointer<UInt8>?, _ size: Int,
                    _ nonce: UnsafePointer<UInt8>?, _ output: UnsafeMutablePointer<UInt8>,
                    _ capacity: Int) -> Int {
    do {
        guard SecureEnclave.isAvailable else { return 0 }
        let context = LAContext()
        context.localizedReason = "Verify this Kitshn request"
        context.touchIDAuthenticationAllowableReuseDuration = 0
        let result: Data
        if let wrapped, let nonce {
            let key = try SecureEnclave.P256.Signing.PrivateKey(
                dataRepresentation: Data(bytes: wrapped, count: size), authenticationContext: context)
            result = try key.signature(for: Data(bytes: nonce, count: 32)).rawRepresentation
        } else {
            guard let acl = SecAccessControlCreateWithFlags(nil,
                kSecAttrAccessibleWhenUnlockedThisDeviceOnly, [.privateKeyUsage, .userPresence], nil)
                else { return 0 }
            let key = try SecureEnclave.P256.Signing.PrivateKey(accessControl: acl, authenticationContext: context)
            result = key.publicKey.derRepresentation + key.dataRepresentation
        }
        guard result.count <= capacity else { return 0 }
        result.copyBytes(to: output, count: result.count)
        return result.count
    } catch { return 0 }
}
