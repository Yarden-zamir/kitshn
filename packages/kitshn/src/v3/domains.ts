// The domains of kitshn. `kitshn domains` shows, checks, adds and removes them. `withDomains` lets a command that needs a
// new one ask for it and go on, so nobody has to add it by hand first.
import { isRecord, type NextStep } from "@kitshn/core/client";
import { withApprovals } from "./approval.ts";
import type { CallOptions, OpAnswer, OpClient } from "./client.ts";
import { EXIT, callData, dataOf, safeText, usage } from "./common.ts";
import type { Remote } from "./remote.ts";

const ADD = "domains.add";
type Answers = {
  readonly "domains.list": {
    readonly domains: readonly {
      readonly name: string;
      readonly dependents: readonly string[];
      readonly observed: boolean | null;
    }[];
    readonly available: readonly { readonly name: string; readonly active: boolean }[];
    readonly needs: NextStep | null;
  };
  readonly "domains.check": {
    readonly name: string;
    readonly state: "ready" | "added" | "blocked";
    readonly needs: NextStep | null;
  };
  readonly "domains.add": {
    readonly name: string;
    readonly state: "added" | "already";
    readonly until: number | null;
  };
  readonly "domains.remove": { readonly name: string };
};
const ask = async <K extends keyof Answers>(client: OpClient, name: K, input: object) =>
  (await callData(client, name, input)) as Answers[K];

/** What a person has to do, for a terminal. */
export const stepLines = ({ what, where, next }: NextStep): readonly string[] =>
  [what, `Where: ${where}`, `Then: ${next}`].map(safeText);

/** Until when whoever asked may use the domain. */
const useText = (domain: string, until: unknown) =>
  typeof until === "number"
    ? ` You may use any address in ${domain} until ${new Date(until).toISOString().slice(0, 16)}Z.`
    : "";

/**
 * The same target, for a command that gives something an address. Where its caller may not use the domain, it asks for
 * that and sends the same call again, once for each address that needs one. Without a wait, the command ends with the
 * link of that request.
 */
export function withDomains<R extends Remote>(remote: R): R {
  const { client, io } = remote;
  const adding = withApprovals(remote).client;
  const call = async (name: string, input: unknown, options?: CallOptions): Promise<OpAnswer> => {
    const { requestId: _, ...rest } = options ?? {};
    const asked = new Set<string>();
    let answer = await client.call(name, input, options);
    while (!answer.ok && "error" in answer) {
      const add = answer.error.needs?.call;
      const wanted = JSON.stringify(add?.input);
      // The same one again: the addition did not help.
      if (add?.op !== ADD || asked.has(wanted)) break;
      asked.add(wanted);
      io.err(`kitshn: ${safeText(answer.error.needs!.what)}`);
      const added = dataOf(client, ADD, await adding.call(ADD, add.input, rest));
      if (isRecord(added))
        io.err(
          `kitshn: ${added["state"] === "added" ? "added the domain" : "you may use"} ${safeText(String(added["name"]))}.${useText(safeText(String(added["name"])), added["until"])}`,
        );
      answer = await client.call(name, input, rest);
    }
    return answer;
  };
  return { ...remote, client: { ...client, call: call as OpClient["call"] } };
}

/** `kitshn domains [check|add|remove <domain|address>]`. */
export async function domains(
  { client, io }: Remote,
  [action, wanted]: readonly string[],
  { json }: { readonly json: boolean },
): Promise<number> {
  const print = (data: unknown, lines: readonly string[]) => {
    if (json) io.out(JSON.stringify(data));
    else for (const line of lines) io.out(safeText(line));
    return EXIT.ok;
  };
  if (action === undefined) {
    const data = await ask(client, "domains.list", {});
    return print(data, [
      ...data.domains.map(
        ({ name, dependents, observed }) =>
          `${name}  ${dependents.length === 0 ? "unused" : `used by ${dependents.length}`}${observed === false ? ", not active at Cloudflare" : ""}`,
      ),
      ...data.available.map(
        ({ name, active }) => `${name}  ${active ? "can be added" : "waits for its name servers"}`,
      ),
      ...(data.needs ? stepLines(data.needs) : []),
    ]);
  }
  const name = (wanted ?? usage(`domains ${action} needs a domain.`)).toLowerCase();
  // An address is enough: kitshn finds its domain. The answer names it.
  if (action === "check") {
    const data = await ask(client, "domains.check", { hostname: name });
    print(
      data,
      data.needs
        ? stepLines(data.needs)
        : [`${data.name}  ${data.state === "added" ? "is a domain of kitshn" : "can be added"}`],
    );
    return data.needs ? EXIT.failed : EXIT.ok;
  }
  if (action === "add") {
    const data = await ask(client, ADD, { hostname: name });
    return print(data, [
      data.state === "added"
        ? `Added ${data.name}.${useText(data.name, data.until)}`
        : `kitshn has ${data.name} already.${useText(data.name, data.until)}`,
    ]);
  }
  if (action === "remove") {
    const data = await ask(client, "domains.remove", { name });
    return print(data, [`Removed ${data.name}. It stays at Cloudflare.`]);
  }
  return usage("domains takes check, add or remove.");
}
