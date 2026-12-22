import type { UploadNotice } from "../lib/plugin-op.ts";
import { askHref } from "../panels/history.ts";

export function UploadMessage({ notice }: { readonly notice: string | UploadNotice }) {
  if (typeof notice === "string") return notice;
  return (
    <>
      {notice.message}{" "}
      <a className="upload-ask-link" href={askHref(notice.askId)} target="_blank" rel="noreferrer">
        Open the request ↗
      </a>
    </>
  );
}
