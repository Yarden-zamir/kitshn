// Drag-and-drop file upload with a local preview before the upload starts.
import { useEffect, useRef, useState } from "react";
import { uploadNotice, type UploadNotice } from "../lib/plugin-op.ts";
import { UploadMessage } from "../rooms/UploadMessage.tsx";
import { Button } from "../primitives/Button.tsx";
import { cx } from "../primitives/cx.ts";
import { Tag } from "../primitives/Tag.tsx";
import { useHold } from "../lib/reload.ts";

/** Text files up to this size preview inline. */
export const TEXT_PREVIEW_BYTES = 256 * 1024;

type Preview =
  | { readonly kind: "media"; readonly media: "image" | "video" | "audio"; readonly url: string }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "none" };

type Upload =
  | { readonly status: "idle" }
  | { readonly status: "sending" }
  | { readonly status: "done" }
  | { readonly status: "failed"; readonly message: string | UploadNotice };

const MEDIA = ["image", "video", "audio"] as const;
const isText = (file: File) =>
  file.type.startsWith("text/") || ["application/json", "image/svg+xml"].includes(file.type);

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"] as const;
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

export interface FileViewerProps {
  readonly frontPage?: boolean;
  /** null: this card cannot take uploads yet; the viewer still previews. */
  readonly onUpload: ((file: File) => Promise<void>) | null;
}

export function FileViewer({ onUpload, frontPage = false }: FileViewerProps) {
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<Preview>({ kind: "none" });
  const [upload, setUpload] = useState<Upload>({ status: "idle" });
  const [over, setOver] = useState(false);
  useHold(file !== null && upload.status !== "done");
  const input = useRef<HTMLInputElement>(null);
  const latest = useRef<File | null>(null);

  useEffect(() => {
    if (preview.kind !== "media") return;
    return () => URL.revokeObjectURL(preview.url);
  }, [preview]);

  const pick = (next: File | undefined) => {
    if (!next || upload.status === "sending") return;
    latest.current = next;
    setPreview({ kind: "none" });
    if (frontPage && !/\.html?$/i.test(next.name)) {
      setFile(null);
      setUpload({ status: "failed", message: "Choose an HTML file for the front page." });
      return;
    }
    setFile(next);
    setUpload({ status: "idle" });
    const media = MEDIA.find((kind) => next.type.startsWith(`${kind}/`) && next.type !== "image/svg+xml");
    if (media) setPreview({ kind: "media", media, url: URL.createObjectURL(next) });
    else if ((frontPage || isText(next)) && next.size <= TEXT_PREVIEW_BYTES)
      void next.text().then(
        (text) => {
          if (latest.current === next) setPreview({ kind: "text", text });
        },
        () => {},
      );
    else setPreview({ kind: "none" });
  };

  const send = async () => {
    if (!file || !onUpload || upload.status === "sending") return;
    setUpload({ status: "sending" });
    try {
      await onUpload(file);
      setUpload({ status: "done" });
    } catch (error) {
      setUpload({
        status: "failed",
        message: uploadNotice(error) ?? (error instanceof Error ? error.message : String(error)),
      });
    }
  };

  return (
    <section className="files" aria-label="File upload">
      {frontPage && (
        <p>Replace index.html on this site. The address, access and other files stay the same.</p>
      )}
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
          pick(event.dataTransfer.files[0]);
        }}
      >
        <span>{frontPage ? "Drop an HTML file here" : "Drop a file here"}</span>
        <Button size="sm" disabled={upload.status === "sending"} onClick={() => input.current?.click()}>
          Choose file
        </Button>
        <input
          ref={input}
          type="file"
          accept={frontPage ? ".html,.htm" : undefined}
          className="sr-only"
          tabIndex={-1}
          aria-hidden="true"
          onChange={(event) => {
            pick(event.target.files?.[0]);
            event.target.value = "";
          }}
        />
      </div>
      {upload.status === "failed" && (
        <p role="alert" className="field-error">
          <UploadMessage notice={upload.message} />
        </p>
      )}
      {file && (
        <div className="file-card">
          <div className="file-meta">
            <strong className="clip">{file.name}</strong>
            <span className="mono muted">
              {formatBytes(file.size)} · {file.type || "unknown type"}
            </span>
            {upload.status === "done" && <Tag tone="green">UPLOADED</Tag>}
            {upload.status === "failed" && <Tag tone="coral">FAILED</Tag>}
          </div>
          {preview.kind === "media" && preview.media === "image" && (
            <img className="file-preview" src={preview.url} alt={`Preview of ${file.name}`} />
          )}
          {preview.kind === "media" && preview.media === "video" && (
            <video className="file-preview" src={preview.url} controls />
          )}
          {preview.kind === "media" && preview.media === "audio" && <audio src={preview.url} controls />}
          {preview.kind === "text" && <pre className="file-text mono">{preview.text}</pre>}
          {preview.kind === "none" && <p className="muted">No preview for this type.</p>}
          {onUpload ? (
            <Button variant="primary" disabled={upload.status === "sending"} onClick={() => void send()}>
              {upload.status === "sending" ? "Uploading…" : frontPage ? "Replace index.html" : "Upload"}
            </Button>
          ) : (
            <p className="muted">Uploads arrive with the files plugin.</p>
          )}
        </div>
      )}
    </section>
  );
}
