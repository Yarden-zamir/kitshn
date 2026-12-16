// The shapes of a drop on the map: what the browser handed over, the choices that the plugins offer for it, and what a
// choice needs to run. Pure types, so matchers, executors and the dialog share them with no runtime import.
import type { BuiltinInput, CardId, OpInput, OpResult, RoomId } from "@kitshn/core/client";
import type { PluginsList } from "@kitshn/edge/reads";
import type { PluginOpName, PluginOpResult } from "../../lib/op.ts";

/** One dropped file, at its path inside the dropped folder (or its name for a loose file). */
export interface DroppedFile {
  /** `/`-separated and relative: `src/index.html`, never `./` or a leading `/`. */
  readonly path: string;
  readonly file: File;
  /** The first `maxBytes` bytes (default 8192) as UTF-8 text, read once and cached. Binary files are never read whole. */
  readonly readTextHead: (maxBytes?: number) => Promise<string>;
}

export interface DroppedPayload {
  readonly files: readonly DroppedFile[];
  /** The dropped folder has more files than a drop reads (`MAX_DROP_FILES`); `files` holds the first ones only. */
  readonly truncated: boolean;
  /** One folder was dropped: `files` hold its contents, relative to it. */
  readonly isFolder: boolean;
  /** The name of the dropped folder, or null. */
  readonly folderName: string | null;
  readonly urls: readonly string[];
  /** Dragged text that is no URL list, such as an `.env` snippet; null when there is none. */
  readonly text: string | null;
}

/** What a choice asks of the person before it runs. */
export type DropField = "title" | "machine" | "hostname" | "port" | "room";

/** What a drop declares in `PluginReport.accepts` (packages/daemon/src/v3/protocol.ts). */
export type DropAcceptSpec = NonNullable<
  PluginsList["machines"][number]["plugins"][number]["accepts"]
>[number];

/** A machine that a drop can deploy to. */
export interface DropMachine {
  readonly id: CardId;
  readonly name: string;
  readonly online: boolean;
  /** The plugins that its daemon reports; null when the viewer cannot list them (`plugins.list` is for owners). */
  readonly plugins: readonly string[] | null;
  /** The drop accepts of its external plugins. */
  readonly accepts: readonly { readonly plugin: string; readonly spec: DropAcceptSpec }[];
}

export interface MatchContext {
  readonly storageMissing?: boolean;
  /** A name supplied before matching, for defaults derived from the title. */
  readonly title?: string;
  /** The Room under the drop. */
  readonly roomId: RoomId;
  readonly machines: readonly DropMachine[];
  /** The DNS zones of kitshn, for a default hostname. */
  readonly zones: readonly string[];
  readonly occupiedHosts?: ReadonlySet<string>;
  /** The edge plugins that are on; null when unknown, which offers every built-in. */
  readonly edgePlugins: ReadonlySet<string> | null;
}

/** What the person settled in the dialog, or the defaults of a choice that runs at once. */
export interface DropInput {
  readonly addressReview?: NonNullable<BuiltinInput<"release.deploy">["manifest"]["addressReview"]>;
  readonly title: string;
  readonly roomId: RoomId;
  readonly machineId: CardId | null;
  readonly hostname: string | null;
  readonly port: number | null;
}

/** The calls an executor makes. `httpDropOps` (deploy.ts) talks to the Worker; tests pass fakes. */
export interface DropOps {
  readonly viewer?: string;
  readonly kernel: <K extends "card.create" | "card.delete" | "room.create" | "room.delete" | "ask.read">(
    name: K,
    input: OpInput<K>,
  ) => Promise<OpResult<K>>;
  readonly plugin: (name: PluginOpName, input: unknown, bytes?: Blob | null) => Promise<PluginOpResult>;
  /**
   * `deploy.start` with `start` (its hostnames and bundle input), then the tar.gz over the Session of its Pass. Resolves
   * when the machine built and started it; rejects with the end of its output when it failed.
   */
  readonly deployBundle: (
    cardId: CardId,
    start: Readonly<Record<string, unknown>>,
    bundle: Blob,
  ) => Promise<void>;
  /** One line of progress for the dialog, such as `Uploading 3 of 12`. */
  readonly progress?: (text: string) => void;
}

export interface DropResult {
  readonly releaseState?: import("@kitshn/core/client").SiteReleaseState;
  readonly route?: { cardId: CardId; revision: string; automatic: string; confirmed: boolean };
  readonly notice?: string;
  /** The cards that the drop made, the main one first. */
  readonly cardIds: readonly CardId[];
  /** The Folder that the drop made, if any. */
  readonly folderId?: RoomId;
}

export interface DropCandidate {
  readonly staticSite?: boolean;
  readonly noIndex?: boolean;
  /** The plugin that runs it, such as `files` or `compose`. */
  readonly plugin: string;
  /** Unique in one match, such as `files:site`. */
  readonly id: string;
  /** The look of the card that the drop makes (`cardLook`), for its icon. */
  readonly cardLook: string;
  readonly label: string;
  readonly description: string;
  /** Higher first. */
  readonly priority: number;
  /** The fields that the person must settle; empty: the choice can run with its defaults. */
  readonly needsInput: readonly DropField[];
  /** Fields the dialog also shows, that may stay empty. */
  readonly optionalInput?: readonly DropField[];
  /** Local source of the front page, read only while previewing this choice. */
  readonly preview?: { readonly source: DroppedFile; readonly markdown?: boolean };
  readonly defaultTitle: string;
  readonly defaultHostname?: string;
  /** Suggestions from visible zones. Selecting one is optional and never reserves the address. */
  readonly suggestHostnames?: (title: string, zones?: readonly string[]) => readonly string[];
  readonly defaultPort?: number;
  /** The machines that can run it, for the machine picker; empty for an edge choice. */
  readonly machines?: readonly DropMachine[];
  /** Advice that the dialog shows with the choice, such as a `Dockerfile` that copies files the drop lacks. */
  readonly note?: string;
  /** Why it cannot run from the browser; the dialog shows it disabled. */
  readonly unavailable?: string;
  readonly afterStorageRepair?: DropCandidate;
  readonly run: (input: DropInput, ops: DropOps) => Promise<DropResult>;
}

export interface DropFormat {
  readonly label: string;
  readonly input: string;
  readonly status: string;
}

export interface DropHandler {
  readonly format?: { label: string; input: string; machine?: boolean };
  readonly plugin: string;
  readonly match: (
    payload: DroppedPayload,
    ctx: MatchContext,
  ) => Promise<readonly DropCandidate[]> | readonly DropCandidate[];
}
