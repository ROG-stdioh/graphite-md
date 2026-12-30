/**
 * graphite.md's preview webview.
 *
 * Bundled by esbuild to media/preview.js and loaded by the HTML template in
 * src/extension.ts — the output path is unchanged, so the host needs to know
 * nothing about this file having moved. The host <-> webview message contract
 * lives in src/shared/protocol.ts, which both programs compile.
 *
 * It runs in a plain browser context: `window`, `document`,
 * `requestAnimationFrame`, `performance`, `getComputedStyle` and
 * `acquireVsCodeApi` are globals of the page it is loaded into (declared in
 * ./globals.d.ts). Nothing here reaches for node or the `vscode` module, and
 * the webview program has no types for either.
 */

import { isHostToWebview, isPreviewData } from '../shared/protocol';
import type { PreviewData, TocNode } from '../shared/protocol';
import { profiling, mark, span, report } from '../shared/perf';
import { oneLine } from '../logger';

// First statement in the bundle, and deliberately so. In the webview the
// `performance` clock starts at navigation, so this reading is how long the page
// took to parse its HTML and get this script running. Nothing later in this file
// can recover it. mermaid is not in it: its script comes after this one.
mark('page → script');

const vscode = window.graphiteApi ?? acquireVsCodeApi();

// The host injects this as a JSON literal; from here it is a value that arrived
// from outside, so it is narrowed rather than trusted. A node missing its label
// deep in the tree would otherwise surface as a TypeError part-way through
// building the outline, leaving a half-drawn graph and no clue why.
const rawPreviewData: unknown = window.__PREVIEW_DATA__;
const previewData: PreviewData = isPreviewData(rawPreviewData)
  ? rawPreviewData
  : { page: -1, document: '', headings: [], tables: [], diagrams: [] };

/**
 * Fails loudly on an element the host's own template guarantees.
 *
 * This is the difference between a loud failure and a half-dead preview: the
 * host's HTML either contains #contentPane or the preview is not the page this
 * file was written for, and returning quietly from every lookup that missed
 * would turn that into a scrollbar that never appears and a message that is
 * never sent. The lookups that are genuinely optional — a query the document's
 * own content decides the answer to — are guarded at their call sites instead.
 */
function must<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) {
    throw new Error(`graphite.md: the preview is missing ${what}`);
  }
  return value;
}

function byId(id: string): HTMLElement {
  return must(document.getElementById(id), `#${id}`);
}

/**
 * `closest`, on an event target that may not be an element.
 *
 * Tested structurally rather than with `instanceof Element`, for two reasons
 * that both bite. The check scripts drive this file against a hand-rolled DOM
 * double whose elements are plain objects, so an instanceof test would be false
 * for every one of them and would turn three click assertions into silent
 * no-ops. And `Element` does not exist as a binding in Node at all, so under
 * those same check scripts the test would throw a ReferenceError rather than
 * merely answer false.
 *
 * The parameter is EventTarget, which carries no `closest` at all — so the
 * access is checked structurally first rather than asserted.
 *
 * The return type is HTMLElement, not the Element closest() is usually thought
 * to give back: lib.dom declares an `closest<E extends Element = Element>`
 * overload for a plain string selector, so the caller says what it matched. It
 * needs to, because every selector passed here names markup carrying data
 * attributes, and `dataset` lives on HTMLElement rather than Element.
 */
function closestOf(target: EventTarget | null, selector: string): HTMLElement | null {
  const el = target as Element | null;
  if (typeof el?.closest !== 'function') return null;
  return el.closest(selector);
}

// ================= generic graph builder (always fully expanded — no per-node collapse) =================
const svgNS = 'http://www.w3.org/2000/svg';
const TRUNK_X = 14; // x of depth-0 dots and the trunk line
const STEP_X = 20; // horizontal offset per nesting level

function dotX(depth: number): number {
  return TRUNK_X + depth * STEP_X;
}

interface TocRow {
  el: HTMLElement;
  dot: HTMLElement;
  target: string;
  depth: number;
  parent: TocRow | null;
}

interface Graph {
  rows: TocRow[];
  drawGraph: () => void;
  setActive: (id: string | null) => void;
}

