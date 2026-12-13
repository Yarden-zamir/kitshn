import { RECEIPT_TTL, type CardId, type OpInput } from "@kitshn/core";
import { ICON_LIMIT, iconType } from "kitshn/icon";
import type { StoredBlob } from "../db/store.ts";

type Upload = OpInput<"card.stage_icon">;

/** Check the container and its signature. The browser decodes the pixels. */
export function iconBytes({ contentType, base64 }: Upload): ArrayBuffer | null {
  if (base64.length > 4 * Math.ceil(ICON_LIMIT / 3)) return null;
  let binary: string;
  try {
    binary = atob(base64);
  } catch {
    return null;
  }
  if (binary.length > ICON_LIMIT || btoa(binary) !== base64) return null;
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
    case "image/jpeg": {
      // A frame header must precede the first scan and contain nonzero dimensions.
      const frame = binary.search(/\xff[\xc0-\xc3\xc5-\xc7\xc9-\xcb\xcd-\xcf]/);
      if (
        frame < 2 ||
        frame + 10 >= bytes.length ||
        !view.getUint16(frame + 5) ||
        !view.getUint16(frame + 7) ||
        binary.indexOf("\xff\xda", frame + 10) < 0 ||
        !binary.endsWith("\xff\xd9")
      )
        return null;
      break;
    }
    case "image/webp":
      if (
        view.getUint32(4, true) + 8 !== bytes.length ||
        bytes.length <= 30 ||
        view.getUint32(16, true) + 20 > bytes.length ||
        !["VP8 ", "VP8L", "VP8X"].includes(binary.slice(12, 16)) ||
        (!binary.includes("VP8 ") && !binary.includes("VP8L"))
      )
        return null;
      break;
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
