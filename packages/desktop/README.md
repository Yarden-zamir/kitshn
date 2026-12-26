# Kitshn Desktop

The tray app loads bundled React and starts with connections disabled. The coordinator can pass the `identity` Cargo feature after integrating the Worker contract below and supplying the isolated login sidecar. The inbox uses the same React request prompt as the web and mobile clients. Open in browser goes to `/ask/<id>?request=1`. The browser must independently authenticate the person and check eligibility. No proof, handle or credential travels in that URL.

## Native contract for integration

Only Rust accesses the network and protected storage. All HTTP calls use POST with JSON under `/api/identity/` on the exact chosen HTTPS origin. Access receives `cf-access-token`. The Worker must verify its Access assertion and authenticate the additional `Kitshn-Login` handle after capabilities. Reject browser origins, cookies as native credentials, mixed credentials and cross-installation handles. Never log either header. Respond with status 200, JSON under 1 MiB and no redirects. Times are Unix milliseconds. Use 401 or 403 for reconnect, 404 for unsupported, 409 or 410 for stale.

| Route | Request | Required reply and enforcement |
| --- | --- | --- |
| capabilities | `{version:1}` without a handle | `{person,expiresAt,handle}` from a fresh authenticated session. Person is `{kind:"person",origin,installation,member,email}` for the exact leaf. Use the earliest session expiry. |
| inbox | `{}` | `{person,requests,sessions,devices,bound}`. Requests are eligible core RequestView records, including reviewed effects and verification lifetime. Send only supported actions. Each list entry is `{id,label,expiresAt:number|null}`. Use stable scoped public revocation references, never private session IDs. Exclude the current session. Devices use fingerprint IDs. Bound is the current native fingerprint or null. |
| challenge | `{purpose,key:{algorithm,spki},response:RequestResponse|null}` | `{nonce,purpose,expires}`. Reserve the exact attempt, parent and scope server-side. For registration retain the matching public key. Bind challenges use the new login. Verification requires the exact response. |
| enroll | `{purpose,nonce,signature,response:null}` | `{review}` with a short-lived opaque lookup ID. Retain possession evidence pending independent review. Open GET `/op/passkey/identity/desktop?review=…` under K-1723. Display origin, person, fingerprint and trust limits. Require explicit confirmation via protected POST, verify same leaf and independent assertion, then call enrollNative atomically. Expire abandoned reviews with the nonce. |
| bind | Same proof envelope for `bind:<fingerprint>` | Call bindNative. |
| respond | `{response}` for approve or deny. For verify add `purpose,nonce,signature` for `key:<fingerprint>`. | Recheck eligibility, binding, exact effects and original deadline. Consume the challenge and record the answer atomically. Only the originating session may consume proof. |
| revoking | `{kind,target}` for sessions or devices | `{logins,shared,ports?,sites?,seen}` without a write, for the question before `revoke`. `logins` names all other logins that end, the chosen one first. None means that nobody else is signed out. `shared` means that this login uses the same Cloudflare sign-in and ends too. `ports` and `sites` stay open, as in the `login` of a RequestView. An older installation answers 404. Then ask without these details. |
| revoke | `{kind,target,seen?}` for sessions or devices | Recheck the caller and target. Invalidate evidence and connected clients immediately, end the Cloudflare sign-in, close the open requests of the login and what it has open. Reply `{accepted:true,message}`, with what happened in words. If `seen` is not the one of the right question any more, change nothing and reply `{accepted:false,question}`. Ask once more, and send the second confirmation without `seen`. |
| temporary | `{installation,viewer,action,...}` | List visible expiring Wires on demand. Review one change by ID, revision, request UUID and expiry (null for removal). Commit only after confirmation with the returned binding. Recover by request UUID with status on the original login. |
| logout | `{}` | Revoke this assertion digest across handles. Return an idempotent acknowledgement on exact retry even if the original reply was lost. |

Bind, respond, revoke and logout return `accepted:true` only on commit. Never send the initiating caller’s result. Sign the decoded 32-byte nonce. Use ES256 P1363 on Secure Enclave and RS256 PKCS#1 v1.5 on Hello. The ID is base64url SHA-256 of the compact JSON array of algorithm and base64url SPKI. The server must enforce key parameters and authorization. Device verification trusts enrollment, with no remote hardware or biometric attestation.

Upgrade `/api/identity/events` to WSS with both headers. Send invalidation hints only. Close on expiry, logout, membership or trust change. Reads after hints, focus, reconnect and before actions must be write-free. An OS banner can remain after resolution. Opening it refreshes the inbox. The desktop notification backend cannot retract macOS or Windows banners.

## Temporary access

With Identity enabled, open **Manage access → Temporary access** on Desktop or **Temporary access** in the web inbox. Choose **Off**, **2** or **3** approvals for this account on this device. The default is three. Kitshn checks the latest 128 closed requests from the past day. Only requests you approved that ran count. A suggestion covers one operation on one directly shared Card for one Member. It keeps other requirements and lasts up to an hour, ending earlier if the source Wire expires.

Review the effects before you grant access. The Member can repeat that operation with different inputs. To withdraw a Wire, choose **Review revocation** and check which other paths remain. After an interruption, reopen **Temporary access** on the original login to check the receipt. A pending change needs explicit confirmation again after approval or verification. External enforcement can lag behind a saved map change.

## Build and distribution

Run `pnpm build`, `pnpm typecheck`, `pnpm test` and `pnpm test:native` from this package. Native tests need macOS with Xcode tools or Windows with MSVC and WebView2. `pnpm capture` tests the production bundle against synthetic IPC using installed Chrome. Keep screenshots outside release assets. Use `pnpm tauri build --debug --no-bundle` for a local binary.

Run `pnpm prepare:sidecar` on the distribution host. The build helper stages cloudflared 2026.12.2 for Apple Silicon, Intel macOS or Windows x64. It verifies the pinned release digest and publisher signature before replacing the staged binary. To use an offline download, pass the path to the original Cloudflare macOS installer package or Windows executable. The helper extracts the Mac package without installing it. Distribution includes the Apache 2.0 license. Test isolated login and browser launch on clean profiles before release.

Release with the distribution overlay only after enabling the integrated feature. Sign the sidecar and app with Developer ID and hardened runtime, notarize and staple the Mac package. Authenticode-sign and timestamp Windows binaries and installer. Verify on clean machines. The owner must provision updater signing keys, pin the verification key and HTTPS manifest in an updater integration, and test invalid signatures, interrupted replacement and rollback before enabling updates. No updater runs today.

Sign out of each connection before uninstalling. This removes its local encrypted record and device material after server acknowledgement. Revoke enrolled keys from another session if retiring the device. Quit from the tray, then remove the Mac app or use Windows Installed apps. Uninstall alone cannot revoke server sessions. Release testing must verify removal of app data, keychain entries, abandoned Hello keys and interrupted login caches.