function buildGraph(container: HTMLElement, data: TocNode[]): Graph {
  const svg = document.createElementNS(svgNS, 'svg');
  container.appendChild(svg);
  const rows: TocRow[] = [];

  if (data.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'toc-empty';
    empty.textContent = 'Nothing here yet.';
    container.appendChild(empty);
  }

  // rows are built recursively so the outline can nest to any depth
  // (H2 -> H6 in one chain means depth 4); each row keeps a ref to its
  // parent row, which drawGraph uses to lay out the branch edges
  function addRow(node: TocNode, depth: number, parent: TocRow | null): void {
    const row = document.createElement('div');
    row.className = depth === 0 ? 'toc-row depth-0' : 'toc-row';
    row.style.paddingLeft = `${dotX(depth) + 18}px`;
    row.dataset.target = node.target;

    const dot = document.createElement('div');
    dot.className = 'toc-dot';
    dot.style.left = `${dotX(depth)}px`;
    row.appendChild(dot);

    const label = document.createElement('span');
    label.className = 'label';
    label.textContent = node.label;
    label.title = node.label; // full text on hover when ellipsis truncates it
    row.appendChild(label);

    container.appendChild(row);
    const rec: TocRow = { el: row, dot, target: node.target, depth, parent };
    rows.push(rec);
    (node.children ?? []).forEach((child) => {
      addRow(child, depth + 1, rec);
    });
  }

  data.forEach((node) => {
    addRow(node, 0, null);
  });

  rows.forEach((r) => {
    r.dot.addEventListener('click', (e) => {
      e.stopPropagation();
      navigateTo(r.target);
    });
    const label = must(r.el.querySelector<HTMLElement>('.label'), 'a row label');
    label.addEventListener('click', (e) => {
      e.stopPropagation();
      navigateTo(r.target);
    });
  });

  function rowCenterY(rowEl: HTMLElement): number {
    return rowEl.offsetTop + rowEl.offsetHeight / 2;
  }

  function drawGraph(): void {
    const visible = rows.filter((r) => r.el.offsetParent !== null);
    svg.innerHTML = '';
    if (visible.length === 0) {
      // Rows exist and none of them laid out. Two things produce that, and only
      // one of them is legitimate: the graph sits inside a collapsed accordion
      // section, where the container is hidden as well and an empty svg is
      // exactly right; or the rows are not in the container at all, which is
      // what a reference to a previous build's rows looks like once the
      // container has been rebuilt under it. The second draws a blank outline
      // and says nothing — a preview that is simply empty, with no error
      // anywhere to explain it. The container's own visibility is what tells
      // them apart: a displayed container whose rows are all invisible can only
      // mean the rows are somewhere else.
      if (rows.length > 0 && container.offsetParent !== null) {
        logToHost('warn', `the outline has ${rows.length} rows and laid out none of them`);
      }
      return;
    }

    const totalH = container.scrollHeight;
    const maxDepth = visible.reduce((max, r) => Math.max(max, r.depth), 0);
    svg.setAttribute('width', `${dotX(maxDepth) + 12}`);
    svg.setAttribute('height', `${totalH}`);

    // trunk: vertical line joining consecutive depth-0 rows
    const trunkRows = visible.filter((r) => r.depth === 0);
    let prevTrunk: TocRow | undefined;
    for (const row of trunkRows) {
      if (prevTrunk) {
        addLine(TRUNK_X, rowCenterY(prevTrunk.el), TRUNK_X, rowCenterY(row.el), 'border-strong', 2);
      }
      prevTrunk = row;
    }

    // branch edges: a row's first child curves out of its parent; later
    // siblings hang off a vertical line that starts at the first sibling.
    // Anything else (a sibling following a deeper subtree) curves out of
    // the parent again.
    visible.forEach((r, idx) => {
      if (r.depth === 0 || !r.parent) return;
      const prev = visible[idx - 1];
      const px = dotX(r.parent.depth), py = rowCenterY(r.parent.el);
      const x = dotX(r.depth), y = rowCenterY(r.el);
      if (prev && prev.depth === r.depth && prev.parent === r.parent) {
        addLine(x, rowCenterY(prev.el), x, y, 'border-strong', 2);
      } else {
        const midY = (py + y) / 2;
        addPath(`M${px},${py} C${px},${midY} ${x},${midY} ${x},${y}`, 'border-strong', 2);
      }
    });

    // active highlighting: accent line down the trunk, then the full
    // ancestor chain of the active row (each segment drawn the same way
    // its base edge was, including the sibling run for later children)
    const activeRow = visible.find((r) => r.el.classList.contains('active'));
    const firstTrunk = trunkRows[0];
    if (activeRow && firstTrunk) {
      // walk up to the root; the chain is never empty, but indexing it is not
      // something the compiler can see, so it is read once and checked
      const chain: TocRow[] = [];
      for (let cur: TocRow | undefined = activeRow; cur; cur = cur.parent ?? undefined) {
        chain.unshift(cur);
      }
      const chainTop = chain[0];
      if (chainTop) {
        const trunkTop = rowCenterY(firstTrunk.el);
        const chainTopY = rowCenterY(chainTop.el);
        if (chainTopY > trunkTop) {
          addLine(TRUNK_X, trunkTop, TRUNK_X, chainTopY, 'accent', 2, 0.9);
        }
      }

      let parent: TocRow | undefined;
      for (const child of chain) {
        if (parent) {
          const px = dotX(parent.depth), py = rowCenterY(parent.el);
          const cx = dotX(child.depth), cy = rowCenterY(child.el);
          const sibIdx = visible.indexOf(child);
          const prev = sibIdx > 0 ? visible[sibIdx - 1] : undefined;
          if (prev && prev.depth === child.depth && prev.parent === parent) {
            // later sibling: accent runs from the first sibling down to this one
            let firstSib = child;
            for (let j = sibIdx - 1; j >= 0; j--) {
              const candidate = visible[j];
              if (!candidate || candidate.depth !== child.depth || candidate.parent !== parent) break;
              firstSib = candidate;
            }
            const fy = rowCenterY(firstSib.el);
            const midY = (py + fy) / 2;
            addPath(`M${px},${py} C${px},${midY} ${cx},${midY} ${cx},${fy}`, 'accent', 2, 0.9);
            if (firstSib !== child) addLine(cx, fy, cx, cy, 'accent', 2, 0.9);
          } else {
            const midY = (py + cy) / 2;
            addPath(`M${px},${py} C${px},${midY} ${cx},${midY} ${cx},${cy}`, 'accent', 2, 0.9);
          }
        }
        parent = child;
      }
    }
  }

  function addLine(
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    colorVar: string,
    width: number,
    opacity?: number
  ): void {
    const l = document.createElementNS(svgNS, 'line');
    l.setAttribute('x1', `${x1}`);
    l.setAttribute('y1', `${y1}`);
    l.setAttribute('x2', `${x2}`);
    l.setAttribute('y2', `${y2}`);
    l.setAttribute('stroke', getComputedStyle(document.documentElement).getPropertyValue(`--${colorVar}`));
    l.setAttribute('stroke-width', `${width}`);
    l.setAttribute('opacity', `${opacity === undefined ? 1 : opacity}`);
    svg.appendChild(l);
  }

  function addPath(d: string, colorVar: string, width: number, opacity?: number): void {
    const p = document.createElementNS(svgNS, 'path');
    p.setAttribute('d', d);
    p.setAttribute('fill', 'none');
    p.setAttribute('stroke', getComputedStyle(document.documentElement).getPropertyValue(`--${colorVar}`));
    p.setAttribute('stroke-width', `${width}`);
    p.setAttribute('stroke-linecap', 'round');
    p.setAttribute('opacity', `${opacity === undefined ? 1 : opacity}`);
    svg.appendChild(p);
  }

  function setActive(id: string | null): void {
    rows.forEach((r) => r.el.classList.toggle('active', r.target === id));
    drawGraph();
  }

  drawGraph();
  return { rows, drawGraph, setActive };
}

const contentPane = byId('contentPane');

// ================= webview state =================
// The one thing that survives the page being rebuilt. Every edit to the source
// file re-sends webview.html (see extension.ts), which reloads this page — and
// whatever the reader had arranged for themselves is gone with it unless it was
// stashed here. Webview state outlives setHtml; only closing the panel loses it.
//
// It is one object rather than one value, because `setState` replaces what is
// there rather than merging into it: two features writing their own field
// independently would each erase the other's.
//
// The panel outlives the document, too: the preview follows the reader from one
// file to the next. So whatever is about a document is filed under it. Kept
// loose, it opened one file at the place the reader had reached in another, with
// the other's sections folded (#72). How the outline is arranged is about the
// panel, and stays with it.

/** The outline's three views, one of which is open at a time. */
type ViewName = 'content' | 'tables' | 'diagrams';

/** What the reader has arranged in one document. */
interface Arrangement {
  /** Null when the document has not been read in this panel yet. */
  scrollTop: number | null;
  /** The ids of the section bodies folded away. */
  collapsed: string[];
  /** The `<details>` the reader has opened or shut, by name — see `detailsByName`. */
  details: [string, boolean][];
  /** How tall each diagram came out, by id — see `holdDiagramSpace`. */
  diagrams: [string, number][];
  /** How big each picture came out, by name — see `holdPictureSpace`. */
  pictures: [string, Size][];
}

/** A width and a height, in CSS pixels. */
type Size = [number, number];

interface SavedState {
  outlineCollapsed: boolean;
  /** The outline view that is open, or null when the reader has shut all three. */
  view: ViewName | null;
  arrangement: Arrangement;
  /** Every other document's arrangement, as it was stored. Read when its turn comes. */
  others: [string, unknown][];
}

/** How many documents are remembered. The one longest unread is dropped first. */
const REMEMBERED_DOCUMENTS = 50;

const restored = readState(vscode.getState());
const persistedScrollTop = restored.arrangement.scrollTop;

/**
 * The ids of the section bodies the reader has folded away.
 *
 * Collapse is a class on the element, so it is exactly as durable as the element
 * is — and a re-render replaces every element. Without this, every keystroke
 * sprang open every section the reader had closed, which is the kind of thing
 * that reads as the preview fighting back rather than as a missing feature.
 *
 * Held as ids rather than as element references for the same reason: the
 * elements do not survive, and an id can be looked up again once they exist.
 */
const collapsedBodies = new Set<string>(restored.arrangement.collapsed);

/**
 * Whether the reader has the outline pane folded away.
 *
 * A boolean rather than a set, because there is one pane: the fold is the
 * pane's whole state and there is nothing per-element about it. Remembered for
 * the same reason the folded sections are — every edit to the source file
 * rebuilds this page, and a pane that sprang back open on every keystroke
 * would be the preview undoing something the reader did.
 */
let outlineCollapsed = restored.outlineCollapsed;

/** The outline view that is open. Remembered for the reason above. */
let openView = restored.view;

const arrangedDetails = new Map(restored.arrangement.details);
const diagramHeights = new Map(restored.arrangement.diagrams);
const pictureSizes = new Map(restored.arrangement.pictures);

/**
 * Whether the reader has moved the page themselves since it loaded.
 *
 * Until they do, the page is on its way back to where they left it, and it may
 * not be able to get there at once: a document whose diagrams are not drawn yet,
 * or whose pictures have not arrived, is not as tall as it will be.
 */
let readerMoved = false;
for (const type of ['wheel', 'keydown', 'pointerdown']) {
  window.addEventListener(type, () => {
    readerMoved = true;
  }, { passive: true, capture: true });
}

/** Whether the page has reached its final height, so that where the pane is means something. */
let settled = false;

