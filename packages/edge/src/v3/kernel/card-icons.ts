import {
  CARD_ICON_MAX_BYTES,
  parseCardIcon,
  RECEIPT_TTL,
  suppliedIcon,
  type CardId,
  type OpInput,
} from "@kitshn/core";
import { iconType } from "kitshn/icon";
import { getCard, type StoredBlob } from "../db/store.ts";

type Upload = OpInput<"card.stage_icon">;

/** A marker inside a comment or EXIF thumbnail does not describe the main image. */
function jpegFrame(view: DataView): boolean {
  let frame = false;
  let offset = 2;
  if (view.getUint16(view.byteLength - 2) !== 0xffd9) return false;
  while (offset + 4 <= view.byteLength - 2) {
    if (view.getUint8(offset++) !== 0xff) return false;
    while (offset < view.byteLength - 2 && view.getUint8(offset) === 0xff) offset++;
    const marker = view.getUint8(offset++);
    if (marker === 1 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > view.byteLength - 2) return false;
    const length = view.getUint16(offset);
    if (length < 2 || offset + length > view.byteLength - 2) return false;
    if (marker === 0xda) return frame && length >= 8 && offset + length < view.byteLength - 2;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (length < 11 || !view.getUint16(offset + 3) || !view.getUint16(offset + 5)) return false;
      frame = true;
    }
    offset += length;
  }
  return false;
}

/** RIFF pads odd chunks. Only an animation frame can contain another set of image chunks. */
function webpImage(binary: string, view: DataView, start: number, end: number): boolean {
  const inFrame = start !== 12;
  let image = false;
  for (let offset = start; offset < end;) {
    const data = offset + 8;
    if (data > end) return false;
    const tag = binary.slice(offset, offset + 4);
    const size = view.getUint32(offset + 4, true);
    const next = data + size + (size % 2);
    if (next > end) return false;
    if (tag === "VP8 ") {
      if (size < 10 || !binary.startsWith("\x9d\x01\x2a", data + 3)) return false;
      image = true;
    } else if (tag === "VP8L") {
      if (size < 6 || view.getUint8(data) !== 0x2f) return false;
      image = true;
    } else if (tag === "VP8X") {
      if (inFrame || offset !== start || size !== 10) return false;
    } else if (!inFrame && offset === start) return false;
    else if (tag === "ANMF") {
      if (inFrame || size < 16 || !webpImage(binary, view, data + 16, data + size)) return false;
      image = true;
    }
    offset = next;
  }
  return image;
}

/** Check the container and its signature. The browser decodes the pixels. */
export function iconBytes({ contentType, base64 }: Upload): ArrayBuffer | null {
  if (base64.length > 4 * Math.ceil(CARD_ICON_MAX_BYTES / 3)) return null;
  let binary: string;
  try {
    binary = atob(base64);
  } catch {
    return null;
  }
  if (binary.length > CARD_ICON_MAX_BYTES || btoa(binary) !== base64) return null;
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  if (iconType(bytes) !== contentType) return null;
  const view = new DataView(bytes.buffer);
  switch (contentType) {
    case "image/png":
      if (
        bytes.length < 57 ||
        view.getUint32(8) !== 13 ||
        binary.slice(12, 16) !== "IHDR" ||
        !view.getUint32(16) ||
        !view.getUint32(20) ||
        !binary.includes("IDAT", 33) ||
        binary.slice(-8, -4) !== "IEND"
      )
        return null;
      break;
    case "image/jpeg":
      if (!jpegFrame(view)) return null;
      break;
    case "image/webp": {
      if (bytes.length < 26 || view.getUint32(4, true) + 8 !== bytes.length) return null;
      if (!webpImage(binary, view, 12, bytes.length)) return null;
      break;
    }
  }
  return bytes.buffer;
}

// Bound drafts and History together. Never evict a selected image or break Undo to admit an upload.
const PER_CARD = 64;
const TOTAL = 512;
function full(sql: SqlStorage, cardId: CardId) {
  return (
    sql.exec("SELECT 1 FROM card_icons WHERE card_id=? LIMIT 1 OFFSET ?", cardId, PER_CARD - 1).toArray()
      .length > 0 || sql.exec("SELECT 1 FROM card_icons LIMIT 1 OFFSET ?", TOTAL - 1).toArray().length > 0
  );
}

/** Run in the receipt transaction. Only scan History under storage pressure. */
export function stageIcon(sql: SqlStorage, { cardId, contentType }: Upload, bytes: ArrayBuffer, now: number) {
  if (full(sql, cardId)) {
    sql.exec(
      `DELETE FROM card_icons WHERE staged_at < ? AND id NOT IN (
        SELECT icon FROM cards WHERE icon IS NOT NULL
        UNION SELECT json_extract(p.value, '$.before.icon') FROM changes c, json_each(c.patch) p
          WHERE json_extract(p.value, '$.table') = 'cards' AND json_extract(p.value, '$.before.icon') IS NOT NULL
      )`,
      now - RECEIPT_TTL,
    );
    if (full(sql, cardId)) return null;
  }
  const icon = "image:" + crypto.randomUUID();
  sql.exec(
    "INSERT INTO card_icons(id,card_id,staged_at,content_type,bytes) VALUES (?,?,?,?,?)",
    icon,
    cardId,
    now,
    contentType,
    bytes,
  );
  return { icon };
}

export function hasCardIcon(sql: SqlStorage, cardId: CardId, icon: string) {
  return sql.exec("SELECT 1 FROM card_icons WHERE id=? AND card_id=?", icon, cardId).toArray().length > 0;
}

export function cardIcon(sql: SqlStorage, cardId: CardId, icon: string): StoredBlob | null {
  return (
    sql
      .exec<{ id: string; contentType: Upload["contentType"]; bytes: ArrayBuffer }>(
        "SELECT id, content_type AS contentType, bytes FROM card_icons WHERE id=? AND card_id=?",
        icon,
        cardId,
      )
      .toArray()[0] ?? null
  );
}

/** Why this card cannot show this icon now, or null. */
export function iconProblem(sql: SqlStorage, cardId: CardId, icon: string): string | null {
  const choice = parseCardIcon(icon);
  const card = getCard(sql, cardId);
  if (choice?.kind === "cap" && !(card && suppliedIcon(card, choice.key)))
    return "This capability no longer supplies an icon.";
  return icon.startsWith("image:") && !hasCardIcon(sql, cardId, icon)
    ? "Stage this image for this card first."
    : null;
}
