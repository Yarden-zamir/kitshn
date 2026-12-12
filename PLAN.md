# Plan: /ask one-click passkey and Undo toast

1. Edge: `askView` reports `needsPasskey` for the viewer's own approval (shared `answerVerdict` with `ask.answer`).
2. UI `lib/op.ts`: background passkey-session probe + `preparePasskeyOnClick` (opens the popup on the click itself).
3. UI `/ask`: Approve on a passkey Ask opens the popup at once; Confirm with passkey too; Undo toast never sits with a login prompt.
4. Tests (edge, op.test, AskApp.test), bundle budget, docs, `pnpm run check`.