function restoreScroll(): void {
  if (readerMoved) return;
  if (opensAt) contentPane.scrollTop = scrollTopFor(opensAt);
  else if (persistedScrollTop !== null) contentPane.scrollTop = persistedScrollTop;
}

function persistState(): void {
  // Written while the page is still finding its place, the pane's position
  // would replace the one it is looking for.
  const placed = settled || readerMoved || persistedScrollTop === null;
  const arrangement: Arrangement = {
    scrollTop: placed ? contentPane.scrollTop : persistedScrollTop,
    collapsed: [...collapsedBodies],
    details: [...arrangedDetails],
    diagrams: [...diagramHeights],
    // Less the ones the document has dropped.
    pictures: [...pictureSizes].filter(([name]) => pictures.has(name)),
  };
  vscode.setState({
    outlineCollapsed,
    view: openView,
    // This document goes last, which is what makes the first the one longest unread.
    documents: Object.fromEntries([...restored.others, [previewData.document, arrangement]]),
  });
}

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

/** The `[name, value]` pairs in a stored list whose value is of the kind asked for. */
function pairsOf<T>(value: unknown, isKind: (value: unknown) => value is T): [string, T][] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (pair): pair is [string, T] => Array.isArray(pair) && typeof pair[0] === 'string' && isKind(pair[1])
  );
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean';
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number';
}

function isSize(value: unknown): value is Size {
  return Array.isArray(value) && value.length === 2 && value.every(isNumber);
}

/**
 * What the last page left behind.
 *
 * `getState()` is typed `unknown`, and it is right to be: the value comes back
 * from the host, and this file is the only thing that ever put anything in it.
 * Reading the fields out is a check, not an assertion.
 */
function readState(raw: unknown): SavedState {
  const state = recordOf(raw);
  const documents = recordOf(state.documents);
  const own = recordOf(documents[previewData.document]);
  const { view } = state;
  return {
    // Strictly `true`, not truthy: the store is the host's and may hold what
    // some other build of this page wrote, and only this page's own `true`
    // means the reader folded the pane.
    outlineCollapsed: state.outlineCollapsed === true,
    // Null is an answer here, the one that says all three are shut. Anything
    // that is no answer is the view a new panel opens on.
    view: view === null || view === 'tables' || view === 'diagrams' ? view : 'content',
    arrangement: {
      scrollTop: typeof own.scrollTop === 'number' ? own.scrollTop : null,
      collapsed: Array.isArray(own.collapsed)
        ? own.collapsed.filter((id): id is string => typeof id === 'string')
        : [],
      details: pairsOf(own.details, isBoolean),
      diagrams: pairsOf(own.diagrams, isNumber),
      pictures: pairsOf(own.pictures, isSize),
    },
    others: Object.entries(documents)
      .filter(([key]) => key !== previewData.document)
      .slice(1 - REMEMBERED_DOCUMENTS),
  };
}

/**
 * Elements by a name that survives a re-render, which none of the elements do.
 * Where several have the same name, the later ones get a number after it.
 */
function byName<T extends Element>(elements: Iterable<T>, nameOf: (el: T) => string): Map<string, T> {
  const named = new Map<string, T>();
  for (const el of elements) {
    const base = nameOf(el);
    let name = base;
    for (let n = 1; named.has(name); n++) name = `${base} ${n}`;
    named.set(name, el);
  }
  return named;
}

const doneGraphs = span('buildGraph ×3');
const contentGraph = buildGraph(byId('graphContent'), previewData.headings);
const tablesGraph = buildGraph(byId('graphTables'), previewData.tables);
const diagramsGraph = buildGraph(byId('graphDiagrams'), previewData.diagrams);
doneGraphs();

interface Section {
  graph: Graph;
  header: HTMLElement;
  body: HTMLElement;
}

const sectionMap: Record<ViewName, Section> = {
  content: {
    graph: contentGraph,
    header: must(
      document.querySelector<HTMLElement>('.accordion-header[data-view="content"]'),
      'the Content accordion header'
    ),
    body: byId('graphContent'),
  },
  tables: {
    graph: tablesGraph,
    header: must(
      document.querySelector<HTMLElement>('.accordion-header[data-view="tables"]'),
      'the Tables accordion header'
    ),
    body: byId('graphTables'),
  },
  diagrams: {
    graph: diagramsGraph,
    header: must(
      document.querySelector<HTMLElement>('.accordion-header[data-view="diagrams"]'),
      'the Diagrams accordion header'
    ),
    body: byId('graphDiagrams'),
  },
};

/** A `data-view` attribute is a string from the DOM, so it is checked before it is used as a key. */
function mustViewName(value: string | undefined): ViewName {
  if (value === undefined || !Object.hasOwn(sectionMap, value)) {
    throw new Error(`graphite.md: the preview markup names an unknown outline view (${String(value)})`);
  }
  return value as ViewName;
}

function findRow(id: string): { view: ViewName; section: Section; row: TocRow } | null {
  for (const [view, section] of Object.entries(sectionMap)) {
    const row = section.graph.rows.find((candidate) => candidate.target === id);
    if (row) return { view: mustViewName(view), section, row };
  }
  return null;
}

// ================= accordion: at most one section expanded =================
/** Opens one of the outline's views and shuts the others, or shuts all three. */
function applyView(view: ViewName | null): void {
  Object.values(sectionMap).forEach((section) => {
    section.header.classList.remove('expanded');
    section.body.classList.add('collapsed');
  });
  if (view === null) return;
  const { header, body, graph } = sectionMap[view];
  header.classList.add('expanded');
  body.classList.remove('collapsed');
  requestAnimationFrame(() => {
    graph.drawGraph();
  });
}

function showView(view: ViewName | null): void {
  openView = view;
  applyView(view);
  persistState();
}

document.querySelectorAll<HTMLElement>('.accordion-header').forEach((header) => {
  header.addEventListener('click', () => {
    showView(header.classList.contains('expanded') ? null : mustViewName(header.dataset.view));
  });
});

// The markup opens Content, so only another answer has anything to put back.
if (openView !== 'content') applyView(openView);

// ================= collapsible content sections (prose collapse — separate
//                    from the TOC graph, which is never collapsible itself) =================
// Delegated to the document rather than bound to each heading, because the
// headings do not outlive a re-render — a page reload replaces every one of them
// and the listeners bound to them go with it, leaving headings that look
// clickable and are not. The three other click handlers in this file are already
// on the document for the same reason; this was the last one holding a
// reference to an element that goes away.
//
// A missing target is checked rather than asserted here, unlike the per-element
// version it replaces. Bound to a heading, `data-target` was the renderer's own
// markup and `must` was the right shape for it; delegated, this handler sees
// whatever was clicked, and the losing case should be this handler doing nothing
// rather than an exception thrown at the document.
document.addEventListener('click', (e) => {
  const head = closestOf(e.target, '.section-head');
  // A link in a heading is a link. Following it is not a request to fold.
  if (!head || closestOf(e.target, 'a[href]')) return;
  const target = head.dataset.target;
  if (target === undefined) return;
  const body = document.getElementById(target);
  if (!body) return;
  setCollapsed(body, !body.classList.contains('collapsed'));
  // A fold changes which headings are on screen — it takes a whole subtree's
  // worth of them off, and shortens the document, which can carry the reader
  // past a heading they have not scrolled to. The browser fires no scroll event
  // for that on its own, and the sweep is the only thing that knows a heading
  // without a box is not a heading you can be reading, so it is asked again
  // rather than left holding an answer about a section that is now folded.
  onScroll();
});

/**
 * Folds or unfolds one section, in the DOM alone.
 *
 * The chevron is part of it because it is the same piece of state drawn twice: a
 * folded section and its arrow have never been allowed to disagree. Both halves
 * are guarded rather than asserted, which is what the callers did between them
 * before — nothing in this file navigates by chevron, so a heading without one
 * should cost its arrow's animation and not the navigation.
 *
 * `until-found` rather than `display: none`, because Ctrl+F looks inside the
 * one and not the other. See the listener below. It also lets mermaid measure
 * what it draws in there, which came out empty while nothing had a size.
 */
