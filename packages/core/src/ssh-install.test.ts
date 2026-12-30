import { expect, it } from "vitest";
import { sshAgainOf, sshAgainSteps, sshFirstOf } from "./ssh-install.ts";

const says = (command: string) => `the SSH CA of kitshn changed: run ${command} again`;

it("gives the command with the program and the data folder that the machine named", () => {
  for (const rest of [
    "kitshn ssh install",
    "/home/sam/.local/bin/kitshn ssh install",
    "kitshn ssh install --data /srv/kitshn",
    "/home/sam/.local/bin/kitshn ssh install --data /home/sam/.local/share/kitshn",
    '/Users/sam/.local/bin/kitshn ssh install --data "/Users/sam/Library/Application Support/kitshn"',
    '"/Users/sam lee/.local/bin/kitshn" ssh install --data "/Users/sam lee/Library/Application Support/kitshn"',
  ])
    expect(sshAgainSteps("studio", sshAgainOf(says(`sudo ${rest}`))!)).toEqual({
      anywhere: `kitshn run studio -- sudo -n ${rest}`,
      there: `sudo ${rest}`,
    });
  const windows = sshAgainOf(says("kitshn ssh install in an administrator PowerShell"));
  expect(sshAgainSteps("studio", windows!)).toEqual({
    anywhere: null,
    there: '& "$env:LOCALAPPDATA\\Programs\\kitshn\\kitshn.exe" ssh install',
  });
});

it("keeps the first setup apart from a key that changed", () => {
  const command = "sudo /home/sam/.local/bin/kitshn ssh install --data /home/sam/.local/share/kitshn";
  const once = `sshd does not trust kitshn yet: run ${command} once`;
  expect(sshFirstOf(once)).toEqual({ command });
  expect(sshAgainOf(once)).toBeNull();
  expect(sshFirstOf(says(command))).toBeNull();
  expect(sshFirstOf("sshd does not trust kitshn yet: run sh -c true once")).toEqual({
    command: "sudo kitshn ssh install",
  });
});

it("shows nothing else that a machine says as a command, and nothing for another problem", () => {
  for (const text of [
    "sudo /bin/true; kitshn ssh install",
    "sudo $(id)/kitshn ssh install",
    "sudo kitshn\n ssh install",
    "sudo /a/kitshn ssh install --data /x; id",
    "sudo /a/kitshn ssh install --data $(id)",
    'sudo /a/kitshn ssh install --data "/x$(id)"',
    'sudo /a/kitshn ssh install --data "/x" /y"',
    "sudo /a/kitshn ssh install --data /x\nid",
    "sudo /a/kitshn ssh install --data x",
    "sudo /a/kitshn ssh install --other /x",
    "sh -c true",
  ])
    expect(sshAgainOf(says(text)), text).toEqual({ command: "sudo kitshn ssh install" });
  for (const text of [undefined, null, "no sshd listens on 127.0.0.1:22", "kitshn sent no SSH CA yet"])
    expect(sshAgainOf(text)).toBeNull();
});
