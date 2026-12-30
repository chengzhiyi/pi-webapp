import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { build, type Plugin } from "esbuild";
import type { ReactNode } from "react";
import type { HostedExecuteApproval } from "../../src/contracts/hosted-plugins.ts";

interface ExecuteApprovalPromptExports {
  ExecuteApprovalPrompt: (props: {
    approvals: HostedExecuteApproval[];
    locale: "zh" | "en";
    decide(id: string, decision: "allow" | "deny"): void;
  }) => ReactNode;
  createElement: typeof import("react").createElement;
  renderToStaticMarkup: typeof import("react-dom/server").renderToStaticMarkup;
}

const repoRoot = process.cwd();

const cssModuleStubPlugin: Plugin = {
  name: "execute-approval-prompt-css-stub",
  setup(builder) {
    builder.onResolve({ filter: /\.module\.css$/ }, (args) => ({
      path: args.path,
      namespace: "css-module-stub",
    }));
    builder.onLoad({ filter: /.*/, namespace: "css-module-stub" }, () => ({
      contents: "export default new Proxy({}, { get: (_t, key) => String(key) });",
      loader: "js",
    }));
  },
};

async function loadPromptModule(): Promise<ExecuteApprovalPromptExports> {
  const entry = [
    `export { ExecuteApprovalPrompt } from ${JSON.stringify(join(repoRoot, "src/client/plugins/hosted/ui/ExecuteApprovalPrompt.tsx"))};`,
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
    plugins: [cssModuleStubPlugin],
  });
  const mod: { exports: Partial<ExecuteApprovalPromptExports> } = { exports: {} };
  new Function("require", "module", "exports", result.outputFiles[0]!.text)(
    createRequire(import.meta.url),
    mod,
    mod.exports,
  );
  return mod.exports as ExecuteApprovalPromptExports;
}

test("ExecuteApprovalPrompt preserves English accessible dialog name and Allow/Deny action labels", async () => {
  const { ExecuteApprovalPrompt, createElement, renderToStaticMarkup } = await loadPromptModule();

  const emptyHtml = renderToStaticMarkup(
    createElement(ExecuteApprovalPrompt, {
      approvals: [],
      locale: "en",
      decide: () => {},
    }),
  );
  assert.equal(emptyHtml, "");

  const enHtml = renderToStaticMarkup(
    createElement(ExecuteApprovalPrompt, {
      approvals: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          pluginId: "demo-hosted-plugin",
          sessionId: "detached-session-1",
          title: "Build step",
        },
      ],
      locale: "en",
      decide: () => {},
    }),
  );

  assert.match(enHtml, /role="alertdialog"/);
  assert.match(enHtml, /aria-label="A plugin requests permission to execute"/);
  assert.match(enHtml, /demo-hosted-plugin/);
  assert.match(enHtml, /Build step/);
  assert.match(enHtml, /<button[^>]*>Allow<\/button>/);
  assert.match(enHtml, /<button[^>]*>Deny<\/button>/);
});