function applyCollapsed(body: Element, collapsed: boolean): void {
  body.classList.toggle('collapsed', collapsed);
  if (collapsed) body.setAttribute('hidden', 'until-found');
  else body.removeAttribute('hidden');
  const head = document.querySelector<HTMLElement>(`[data-target="${body.id}"].section-head`);
  const chev = head?.querySelector<HTMLElement>('.chev');
  if (chev) chev.classList.toggle('collapsed', collapsed);
}

/**
 * Folds or unfolds one section, and remembers it.
 *
 * Both sites that change a section's collapse state go through here: the
 * heading click, and `uncover` on the way to something in the page. They have
 * to agree about the remembered set as well as the class.
 */
function setCollapsed(body: Element, collapsed: boolean): void {
  applyCollapsed(body, collapsed);
  if (body.id === '') return;
  if (collapsed) collapsedBodies.add(body.id);
  else collapsedBodies.delete(body.id);
  persistState();
}

// Ctrl+F has found something in a folded section and is about to go there. It
// asks each section around the match in turn, the outermost first.
document.addEventListener('beforematch', (e) => {
  const body = closestOf(e.target, '.section-body');
  if (body?.classList.contains('collapsed')) setCollapsed(body, false);
});

/**
 * Puts back what the reader had folded away.
 *
 * Driven by the remembered ids rather than by scanning the document. An id the
 * new render no longer produces is skipped rather than chased: a section the
 * document has deleted is gone, and one it has renamed comes back open. There is
 * no way to tell that a renamed section is the same section, so claiming
 * otherwise would be a guess wearing persistence's clothes.
 */
function restoreCollapsed(): void {
  for (const id of collapsedBodies) {
    const body = document.getElementById(id);
    if (body) applyCollapsed(body, true);
  }
}

/**
 * The document's own `<details>`, by a name that survives a re-render.
 *
 * They fold like a section does and are lost to a re-render the same way, so
 * without this an edit inside an open one shut it under the author at every
 * pause. They carry no id, so each is named by its summary.
 */
const detailsByName = byName(
  document.querySelectorAll<HTMLDetailsElement>('#contentInner details'),
  (el) => el.querySelector('summary')?.textContent.trim() ?? ''
);
for (const [name, el] of detailsByName) {
  const open = arrangedDetails.get(name);
  if (open !== undefined) el.open = open;
}

// `toggle` does not bubble, so it is caught on the way down.
document.addEventListener('toggle', (e) => {
  for (const [name, el] of detailsByName) {
    if (el === e.target) {
      arrangedDetails.set(name, el.open);
      persistState();
    }
  }
}, true);

/**
 * Opens whatever an element is folded away in: the section it is the heading
 * of, every section around it, and any `<details>`.
 *
 * A heading sits beside its section's body and not inside it, so the walk
 * starts from the body. Started from the heading it would open the sections
 * around the one being pointed at and leave that one shut.
 */
function uncover(target: HTMLElement): void {
  const own = target.closest<HTMLElement>('.section-head')?.dataset.target;
  let el: Element | null = (own === undefined ? null : document.getElementById(own)) ?? target;
  for (; el; el = el.parentElement) {
    if (el.matches('.section-body.collapsed')) setCollapsed(el, false);
    else if (el.matches('details')) el.open = true;
  }
}

// ================= soft (eased) scroll-to, with a lock so scroll-spy
//                    can't fight the click mid-animation =================
let navLock = false;

/** Where the reading pane has to be scrolled to for an element to sit just under its top edge. */
function scrollTopFor(el: Element): number {
  return contentPane.scrollTop + el.getBoundingClientRect().top - contentPane.getBoundingClientRect().top - 24;
}

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function animateScrollTo(el: HTMLElement, target: number, duration: number, onDone: () => void): void {
  const start = el.scrollTop;
  const change = target - start;
  if (Math.abs(change) < 1) {
    onDone();
    return;
  }
  const startTime = performance.now();
  const step = (now: number): void => {
    const elapsed = Math.min((now - startTime) / duration, 1);
    el.scrollTop = start + change * easeInOutCubic(elapsed);
    if (elapsed < 1) requestAnimationFrame(step);
    else onDone();
  };
  requestAnimationFrame(step);
}

function pulseDot(id: string): void {
  const found = findRow(id);
  if (!found) return;
  const { dot } = found.row;
  dot.classList.remove('pulse');
  // Reading a layout property forces the browser to recompute style, so the
  // class going back on below restarts the animation instead of being coalesced
  // into "already pulsing". Deleting the read kills the pulse, and nothing else
  // in this repo covers that animation.
  //
  // The rule is right that `void` does nothing at the language level — the read
  // is the effect, and `void` is only here to mark the discarded value as
  // intended, since a bare `dot.offsetWidth;` is a no-unused-expressions error
  // instead. Rewriting a behaviour-critical line to satisfy a linter is the one
  // fix this file should not take.
  // eslint-disable-next-line @typescript-eslint/no-meaningless-void-operator -- forced reflow; the read is the effect, see above
  void dot.offsetWidth;
  dot.classList.add('pulse');
}

function navigateTo(id: string): void {
  // A section is reached by its heading. A table or a diagram has none, and is
  // the element itself.
  const target =
    document.querySelector<HTMLElement>(`[data-target="${id}"].section-head`) ?? document.getElementById(id);
  if (target) uncover(target);

  const found = findRow(id);
  if (found) {
    if (found.section.body.classList.contains('collapsed')) {
      showView(found.view);
    }
    found.section.graph.setActive(id);
  }

  navLock = true;
  if (target) {
    animateScrollTo(contentPane, scrollTopFor(target), 520, () => {
      navLock = false;
      if (found) found.section.graph.setActive(id);
    });
  } else {
    navLock = false;
  }
  pulseDot(id);
}

// ================= custom overlay scrollbars =================
/** What a bar reads and writes, for each way it can run. */
const DOWN = { view: 'clientHeight', all: 'scrollHeight', at: 'scrollTop', length: 'height', start: 'top', pointer: 'clientY' } as const;
const SIDEWAYS = { view: 'clientWidth', all: 'scrollWidth', at: 'scrollLeft', length: 'width', start: 'left', pointer: 'clientX' } as const;

interface ScrollbarParts {
  /** What the reader points at to see the bar. */
  wrap: HTMLElement;
  /** What scrolls. */
  body: HTMLElement;
  track: HTMLElement;
  thumb: HTMLElement;
}

/** Returns its `sync`, for whoever changes what the bar measures without scrolling it. */
function attachScrollbar({ wrap, body, track, thumb }: ScrollbarParts, way: typeof DOWN | typeof SIDEWAYS): () => void {
  let hideTimer: number | undefined;
  /** How far the thumb can go: the track, less its own length. */
  let travel = 0;

  function sync(): void {
    const lane = track[way.view];
    const view = body[way.view];
    // A hidden wrap measures as zero everywhere, and `0/0` is NaN — which does
    // not throw. The thumb would be handed the literal "NaNpx" for its length
    // and its position, the style system would accept both and apply neither,
    // and the bar would come back from the fold invisible with nothing logged
    // anywhere to say why. The window resize listener fires whether or not a
    // pane is showing, which is how a hidden wrap gets synced at all; there is
    // simply nothing to sync, so it is said here rather than at each caller.
    if (lane === 0 || view === 0) return;
    // A pixel of slack, because both numbers are rounded and what fits exactly
    // can come out one apart.
    const beyond = body[way.all] - view;
    const scrolls = beyond > 1;
    // Put back as well as taken away: what fits now can grow, and its bar used
    // to stay invisible for good once it had been (#78).
    thumb.style.opacity = scrolls ? '' : '0';
    thumb.style.pointerEvents = scrolls ? 'auto' : 'none';
    if (!scrolls) return;
    const length = Math.max((view / body[way.all]) * lane, 24);
    travel = lane - length;
    thumb.style[way.length] = `${length}px`;
    thumb.style[way.start] = `${(body[way.at] / beyond) * travel}px`;
  }

  body.addEventListener('scroll', () => {
    sync();
    wrap.classList.add('scrolling');
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      wrap.classList.remove('scrolling');
    }, 700);
  }, { passive: true });

  thumb.addEventListener('mousedown', (e) => {
    const from = e[way.pointer];
    const was = body[way.at];
    // The body crosses all there is to scroll while the thumb crosses its own
    // way, so this is what keeps the thumb under the pointer.
    const perPixel = (body[way.all] - body[way.view]) / travel;
    const drag = (move: MouseEvent): void => {
      body[way.at] = was + (move[way.pointer] - from) * perPixel;
    };
    thumb.classList.add('dragging');
    window.addEventListener('mousemove', drag);
    window.addEventListener('mouseup', () => {
      window.removeEventListener('mousemove', drag);
      thumb.classList.remove('dragging');
    }, { once: true });
    e.preventDefault();
  });
  return sync;
}

