import type { ComponentType } from 'react';
import type { WebCommandInput, WebLocalizedText } from '@chengzhiyi/pi-web-protocol';
import type { WorkbenchPluginDefinition } from '../../../contracts/workbench.ts';
import type { CommandOption } from '../../bridge/pi-bridge.ts';

export type ComposerCommandSection = 'add' | 'commands' | 'tools' | 'skills';

export interface ComposerCommand extends CommandOption {
  label?: string;
  icon?: ComponentType<{ size?: number; className?: string }>;
  section?: ComposerCommandSection;
  pluginId?: string;
  action?: string;
  menuOnly?: boolean;
  input?: WebCommandInput;
  fromCatalog?: boolean;
  /** Aliases without leading slash (e.g. ["side"], ["term"]). */
  aliases?: readonly string[];
  /** True when the command opens or targets a workbench side tool/panel rather than running a main-session turn. */
  workbenchPluginId?: string;
  /** Whether trailing arguments after the command are meaningful (e.g. "/btw <question>"). */
  acceptsArgs?: boolean;
  /** When true, picking from the menu inserts the command badge into the main composer and waits for submit before opening the side panel. */
  composeInInput?: boolean;
  /** Workbench commands stay usable while the main session is running. */
  allowWhileRunning?: boolean;
  /** Whether a workspace directory is required to invoke this workbench command. */
  requiresWorkspace?: boolean;
}

export function commandText(text: WebLocalizedText | undefined, locale: 'zh' | 'en'): string | undefined {
  return typeof text === 'string' ? text : text?.[locale];
}

const SECTION_ORDER: Record<ComposerCommandSection, number> = { add: 0, commands: 1, tools: 2, skills: 3 };

function workbenchCommandFromPlugin(plugin: { id: string; definition: WorkbenchPluginDefinition }, locale: 'zh' | 'en'): ComposerCommand | null {
  const entry = plugin.definition.workbench?.entry;
  const cmd = entry?.command;
  if (!entry || !cmd || !cmd.name.trim()) return null;
  const name = cmd.name.trim();
  return {
    name,
    label: commandText(entry.label, locale) ?? name,
    description: commandText(entry.description, locale),
    icon: entry.icon,
    section: cmd.section ?? 'tools',
    aliases: cmd.aliases,
    workbenchPluginId: plugin.id,
    acceptsArgs: cmd.acceptsArgs,
    composeInInput: cmd.composeInInput,
    allowWhileRunning: true,
    requiresWorkspace: entry.requiresWorkspace !== false,
    ...(cmd.hint ? { input: { hint: cmd.hint } } : {}),
  };
}

/** Browser contributions supply the presentation for their matching Pi command, plus workbench side-tool launchers. */
export function buildComposerCommands(
  builtins: readonly ComposerCommand[],
  catalog: readonly CommandOption[],
  plugins: readonly { id: string; definition: WorkbenchPluginDefinition }[],
  locale: 'zh' | 'en',
): ComposerCommand[] {
  const unique = new Map<string, ComposerCommand>();
  const claimedNames = new Set<string>();
  const claim = (command: ComposerCommand) => {
    unique.set(command.name, command);
    claimedNames.add(command.name.toLowerCase());
    for (const alias of command.aliases ?? []) claimedNames.add(alias.toLowerCase());
  };

  // 1. Core host built-in commands.
  for (const command of builtins) {
    if (!unique.has(command.name)) claim({ ...command, section: command.section ?? 'commands' });
  }

  // 2. Host & first-party builtin workbench commands (e.g. /btw, /files, /git, /terminal, /preview).
  const thirdPartyWorkbench: ComposerCommand[] = [];
  for (const plugin of plugins) {
    const wb = workbenchCommandFromPlugin(plugin, locale);
    if (!wb) continue;
    const isFirstParty = plugin.id.startsWith('@pi-webapp/') || wb.section === 'commands';
    if (isFirstParty) {
      if (!claimedNames.has(wb.name.toLowerCase())) claim(wb);
    } else {
      thirdPartyWorkbench.push(wb);
    }
  }

  // 3. Pi SDK commands & skills (skills go in their own section below side tools so tools stay immediately visible).
  for (const command of catalog) {
    if (!unique.has(command.name)) {
      const section: ComposerCommandSection = command.name.startsWith('skill:') ? 'skills' : 'commands';
      unique.set(command.name, { ...command, section, fromCatalog: true });
      claimedNames.add(command.name.toLowerCase());
    }
  }

  // 4. Protocol-v1 plugin command presentations & composer menu items.
  for (const plugin of plugins) {
    for (const command of plugin.definition.commands ?? []) {
      unique.set(command.id, {
        name: command.id,
        label: commandText(command.presentation?.label, locale) ?? command.title,
        description: commandText(command.presentation?.description, locale) ?? command.description,
        icon: command.presentation?.icon,
        section: command.presentation?.section ?? 'commands',
        input: command.input,
        pluginId: plugin.id,
        action: command.action,
      });
      claimedNames.add(command.id.toLowerCase());
    }
    for (const item of plugin.definition.menuItems ?? []) if (item.menu === 'composer') {
      unique.set(`${plugin.id}:${item.id}`, {
        name: item.title,
        label: item.title,
        section: 'add',
        pluginId: plugin.id,
        action: item.action,
        menuOnly: true,
      });
    }
  }

  // 5. Hosted / third-party workbench plugin launchers (never hijack higher-priority commands).
  for (const wb of thirdPartyWorkbench) {
    if (claimedNames.has(wb.name.toLowerCase())) continue;
    const safeAliases = wb.aliases?.filter((alias) => !claimedNames.has(alias.toLowerCase()));
    claim({ ...wb, ...(safeAliases?.length ? { aliases: safeAliases } : { aliases: undefined }) });
  }

  return [...unique.values()].sort((a, b) => SECTION_ORDER[a.section ?? 'commands'] - SECTION_ORDER[b.section ?? 'commands']);
}

function aliases(command: ComposerCommand): string[] {
  const token = command.input?.token;
  return [
    command.name,
    ...(command.aliases ?? []),
    ...(typeof token === 'string' ? [token] : token ? [token.zh, token.en] : []),
  ];
}

export function resolveComposerCommand(draft: string, commands: readonly ComposerCommand[]): { command: ComposerCommand; token: string; text: string } | undefined {
  const match = /^\/(\S+)(?:\s([\s\S]*))?$/.exec(draft.trimStart());
  if (!match) return;
  const target = match[1]!;
  const lower = target.toLowerCase();
  const command = commands.find(c => !c.menuOnly && c.name === target)
    ?? commands.find(c => !c.menuOnly && aliases(c).some(name => name.toLowerCase() === lower));
  return command ? { command, token: `/${target}`, text: (match[2] ?? '').trim() } : undefined;
}

export function filterComposerCommands(commands: readonly ComposerCommand[], query: string, slash: boolean): ComposerCommand[] {
  const search = query.toLocaleLowerCase();
  return commands.filter(c => (!slash || !c.menuOnly) && [...aliases(c), c.label ?? '', c.description ?? ''].some(name => name.toLocaleLowerCase().includes(search)));
}
