import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { Ran } from "./run.ts";
import { tempFolder } from "./testkit.ts";
import { deleteVaultCopies } from "./vault-copies.ts";

const ACCOUNT = "ab".repeat(20);

function copies() {
  const folder = join(tempFolder(), "vault-cache");
  mkdirSync(folder);
  writeFileSync(join(folder, `${ACCOUNT}.bin`), "sealed values");
  writeFileSync(join(folder, `${ACCOUNT}.bin.12.tmp`), "sealed values");
  const commands: string[] = [];
  const answer: { ran: Partial<Ran> } = { ran: {} };
  const clean = (platform: NodeJS.Platform) =>
    deleteVaultCopies(
      folder,
      {
        async run(argv) {
          commands.push(argv.join(" "));
          return { code: 0, stdout: "", stderr: "", ...answer.ran };
        },
      },
      () => {},
      platform,
    );
  return { folder, commands, answer, clean };
}

it.each([
  ["darwin", [`security delete-generic-password -s kitshn-vault-cache -a ${ACCOUNT}`]],
  ["linux", [`secret-tool clear service kitshn-vault-cache account ${ACCOUNT}`]],
  ["win32", []],
] as const)("deletes the copies of a vault and their key on %s, once", async (platform, commands) => {
  const box = copies();
  await box.clean(platform);
  await box.clean(platform);
  expect(existsSync(box.folder)).toBe(false);
  expect(box.commands).toEqual(commands);
});

it("deletes the values at once where the keychain is locked, and its entry at a later start", async () => {
  const box = copies();
  box.answer.ran = { code: 36, stderr: "User interaction is not allowed." };
  await box.clean("darwin");
  expect(readFileSync(join(box.folder, `${ACCOUNT}.bin`), "utf8")).toBe("");
  box.answer.ran = { code: 44 };
  await box.clean("darwin");
  expect(existsSync(box.folder)).toBe(false);
});
