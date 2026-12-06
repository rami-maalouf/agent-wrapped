// builds one self-contained html file: fonts, styles, script and data all inline.
// the page works offline and nothing in it calls the network.
import { join } from "node:path";
import type { Wrapped } from "../wrapped.ts";

const FONTS: { family: string; file: string; weight: string; style: string }[] = [
  { family: "Big Shoulders", file: "@fontsource-variable/big-shoulders-display/files/big-shoulders-display-latin-wght-normal.woff2", weight: "100 900", style: "normal" },
  { family: "Fraunces", file: "@fontsource-variable/fraunces/files/fraunces-latin-wght-italic.woff2", weight: "100 900", style: "italic" },
  { family: "DM Mono", file: "@fontsource/dm-mono/files/dm-mono-latin-400-normal.woff2", weight: "400", style: "normal" },
  { family: "DM Mono", file: "@fontsource/dm-mono/files/dm-mono-latin-500-normal.woff2", weight: "500", style: "normal" },
];

export async function buildSite(wrapped: Wrapped): Promise<string> {
  const dir = import.meta.dir;
  const bundle = await Bun.build({ entrypoints: [join(dir, "app.ts")], target: "browser", minify: true });
  if (!bundle.success) throw new Error(bundle.logs.map(String).join("\n"));
  const js = await bundle.outputs[0]!.text();
  const css = await Bun.file(join(dir, "style.css")).text();

  let faces = "";
  for (const f of FONTS) {
    // resolve from this file, so the fonts are found in a clone and in an installed package alike
    const bytes = await Bun.file(Bun.resolveSync(f.file, dir)).arrayBuffer();
    const b64 = Buffer.from(bytes).toString("base64");
    faces += `@font-face{font-family:"${f.family}";font-style:${f.style};font-weight:${f.weight};font-display:block;src:url(data:font/woff2;base64,${b64}) format("woff2")}\n`;
  }

  const data = JSON.stringify(wrapped).replace(/</g, "\\u003c");
  const safeJs = js.replace(/<\/script/gi, "<\\/script");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="dark">
<title>Agent Wrapped ${wrapped.meta.year}</title>
<style>${faces}${css}</style>
</head>
<body>
<div id="app"></div>
<script id="data" type="application/json">${data}</script>
<script>${safeJs}</script>
</body>
</html>
`;
}
