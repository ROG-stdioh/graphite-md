// Asserts that the preview page carries what it is drawn with, and that the one
// file it still links is requested at a URL that changes when that file does.
//
// The first half is what keeps a busy editor from showing a page before its
// script or its styles have arrived. See src/webviewHtml.ts.
//
// The failure the second half covers has no symptom inside the editor. VS Code's webview
// serves a cached copy of an asset across panel reopens, so an extension that
// ships new code can go on running the previous release's code — silently, for
// the users who upgraded, which is the worst audience available to fail. No
// check here can see VS Code's cache. It can see the URL, and a URL that changes
// with the file cannot go stale.
//
// It replaces a constant in the HTML template that had to be bumped by hand and
// was forgotten twice, once per release that touched a media file. There is
// nothing left to forget, and this is what says so.
//
// Bundles src/webviewHtml.ts rather than importing it, the way
// scripts/render-check.ts bundles the renderer: the page under test has to be
// built by the module the extension builds it with.
//
// Needs `npm run build` first — media/preview.js is generated and media/vendor/
// is copied out of node_modules, neither committed. Run: node
// scripts/media-version-check.ts
//
// `require` rather than `import` keeps this file CommonJS, which is what lets
// Node run it directly; the cast reattaches the module type @types/node widens
// to `any`. See esbuild.ts for the full note.
const esbuild = require('esbuild') as typeof import('esbuild');
const fs = require('fs') as typeof import('fs');
const os = require('os') as typeof import('os');
const path = require('path') as typeof import('path');

const root = path.join(__dirname, '..');
const bundle = path.join(root, 'out', 'webview-html.bundle.js');
const mediaDir = path.join(root, 'media');

// The one file the page links, and only for a document that has a diagram to
// draw. A second one fails the first check below, and it should: whatever the
// page links, it can be shown without.
const LINKED = 'vendor/mermaid.min.js';

/** What every page carries inside it. */
const WRITTEN_IN = ['preview.js', 'preview.css', 'vendor/fonts.css'];

/** What a page with math on it carries as well. Most of it is KaTeX's fonts. */
const MATH_STYLES = 'vendor/katex.css';

/** An outline node, named for the one the build below is handed. */
type TocNode = import('../src/shared/protocol').TocNode;

// A document that has a diagram, because that is the only kind that loads
// mermaid.
const A_DIAGRAM: TocNode[] = [{ label: 'Diagram', target: 'diagram-1' }];

