/**
 * The page the webview loads, as a string.
 *
 * Pure, in the same sense src/markdown.ts is: no `vscode` import, no
 * configuration lookup, no extension path of its own. The two things the page
 * cannot know — where the media directory is, and how one of its paths becomes
 * a URL the webview may load — arrive as arguments. That split is what lets
 * scripts/media-version-check.ts build the real page and assert on it without
 * an editor, the way src/sourceRef.ts splits the decision from the doing for
 * image sources.
 */
import * as path from 'path';
import { contentVersion } from './mediaVersion';
import type { PreviewData, TocNode } from './shared/protocol';

export interface WebviewHtmlOptions {
  /** Absolute path of the extension's own `media` directory. */
  mediaDir: string;
  /** Turns an absolute path into a URL the webview is allowed to load. */
  toWebviewUri: (absPath: string) => string;
  /** `webview.cspSource` — the origin the webview serves its own assets from. */
  cspSource: string;
  /** Whether the `graphiteMd.remoteImages` setting is on. */
  remoteImages: boolean;
  contentWidth: number;
  /** Whether the `graphiteMd.animation` setting is on — see the body below. */
  animation: boolean;
  /** The page's number and the document's URI, as text — see PreviewData. */
  page: number;
  document: string;
  fragment?: string | undefined;
  bodyHtml: string;
  headings: TocNode[];
  tables: TocNode[];
  diagrams: TocNode[];
}

