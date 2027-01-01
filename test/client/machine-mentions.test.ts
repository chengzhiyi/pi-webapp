import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { build, type Plugin } from "esbuild";
import type { ReactNode } from "react";
import type { FleetSnapshotView, PeerFleetMachineView } from "../../src/contracts/fleet.ts";

interface MachineMentionExports {
  detectMachineMention: (draft: string) => { start: number; query: string } | null;
  filterMentionableMachines: (fleet: FleetSnapshotView | undefined, query: string) => PeerFleetMachineView[];
  applyMachineMention: (draft: string, mentionStart: number, machine: PeerFleetMachineView) => string;
  PiMachineMentionMenu: (props: {
    machines: PeerFleetMachineView[];
    active: number;
    onHover: (index: number) => void;
    onPick: (machine: PeerFleetMachineView) => void;
  }) => ReactNode;
  createElement: typeof import("react").createElement;
  renderToStaticMarkup: typeof import("react-dom/server").renderToStaticMarkup;
}

const repoRoot = process.cwd();

const stubPlugin: Plugin = {
  name: "machine-mention-stubs",
  setup(builder) {
    builder.onResolve({ filter: /\.module\.css$/ }, (args) => ({
      path: args.path,
      namespace: "css-module-stub",
    }));
    builder.onLoad({ filter: /.*/, namespace: "css-module-stub" }, () => ({
      contents: "export default new Proxy({}, { get: (_t, key) => String(key) });",
      loader: "js",
    }));
    builder.onResolve({ filter: /#ui\/locale\/preference\.ts$/ }, (args) => ({
      path: args.path,
      namespace: "locale-stub",
    }));
    builder.onLoad({ filter: /.*/, namespace: "locale-stub" }, () => ({
      contents: `
        export const useLocale = () => "zh";
        export const localize = (zh, en) => zh;
      `,
      loader: "js",
    }));
    builder.onResolve({ filter: /#ui\/shared\/primitives\/MenuSurface\.tsx$/ }, (args) => ({
      path: args.path,
      namespace: "menu-surface-stub",
    }));
    builder.onLoad({ filter: /.*/, namespace: "menu-surface-stub" }, () => ({
      contents: `
        import { forwardRef } from "react";
        export const MenuSurface = forwardRef(function MenuSurface({ children, ...props }, ref) {
          return <div ref={ref} {...props}>{children}</div>;
        });
      `,
      loader: "jsx",
      resolveDir: repoRoot,
    }));
    builder.onResolve({ filter: /#ui\/primitives\/useAnchoredMaxHeight\.ts$/ }, (args) => ({
      path: args.path,
      namespace: "max-height-stub",
    }));
    builder.onLoad({ filter: /.*/, namespace: "max-height-stub" }, () => ({
      contents: "export const useAnchoredMaxHeight = (_ref, cap) => cap;",
      loader: "js",
    }));
  },
};

async function loadMachineMentionModule(): Promise<MachineMentionExports> {
  const entry = [
    `export { detectMachineMention, filterMentionableMachines, applyMachineMention } from ${JSON.stringify(join(repoRoot, "src/client/conversation/composer/machine-mentions.ts"))};`,
    `export { PiMachineMentionMenu } from ${JSON.stringify(join(repoRoot, "src/client/conversation/composer/PiMachineMentionMenu.tsx"))};`,
    `export { createElement } from "react";`,
    `export { renderToStaticMarkup } from "react-dom/server";`,
  ].join("\n");
  const result = await build({
    stdin: { contents: entry, resolveDir: repoRoot, loader: "ts" },
    bundle: true,
    jsx: "automatic",
    platform: "node",
    format: "cjs",
    write: false,
    logLevel: "silent",
    plugins: [stubPlugin],
  });
  const mod: { exports: Partial<MachineMentionExports> } = { exports: {} };
  new Function("require", "module", "exports", result.outputFiles[0]!.text)(
    createRequire(import.meta.url),
    mod,
    mod.exports,
  );
  return mod.exports as MachineMentionExports;
}

function makeMachine(overrides: Partial<PeerFleetMachineView> & { nodeId: string; name: string }): PeerFleetMachineView {
  return {
    online: true,
    tags: [],
    webappState: "running",
    embeddedSupported: true,
    snapshot: null,
    ...overrides,
  };
}

function makeFleet(machines: PeerFleetMachineView[], configured = true): FleetSnapshotView {
  return {
    configured,
    localHostname: "macbook-pro",
    machines,
    pendingApprovals: [],
    jobs: [],
    syncedAt: "2026-12-25T00:00:00.000Z",
  };
}

const gpuMachine = makeMachine({
  nodeId: "node-gpu",
  name: "rtx4090-linux",
  os: "linux",
  tags: ["gpu", "qa"],
  linkType: "lan",
  rttMs: 4.2,
});

const macMini = makeMachine({
  nodeId: "node-mini",
  name: "mac-mini",
  os: "darwin",
  tags: ["ci"],
  linkType: "p2p",
  rttMs: 18,
});