async function main(): Promise<void> {
  await esbuild.build({
    entryPoints: [path.join(root, 'src', 'webviewHtml.ts')],
    bundle: true,
    outfile: bundle,
    format: 'cjs',
    platform: 'node',
    target: 'node18',
    logLevel: 'silent',
  });

  // The bundle path is computed, so there is nothing for the compiler to
  // resolve; the cast names the module its contents came from.
  const { buildWebviewHtml } = require(bundle) as typeof import('../src/webviewHtml');

  // Every file the page builder reads. Its bundle takes `fs` from where this
  // script does, so a read in there comes through here.
  const read: string[] = [];
  const { readFileSync } = fs;
  fs.readFileSync = ((...args: Parameters<typeof readFileSync>) => {
    read.push(String(args[0]));
    return readFileSync(...args);
  }) as typeof readFileSync;

  let failures = 0;
  const check = (name: string, cond: boolean, detail?: string): void => {
    console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
    if (!cond) {
      failures++;
      if (detail) console.log(`      ${detail}`);
    }
  };

  // The stand-in URI keeps the path it was handed, so the assertions can see
  // which file each URL names without an editor in the room.
  const build = (
    dir: string,
    diagrams: TocNode[] = A_DIAGRAM,
    bodyHtml = '<p>body</p>'
  ): { html: string; asked: string[] } => {
    const asked: string[] = [];
    const html = buildWebviewHtml({
      mediaDir: dir,
      toWebviewUri: (absPath) => {
        const rel = path.relative(dir, absPath).split(path.sep).join('/');
        asked.push(rel);
        return `https://webview.test/${rel}`;
      },
      cspSource: 'https://webview.test',
      remoteImages: false,
      contentWidth: 60,
      animation: true,
      page: 1,
      document: 'file:///doc.md',
      bodyHtml,
      headings: [],
      tables: [],
      diagrams,
    });
    return { html, asked };
  };

  const versionOf = (html: string): string => /mermaid\.min\.js\?v=([^"&]*)/.exec(html)?.[1] ?? '';

  // Read here, independently of the module under test, so this is a comparison
  // rather than the module agreeing with itself. Empty for a file that is not
  // there, which no page contains.
  const textOf = (dir: string, file: string): string => {
    const absPath = path.join(dir, file);
    return fs.existsSync(absPath) ? fs.readFileSync(absPath, 'utf8') : '';
  };
  const carries = (html: string, dir: string, file: string): boolean => {
    const text = textOf(dir, file);
    return text !== '' && html.includes(text);
  };

  // ---- the page, against the real media directory ---------------------------
  const real = build(mediaDir);
  const readForThePage = read.map((file) => path.relative(mediaDir, file).split(path.sep).join('/'));

  check(
    `the page links one media file, ${LINKED}`,
    real.asked.length === 1 && real.asked[0] === LINKED,
    `asked for: ${real.asked.join(', ')} — write a file into the page instead of linking it, or the page can be shown before the file is there`
  );
  check(
    `${LINKED} is requested at a version`,
    !['', '0'].includes(versionOf(real.html)),
    'missing — run `npm run build` first'
  );
  // It is over 3 MB, and reading it for its version froze every extension in the
  // window for seconds (#25). The first half is the control: the other files are
  // read, and this is where they are seen being read.
  check(
    'and is not read to find it',
    WRITTEN_IN.every((file) => readForThePage.includes(file)) && !readForThePage.includes(LINKED),
    `the page builder read: ${readForThePage.join(', ')}`
  );
  // The check the two above cannot make: a file added to the template without
  // going through `toWebviewUri` would not appear in `asked` — but it would
  // still be a URL in the page.
  const urls = [...real.html.matchAll(/(?:href|src)="([^"]*)"/g)].map((m) => m[1] ?? '');
  check(`there is no other URL in the page (${urls.length} found)`, urls.length === 1, urls.join(', '));

  for (const file of WRITTEN_IN) {
    check(`${file} is in the page, whole`, carries(real.html, mediaDir, file), 'missing — run `npm run build` first');
  }
  // Either of these would end the script early, or keep it from ending, and the
  // rest of it would be printed on the page as text.
  check(
    'preview.js holds nothing that a page cannot carry',
    !/<\/script|<!--/i.test(textOf(mediaDir, 'preview.js')),
    'it contains `</script` or `<!--`, which mean something to the HTML parser inside a script'
  );

  // ---- no font is fetched ---------------------------------------------------
  // A font in a file of its own arrives after the page has been drawn, and the
  // page is drawn again after every edit. The count matters as much as the
  // assertion: a stylesheet that named no font at all would satisfy it.
  for (const file of ['preview.css', 'vendor/fonts.css', MATH_STYLES]) {
    const css = textOf(mediaDir, file);
    const fonts = css.match(/@font-face/g)?.length ?? 0;
    const sources = [...css.matchAll(/url\(([^)]{0,40})/g)].map((m) => m[1] ?? '');
    check(
      `${file} asks for nothing outside itself (${fonts} fonts)`,
      sources.length === fonts && sources.every((source) => source.startsWith('data:font/woff2;base64,')) &&
        (file === 'preview.css') === (fonts === 0),
      sources.filter((source) => !source.startsWith('data:')).slice(0, 3).join(', ')
    );
  }

  // ---- math is paid for by the pages that have some -------------------------
  const math = '<p>so <eq><span class="katex">x</span></eq></p>';
  check('a page with math on it carries the math styles', carries(build(mediaDir, [], math).html, mediaDir, MATH_STYLES));
  check(
    'a page with none does not',
    !carries(real.html, mediaDir, MATH_STYLES),
    'they are 360 KB, and a page is sent again after every edit'
  );

  // ---- mermaid is loaded only when there is a diagram to draw ---------------
  // The gate is the single largest thing this extension does for its own speed:
  // mermaid is 3.18 MB, and a page that carries it parses and executes all of it
  // before a reader sees anything. Measured on the machine this was written on,
  // that is 164 ms of a 169 ms reload — for every document, including the great
  // majority that hold no diagram at all. A tag that is present and merely
  // unused costs exactly the same as one that is used, so the check has to be on
  // the tag rather than on the work.
  const withoutDiagram = build(mediaDir, []);
  check(
    'a document with no diagram loads no mermaid at all',
    withoutDiagram.asked.length === 0 && !/(?:href|src)="/.test(withoutDiagram.html),
    'a script tag left in the page costs the download and the parse whether or not it is ever called'
  );
  // The gate has to be a removal and not a rewrite: a page that dropped mermaid
  // by also dropping its own script would pass the check above.
  check(
    'gating mermaid leaves the rest of the page where it was',
    WRITTEN_IN.every((file) => carries(withoutDiagram.html, mediaDir, file))
  );

  // ---- a page that follows its files, not their names -----------------------
  // Driven through the same builder on purpose: anything remembered by path alone
  // would come back stale on the rewrites below and still pass every check above.
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'graphite-md-media-'));
  try {
    for (const file of [LINKED, ...WRITTEN_IN]) {
      const dest = path.join(scratch, file);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(path.join(mediaDir, file), dest);
    }
    const before = versionOf(build(scratch).html);
    check(
      'mermaid keeps its version from one page to the next',
      versionOf(build(scratch).html) === before,
      'the page is built again after every edit, and each new URL is 3 MB fetched and compiled again'
    );

    // Longer by a line, which moves the size and, on most filesystems, the date.
    for (const file of [LINKED, ...WRITTEN_IN]) fs.appendFileSync(path.join(scratch, file), '\n/* rewritten */\n');
    const rewritten = build(scratch);
    const after = versionOf(rewritten.html);
    check(
      'rewriting mermaid re-versions it',
      after !== before,
      'a version that did not move would serve the previous bundle to everyone who upgrades'
    );
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(path.join(scratch, LINKED), later, later);
    check(
      'and so does replacing it with one of the same size',
      versionOf(build(scratch).html) !== after,
      'the size alone does not tell two releases of it apart'
    );
    check(
      'a file the page carries is carried as it is now',
      WRITTEN_IN.every((file) => carries(rewritten.html, scratch, file)),
      'a panel opened after a build would be running the code from before it'
    );

    for (const file of [LINKED, ...WRITTEN_IN]) fs.rmSync(path.join(scratch, file));
    const missing = build(scratch);
    check(
      'media files that cannot be read do not break the page',
      versionOf(missing.html) === '0' && missing.html.includes('<p>body</p>'),
      'the HTML is built outside the try/catch that renders the error page, so a throw here is a blank panel'
    );
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }

  console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) FAILED.`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
