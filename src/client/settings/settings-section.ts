/** Resolve the rendered Settings section while preserving raw selection for late-loading plugins. */
export function resolveActiveSettingsSection(
  active: string,
  sectionIds: readonly string[],
  setupMode?: boolean,
): string {
  return sectionIds.includes(active) ? active : setupMode ? "models" : "general";
}