export function buildWebviewHtml(options: WebviewHtmlOptions): string {
  // Every media URL in the template below is built here, and that is the point:
  // the version is not a step a caller can forget, because there is no way to
  // name a media file in this page that does not come through this function.
  // Adding a fifth script is stamped by construction — which is the property
  // the hand-maintained constant never had.
  //
  // One version per file rather than one for the set, because that is how they
  // are cached: preview.css and preview.js are separate entries, and a change
  // to one has no business refetching the other.
  const mediaUrl = (relPath: string): string => {
    const absPath = path.join(options.mediaDir, relPath);
    return `${options.toWebviewUri(absPath)}?v=${contentVersion(absPath)}`;
  };

  // One nonce for the page, shared by the CSP and every script tag the page
  // carries, the boot guard below included. A second call would generate a
  // different value and the page's own scripts would be blocked.
  const nonce = getNonce();

  // `https:` is admitted only when the user has asked for it. It is the single
  // directive that lets a document reach the network, so it is added by the
  // setting rather than being present and then narrowed — a policy that starts
  // closed is the one that cannot be left ajar by a later edit.
  //
  // `media-src` takes the same shape as `img-src` and for the same reason: a
  // `<video>` or `<audio>` written in raw HTML is a source out of the document
  // exactly as a picture is, so it crosses the same boundary and answers to the
  // same setting. Without the directive, `default-src 'none'` refuses it, and
  // VS Code — which admits media — plays the same file.
  const mediaSrc = options.remoteImages
    ? `media-src ${options.cspSource} data: https:`
    : `media-src ${options.cspSource} data:`;
  const imgSrc = options.remoteImages
    ? `img-src ${options.cspSource} data: https:`
    : `img-src ${options.cspSource} data:`;
  const csp = [
    `default-src 'none'`,
    imgSrc,
    mediaSrc,
    `style-src ${options.cspSource} 'unsafe-inline'`,
    `font-src ${options.cspSource}`,
    // Nonce, and only a nonce. There is no `'unsafe-inline'` here and there
    // must never be one: with raw HTML rendering, an inline `<script>` or an
    // `onclick=` attribute is markup an author can now write, and this
    // directive is the entire reason that is safe to allow. The two scripts the
    // page does run — mermaid and preview.js — carry the nonce.
    `script-src 'nonce-${nonce}'`,
    // `form-action` is not one of the directives that falls back to
    // `default-src`, so `default-src 'none'` alone would leave a `<form>` in a
    // document free to post wherever its `action` points. VS Code relies on
    // `enableForms: false` for this, which the host now sets too — this is the
    // half the suite can hold, since panel options need a running editor to
    // observe and this string does not.
    `form-action 'none'`,
  ].join('; ');

  const initialData: PreviewData = {
    page: options.page,
    document: options.document,
    fragment: options.fragment,
    headings: options.headings,
    tables: options.tables,
    diagrams: options.diagrams,
  };

  // The page holds itself back until it has a size of its own.
  //
  // VS Code hands a panel its document before the panel around it has been laid
  // out, and an iframe that has never been given a size is laid out at the spec
  // default for a replaced element — 300x150. What that produces is not a small
  // preview but a wrong one: the outline is a fixed 300px with `flex-shrink: 0`,
  // so at that viewport it is the entire viewport, the reading pane collapses to
  // nothing, and the page grows a scrollbar. It reads as a rendering fault
  // rather than as a slow load, which is what makes it worth fixing rather than
  // waiting out.
  //
  // Nothing in the page can size the frame it lives in, and the host has nothing
  // to wait for — the panel is already visible when it is created — so the page
  // waits instead. It hides itself at exactly that size, and shows itself at any
  // other.
  //
  // It happens again each time a hidden preview is shown (#72): VS Code 1.134
  // hands the frame back at 300x150 and sizes it about a tenth of a second
  // later. So the page also stays laid out at the last real size it had. Nothing
  // re-wraps, and the reader's place is where they left it.
  //
  // The hiding is a media query in preview.css and not a class this script puts
  // on. A page that was hidden is painted at its new size before any script in
  // it hears of a resize — filmed, with the first version of this fix in: the
  // miniature, then the page hiding itself. The stylesheet has no such gap. What
  // is left for the script is what CSS cannot know. It records each real size,
  // ahead of being needed. And it lets go, with `.sized`, of a panel that really
  // is 300x150: once it has loaded, or after a second or so when the page has
  // been a real size before. That wait is counted in drawn frames, because a
  // hidden page draws none and must not use it up.
  //
  // The same script keeps this page from standing in the way of the next one.
  // VS Code swaps a new page in when it loads, or 200 ms after writing it,
  // whichever is first, and every page shares the one timer. A page shown by the
  // timer still has its load event to come. If that arrives once the next page
  // has been written, it cancels the next page's timer, and the next page, fully
  // loaded, is never shown: the preview stays on the previous file, or on the
  // text from before the last edit. Measured at up to 5 switches in 15, leaving
  // a document with large pictures in it. A page that is on screen has no more
  // use for that event, so it stops there. Being on screen is what `shown` says,
  // and this listener comes ahead of VS Code's because this script runs while
  // the page is still being written.
  //
  // And it folds the outline away, for a reader who had it folded on the page
  // before this one. preview.js draws the fold, but only after it has measured
  // the page, and by then the pane had been laid out open. So every new page
  // opened it and slid it shut again (#72). A class on the root is there before
  // the pane is. preview.js takes over from it, and needs the same API object to
  // do so, because VS Code hands that out once per page.
  //
  // Inline rather than a file in media/, and it has to stay that way: a script
  // with a `src` is fetched, and a fetched script could miss a size.
  const bootGuard = `(function () {
  var root = document.documentElement;
  var api = window.graphiteApi = acquireVsCodeApi();
  var state = api.getState();
  if (state && state.outlineCollapsed === true) root.classList.add('outline-collapsed');

  var seen = false, shown = false, left = 0;
  function letGo() { root.classList.add('sized'); }
  function tick() {
    if (left === 0) return;
    left -= 1;
    if (left === 0) letGo();
    else requestAnimationFrame(tick);
  }
  function measure() {
    root.classList.remove('sized');
    // Chromium's layout, in CSS pixels, for a replaced element never given a
    // size. The media query in preview.css names the same two numbers.
    if (window.innerWidth === 300 && window.innerHeight === 150) {
      if (!seen) return;
      if (left === 0) requestAnimationFrame(tick);
      left = 90;
      return;
    }
    seen = true;
    left = 0;
    root.style.setProperty('--held-width', window.innerWidth + 'px');
    root.style.setProperty('--held-height', window.innerHeight + 'px');
  }
  window.addEventListener('message', function (event) {
    if (event.data && event.data.type === 'shown') shown = true;
  });
  window.addEventListener('load', function (event) {
    if (!seen) letGo();
    if (shown) event.stopImmediatePropagation();
  });
  window.addEventListener('resize', measure);
  measure();
})();`;

  // mermaid is emitted only when the document has a diagram to draw.
  //
  // It is 3.18 MB of JavaScript, and the page parses and executes it on every
  // load — measured on this machine at 164 ms of a 169 ms reload, which makes it
  // the dominant cost of the preview by an order of magnitude. Every document
  // paid it, including the great majority that hold no diagram at all, and no
  // amount of work anywhere else in the page can get that time back. So the tag
  // is simply not there when there is nothing for it to do.
  //
  // The webview is already written for its absence — `window.mermaid` is
  // undefined and the diagram pass is skipped — but an absence is now ambiguous,
  // since it means either "this document has no diagrams" or "this document has
  // diagrams and mermaid failed to load". extension.ts tells them apart from the
  // side that knows which one it built, and the webview reports the second to
  // the Output Channel. That is the whole reason the decision lives here rather
  // than being left to a runtime check in the page.
  //
  // It is the last script, after preview.js, because it is the slow one and
  // nothing on the page waits for it but the diagrams. VS Code shows a page 200
  // ms after writing it, finished or not, and with mermaid first a slow parse
  // meant the reader was shown a page no script had touched yet: at the top of
  // the document, with an empty outline (#72).
  const mermaidTag =
    options.diagrams.length === 0
      ? ''
      : `  <script nonce="${nonce}" src="${mediaUrl('vendor/mermaid.min.js')}"></script>\n`;

  // The KaTeX stylesheet is the one media file whose own dependencies are not
  // versioned here: its 60 `url(fonts/…)` references resolve against the
  // stylesheet's URL but do not inherit its query string, so a `?v=` on this
  // link would leave every font file cached under its old name.
  // scripts/copy-assets.ts bakes a version of the font set into the copied CSS
  // instead, which is what closes that loop — see its comment for the chain.
  return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<script nonce="${nonce}">${bootGuard}</script>
<link rel="stylesheet" href="${mediaUrl('vendor/katex/katex.min.css')}">
<link rel="stylesheet" href="${mediaUrl('preview.css')}">
</head>
<body style="--content-width:${options.contentWidth}%" data-anim="${options.animation ? 'smooth' : 'instant'}">
  <div class="shell">
    <div class="content-pane-wrap scroll-wrap">
      <div class="scroll-body content-pane" id="contentPane" data-scroll>
        <div class="content-inner" id="contentInner">
          ${options.bodyHtml}
        </div>
      </div>
      <div class="scroll-track"><div class="scroll-thumb"></div></div>
    </div>

    <div class="toc-pane-wrap scroll-wrap" id="tocPaneWrap">
      <div class="scroll-body toc-pane" data-scroll>
        <div class="pane-label">On this page</div>
        <div class="accordion-section">
          <button class="accordion-header expanded" data-view="content"><span class="chev">▾</span>Content</button>
          <div class="graph" id="graphContent"></div>
        </div>
        <div class="accordion-section">
          <button class="accordion-header" data-view="tables"><span class="chev">▾</span>Tables</button>
          <div class="graph collapsed" id="graphTables"></div>
        </div>
        <div class="accordion-section">
          <button class="accordion-header" data-view="diagrams"><span class="chev">▾</span>Diagrams</button>
          <div class="graph collapsed" id="graphDiagrams"></div>
        </div>
      </div>
      <div class="scroll-track"><div class="scroll-thumb"></div></div>
    </div>

    <button class="outline-toggle" id="outlineToggle" type="button" aria-controls="tocPaneWrap" aria-expanded="true" aria-label="Hide the outline">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M10 6l6 6-6 6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
    </button>
  </div>

  <script nonce="${nonce}">window.__PREVIEW_DATA__ = ${JSON.stringify(initialData)};</script>
  <script nonce="${nonce}" src="${mediaUrl('preview.js')}"></script>
${mermaidTag}</body>
</html>`;
}

function getNonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < 32; i++) out += chars.charAt(Math.floor(Math.random() * chars.length));
  return out;
}
