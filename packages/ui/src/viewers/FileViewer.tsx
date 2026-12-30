// A new version of a page: choose or drop a file or a folder, look at it, then publish exactly that.
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { storageText } from "@kitshn/core/client";
import { mapRequestWatcher } from "../lib/map-requests.ts";
import { uploadNotice, type UploadNotice } from "../lib/plugin-op.ts";
import { useHold } from "../lib/reload.ts";
import { Button } from "../primitives/Button.tsx";
import { cx } from "../primitives/cx.ts";
import { Tag } from "../primitives/Tag.tsx";
import type { DropPaused, SitePage } from "../rooms/drop/deploy.ts";
import { takeDataTransfer, type TakenDrop } from "../rooms/drop/take.ts";
import type { DropResult } from "../rooms/drop/types.ts";
import { UploadMessage } from "../rooms/UploadMessage.tsx";

/** Text files up to this size preview inline. */
export const TEXT_PREVIEW_BYTES = 256 * 1024;
/** A version with more files names only the first ones. */
const SHOWN_FILES = 8;

type Preview =
  | { readonly kind: "media"; readonly media: "image" | "video" | "audio"; readonly url: string }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "none" };

type Upload =
  | { readonly status: "idle" }
  | { readonly status: "sending" }
  | { readonly status: "done"; readonly notice: string | undefined }
  | { readonly status: "failed"; readonly message: string | UploadNotice; readonly paused?: DropPaused };

const MEDIA = ["image", "video", "audio"] as const;
const isText = (type: string) =>
  type.startsWith("text/") || /^(application\/json|image\/svg\+xml)\b/.test(type);
const isPaused = (error: unknown): error is DropPaused => error instanceof Error && "check" in error;

export interface FileViewerProps {
  /** The title of the card, for a page that kitshn makes from markdown. */
  readonly title: string;
  /** The version that is live now, or null for none. */
  readonly live: string | null;
  /** `live` is the version that was there when the person chose the files. */
  readonly onUpload: (pages: readonly SitePage[], live: string | null) => Promise<DropResult>;
}

