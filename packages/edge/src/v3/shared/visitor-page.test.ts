import { describe, expect, it } from "vitest";
import { forVisitor, pages, visitorHtml } from "./visitor-page.ts";

const url = new URL("https://notes.example.com/a?b=1");
const plain = () =>
  new Response("Not now.", {
    status: 503,
    headers: { "content-type": "text/plain", "content-length": "8", "retry-after": "5" },
  });
const open = (accept: string | null, method = "GET") =>
  forVisitor(
    new Request(url, { method, headers: accept === null ? {} : { accept } }),
    plain(),
    pages.broken(),
  );

describe("an answer that opens nothing", () => {
  it("is a page for a browser, with the status and the headers of the short text", async () => {
    const page = open("text/html,application/xhtml+xml,*/*;q=0.8");
    expect(page.status).toBe(503);
    expect(Object.fromEntries(page.headers)).toMatchObject({
      "content-type": "text/html; charset=utf-8",
      "retry-after": "5",
      "cache-control": "no-store",
      "x-kitshn-page": "broken",
      vary: "Accept, Sec-Fetch-Mode, Sec-Fetch-Dest",
    });
    expect(page.headers.has("content-length")).toBe(false);
    expect(await page.text()).toContain("Not available right now");
    expect(await open("text/html", "HEAD").text()).toBe("");
  });

  it.each([
    [null, "GET"],
    ["*/*", "GET"],
    ["application/json", "GET"],
    ["text/html", "POST"],
  ])("stays the short text for Accept %s of a %s", async (accept, method) => {
    const answer = open(accept, method);
    expect([answer.status, await answer.text()]).toEqual([503, "Not now."]);
    expect(answer.headers.get("content-type")).toBe("text/plain");
    expect(answer.headers.has("x-kitshn-page")).toBe(false);
  });

  it("believes the fetch metadata of a browser before its Accept header", () => {
    const kind = (mode: string, dest: string, accept: string) =>
      forVisitor(
        new Request(url, { headers: { accept, "sec-fetch-mode": mode, "sec-fetch-dest": dest } }),
        plain(),
        pages.broken(),
      ).headers.get("x-kitshn-page");
    expect(kind("cors", "empty", "text/html")).toBeNull();
    expect(kind("no-cors", "image", "text/html")).toBeNull();
    expect(kind("navigate", "document", "*/*")).toBe("broken");
  });

  it("is kept by no cache and is no download, whatever the Site says about its own files", () => {
    const headers = {
      "cache-control": "public, max-age=31536000",
      "cdn-cache-control": "max-age=60",
      "content-disposition": "attachment",
      "x-frame-options": "DENY",
    };
    const page = (accept: string) =>
      Object.fromEntries(
        forVisitor(
          new Request(url, { headers: { accept } }),
          new Response("", { headers }),
          pages.missing(true),
        ).headers,
      );
    expect(page("*/*")).toMatchObject(headers);
    const shown = page("text/html");
    expect(shown).toMatchObject({ "cache-control": "no-store", "x-frame-options": "DENY" });
    expect(shown).not.toHaveProperty("cdn-cache-control");
    expect(shown).not.toHaveProperty("content-disposition");
  });

  it("loads nothing from elsewhere and runs no script", () => {
    for (const page of [
      pages.private(url, "dana@example.com"),
      pages.oldLogin(url, null),
      pages.empty(null),
      pages.offline(),
    ]) {
      const html = visitorHtml(url.hostname, page);
      expect(html).not.toMatch(/<script|@import|url\(|\son\w+=|(?:src|href)="https?:/);
    }
  });

  it("writes text of others as text", () => {
    const html = visitorHtml('a"><b>', pages.private(url, "<i>@example.com"));
    expect(html).not.toMatch(/<b>"|<i>@/);
    expect(html).toContain("&lt;i&gt;@example.com");
  });
});

describe("the ways on from a private address", () => {
  const html = (...given: Parameters<typeof pages.private>) =>
    visitorHtml(url.hostname, pages.private(...given));

  it("names the account of the visitor and comes back after another login", () => {
    expect(html(url, "dana@example.com")).toContain("Signed in as <b>dana@example.com</b>");
    expect(html(url, "dana@example.com")).toContain('href="/_kitshn/logout?next=%2Fa%3Fb%3D1"');
    expect(html(url, "dana@example.com", { how: "access" })).toContain(
      'href="/cdn-cgi/access/logout?returnTo=https%3A%2F%2Fnotes.example.com%2Fa%3Fb%3D1"',
    );
  });

  it("offers the login also on a path that starts with two slashes", () => {
    const odd = new URL("https://notes.example.com//a");
    expect(html(odd, "dana@example.com")).toContain('href="/_kitshn/logout?next=%2Fa"');
  });

  it("offers a login only where one can help", () => {
    expect(html(url, null)).not.toMatch(/Signed in as|logout/);
    expect(html(url, null, { stale: true })).toMatch(/logout\?next=[^>]+>Sign in</);
    expect(html(url, "dana@example.com", { how: "none" })).not.toContain("logout");
  });

  it("splits the command of a publisher from its sentence", () => {
    const page = pages.empty("Publish one with: kitshn publish <file or folder> --to a.example.com");
    expect(page.says).toBe("No file has arrived yet. Publish one with:");
    expect(page.command).toBe("kitshn publish <file or folder> --to a.example.com");
    expect(pages.empty("Deploy it from its project.").command).toBeUndefined();
  });
});