const paneScrollbars = Array.from(document.querySelectorAll<HTMLElement>('.scroll-wrap')).flatMap((wrap) => {
  const part = (name: string): HTMLElement => must(wrap.querySelector<HTMLElement>(`.${name}`), `a .${name} inside a scroll wrap`);
  const body = part('scroll-body');
  const syncs = [attachScrollbar({ wrap, body, track: part('scroll-track'), thumb: part('scroll-thumb') }, DOWN)];
  // The reading pane has one of these too, for HTML its author made wider than
  // the page. Everything else that is too wide scrolls by itself, below.
  const track = wrap.querySelector<HTMLElement>(':scope > .sideways');
  const thumb = track?.querySelector<HTMLElement>('.scroll-thumb');
  if (track && thumb) syncs.push(attachScrollbar({ wrap, body, track, thumb }, SIDEWAYS));
  return syncs;
});
/**
 * Puts the panes' bars right after something other than scrolling: the window is
 * resized, the outline folds or comes back, what is in the page grows.
 */
function syncScrollbars(): void {
  paneScrollbars.forEach((sync) => {
    sync();
  });
}
syncScrollbars();
window.addEventListener('resize', syncScrollbars);

// ================= what scrolls sideways in the text =================
// Each is put in a wrap that its bar can lie over, since what lies in it would
// scroll away with it. A table cannot scroll at all and gets a box that can. All
// of it is done here rather than by the renderer because this finds what was
// written in raw HTML as well.
for (const el of document.querySelectorAll<HTMLElement>(
  '#contentInner :is(table:not(table table), pre, .katex-display, .mermaid)'
)) {
  const wrap = document.createElement('div');
  const track = document.createElement('div');
  const thumb = document.createElement('div');
  wrap.className = 'side-wrap';
  track.className = 'scroll-track sideways';
  thumb.className = 'scroll-thumb';
  track.append(thumb);
  el.replaceWith(wrap);
  let body = el;
  if (el.matches('table')) {
    body = document.createElement('div');
    body.className = 'table-box';
    body.append(el);
    wrap.classList.add('table-wrap');
    fadeWhereThereIsMore(body, el);
  }
  wrap.append(body, track);
  // Measured when the reader points at it, which is when it is first seen, and
  // not here: a document can have hundreds of these, and asking one for its size
  // lays out the page.
  wrap.addEventListener('pointerenter', attachScrollbar({ wrap, body, track, thumb }, SIDEWAYS));
}

/**
 * Tells the stylesheet how much of a table there still is to the right.
 *
 * A cut that falls between two columns looks like the end of the table, and the
 * bar only shows itself to a reader who points at it.
 */
function fadeWhereThereIsMore(box: HTMLElement, table: HTMLElement): void {
  const measure = (): void => {
    const more = box.scrollWidth - box.clientWidth - box.scrollLeft;
    box.classList.toggle('more', more > 1);
    box.style.setProperty('--more', `${more}px`);
  };
  box.addEventListener('scroll', measure, { passive: true });
  const sizes = new ResizeObserver(measure);
  sizes.observe(box);
  sizes.observe(table);
}

// ================= folding the outline pane away =================
// The pane is a fixed 300px flex item, and a reader who is here to read rather
// than to navigate is giving it a share of the window for something they are
// not looking at.
//
// How the fold is *drawn* belongs to the stylesheet and depends on
// `graphiteMd.animation`: a width transition when it is on, and the
// `display: none` it has always been when it is off. What belongs here is that
// the two are not interchangeable to the code around them — a transition takes
// 200ms to finish and a display change does not — so the wait below is chosen
// to match, from the same answer the CSS is working from.
const tocWrap = byId('tocPaneWrap');
const outlineToggle = byId('outlineToggle');

/**
 * Whether the fold on this page actually takes time to finish.
 *
 * Asked of the element rather than of the setting, because the answer comes
 * from two places that both belong to the stylesheet: `graphiteMd.animation`
 * decides whether the width is transitioned at all, and `prefers-reduced-motion`
 * takes that transition away again for a reader who has asked the system for
 * less motion. Reading the computed duration is the one question that covers
 * both, and unlike a second copy of the rules here it cannot drift from the CSS.
 */
function foldIsAnimated(): boolean {
  return parseFloat(getComputedStyle(tocWrap).transitionDuration) > 0;
}

/**
 * Runs `fn` once the pane's width has stopped moving.
 *
 * `transitionend` fires once per animated property, so it is filtered to the one
 * the width is made from: the border's colour fades over the same 200ms and would
 * otherwise be able to answer first. The timer is the backstop for a transition
 * that never runs at all — a backgrounded tab does not animate — because a page
 * waiting on an event that never came would leave the reading column's bar the
 * wrong size for as long as it stayed open. Both paths go through one `done`
 * flag, so whichever arrives first wins and the other costs nothing.
 */
function whenWidthSettles(fn: () => void): void {
  let done = false;
  const finish = (): void => {
    if (done) return;
    done = true;
    tocWrap.removeEventListener('transitionend', onEnd);
    fn();
  };
  const onEnd = (event: TransitionEvent): void => {
    if (event.propertyName === '--open') finish();
  };
  tocWrap.addEventListener('transitionend', onEnd);
  setTimeout(finish, 400);
}

/** Draws the fold, and keeps the button's announcement in step with it. */
function applyOutlineCollapsed(collapsed: boolean): void {
  tocWrap.classList.toggle('collapsed', collapsed);
  // Folded, the pane is either `display: none` or a zero-width box, and only
  // the first of those takes it out of the tab order on its own — the animated
  // fold leaves a pane that is still there, invisible, and reachable by Tab
  // from the reading column. `inert` is the one property that means "not there"
  // to a keyboard and a screen reader alike, and it says the same thing in both
  // folds rather than only the one that gets it for free.
  tocWrap.inert = collapsed;
  // `aria-expanded` is the pane's state and the label is the action, so the two
  // read as opposites — a button whose announcement contradicts what it does is
  // worse for a screen reader than one that says nothing at all.
  outlineToggle.setAttribute('aria-expanded', String(!collapsed));
  outlineToggle.setAttribute('aria-label', collapsed ? 'Show the outline' : 'Hide the outline');
}

