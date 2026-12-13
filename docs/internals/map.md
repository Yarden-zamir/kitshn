# Map

Map explains relationships and access. The [other views](../v3/architecture.md#62-react-19--vite-frontend) use the same graph and History. The [UI skill](../../.claude/skills/kitshn-ui/SKILL.md) covers interaction and visual checks.

## Room organization

- **organization/original-authority** A new Room or proposed Wire cannot authorize another part of the same change. Check every move, grant, promotion and Folder removal against the original graph. All pending requirements need a common approver. The [organization tests](../../packages/edge/test/v3-organize.test.ts) check stale sources, inherited grants, lockout, replay and one Undo.

The map previews the gesture. The [planner](../../packages/core/src/organize.ts) binds the selected Cards, source Rooms, inherited access, affected identities and matching direct Wires. The kernel applies `organize.createRoomAndMove` as one change. Reuse its request ID only for that same plan.

## Rules

The brand returns to the map. A double-click on a card, Room or Folder name starts rename when permitted. Mouse clicks on these labels wait 400 ms to distinguish a double-click. Touch and keyboard actions stay immediate. The rest of a live preview keeps its own interaction gesture.

The map prefers the site's own favicon. If the probe finds none, including behind Access, the deployment can supply an image at `map-icons/<cardId>` in the private Kitshn R2 bucket. This changes only the map. Refresh the card's site metadata after adding or removing an image, or wait for the six-hour cache to expire. Both sources use the same size and image checks, card permissions and sandboxed response.

- **K-520** A card shows its site live in a sandboxed frame, under a click shield: a click opens the card, and a double-click or "Interact" hands the pointer to the site. The frame gets `allow-scripts allow-same-origin allow-forms` and popups, which is safe only because each app has its own origin. It never navigates the kitshn window, and it downloads nothing until it is unlocked.
- **K-524** A machine card shows the icon of its system (macOS, Linux or Windows), which kitshn reads from the `os` of the daemon status. Without a known system, it shows the icon of a machine.