export function FileViewer({ title, live, onUpload }: FileViewerProps) {
  const [seen, setSeen] = useState(live);
  const [pages, setPages] = useState<readonly SitePage[]>([]);
  const [preview, setPreview] = useState<Preview>({ kind: "none" });
  const [upload, setUpload] = useState<Upload>({ status: "idle" });
  const [over, setOver] = useState(false);
  useHold(pages.length > 0 && upload.status !== "done");
  const file = useRef<HTMLInputElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const latest = useRef<TakenDrop | null>(null);
  const sending = upload.status === "sending";
  const paused = upload.status === "failed" ? upload.paused : undefined;

  useEffect(() => {
    if (preview.kind !== "media") return;
    return () => URL.revokeObjectURL(preview.url);
  }, [preview]);

  const failed = (error: unknown) =>
    setUpload({
      status: "failed",
      message: uploadNotice(error) ?? (error instanceof Error ? error.message : String(error)),
      ...(isPaused(error) && { paused: error }),
    });

  const pick = async (taken: TakenDrop) => {
    if (sending) return;
    latest.current = taken;
    setSeen(live);
    setPages([]);
    setPreview({ kind: "none" });
    setUpload({ status: "idle" });
    try {
      const drop = await import("../rooms/drop/pipeline.ts");
      const next = await drop.versionPages(await drop.normalizeTaken(taken), title);
      const [one] = next;
      const { type, data } = one!;
      const media = next.length === 1 && MEDIA.find((kind) => type.startsWith(`${kind}/`) && !isText(type));
      const text =
        next.length === 1 && isText(type) && data.size <= TEXT_PREVIEW_BYTES && (await data.text());
      if (latest.current !== taken) return;
      setPages(next);
      if (media) setPreview({ kind: "media", media, url: URL.createObjectURL(data) });
      else if (text !== false) setPreview({ kind: "text", text });
    } catch (error) {
      if (latest.current === taken) failed(error);
    }
  };

  const send = async () => {
    if (sending) return;
    setUpload({ status: "sending" });
    try {
      const { notice } = await (paused ? paused.check() : onUpload(pages, seen));
      setUpload({ status: "done", notice });
    } catch (error) {
      failed(error);
    }
  };

  const waitsFor = paused?.askId;
  /** The request whose approval this went on with already. If it still waits, only the person tries again. */
  const tried = useRef<string>(undefined);
  const goOn = useEffectEvent((askId: string) => {
    if (tried.current === askId) return;
    tried.current = askId;
    void send();
  });
  useEffect(() => {
    if (!waitsFor) return;
    return mapRequestWatcher()?.(waitsFor, {
      retry: null,
      reader: {
        waits: () => {},
        ready: () => goOn(waitsFor),
        closed: () =>
          setUpload({
            status: "failed",
            message: "The request ended without all approvals. Nothing changed.",
          }),
        lost: () => {},
      },
    });
  }, [waitsFor]);

  const picker = (label: string) =>
    ({
      type: "file",
      className: "sr-only",
      tabIndex: -1,
      "aria-hidden": true,
      "aria-label": label,
      onChange: (event) => {
        const looseFiles = Array.from(event.target.files ?? []);
        event.target.value = "";
        if (looseFiles.length) void pick({ entries: [], looseFiles, uriList: "", plain: "" });
      },
    }) satisfies React.InputHTMLAttributes<HTMLInputElement>;
  const size = pages.reduce((sum, { data }) => sum + data.size, 0);
  const more = pages.length - SHOWN_FILES;

  return (
    <section className="files" aria-label="New version">
      <span className="label">New version</span>
      <p className="files-hint">
        A new version holds exactly the files that you choose. Files that you leave out go offline. The
        address and the access stay.
      </p>
      <div
        className={cx("drop", over && "over")}
        onDragOver={(event) => {
          event.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(event) => {
          event.preventDefault();
          setOver(false);
          void pick(takeDataTransfer(event.dataTransfer));
        }}
      >
        <span>Drop a file or folder here</span>
        <span className="file-pick">
          <Button size="sm" disabled={sending} onClick={() => file.current?.click()}>
            Choose file
          </Button>
          <Button size="sm" disabled={sending} onClick={() => folder.current?.click()}>
            Choose folder
          </Button>
        </span>
        <input {...picker("New version from a file")} ref={file} />
        <input {...picker("New version from a folder")} ref={folder} webkitdirectory="" />
      </div>
      {upload.status === "failed" && (
        <p role={paused ? "status" : "alert"} className={paused ? "muted" : "field-error"}>
          <UploadMessage notice={upload.message} />
        </p>
      )}
      {pages.length > 0 && (
        <div className="file-card">
          <div className="file-meta">
            <strong className="clip">{pages.length === 1 ? pages[0]!.path : `${pages.length} files`}</strong>
            <span className="mono muted">
              {storageText(size)}
              {pages.length === 1 && ` · ${pages[0]!.type}`}
            </span>
            {upload.status === "done" && <Tag tone="green">PUBLISHED</Tag>}
            {upload.status === "failed" && !paused && <Tag tone="coral">FAILED</Tag>}
          </div>
          {pages.length > 1 && (
            <ul className="file-text mono" aria-label="Files of this version">
              {pages.slice(0, SHOWN_FILES).map(({ path }) => (
                <li key={path}>{path}</li>
              ))}
              {more > 0 && <li>and {more} more</li>}
            </ul>
          )}
          {preview.kind === "media" && preview.media === "image" && (
            <img className="file-preview" src={preview.url} alt={`Preview of ${pages[0]!.path}`} />
          )}
          {preview.kind === "media" && preview.media === "video" && (
            <video className="file-preview" src={preview.url} controls />
          )}
          {preview.kind === "media" && preview.media === "audio" && <audio src={preview.url} controls />}
          {preview.kind === "text" && <pre className="file-text mono">{preview.text}</pre>}
          {preview.kind === "none" && pages.length === 1 && (
            <p className="muted">No preview for this type.</p>
          )}
          {upload.status === "done" && upload.notice && (
            <p role="status" className="muted">
              {upload.notice}
            </p>
          )}
          {upload.status !== "done" && (
            <Button variant="primary" disabled={sending} onClick={() => void send()}>
              {sending
                ? "Publishing…"
                : paused
                  ? paused.askId
                    ? "Check approval"
                    : "Try again"
                  : "Publish new version"}
            </Button>
          )}
        </div>
      )}
    </section>
  );
}