function setOutlineCollapsed(collapsed: boolean): void {
  outlineCollapsed = collapsed;
  // Read before the fold is drawn, because drawing it is what takes focus away:
  // an element inside a `display: none` subtree cannot hold focus and an inert
  // one is not allowed to, so the browser moves focus to the body either way —
  // which drops a keyboard reader at the top of the document with no sign of
  // where they were. The control that closed the pane is the one place they can
  // carry on from, and only when focus was inside the pane: taking it from the
  // document on every fold would be its own bug.
  const focusWasInPane = tocWrap.contains(document.activeElement);
  applyOutlineCollapsed(collapsed);
  persistState();
  if (collapsed && focusWasInPane) outlineToggle.focus();

  // One frame, in both directions, because the fold changes the width of the
  // pane that does not fold: the content column keeps its percentage of a wider
  // pane, so every paragraph in it re-wraps and there is a different amount of
  // it to scroll. The scrollbars are re-synced from here rather than from the
  // resize listener, which never hears about this — and sync() writes nothing
  // while the outline is gone, so the folded wrap is a no-op either way.
  //
  // The graphs are redrawn only on the way back, and that is the half that
  // cannot be left to a later resize: a window resize while the pane was folded
  // redrew all three, and a graph whose rows sit inside a `display: none` pane
  // lays out none of them — drawGraph clears its svg before it gives up, so the
  // outline would come back as a blank corner with nothing logged. The frame is
  // also what makes the rows measurable again: the class is off, but the layout
  // that follows it has not happened yet. The state is read when the frame runs
  // rather than captured from the argument, so two clicks inside one frame
  // cannot queue a draw for a state the page has already left.
  requestAnimationFrame(() => {
    if (!outlineCollapsed) {
      contentGraph.drawGraph();
      tablesGraph.drawGraph();
      diagramsGraph.drawGraph();
    }
    // An animated fold is not over when that frame runs. The reading column is
    // still re-wrapping under a wrap that is on its way to zero, so syncing
    // there measures a layout the page is about to leave — the content bar comes
    // back the wrong size and stays wrong until the reader happens to scroll.
    // The end of the width transition is the first moment the geometry is real.
    if (foldIsAnimated()) whenWidthSettles(syncScrollbars);
    else syncScrollbars();
  });
}

outlineToggle.addEventListener('click', () => {
  setOutlineCollapsed(!outlineCollapsed);
});

// The inline script in the head folded the pane already, through a class on the
// root, so that no page is ever laid out with it open. This is the same fold by
// the pane's own class, with the button and the keyboard told about it. The two
// change hands in one step, which leaves the browser nothing to animate.
applyOutlineCollapsed(outlineCollapsed);
document.documentElement.classList.remove('outline-collapsed');

// ================= scroll-spy (content headings only, suppressed while navLock is true) =================
// Every heading in the document, in document order, collected once. The ones
// inside a folded section are in here on purpose: a fold is the sweep's own
// problem to notice, below, and filtering them out at collection time would
// mean collecting again on every fold.
const headings = Array.from(document.querySelectorAll<HTMLElement>('.section-head'));

/** How far below the pane's top edge a heading has to fall to be the one being read. */
const ACTIVE_HEADING_LINE = 80;

/**
 * Whether the pane has no more to scroll.
 *
 * One pixel of slack rather than an exact comparison: a fractional zoom level
 * leaves `scrollTop` a fraction short of `scrollHeight - clientHeight`, and a
 * preview that is for ever "not quite at the bottom" is the failure this
 * exists to describe.
 */
function atEndOfScroll(): boolean {
  return contentPane.scrollTop + contentPane.clientHeight >= contentPane.scrollHeight - 1;
}

function onScroll(): void {
  if (navLock) return;
  const paneTop = contentPane.getBoundingClientRect().top;

  // The last heading whose top has passed the line. Initialised to the first so
  // that a reader who has not scrolled yet sees the opening section rather than
  // no section at all.
  //
  // A heading that is not shown is skipped, and that is the one part of this
  // that is not geometry. A folded section keeps its contents where Ctrl+F can
  // find them, and asked for its place, a heading in there answers with one: the
  // browser lays the section out just to say. So every heading in it would sit
  // right under the fold, and the last of them would win whenever the fold is
  // the last thing to have passed the line. `checkVisibility` is the question
  // meant, and is asked first because it costs no layout.
  //
  // `lastVisible` falls out of the same pass, for the rule below.
  const first = headings[0];
  let currentId: string | null = first?.dataset.target ?? null;
  let lastVisible: HTMLElement | null = null;
  for (const h of headings) {
    if (!h.checkVisibility()) continue;
    lastVisible = h;
    if (h.getBoundingClientRect().top - paneTop < ACTIVE_HEADING_LINE) currentId = h.dataset.target ?? null;
  }

  // The rule above cannot reach the end of a document by itself. Scrolling
  // stops when the document's end meets the pane's bottom edge, so a heading
  // passes the line only if what follows it is at least as tall as the pane —
  // and what follows the last heading is one section body, normally shorter
  // than that. That heading, and often the two or three before it, can
  // therefore never be reached, and the highlight stops advancing while the
  // page still has more to show.
  //
  // At the end of the scroll the last heading that has a box is the one on
  // screen, whatever its distance from the top. Which is why the sweep above
  // has to know about folded sections for this to be right: in a document whose
  // last section is folded, the last heading overall is a hidden one.
  //
  // Only when the pane can scroll at all. A document that fits entirely has no
  // end to reach — and `atEndOfScroll` is true of it from the first frame, for
  // the same reason — so the sweep has already answered for it.
  const scrollable = contentPane.scrollHeight > contentPane.clientHeight;
  if (lastVisible !== null && scrollable && atEndOfScroll()) {
    currentId = lastVisible.dataset.target ?? null;
  }

  contentGraph.setActive(currentId);
}
contentPane.addEventListener('scroll', onScroll);

// ================= messages from the host =================
// The reading width and the fold's speed, pushed live when settings.json is edited
// directly under an open preview (there is no in-panel UI for them), and the
// palette command's request to fold the outline.
window.addEventListener('message', (event: MessageEvent<unknown>) => {
  const message = event.data;
  if (!isHostToWebview(message)) return;
  // A switch rather than an `if`, for the same reason the host's handler is
  // one: switch-exhaustiveness-check fails the build when a variant is added to
  // HostToWebview and not handled here.
  switch (message.type) {
    // Heard by the guard in webviewHtml.ts, which is listening before this
    // script has loaded. There is nothing left to do about it here.
    case 'shown':
      return;
    case 'goTo':
      goTo(message.fragment);
      return;
    case 'contentWidth':
      document.body.style.setProperty('--content-width', `${message.value}%`);
      return;
    // The fold's speed, changed under an open preview. It is an attribute
    // rather than a class on the pane because the page is rebuilt from a string
    // on every render and the stylesheet keys both folds off the body — see the
    // CSS, and `buildWebviewHtml` for where it is first written.
    case 'animation':
      document.body.dataset.anim = message.value ? 'smooth' : 'instant';
      return;
    // The palette route to the fold the corner button offers, and it goes
    // through the same `setOutlineCollapsed` for that reason: the announcement,
    // the persisted state and the redraw-on-reopen all live in there, and a
    // second path that folded the pane without them would leave a button
    // claiming the opposite of what the page is showing.
    case 'toggleOutline':
      setOutlineCollapsed(!outlineCollapsed);
      return;
  }
});

// ================= checklist checkboxes — click writes back to the source file =================
document.addEventListener('click', (e) => {
  const box = closestOf(e.target, '.task-checkbox');
  if (!box) return;
  const line = box.dataset.line;
  if (line === undefined) return;
  const nowChecked = !box.classList.contains('checked');
  box.classList.toggle('checked', nowChecked); // optimistic — avoids a flicker before the doc-edit round-trips
  vscode.postMessage({ type: 'toggleTask', page: previewData.page, line: Number(line), checked: nowChecked });
});

// ================= in-page anchor links (headings, footnotes etc.) =================
// VS Code webviews don't run native fragment navigation when a link is
// clicked, and the page scrolls in inner .scroll-body containers rather
// than the document anyway — so #hash links (a table of contents, footnote
// refs [^1] -> #fn1 and footnote backrefs ↩︎ -> #fnref1, plus any other anchor
// whose target exists) get the same JS-driven soft scroll the outline uses.
const anchoredHeadings = Array.from(document.querySelectorAll<HTMLElement>('.doc-title, .section-head'));
const namedAnchors = Array.from(document.querySelectorAll<HTMLElement>('#contentInner a[name]'));

