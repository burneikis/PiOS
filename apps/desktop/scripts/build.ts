// Bundles the main process and the preload into CommonJS: a sandboxed
// preload can't be an ES module, and one format for both keeps it simple.
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

for (const name of ["main", "preload"]) {
  await build({
    entryPoints: [`${root}src/${name}.ts`],
    outfile: `${root}dist/${name}.cjs`,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    external: ["electron"],
    sourcemap: true,
    logLevel: "warning",
  });
}
