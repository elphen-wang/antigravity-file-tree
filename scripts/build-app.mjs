import * as esbuild from "esbuild";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

async function buildApp() {
  const result = await esbuild.build({
    entryPoints: [path.join(rootDir, "src/app.ts")],
    bundle: true,
    write: false,
    format: "iife",
    target: "es2022",
    minify: true,
    sourcemap: false,
    define: {
      "process.env.NODE_ENV": '"production"',
    },
  });

  const jsCode = result.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
  const xtermCss = await fs.readFile(
    path.join(rootDir, "node_modules/@xterm/xterm/css/xterm.css"),
    "utf8"
  );
  // Inline KaTeX CSS with embedded WOFF2 data-URI fonts (100% offline & strict-CSP safe)
  const katexDir = path.join(rootDir, "node_modules/katex/dist");
  const katexRawCss = await fs.readFile(path.join(katexDir, "katex.min.css"), "utf8");
  const woff2Cache = new Map();
  const katexFontsDir = path.join(katexDir, "fonts");
  for (const fn of await fs.readdir(katexFontsDir)) {
    if (fn.endsWith(".woff2")) {
      const b64 = (await fs.readFile(path.join(katexFontsDir, fn))).toString("base64");
      woff2Cache.set(fn, `data:font/woff2;base64,${b64}`);
    }
  }
  const katexCss = katexRawCss
    // Drop legacy woff/ttf fallbacks so only compact modern woff2 fonts are embedded
    .replace(/,url\(fonts\/[^)]+\.(?:woff|ttf)\)\s*format\("[^"]+"\)/g, "")
    .replace(/url\(fonts\/([^)]+\.woff2)\)/g, (m, fn) => {
      const uri = woff2Cache.get(fn);
      return uri ? `url(${uri})` : m;
    });
  const appCss = await fs.readFile(path.join(rootDir, "src/app.css"), "utf8");

  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>File Tree</title>
<style>
${xtermCss}
${katexCss}
${appCss}
</style>
</head>
<body>
<div id="root" class="app-shell"></div>
<script>
${jsCode}
</script>
</body>
</html>
`;

  await fs.mkdir(path.join(rootDir, "dist"), { recursive: true });
  const outPath = path.join(rootDir, "dist/app.html");
  await fs.writeFile(outPath, html, "utf8");
  const stat = await fs.stat(outPath);
  console.log(`[build-app] Wrote ${outPath} (${(stat.size / 1024).toFixed(1)} KiB)`);

  // Pack PDF.js CMaps (CJK Chinese/Japanese/Korean) and standard fonts for zero-build CSP-safe PDF rendering
  const cmapsDir = path.join(rootDir, "node_modules/pdfjs-dist/cmaps");
  const stdFontsDir = path.join(rootDir, "node_modules/pdfjs-dist/standard_fonts");
  const cmaps = {};
  const standardFonts = {};

  for (const name of await fs.readdir(cmapsDir)) {
    if (name.startsWith(".")) continue;
    const buf = await fs.readFile(path.join(cmapsDir, name));
    cmaps[name] = buf.toString("base64");
  }
  for (const name of await fs.readdir(stdFontsDir)) {
    if (name.startsWith(".") || name.endsWith(".md") || name.includes("LICENSE")) continue;
    const buf = await fs.readFile(path.join(stdFontsDir, name));
    standardFonts[name] = buf.toString("base64");
  }

  const pdfAssetsGz = gzipSync(JSON.stringify({ cmaps, standardFonts }), { level: 9 });
  const pdfAssetsPath = path.join(rootDir, "dist/pdf-assets.json.gz");
  await fs.writeFile(pdfAssetsPath, pdfAssetsGz);
  console.log(
    `[build-app] Wrote ${pdfAssetsPath} (${(pdfAssetsGz.length / 1024).toFixed(1)} KiB; ${
      Object.keys(cmaps).length
    } cmaps, ${Object.keys(standardFonts).length} standard fonts)`
  );
}

buildApp().catch((err) => {
  console.error(err);
  process.exit(1);
});