/** A heading's anchor less the parts that get written wrong: case, doubled hyphens, an emoji's invisible half. */
function looseAnchor(name: string): string {
  return name.toLowerCase().replace(/[\u200d\ufe0e\ufe0f]/gu, '').replace(/-+/g, '-').replace(/^-|-$/g, '');
}

/**
 * The element a fragment names: one with that id, or the `<a name>` that a lot
 * of READMEs still link to.
 *
 * Failing both, a heading whose anchor is nearly that. GitHub's rule for making
 * one has corners that people get wrong, and this preview got them wrong too
 * until #77, so links that are a hyphen out are in documents already.
 */
function findAnchor(fragment: string): HTMLElement | null {
  // The renderer writes `#café` as `#caf%C3%A9`, and the id it means is `café`.
  let name = fragment;
  try {
    name = decodeURIComponent(fragment);
  } catch {
    // a `%` that is not an escape stands for itself
  }
  const exact = document.getElementById(name) ?? namedAnchors.find((a) => a.getAttribute('name') === name);
  if (exact) return exact;
  const loose = looseAnchor(name);
  if (loose === '') return null;
  return anchoredHeadings.find((heading) => looseAnchor(heading.id) === loose) ?? null;
}

/** The heading this page was opened at, by a link from another document. */
const opensAt = previewData.fragment === undefined ? null : findAnchor(previewData.fragment);

/**
 * Takes the reader to what a fragment names. False when it names nothing here.
 *
 * With no element called that, `#top` and a bare `#` are the top of the page,
 * as they are in a browser.
 */
function goTo(fragment: string): boolean {
  const target = findAnchor(fragment);
  if (!target && !/^(?:top)?$/i.test(fragment)) return false;
  if (target) uncover(target);
  navLock = true;
  animateScrollTo(contentPane, target ? scrollTopFor(target) : 0, 520, () => {
    navLock = false;
    onScroll(); // resync the outline highlight now that scrolling settled
  });
  return true;
}

document.addEventListener('click', (e) => {
  const a = closestOf(e.target, 'a[href^="#"]');
  if (!a) return;
  if (!goTo(must(a.getAttribute('href'), 'an anchor href').slice(1))) return; // names nothing — leave the click alone
  e.preventDefault();

  // VS Code registers its own link handling on the window, which runs after
  // this listener — and does not check defaultPrevented, unlike its drag and
  // context-menu handlers. Left to bubble, an anchor gets scrolled twice: ours,
  // then its own instant scrollIntoView. Document is the last node before
  // window, so stopping here is what keeps the click ours.
  e.stopPropagation();
});

// ================= real links — the host decides where they go ==========
// A plain <a href="setup.md"> left to the webview is handed to VS Code as
// an external URL, and because ".md" is Moldova's TLD the browser opens
// https://setup.md/ — a stranger's website — instead of the file sitting
// next to the document. Same for any relative path. Nothing here decides
// the destination; the host resolves it against the document (see
// openLink in extension.ts) so the webview never needs to know the path.
document.addEventListener('click', (e) => {
  const a = closestOf(e.target, 'a[href]');
  if (!a) return;
  const href = a.getAttribute('href') ?? '';
  if (!href || href.startsWith('#')) return; // in-page anchors handled above
  e.preventDefault();

  // The other half of the anchor handler's note above, and the reason an
  // external link opened two tabs: VS Code's own window-level handler posts
  // `did-click-link` for any <a> with an href and never checks
  // defaultPrevented, so the workbench opened the URL alongside this message.
  // Both routes are the host's to route, and only one of them knows where a
  // relative path should land — so the event stops here.
  e.stopPropagation();
  vscode.postMessage({ type: 'openLink', page: previewData.page, href });
});

// ================= halftone dot grid — computed from real pixel size, never stretched =================
function buildHalftone(el: Element): void {
  const w = el.clientWidth;
  const h = el.clientHeight;
  if (w === 0 || h === 0) return;

  const cell = 8;
  const cols = Math.max(1, Math.round(w / cell));
  const rows = Math.max(1, Math.round(h / cell));
  const colStep = w / cols;
  const rowStep = h / rows;
  const maxR = colStep * 0.66;
  const minR = 0.35;

  let svg = el.querySelector('.halftone-svg');
  if (!svg) {
    svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('class', 'halftone-svg');
    el.insertBefore(svg, el.firstChild);
  }
  svg.innerHTML = '';
  svg.setAttribute('width', `${w}`);
  svg.setAttribute('height', `${h}`);
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);

  const dotColor = getComputedStyle(document.documentElement).getPropertyValue('--bg-code').trim();

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const frac = cols > 1 ? c / (cols - 1) : 0;
      const eased = Math.pow(frac, 1.4);
      const rad = maxR * (1 - eased) + minR * eased;
      const cx = c * colStep + colStep / 2;
      const cy = r * rowStep + rowStep / 2;
      const circle = document.createElementNS(svgNS, 'circle');
      circle.setAttribute('cx', `${cx}`);
      circle.setAttribute('cy', `${cy}`);
      circle.setAttribute('r', `${rad}`);
      circle.setAttribute('fill', dotColor);
      svg.appendChild(circle);
    }
  }
}

const callouts = Array.from(document.querySelectorAll('.callout'));
callouts.forEach((el) => {
  buildHalftone(el);
});

// The feature test is the point, and lib.dom cannot express it: ResizeObserver
// is typed as always present because it is, in the web platform this program
// compiles against. It is not present in older VS Code webviews, which is what
// the else branch is for — `--fix` deletes the check and the halftone dots stop
// resizing to their container with nothing else to show for it.
// eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- feature test for older webviews; lib.dom types it as always present
if (window.ResizeObserver) {
  const ro = new ResizeObserver((entries) => {
    entries.forEach((entry) => {
      buildHalftone(entry.target);
    });
  });
  callouts.forEach((el) => {
    ro.observe(el);
  });
  // A section unfolds, a diagram is drawn, and the window was never resized.
  new ResizeObserver(syncScrollbars).observe(byId('contentInner'));
} else {
  window.addEventListener('resize', () => {
    callouts.forEach((el) => {
      buildHalftone(el);
    });
  });
}

// ================= scroll position survives re-renders =================
// Without this, toggling a checkbox or typing a keystroke snaps the preview back
// to the top. Where it is stashed, and why that store is one object rather than
// one value, is in the webview-state block at the top of this file.
let saveScrollScheduled = false;
contentPane.addEventListener('scroll', () => {
  if (!saveScrollScheduled) {
    saveScrollScheduled = true;
    requestAnimationFrame(() => {
      saveScrollScheduled = false;
      persistState();
    });
  }
}, { passive: true });

/**
 * A message for the host's Output Channel.
 *
 * The webview's own console is invisible unless DevTools is open, so without
 * this a diagram that failed to draw is silent — and silence is
 * indistinguishable from "still working", which is the exact question the
 * channel is opened to answer.
 *
 * Bounded here and bounded again on the far side. The two are not redundant:
 * this one keeps the message this webview sends readable, and the host's holds
 * even if what arrives was not sent by this webview at all.
 */
function logToHost(level: 'info' | 'warn' | 'error', message: string): void {
  vscode.postMessage({ type: 'log', level, message: oneLine(message) });
}

/**
 * An error's message, without its stack.
 *
 * A stack is host-side business — it names this bundle's internal frames and
 * means nothing in a log the user reads — so it is dropped here rather than
 * carried across and stripped later.
 */
function describeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  if (typeof err !== 'object' || err === null) return '';
  try {
    return JSON.stringify(err);
  } catch {
    return '';
  }
}

// The page has two halves to finish: the init frame, and mermaid's own
// asynchronous and much slower pass. Either can finish first, and nothing about
// the page's height is final until both have, and every picture has arrived.
let mermaidDone = false;
let initDone = false;

