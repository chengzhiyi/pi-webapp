import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { root, verifyInstalledProtocol } from "./build-config.mjs";

await verifyInstalledProtocol(root);
const protocol = fileURLToPath(import.meta.resolve("@chengzhiyi/pi-web-protocol"));
await build({
  entryPoints: ["src/adapters/pi/extension.ts"],
  outfile: "dist/extension.js",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  packages: "external",
  minify: true,
  plugins: [{
    name: "bundle-local-protocol",
    setup(builder) {
      builder.onResolve({ filter: /^@chengzhiyi\/pi-web-protocol$/ }, () => ({ path: protocol }));
    },
  }],
});
