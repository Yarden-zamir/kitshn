// Whom this page shows as signed in. The login is a cookie of the whole browser, so another tab can change it. Each call
// names the person, and kitshn refuses it for anybody else.
import { VIEWER_HEADER, type MemberId } from "@kitshn/core/client";

let viewer: MemberId | null = null;

/** The first map decides. A page never goes on as somebody else before it loads again. */
export const pageViewer = (loaded: MemberId): void => {
  viewer ??= loaded;
};
export const viewerHeader = (): Readonly<Record<string, string>> =>
  viewer === null ? {} : { [VIEWER_HEADER]: viewer };

/** For tests: a fresh page. */
export const resetPageViewer = () => {
  viewer = null;
};
