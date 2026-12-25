// What the plugins of the machines serve (`PluginReport.capability`): which cards the ops of each plugin reach, and the
// rules of the `external:<plugin>` capability of an external plugin. A built-in plugin drives `workload` drivers or
// extends the `place` card; an external plugin reaches only cards that hold its own capability, whatever it declares.
import {
  CAPABILITY_RULES,
  KERNEL_NAMESPACES,
  externalCapability,
  externalPluginOf,
  externalRules,
  hasCapability,
  isBuiltInCapability,
  isCapabilityKey,
  isPlaceCard,
  workloadDriver,
  type CapabilityKey,
  type CapabilityRules,
  type Card,
} from "@kitshn/core";
import { DRIVERS, PLACE_PROVIDERS, pluginNameProblem } from "@kitshn/core/plugin-names";
import { machineOps, validMachineOp } from "../../../../daemon/src/v3/driver-contracts.ts";
import type { PluginReport } from "../../../../daemon/src/v3/protocol.ts";

type Report = Pick<PluginReport, "plugin" | "external" | "capability"> & Partial<Pick<PluginReport, "ops">>;

/** Ignore a forged or ambiguous report before dispatch or presentation. */
export function validReport(report: Report): boolean {
  if (report.external && pluginNameProblem(report.plugin, KERNEL_NAMESPACES) !== null) return false;
  const names = new Set<string>();
  for (const op of report.ops ?? []) {
    if (!op.name.startsWith(report.plugin + ".") || names.has(op.name)) return false;
    if (!report.external && !validMachineOp(op)) return false;
    names.add(op.name);
  }
  return true;
}

/** Whether a machine serves this op of kitshn for such a card, once it is there. */
export function builtInServes(name: string, card: Card): boolean {
  const kind = name.slice(0, name.indexOf("."));
  const driver = workloadDriver(card);
  return (
    Object.hasOwn(machineOps, name) &&
    ((driver !== null && DRIVERS[driver].machine === kind) ||
      (PLACE_PROVIDERS.some((each) => each === kind) && isPlaceCard(card)))
  );
}

/** Whether the ops of a plugin of a machine reach this card. */
export function pluginServesCard(report: Report, card: Card): boolean {
  if (!validReport(report)) return false;
  if (report.external) return hasCapability(card, externalCapability(report.plugin));
  const declared = report.capability;
  if (declared === undefined) return false;
  const driver = workloadDriver(card);
  return (
    (driver !== null &&
      DRIVERS[driver].machine === report.plugin &&
      (declared.workload ?? []).includes(driver)) ||
    (PLACE_PROVIDERS.some((name) => name === report.plugin) &&
      (declared.targets ?? []).includes("place") &&
      isPlaceCard(card))
  );
}

const keys = (names: readonly string[] | undefined): CapabilityKey[] => (names ?? []).filter(isCapabilityKey);

/**
 * The rules of each capability key, with the `requires` and `conflictsWith` that the external plugins of the connected
 * machines declare. A plugin that no machine reports keeps the default rules, so its cards stay editable offline.
 */
export function capabilityRulesFrom(reports: readonly Report[]): (key: CapabilityKey) => CapabilityRules {
  const declared = new Map<string, CapabilityRules>();
  for (const report of reports)
    if (report.external && validReport(report) && !declared.has(report.plugin))
      declared.set(
        report.plugin,
        externalRules({
          requires: keys(report.capability?.requires),
          conflictsWith: [
            ...keys(report.capability?.conflictsWith),
            ...((report.capability?.conflictsWith ?? []).includes("placeId") ? (["placeId"] as const) : []),
          ],
        }),
      );
  return (key) => {
    if (isBuiltInCapability(key)) return CAPABILITY_RULES[key];
    const plugin = externalPluginOf(key);
    return (plugin === null ? undefined : declared.get(plugin)) ?? externalRules({});
  };
}
