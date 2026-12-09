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
import { pluginNameProblem } from "@kitshn/core/plugin-names";
import type { PluginReport } from "../../../../daemon/src/v3/protocol.ts";

type Report = Pick<PluginReport, "plugin" | "external" | "capability">;

/** Whether the ops of a plugin of a machine reach this card. */
export function pluginServesCard(report: Report, card: Card): boolean {
  if (report.external)
    return (
      pluginNameProblem(report.plugin, KERNEL_NAMESPACES) === null &&
      hasCapability(card, externalCapability(report.plugin))
    );
  const declared = report.capability;
  if (declared === undefined) return false;
  const driver = workloadDriver(card);
  return (
    (driver !== null && (declared.workload ?? []).includes(driver)) ||
    ((declared.targets ?? []).includes("place") && isPlaceCard(card))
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
    if (report.external && !declared.has(report.plugin))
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
