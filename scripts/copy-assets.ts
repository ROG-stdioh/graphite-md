// Copies just what the webview needs out of node_modules, so the extension
// never has to reach a CDN at runtime (which webview CSP blocks anyway).
//
// - DM Sans and DM Mono, the only two typefaces the preview sets text in. They
//   ship because hardly anyone has both installed.
// - KaTeX: only its stylesheet. Math itself is rendered to static HTML at
//   build/edit time in the extension host (see src/markdown.ts), so we do
//   NOT need katex.min.js or auto-render.min.js in the webview at all.
// - Mermaid: needs a real DOM to lay diagrams out, so it stays client-side —
//   we ship its single bundled file and run it inside the webview.
//
// Every font goes inside the stylesheet that names it, as text. The page is
// rebuilt after every edit, and it is drawn before a font in a file of its own
// has arrived: filmed with the CPU slowed 4x, the text was in Arial for a few
// frames after an edit, and a formula lost its `=` and `+` for a tenth of a
// second. A font inside the page is there when the page is. The page builder
// writes these stylesheets into the page for the same reason — see
// src/webviewHtml.ts.
//
// `require` rather than `import` keeps this file CommonJS, which is what lets
// Node run it directly; the cast reattaches the module type @types/node widens
// to `any`. See esbuild.ts for the full note.
const fs = require('fs') as typeof import('fs');
const path = require('path') as typeof import('path');

const root = path.join(__dirname, '..');
const katexDir = path.join(root, 'node_modules/katex');
const sansDir = path.join(root, 'node_modules/@fontsource-variable/dm-sans');
const monoDir = path.join(root, 'node_modules/@fontsource/dm-mono');
const vendorDir = path.join(root, 'media/vendor');

/**
 * A stylesheet out of node_modules, with its fonts written into it.
 *
 * Each `@font-face` lists the same font in two or three formats. Only the WOFF2
 * is kept, the one Chromium would pick anyway.
 *
 * `block` while a font is being read, which the first preview of a session has
 * to wait a moment for. The text comes a frame or two late, instead of coming in
 * the wrong typeface and changing.
 */
function withFonts(sheet: string): string {
  let fonts = 0;
  // A function replacement, not a string: `$` in a replacement string is a
  // substitution pattern, and the text going in here is not ours.
  const css = fs
    .readFileSync(sheet, 'utf8')
    .replaceAll('font-display: swap', 'font-display: block')
    .replace(/src:\s*url\(([^)]+\.woff2)\)[^;}]*/g, (_match: string, file: string) => {
      fonts += 1;
      const font = fs.readFileSync(path.join(path.dirname(sheet), file)).toString('base64');
      return `src:url(data:font/woff2;base64,${font}) format("woff2")`;
    });
  // Left alone, a font this did not recognise would be asked for beside the
  // page, where there is nothing, and the text would come up in some other
  // typeface with nothing said about it.
  const faces = css.match(/@font-face/g)?.length ?? 0;
  if (fonts === 0 || fonts !== faces) {
    throw new Error(`${sheet}: ${faces} fonts are declared and ${fonts} were found`);
  }
  return css;
}

// Emptied first. What is in here ships, and an earlier build may have left files
// that nothing asks for any more.
fs.rmSync(vendorDir, { recursive: true, force: true });
fs.mkdirSync(vendorDir, { recursive: true });

// DM Sans is one variable font per style, so every weight comes from it. DM Mono
// has no bold. Its heaviest cut is 500, which is what bold code is set in.
const text = [
  path.join(sansDir, 'index.css'),
  path.join(sansDir, 'wght-italic.css'),
  path.join(monoDir, '400.css'),
  path.join(monoDir, '400-italic.css'),
  path.join(monoDir, '500.css'),
].map((sheet) => withFonts(sheet).replaceAll('DM Sans Variable', 'DM Sans'));
fs.writeFileSync(path.join(vendorDir, 'fonts.css'), text.join('\n'));

fs.writeFileSync(path.join(vendorDir, 'katex.css'), withFonts(path.join(katexDir, 'dist/katex.min.css')));

// Each font's license asks for its text wherever the font goes.
fs.writeFileSync(
  path.join(vendorDir, 'fonts-license.txt'),
  [sansDir, monoDir, katexDir]
    .map((dir) => `${path.relative(path.join(root, 'node_modules'), dir).replaceAll(path.sep, '/')}\n\n${fs.readFileSync(path.join(dir, 'LICENSE'), 'utf8').trim()}\n`)
    .join('\n\n')
);

fs.copyFileSync(path.join(root, 'node_modules/mermaid/dist/mermaid.min.js'), path.join(vendorDir, 'mermaid.min.js'));

console.log('Vendor assets copied to media/vendor/');