const relayBox = makeMachine({
  nodeId: "node-relay",
  name: "build-box",
  os: "linux",
  tags: ["qa"],
  linkType: "relay",
});

const offlineGpu = makeMachine({
  nodeId: "node-offline",
  name: "rtx4090-offline",
  online: false,
  os: "linux",
  tags: ["gpu"],
  rttMs: 1,
});

test("detectMachineMention matches trailing @ tokens only and ignores emails or completed tokens", async () => {
  const { detectMachineMention } = await loadMachineMentionModule();
  assert.deepEqual(detectMachineMention("@"), { start: 0, query: "" });
  assert.deepEqual(detectMachineMention("帮我在 @mac"), { start: 4, query: "mac" });
  assert.deepEqual(detectMachineMention("line1\n@gpu"), { start: 6, query: "gpu" });
  assert.equal(detectMachineMention(""), null);
  assert.equal(detectMachineMention("email user@example.com"), null);
  assert.equal(detectMachineMention("@mac-mini 跑测试"), null);
  assert.equal(detectMachineMention("@ "), null);
  assert.equal(detectMachineMention("@foo@bar"), null);
});

test("filterMentionableMachines respects configured/online state, matches name/tags/os, and sorts by rtt then name", async () => {
  const { filterMentionableMachines } = await loadMachineMentionModule();
  assert.deepEqual(filterMentionableMachines(undefined, ""), []);
  assert.deepEqual(filterMentionableMachines(makeFleet([gpuMachine], false), ""), []);
  assert.deepEqual(filterMentionableMachines(makeFleet([offlineGpu], true), "gpu"), []);

  const fleet = makeFleet([relayBox, offlineGpu, macMini, gpuMachine], true);
  assert.deepEqual(
    filterMentionableMachines(fleet, "").map((machine) => machine.name),
    ["rtx4090-linux", "mac-mini", "build-box"],
  );
  assert.deepEqual(
    filterMentionableMachines(fleet, "rtx4090").map((machine) => machine.name),
    ["rtx4090-linux"],
  );
  assert.deepEqual(
    filterMentionableMachines(fleet, "GPU").map((machine) => machine.name),
    ["rtx4090-linux"],
  );
  assert.deepEqual(
    filterMentionableMachines(fleet, "qa").map((machine) => machine.name),
    ["rtx4090-linux", "build-box"],
  );
  assert.deepEqual(
    filterMentionableMachines(fleet, "DARWIN").map((machine) => machine.name),
    ["mac-mini"],
  );
  // Tie-break machines with undefined rttMs by name.
  const zBox = makeMachine({ nodeId: "node-z", name: "zeta-box", tags: ["qa"] });
  const aBox = makeMachine({ nodeId: "node-a", name: "alpha-box", tags: ["qa"] });
  assert.deepEqual(
    filterMentionableMachines(makeFleet([zBox, aBox, gpuMachine], true), "qa").map((machine) => machine.name),
    ["rtx4090-linux", "alpha-box", "zeta-box"],
  );
});

test("applyMachineMention replaces the active @token cleanly with @<name> and trailing space", async () => {
  const { applyMachineMention } = await loadMachineMentionModule();
  assert.equal(applyMachineMention("帮我在 @gp", 4, gpuMachine), "帮我在 @rtx4090-linux ");
  assert.equal(applyMachineMention("@", 0, gpuMachine), "@rtx4090-linux ");
  assert.equal(applyMachineMention("帮我在 @gp 跑测试", 4, gpuMachine), "帮我在 @rtx4090-linux 跑测试");
});

test("PiMachineMentionMenu renders machine name, tags (GPU / QA), latency badge, and listbox accessibility attributes", async () => {
  const { PiMachineMentionMenu, createElement, renderToStaticMarkup } = await loadMachineMentionModule();
  const emptyHtml = renderToStaticMarkup(
    createElement(PiMachineMentionMenu, {
      machines: [],
      active: 0,
      onHover: () => {},
      onPick: () => {},
    }),
  );
  assert.equal(emptyHtml, "");

  const html = renderToStaticMarkup(
    createElement(PiMachineMentionMenu, {
      machines: [gpuMachine, macMini],
      active: 1,
      onHover: () => {},
      onPick: () => {},
    }),
  );
  assert.match(html, /data-machine-mention-menu=""/);
  assert.match(html, /role="listbox"/);
  assert.match(html, /aria-activedescendant="pi-machine-mention-1"/);
  assert.match(html, /id="pi-machine-mention-0"[^>]*aria-selected="false"/);
  assert.match(html, /id="pi-machine-mention-1"[^>]*aria-selected="true"/);
  assert.match(html, /rtx4090-linux/);
  assert.match(html, /GPU/);
  assert.match(html, /QA/);
  assert.match(html, /LAN 4ms/);
  assert.match(html, /mac-mini/);
  assert.match(html, /P2P 18ms/);
});
