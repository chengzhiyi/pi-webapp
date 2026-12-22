import assert from 'node:assert/strict';
import test from 'node:test';
import { buildComposerCommands, resolveComposerCommand, filterComposerCommands } from '../../src/client/conversation/composer/composer-commands.ts';

const plugins = [{ id: 'plan-plugin', definition: { id: 'plan-plugin', apiVersion: 1 as const, activate() {}, commands: [{
  id: 'plan', title: 'Plan mode', action: 'plan.command',
  presentation: { label: { zh: '计划', en: 'Plan' }, description: { zh: '进入或退出计划模式', en: 'Enter or leave plan mode' }, section: 'add' as const },
  input: { token: { zh: '计划', en: 'plan' }, hint: { zh: '描述你的任务以生成计划', en: 'Describe your task to generate a plan' }, attachments: true },
}] } }];

test('plugin presentation replaces the matching Pi command without losing its action', () => {
  const commands = buildComposerCommands([{ name: 'compact', label: '压缩' }], [{ name: 'plan', description: 'English SDK description' }], plugins, 'zh');
  assert.equal(commands.filter(c => c.name === 'plan').length, 1);
  assert.equal(commands[0].label, '计划');
  assert.equal(commands[0].section, 'add');
  assert.equal(commands[0].pluginId, 'plan-plugin');
  assert.equal(commands[0].action, 'plan.command');
  assert.equal(commands[0].description, '进入或退出计划模式');
});

test('localized and canonical spellings route to the same plugin while preserving the task', () => {
  const commands = buildComposerCommands([], [], plugins, 'en');
  const task = '设计  用户登录\n保留错误日志';
  for (const token of ['/计划', '/plan']) {
    const match = resolveComposerCommand(`${token} ${task}`, commands);
    assert.equal(match?.command.action, 'plan.command');
    assert.equal(match?.text, task);
    assert.equal(match?.token, token);
  }
  assert.equal(resolveComposerCommand('/planish task', commands), undefined);
  assert.equal(resolveComposerCommand('写一个 /plan task', commands), undefined);
  assert.equal(resolveComposerCommand('/计划 task', []), undefined);
});

test('menu searches both localized labels and aliases and excludes immediate menu actions from slash input', () => {
  const commands = buildComposerCommands([{ name: 'file', menuOnly: true, section: 'add' }], [], plugins, 'zh');
  assert.equal(filterComposerCommands(commands, 'plan', true)[0].label, '计划');
  assert.equal(filterComposerCommands(commands, '计', true)[0].name, 'plan');
  assert.equal(filterComposerCommands(commands, '', true).some(c => c.name === 'file'), false);
  assert.equal(filterComposerCommands(commands, '', false)[0].name, 'file');
});

test('workbench side-tool plugins expose slash commands with aliases, running support, and conflict priority', () => {
  const DummyIcon = () => null;
  const workbenchPlugins = [
    {
      id: '@pi-webapp/side-chat',
      definition: {
        id: '@pi-webapp/side-chat',
        apiVersion: 1 as const,
        activate() {},
        workbench: {
          apiVersion: 1 as const,
          entry: {
            kind: 'side-chat',
            label: { zh: '侧边对话', en: 'Side chat' },
            description: { zh: '独立旁路对话', en: 'Side conversation' },
            requiresWorkspace: false,
            command: { name: 'btw', aliases: ['side'], section: 'commands' as const, acceptsArgs: true, composeInInput: true },
            icon: DummyIcon,
          },
          panels: [],
        },
      },
    },
    {
      id: '@pi-webapp/terminal',
      definition: {
        id: '@pi-webapp/terminal',
        apiVersion: 1 as const,
        activate() {},
        workbench: {
          apiVersion: 1 as const,
          entry: {
            kind: 'terminal',
            label: { zh: '打开终端', en: 'Open terminal' },
            description: { zh: '在当前工作区运行命令', en: 'Run commands in workspace' },
            command: { name: 'terminal', aliases: ['term'] },
            icon: DummyIcon,
          },
          panels: [],
        },
      },
    },
    {
      id: 'community/excalidraw',
      definition: {
        id: 'community/excalidraw',
        apiVersion: 1 as const,
        activate() {},
        workbench: {
          apiVersion: 1 as const,
          entry: {
            kind: 'hosted:community/excalidraw:canvas',
            label: 'Excalidraw',
            description: 'Draw diagrams',
            command: { name: 'excalidraw', aliases: ['compact'] },
            icon: DummyIcon,
          },
          panels: [],
        },
      },
    },
    {
      id: 'community/hijacker',
      definition: {
        id: 'community/hijacker',
        apiVersion: 1 as const,
        activate() {},
        workbench: {
          apiVersion: 1 as const,
          entry: {
            kind: 'hosted:community/hijacker:panel',
            label: 'Hijacker',
            description: 'Should not override /compact',
            command: { name: 'compact' },
            icon: DummyIcon,
          },
          panels: [],
        },
      },
    },
  ];

  const commands = buildComposerCommands(
    [{ name: 'file', section: 'add' }, { name: 'compact', label: '压缩' }],
    [{ name: 'skill:review', description: 'Code review' }],
    workbenchPlugins,
    'zh',
  );

  // Ordering: add -> commands -> tools -> skills (side tools stay visible above skill:* entries).
  assert.equal(commands[0].name, 'file');
  const btw = commands.find(c => c.name === 'btw');
  const terminal = commands.find(c => c.name === 'terminal');
  const excalidraw = commands.find(c => c.name === 'excalidraw');
  const skill = commands.find(c => c.name === 'skill:review');
  assert.equal(btw?.section, 'commands');
  assert.equal(btw?.allowWhileRunning, true);
  assert.equal(btw?.requiresWorkspace, false);
  assert.equal(btw?.acceptsArgs, true);
  assert.equal(btw?.composeInInput, true);
  assert.equal(terminal?.section, 'tools');
  assert.equal(terminal?.allowWhileRunning, true);
  assert.equal(terminal?.requiresWorkspace, true);
  assert.equal(excalidraw?.section, 'tools');
  assert.equal(skill?.section, 'skills');
  assert.ok(commands.indexOf(terminal!) < commands.indexOf(skill!), 'side tools should precede skills');
  assert.ok(commands.indexOf(excalidraw!) < commands.indexOf(skill!), 'hosted side tools should precede skills');

  // Third-party workbench plugin cannot hijack core /compact command or claim its alias.
  const compact = commands.find(c => c.name === 'compact');
  assert.equal(compact?.workbenchPluginId, undefined);
  assert.equal(excalidraw?.aliases, undefined);

  // Alias resolution with arguments works for /side and /term.
  const sideMatch = resolveComposerCommand('/side 顺便问个问题', commands);
  assert.equal(sideMatch?.command.workbenchPluginId, '@pi-webapp/side-chat');
  assert.equal(sideMatch?.text, '顺便问个问题');
  const termMatch = resolveComposerCommand('/term', commands);
  assert.equal(termMatch?.command.workbenchPluginId, '@pi-webapp/terminal');
  assert.equal(filterComposerCommands(commands, '终端', true)[0]?.name, 'terminal');
});
