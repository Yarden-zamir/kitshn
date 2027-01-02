# Give a program its own access

This is for a script or service that calls kitshn by itself, after your login or the thread of an agent has ended. Look first whether you need it:

- A page or an app uses [hooks and events](events.md).
- Work at fixed times on a machine is [an Action with a schedule](actions.md).
- A GitHub workflow signs in with OIDC.

None of these needs a token.

Each of the three calls can ask an owner. `--wait-for-approval` waits up to 5 minutes for the answer, or as many seconds as you put after it.

## 1. Make a group

Make a group only for this program, and keep the `memberId` that it prints:

```sh
kitshn op member.set '{"memberId":null,"kind":"set","name":"Report script"}' --wait-for-approval
```

## 2. Share what the program needs

Share only that, with the group. This works also if you do not see the group:

```sh
kitshn access grant <card> <group ID> --level use --op action.report --until 2099-01-01 --wait-for-approval
```

## 3. Write a token to a file

Save this as `token.mjs`:

```js
// node token.mjs <name> <group ID> <new file>
import { execFileSync } from "node:child_process";
import { openSync, writeFileSync } from "node:fs";

const [name, memberSetId, path] = process.argv.slice(2);
const server = process.env.KITSHN_SERVER;
if (!name || !memberSetId || !path || !server)
  throw Error("Set KITSHN_SERVER. Then name the token, the group ID and a new file.");
// First, because the code works only once. Only you can read the file.
const file = openSync(path, "wx", 0o600);
const input = JSON.stringify({ name, memberSetId });
const call = ["op", "device.invite", input, "--wait-for-approval"];
const { code } = JSON.parse(execFileSync("kitshn", call, { stdio: ["inherit", "pipe", "inherit"] }));
const answer = await fetch(new URL("/join/device", server), {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ code }),
});
if (!answer.ok) throw Error(`kitshn made no token: ${answer.status} ${await answer.text()}`);
const { memberId, serviceToken } = await answer.json();
const token = `${serviceToken.clientId}:${serviceToken.clientSecret}`;
writeFileSync(file, JSON.stringify({ memberId, token }));
console.log(`Wrote the token of Member ${memberId} to ${path}.`);
```

```sh
export KITSHN_SERVER=https://kitshn.example.com
node token.mjs "Report script" <group ID> report-token.json
```

- 🔴 **Never leave out the group.** Without `memberSetId` the token joins the group that holds you, and can do what that group can.
- **Code and token show nowhere,** neither in a chat nor in a log. Keep it so. The code is good for 15 minutes and for one try. If the script fails, delete the file and run it again.
- **On Windows** the file has the rights of its folder, so choose one that only your user can read. If you set rights with `icacls`, name the user by SID, such as `icacls <file> /grant *S-1-5-21-...:F`. A name can also mean the computer.

## 4. Use it

Give the token only to that program, and check who it is. `KITSHN_ATTEST` and `KITSHN_ATTEST_FILE` must not be set there:

```sh
KITSHN_TOKEN=$(jq -r .token report-token.json) kitshn whoami
```

The token lives one year. Then make a new one in the same group. To end it earlier, use the `memberId` from the file: `kitshn op device.revoke '{"memberId":"<memberId>"}'`.
