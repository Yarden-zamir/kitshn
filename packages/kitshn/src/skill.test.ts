import { describe, expect, it } from "vitest";
import { fetchSkill, repoSkill, showSkill, skillText, skillVersion, versionedSkill } from "./skill.ts";

describe("kitshn skill text (K-618)", () => {
  it("keeps the front matter first and names the release and the update on the next line", () => {
    const copy = versionedSkill(skillText(), "abcdef123456");
    expect(copy.startsWith("---\nname: kitshn\n")).toBe(true);
    expect(copy).toContain(
      "\n---\n<!-- kitshn edge-abcdef123456. Update it with: kitshn skill install -->\n",
    );
    expect(skillVersion(copy)).toBe("abcdef123456");
    expect(skillVersion(skillText())).toBeNull();
    expect(() => versionedSkill("# no front matter\n", "x")).toThrow("front matter");
  });

  it("gives a repo only the front matter and the way to the guide", () => {
    const pointer = repoSkill(skillText());
    const front = skillText().slice(0, skillText().indexOf("\n---\n", 4));
    expect(pointer.startsWith(front + "\n---\n")).toBe(true);
    expect(pointer.slice(front.length)).toContain("Run `kitshn skill show`");
    expect(skillVersion(pointer)).toBeNull();
    expect(pointer.length).toBeLessThan(front.length + 400);
  });
});

it("uses the installation without credentials and gives terminal readers runnable links", async () => {
  const text = await showSkill(
    "machines",
    "https://kit.example",
    skillText,
    () => {},
    async (url, init) => {
      expect(url.href).toBe("https://kit.example/join/skill/machines.md");
      expect(init).toMatchObject({ credentials: "omit", redirect: "error" });
      expect(init.headers).toBeUndefined();
      return new Response("# New\n[commands](remote.md#run)", {
        headers: { "content-type": "text/markdown", "x-kitshn-version": "abc" },
      });
    },
  );
  expect(text).toBe("# New\ncommands (`kitshn skill show remote`, #run)");
});

it("warns before using a packaged guide offline and rejects path operands and non-guides", async () => {
  const warnings: string[] = [];
  const offline = async () => {
    throw new Error("offline");
  };
  const show = (name: string) =>
    showSkill(name, "https://kit.example", skillText, (line) => warnings.push(line), offline);
  expect(await show("machines")).toContain("kitshn skill show remote");
  expect(warnings).toHaveLength(1);
  await expect(show("../machines")).rejects.toThrow("Use kitshn skill show");
  expect(warnings).toHaveLength(1);
  await expect(show("missing")).rejects.toThrow("Unknown guide");
  for (const body of ["<html>", skillText().repeat(2)]) {
    await expect(
      fetchSkill(
        "https://kit.example",
        undefined,
        async () =>
          new Response(body, { headers: { "content-type": "text/markdown", "x-kitshn-version": "abc" } }),
      ),
    ).rejects.toThrow("invalid guide");
  }
});
