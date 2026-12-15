// The path rule of a site: the `files` plugin checks each path that it stores, and the map checks a drop before it
// makes a card. Pure, so the UI imports it with no `effect`.

/** A relative path of a site: no empty, `.` or `..` segment, no backslash and no control character. */
export const isRelativePath = (path: string) =>
  path.length > 0 &&
  path.length <= 512 &&
  ![...path].some((char) => char === "\\" || char.charCodeAt(0) < 0x20 || char === "\u007f") &&
  !path.split("/").some((segment) => segment === "" || segment === "." || segment === "..");
/**
 * K-805, K-1129: a dot file or folder is never part of a site, from the CLI or the browser: `.git` holds the checkout
 * token, and `.env` holds secrets.
 */
export const isHiddenName = (name: string) => name.startsWith(".");