/** Puts the reader back where they were, as near as the page can get to it yet. */
function place(): void {
  restoreScroll();
  if (!mermaidDone || !initDone || awaited.size > 0) return;
  settled = true;
  // The sizes are new, and a reader who never scrolls would leave them unsaved.
  if (diagramBoxes.length > 0 || pictures.size > 0) persistState();
}

function settle(): void {
  if (!mermaidDone || !initDone) return;
  place();
  if (!profiling) return;
  report(
    `preview load · ${previewData.headings.length} headings, ${previewData.tables.length} tables, ${previewData.diagrams.length} diagrams`
  );
}

// ================= pictures =================
const pictures = byName(document.querySelectorAll<HTMLImageElement>('#contentInner img'), (img) => img.src);

/** The pictures still on their way, each with the width and height its author wrote on it. */
const awaited = new Map<EventTarget | null, { width: string; height: string }>();

/**
 * Leaves room for the pictures until they arrive.
 *
 * A picture has no size before then, and every edit sends all of them for
 * again. The text under one jumped up and came back down, and the browser,
 * which keeps what is on screen still when something above it grows, kept the
 * wrong text still: the reader ended up a picture further down after every edit.
 * The page this one replaced knew how big each came out.
 */
function holdPictureSpace(): void {
  for (const [name, img] of pictures) {
    // Together with the text around it. Left to itself, the browser draws a
    // picture whenever it has finished decoding it.
    img.decoding = 'sync';
    if (img.complete) continue;
    const { width, height } = img.style;
    awaited.set(img, { width, height });
    const size = pictureSizes.get(name);
    if (!size) continue;
    img.style.width = `${size[0]}px`;
    img.style.height = `${size[1]}px`;
  }
}

let measuring = false;

/** Lets a picture be the size it is, and remembers it for the next page. */
function onPictureArrived({ target }: Event): void {
  const own = awaited.get(target);
  if (!own) return;
  awaited.delete(target);
  Object.assign((target as HTMLImageElement).style, own);
  // Once a frame, since a page of pictures arrives all at once, and in the frame
  // that draws them, so that nobody sees the page before it is put right.
  if (measuring) return;
  measuring = true;
  requestAnimationFrame(() => {
    measuring = false;
    for (const [name, img] of pictures) {
      const { width, height } = img.getBoundingClientRect();
      // A picture that is not displayed has no size, and that says nothing about
      // how big it is.
      if (img.complete && height > 0) pictureSizes.set(name, [width, height]);
    }
    place();
  });
}

holdPictureSpace();
// Neither event bubbles, so both are caught on the way down. A picture that
// cannot be loaded has a size too, the size of its description.
document.addEventListener('load', onPictureArrived, true);
document.addEventListener('error', onPictureArrived, true);

// ================= mermaid =================
const diagramBoxes = Array.from(document.querySelectorAll<HTMLElement>('#contentInner .mermaid'));

/**
 * Leaves room for the diagrams until they are drawn.
 *
 * Until mermaid has run, a diagram is its source in a box of some other height.
 * After an edit that is a jump in the page followed by a jump back, wherever
 * the reader is below one. The page this one replaced knew how tall each came
 * out, so the boxes start at that, with the source not shown. See `.drawing` in
 * preview.css.
 */
function holdDiagramSpace(): void {
  if (diagramBoxes.length === 0) return;
  document.body.classList.add('drawing');
  for (const box of diagramBoxes) {
    const height = diagramHeights.get(box.id);
    if (height !== undefined) box.style.height = `${height}px`;
  }
}

/** Lets the boxes be the size of what was drawn, and remembers it for the next page. */
function releaseDiagramSpace(): void {
  document.body.classList.remove('drawing');
  for (const box of diagramBoxes) box.style.height = '';
  for (const box of diagramBoxes) {
    // A diagram that is not displayed has no height, and that says nothing about
    // how tall it is.
    if (box.offsetHeight > 0) diagramHeights.set(box.id, box.offsetHeight);
  }
}

const DIAGRAM_FONT = '"DM Sans", sans-serif';

/**
 * The typefaces mermaid would pick for itself, all set to the page's.
 *
 * Sequence, journey and C4 diagrams each have settings of their own for this,
 * one for every kind of box, and take no notice of the one that is meant to
 * cover everything. Read off mermaid's own defaults, so none is missed.
 */
function diagramFonts(defaults: Record<string, unknown>): Record<string, unknown> {
  const sections = Object.entries(defaults).map(([name, section]) => {
    const keys = Object.keys(recordOf(section)).filter((key) => key.endsWith('FontFamily'));
    return [name, Object.fromEntries(keys.map((key) => [key, DIAGRAM_FONT]))] as const;
  });
  return Object.fromEntries(sections.filter(([, fonts]) => Object.keys(fonts).length > 0));
}

function drawDiagrams(): void {
  const finish = (): void => {
    releaseDiagramSpace();
    mermaidDone = true;
    settle();
  };

  const { mermaid } = window;
  if (!mermaid) {
    // No mermaid on the page. Since the tag is emitted only for a document that
    // has a diagram, that is the ordinary state for most documents — but it is
    // also what a document *with* diagrams looks like when the file failed to
    // load, and the page cannot tell those apart from mermaid's absence alone. It
    // does know how many diagrams it was handed, which is the half that does.
    if (previewData.diagrams.length > 0) {
      logToHost('warn', `this document has ${previewData.diagrams.length} diagrams but mermaid did not load`);
    }
    finish();
    return;
  }

  mermaid.initialize({
    // Off because we draw the diagrams ourselves, so that the page knows when
    // they are done and its height is final.
    startOnLoad: false,
    fontFamily: DIAGRAM_FONT,
    ...diagramFonts(mermaid.mermaidAPI?.defaultConfig ?? {}),
    theme: 'dark',
    themeVariables: {
      background: '#1C1B19',
      primaryColor: '#2A2926',
      primaryTextColor: '#F2EFE7',
      primaryBorderColor: '#E0785A',
      lineColor: '#837F76',
      secondaryColor: '#201F1D',
      tertiaryColor: '#201F1D',
      fontFamily: DIAGRAM_FONT,
    },
  });
  // Times the whole async pass, not just the call: what a reader waits for is
  // the moment the diagrams are on screen, which is when this promise settles.
  //
  // After the font, because mermaid measures every label before it draws the
  // box around it, and in another typeface it would draw the wrong box.
  const doneMermaid = span('mermaid.run');
  document.fonts
    .load(`16px ${DIAGRAM_FONT}`)
    .then(() => mermaid.run({ querySelector: '.mermaid' }))
    .then(() => {
      doneMermaid();
      finish();
    })
    .catch((err: unknown) => {
      doneMermaid();
      logToHost('error', `failed to render mermaid diagrams: ${describeError(err)}`);
      finish();
    });
}

holdDiagramSpace();
// mermaid's own script comes after this one, so while the page is still being
// read it is not here yet. See the tag in webviewHtml.ts for why.
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', drawDiagrams);
else drawDiagrams();

// ================= init =================
requestAnimationFrame(() => {
  // Inside the frame, not around it: the span should measure the work this
  // block does, not the ~16 ms it spent waiting for the next frame.
  const doneInit = span('init');
  // Before the scroll is restored, and that ordering is the whole reason it is
  // here rather than beside the state it reads: folding a section shortens the
  // page, so a scroll position put back first would be clamped against a
  // document taller than the one the reader left — landing short of where they
  // were, and never recovering.
  restoreCollapsed();
  if (opensAt) uncover(opensAt);
  contentGraph.drawGraph();
  onScroll();
  restoreScroll();
  doneInit();
  initDone = true;
  settle();
});
window.addEventListener('resize', () => requestAnimationFrame(() => {
  contentGraph.drawGraph();
  tablesGraph.drawGraph();
  diagramsGraph.drawGraph();
}));
