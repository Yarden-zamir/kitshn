import { expect, it } from "vitest";
import { sshAgainOf, sshAgainSteps } from "./ssh-install.ts";

const says = (command: string) => `the SSH CA of kitshn changed: run ${command} again`;

it("gives the command with the program that the machine named", () => {
  for (const program of [
    "kitshn",
    "/home/sam/.local/bin/kitshn",
    "/Users/sam/.local/bin/kitshn",
    '"/Users/sam lee/.local/bin/kitshn"',
  ])
    expect(sshAgainSteps("studio", sshAgainOf(says(`sudo ${program} ssh install`))!)).toEqual({
      anywhere: `kitshn run studio -- sudo -n ${program} ssh install`,
      there: `sudo ${program} ssh install`,
    });
  const windows = sshAgainOf(says("kitshn ssh install in an administrator PowerShell"));
  expect(sshAgainSteps("studio", windows!)).toEqual({
    anywhere: null,
    there: '& "$env:LOCALAPPDATA\\Programs\\kitshn\\kitshn.exe" ssh install',
  });
});

it("shows nothing else that a machine says as a command, and nothing for another problem", () => {
  for (const text of [
    "sudo /bin/true; kitshn ssh install",
    "sudo $(id)/kitshn ssh install",
    "sudo kitshn\n ssh install",
    "sudo /a/kitshn ssh install --data /x",
    "sh -c true",
  ])
    expect(sshAgainOf(says(text)), text).toEqual({ command: "sudo kitshn ssh install" });
  for (const text of [undefined, null, "no sshd listens on 127.0.0.1:22", "kitshn sent no SSH CA yet"])
    expect(sshAgainOf(text)).toBeNull();
});
