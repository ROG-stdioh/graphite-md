import * as assert from 'assert';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { countOf, evaluate, evaluateInWindow, settle, textOf, waitFor } from './cdp';

/**
 * The preview, driven for real.
 *
 * Every other layer stops short of the page. The BDD suite renders HTML and
 * reads the string; `scripts/graph-check.ts` loads the bundle into a double
 * whose DOM answers whatever the test author wrote into it — no layout, so
 * `clientHeight` is zero everywhere and the code that measures the page never
 * runs; the integration suite reaches the extension host but cannot see inside
 * a webview at all, by design of the API.
 *
 * These tests connect to the running page over the debugger (see `cdp.ts`) and
 * work it the way a reader does: click the checkbox and look at the file, fold
 * the outline and look at the pane, wait for mermaid and look at the drawing.
 * It is the difference between testing that a message was sent and testing that
 * the feature works.
 *
 * They are also the only tests that can fail for a layout reason — a hidden
 * pane, a zero-height body, an element the CSS moved. That is the class of bug
 * this layer exists for.
 */

const HEADING = 'The heading';
const SECTION = 'A section';

/**
 * Fixtures live in the temp directory, not the repo: several of these tests
 * edit their document, and one of them has to be saved to disk to prove the
 * edit is a real one. A temp directory means a failing run leaves nothing
 * behind, and nothing here can collide with a sample someone is reading.
 */
const FIXTURES = vscode.Uri.file(path.join(os.tmpdir(), 'graphite-md-webview-tests'));

/**
 * The document most of these tests open: one of everything that draws.
 *
 * A title, a paragraph, a section under it (the outline's one row), a task list
 * (the checkbox that writes back), and a blockquote (which the renderer turns
 * into a callout — the element the halftone is drawn on). Small on purpose: the
 * page is rebuilt on every render, and a fixture nobody can read is a fixture
 * nobody will maintain.
 *
 * The title and the section are both here on purpose, and the difference is the
 * part worth keeping: a level-1 heading is the document's own title, which the
 * page shows at the top and the pane does *not* list, while a level-2 heading
 * under it is a section, which the pane exists to list. The fixture used to
 * carry only the title, and the test below — asserting the pane held one row —
 * was written against the behaviour the author expected rather than the one the
 * renderer has.
 */
const DOCUMENT = [
  `# ${HEADING}`,
  '',
  'A paragraph with **bold** and `code`.',
  '',
  `## ${SECTION}`,
  '',
  '- [ ] a task',
  '- [x] a done task',
  '',
  '> A quoted paragraph, which the renderer turns into a callout.',
  '',
].join('\n');

/** The same document, long enough that the reading pane has something to scroll. */
const LONG_DOCUMENT = [
  `# ${HEADING}`,
  '',
  ...Array.from({ length: 400 }, (_, i) => `Line ${i} of a document that is taller than any window.`),
  '',
].join('\n');

/**
 * A document that ends on a short section.
 *
 * The scroll-spy marks the last heading that has passed a line 80px below the
 * pane's top edge, and a heading can only pass it if what follows is tall
 * enough to push it there — which the last heading's own body, one line, never
 * is. The filler above is what makes the page scrollable at all: the rule the
 * test below pins only applies to a pane that has somewhere to scroll to, and
 * a document that fits was already answered for.
 */
const SECTIONS_DOCUMENT = [
  `# ${HEADING}`,
  '',
  ...Array.from({ length: 40 }, (_, i) => `Filler ${i}, one of the lines that makes this page taller than the pane.`),
  '',
  '## First',
  '',
  ...Array.from({ length: 20 }, (_, i) => `More filler ${i}.`),
  '',
  '## Last',
  '',
  'One line under the last heading.',
  '',
].join('\n');

/**
 * A document whose last section holds a subsection.
 *
 * The shape a fold has to be noticed in: the heading a fold takes off the page is
 * the *last* one in the document, so it comes after every heading the reader can
 * still see. At the end of the page the last heading is the one that is lit — so
 * without the sweep knowing the difference, this is the fixture where the row it
 * lights is for a heading that is not on the page.
 */
const FOLD_LAST_DOCUMENT = [
  `# ${HEADING}`,
  '',
  '## First',
  '',
  ...Array.from({ length: 40 }, (_, i) => `Filler ${i}, under the first section.`),
  '',
  '## Last',
  '',
  '### Nested',
  '',
  ...Array.from({ length: 20 }, (_, i) => `Filler ${i}, under the nested one.`),
  '',
].join('\n');

/**
 * A document where the section holding the reader's heading is the one folded.
 *
 * The stack of filler under the last heading is the point of it: the fold takes
 * most of the document's height out from under the reader, and the pane has to
 * still have somewhere to scroll afterwards. A document that suddenly fits is
 * clamped by the browser, and a clamp is a scroll event the sweep would be woken
 * by anyway — which is the case this test is not about. What it is about is the
 * fold that wakes nobody.
 */
const FOLD_FIRST_DOCUMENT = [
  `# ${HEADING}`,
  '',
  '## First',
  '',
  ...Array.from({ length: 20 }, (_, i) => `Filler ${i}, under the first section.`),
  '',
  '### Nested',
  '',
  ...Array.from({ length: 10 }, (_, i) => `Filler ${i}, under the nested one.`),
  '',
  '## Last',
  '',
  ...Array.from({ length: 200 }, (_, i) => `Filler ${i}, under the last section, keeping the page tall.`),
  '',
].join('\n');

/**
 * Mermaid, on its own.
 *
 * A separate fixture rather than a block in the one above, because the diagram
 * is the slowest thing on the page: with the script vendored, `mermaid.run`
 * parses, measures and lays out before it draws, and every test that loaded it
 * would pay for that.
 */
const DIAGRAM_DOCUMENT = [
  `# ${HEADING}`,
  '',
  '```mermaid',
  'graph TD; Start[Start here]-->Finish[Finish there];',
  '```',
  '',
].join('\n');

/** A table that fits, one that does not, and one that does not and is written in HTML. */
const WIDE_DOCUMENT = [
  `# ${HEADING}`,
  '',
  '| a | b |',
  '|---|---|',
  '| 1 | 2 |',
  '',
  '<table id="wide"><tr>' + '<td>a_cell_of_it</td>'.repeat(8) + '</tr></table>',
  '',
  `| ${Array.from({ length: 12 }, (_, i) => `Column${i}`).join(' | ')} |`,
  `|${'---|'.repeat(12)}`,
  `| ${Array.from({ length: 12 }, (_, i) => `value${i}`).join(' | ')} |`,
  '',
].join('\n');

let counter = 0;

/**
 * The name a fixture's own last line carries, so its page can be told from the
 * previous test's.
 *
 * Every fixture here opens with the same level-1 heading, which means a
 * readiness check for "the heading is on the page" is satisfied by the page the
 * *previous* test left up — the panel is closed in teardown and opened again a
 * moment later, and for that moment the old page is still the one answering.
 * Two tests read the wrong document that way before this existed, one of them
 * only sometimes. The marker is unique per fixture and appears nowhere else, so
 * waiting on it waits on the document that was just opened.
 */
function markerOf(doc: vscode.TextDocument): string {
  return path.basename(doc.uri.fsPath, '.md');
}

async function openFixture(content: string): Promise<vscode.TextDocument> {
  await vscode.workspace.fs.createDirectory(FIXTURES);
  const name = `fixture-${counter++}`;
  const uri = vscode.Uri.joinPath(FIXTURES, `${name}.md`);
  // Last, so it cannot shift a line number or become the first paragraph some
  // other assertion reads.
  await vscode.workspace.fs.writeFile(uri, Buffer.from(`${content}\n${name}\n`, 'utf8'));
  const doc = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(doc);
  return doc;
}

/** Open the preview on a document and wait for its content to be on the page. */
async function preview(doc: vscode.TextDocument): Promise<void> {
  await vscode.window.showTextDocument(doc);
  await vscode.commands.executeCommand('graphiteMd.open');
  const marker = markerOf(doc);
  await waitFor(
    `the preview to render ${marker}`,
    `(() => {
      const pane = document.querySelector('#contentInner');
      return pane && pane.textContent.includes(${JSON.stringify(marker)}) ? pane.textContent : null;
    })()`
  );
  // And that it is the last page, not one that is about to be replaced: the
  // marker only says the content arrived, and the host may still have a render
  // in flight behind it. See `settle`.
  await settle();
}

/** An expression that answers whether the outline pane is folded away. */
const FOLDED = 'document.querySelector("#tocPaneWrap").classList.contains("collapsed")';

/** An expression that reads the label of the outline row the sweep has lit. */
const ACTIVE_ROW = `(() => {
  const row = document.querySelector('#graphContent .toc-row.active');
  return row ? row.textContent.trim() : null;
})()`;

/** Where two headings ended up, in pixels below the reading pane's top edge. */
interface Placement {
  /** The heading the reader is meant to be on. Negative is above the edge. */
  anchor: number;
  /** A second heading, named by the caller because the arrangement needs it. */
  other: number;
}

/**
 * An expression that scrolls the reading pane until the `anchor` heading sits
 * `at` pixels under the pane's top edge — negative for above it — and answers
 * where both headings ended up against that same edge, which is the line the
 * sweep reads.
 *
 * The numbers come back so the caller can assert the arrangement it needs rather
 * than assume the page took it: the scroll is clamped at both ends, and a pane
 * that could not reach the position asked for would leave the test asserting
 * about a page it never built.
 */
function scrollToHeading(anchor: string, at: number, other: string): string {
  const selector = (id: string): string => JSON.stringify(`[data-target="${id}"].section-head`);
  return `(() => {
    const pane = document.getElementById('contentPane');
    const paneTop = pane.getBoundingClientRect().top;
    const fromTop = (selector) => document.querySelector(selector).getBoundingClientRect().top - paneTop;
    pane.scrollTop += fromTop(${selector(anchor)}) - (${at});
    return { anchor: fromTop(${selector(anchor)}), other: fromTop(${selector(other)}) };
  })()`;
}

/**
 * An expression that folds the section whose heading carries `bodyId`, and reads
 * the lit row in the same expression.
 *
 * One expression on purpose: the fold asks the sweep again in the same turn, so
 * this reads the answer the fold produced rather than one a later frame settled
 * on — and a second round trip would give a re-render a gap to land in.
 */
function foldSection(bodyId: string): string {
  return `(() => {
    document.querySelector('[data-target=${JSON.stringify(bodyId)}].section-head').click();
    const row = document.querySelector('#graphContent .toc-row.active');
    return row ? row.textContent.trim() : null;
  })()`;
}

/** Poll something on the host side of the boundary, where there is no page to ask. */
async function waitForHost(what: string, probe: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!probe()) {
    if (Date.now() >= deadline) assert.fail(`timed out after ${timeoutMs}ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/**
 * The expression that puts the preview's own page into a frame the test sizes.
 *
 * 300x150 is not a size somebody chose: it is what a browser lays a frame out at
 * when it has never been given one, which is the state the preview is written
 * into more often than not — see the guard in src/webviewHtml.ts. Off-screen
 * rather than `display: none`, which would leave the frame with no layout at all,
 * and it is a frame that has been laid out at the wrong size that this is about.
 *
 * `finish` closes the document, and that is the whole difference between the two
 * tests that start from no size. `load` never fires on a document whose parser is
 * still open, so one test sees the page show itself because the frame was given a
 * size and the other because the page had finished loading — which are the two
 * ways out of the guard, told apart by construction rather than by timing.
 *
 * `state` is what the page before this one stored, for a test about a page that
 * has something to put back.
 */
function pageInFrame(id: string, finish: boolean, size = { w: 300, h: 150 }, state: unknown = null): string {
  return `(() => {
    const frame = document.createElement('iframe');
    frame.id = ${JSON.stringify(id)};
    frame.setAttribute('style', 'position: fixed; left: -10000px; top: 0; width: ${size.w}px; height: ${size.h}px; border: 0');
    document.body.appendChild(frame);
    void frame.offsetWidth; // lay the frame out before writing into it
    const child = frame.contentDocument;
    // The page's own script is what draws the outline, and a copy that throws on
    // its first line is not the page that was reported. A webview is handed this
    // global by VS Code; a frame inside one is not, and the copy runs in a frame.
    child.defaultView.acquireVsCodeApi = () => ({
      postMessage() {},
      getState() { return ${JSON.stringify(state)}; },
      setState() {},
    });
    child.open();
    // outerHTML carries no doctype, and a document without one is laid out in
    // quirks mode — a different layout from the page's, in ways that reach the
    // numbers this reads.
    child.write('<!DOCTYPE html>' + document.documentElement.outerHTML);
    ${finish ? 'child.close();' : ''}
    return ${frameState(id)};
  })()`;
}

/** What the copy of the page looks like at the moment it is asked. */
interface FrameState {
  /** Whether the stylesheet is in, without which nothing else here means anything. */
  styled: boolean;
  visibility: string;
  /** The page's own size, which is not the frame's while the page is held. */
  shell: { w: number; h: number };
  frame: { w: number; h: number };
  overflow: string;
  canvas: string;
  body: string;
}

function frameState(id: string): string {
  return `(() => {
    const child = document.getElementById(${JSON.stringify(id)}).contentDocument;
    const view = child.defaultView;
    const root = view.getComputedStyle(child.documentElement);
    const shell = child.querySelector('.shell');
    const style = view.getComputedStyle(shell);
    const rect = shell.getBoundingClientRect();
    return {
      styled: style.display === 'flex',
      visibility: style.visibility,
      shell: { w: rect.width, h: rect.height },
      frame: { w: view.innerWidth, h: view.innerHeight },
      overflow: root.overflow,
      canvas: root.backgroundColor,
      body: view.getComputedStyle(child.body).backgroundColor,
    };
  })()`;
}

/** An expression that sizes the frame holding the copy. */
function sizeFrame(id: string, w: number, h: number): string {
  return `(() => {
    const { style } = document.getElementById(${JSON.stringify(id)});
    style.width = '${w}px';
    style.height = '${h}px';
  })()`;
}

/** An expression that clicks one of the document's checkboxes, counted from the top. */
function clickTask(index: number): string {
  return `(() => { document.querySelectorAll('#contentInner .task-checkbox')[${index}].click(); })()`;
}

/** An expression that clicks the link with this text. */
function clickLink(text: string): string {
  return `(() => {
    [...document.querySelectorAll('#contentInner a')].find((a) => a.textContent === ${JSON.stringify(text)}).click();
  })()`;
}

/**
 * A document that is on the preview's page and in no tab.
 *
 * Opened the way a click in the explorer opens one, and not with
 * `openTextDocument`: that keeps the document open in this extension host for
 * minutes after its tab has gone, and a closed document is the whole subject.
 */
async function closedFixture(content: string): Promise<vscode.Uri> {
  await vscode.workspace.fs.createDirectory(FIXTURES);
  const uri = vscode.Uri.joinPath(FIXTURES, `closed-${counter++}.md`);
  await vscode.workspace.fs.writeFile(uri, Buffer.from(content, 'utf8'));
  await vscode.commands.executeCommand('vscode.open', uri, vscode.ViewColumn.One);
  const opened = (): vscode.TextDocument | undefined =>
    vscode.workspace.textDocuments.find((doc) => doc.uri.toString() === uri.toString());
  await waitForHost('the document to open', () => vscode.window.activeTextEditor?.document === opened() && opened() !== undefined);
  await vscode.commands.executeCommand('graphiteMd.openToSide');
  await waitFor('the preview to open', `document.querySelector('#contentInner') !== null`);
  await settle();

  const doc = opened();
  assert.ok(doc, 'the document closed itself before its tab was closed');
  await vscode.commands.executeCommand('workbench.action.focusFirstEditorGroup');
  await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
  await waitForHost('the document to close', () => doc.isClosed);
  return uri;
}

/** Opens the box behind Ctrl+F and types into it, which starts the search. */
async function findInPreview(text: string): Promise<void> {
  await vscode.commands.executeCommand('editor.action.webvieweditor.showFind');
  const typed = await evaluateInWindow<boolean>(`(() => {
    const box = document.querySelector('.simple-find-part.visible :is(input, textarea)');
    box?.focus();
    return box !== null && document.execCommand('insertText', false, ${JSON.stringify(text)});
  })()`);
  assert.ok(typed, 'there is no find box to type into');
}

/** Long enough for a render nobody asked for to have happened: the debounce, and then some. */
function pause(ms = 400): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Open the preview in the column beside the document, and wait for it. */
async function previewBeside(doc: vscode.TextDocument): Promise<void> {
  await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.One, preview: false });
  await vscode.commands.executeCommand('graphiteMd.openToSide');
  await shows(doc);
}

/** Wait for the preview to be showing this document, and for it to be done with it. */
async function shows(doc: vscode.TextDocument): Promise<void> {
  const marker = markerOf(doc);
  await waitFor(
    `the preview to show ${marker}`,
    `document.querySelector('#contentInner')?.textContent.includes(${JSON.stringify(marker)})`
  );
  await settle();
}

/**
 * Leaves something on the page that a page which replaced it would not have.
 *
 * Which is the only sure way to ask whether the preview was rebuilt. A rebuilt
 * page restores the reader's place, their folds and the outline's state, and is
 * meant to look like nothing happened.
 */
const MARK_PAGE = '(document.defaultView.graphiteTestMark = true)';
const PAGE_IS_MARKED = 'document.defaultView.graphiteTestMark === true';

const SCROLL_TOP = 'Math.round(document.getElementById("contentPane").scrollTop)';

function scrollTo(top: number): string {
  return `(() => { document.getElementById('contentPane').scrollTop = ${top}; })()`;
}

suite('the preview, driven through its own page', () => {
  teardown(async () => {
    const open = vscode.window.tabGroups.all
      .flatMap((group) => group.tabs)
      .filter((tab) => tab.input instanceof vscode.TabInputWebview);
    if (open.length > 0) await vscode.window.tabGroups.close(open);
    // Saved first, because a file with changes in it does not close. It stays
    // behind as a tab, and the next test that closes its own is handed that one
    // to preview instead.
    await vscode.workspace.saveAll(false);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('renders the document, and the outline beside it', async () => {
    await preview(await openFixture(DOCUMENT));

    const paragraph = await evaluate<string>(textOf('#contentInner p'));
    assert.ok(
      paragraph.includes('A paragraph with'),
      `the document's prose is not on the page; the first paragraph reads ${JSON.stringify(paragraph)}`
    );

    const rows = await waitFor<number>('the outline to be filled in', countOf('#graphContent .toc-row'));
    assert.strictEqual(rows, 1, 'the outline should hold the one section the fixture has');
    // Named the section rather than the title, which is the assertion with
    // teeth: a pane that listed the level-1 heading would also find exactly one
    // row here, and the label is what tells the two apart.
    assert.strictEqual(await evaluate<string>(textOf('#graphContent .toc-row .label')), SECTION);
  });

  // A form in a document must not be one a reader can send. Every render sets
  // the webview's options again, and the first one used to leave out the line
  // that says so, with the default being to allow forms (#78).
  test('keeps forms switched off once a page has been rendered', async () => {
    await preview(await openFixture(DOCUMENT));

    assert.strictEqual(
      await evaluate<boolean>(`document.defaultView.frameElement.sandbox.contains('allow-forms')`),
      false,
      'the frame the page is in allows forms'
    );
  });

  test('ticks a checkbox, and the document behind it changes', async () => {
    const doc = await openFixture(DOCUMENT);
    await preview(doc);

    const line = await waitFor<string>(
      'the first task to render as a checkbox',
      `(() => {
        const box = document.querySelector('#contentInner .task-checkbox');
        return box ? box.dataset.line : null;
      })()`
    );

    // Clicked and read in one expression, deliberately: two round trips leave a
    // gap for a re-render to land in, and the page that replaced this one draws
    // its boxes from the document — which has not been edited yet, because the
    // edit is what the click just asked the host for. Read in the same
    // expression, what the assertion sees is the page's own handler running,
    // which is exactly what it is asserting.
    const responded = await evaluate<boolean>(
      `(() => {
        const box = document.querySelector('#contentInner .task-checkbox');
        box.click();
        return box.classList.contains('checked');
      })()`
    );
    // Optimistic in the page, so this is the click being handled — not the
    // round-trip coming back.
    assert.ok(responded, 'the checkbox did not respond to the click');

    // The boundary no other test crosses: a click in the page, an edit in the
    // extension host, a document that is now different.
    await waitForHost('the message to reach the document', () => doc.getText().includes('- [x] a task'));
    const clickedLine = doc.getText().split('\n')[Number(line)];
    assert.ok(
      clickedLine?.startsWith('- [x]'),
      `line ${line} is the checkbox that was clicked, but it now reads ${JSON.stringify(clickedLine)}`
    );

    // And it is a change to the file, not to a copy of it held in memory.
    await doc.save();
    const written = await vscode.workspace.fs.readFile(doc.uri);
    assert.ok(written.toString().includes('- [x] a task'), 'the edit never reached the file on disk');
  });

  // The page draws the tick itself, the moment it is clicked. So the page the
  // edit would produce is the one already there, and rebuilding it for every box
  // costs a reader working down a checklist their place in it, or a flash of it.
  test('ticks a checkbox without rebuilding the page', async () => {
    const doc = await openFixture(DOCUMENT);
    await preview(doc);
    await evaluate(MARK_PAGE);

    await evaluate(clickTask(0));
    await waitForHost('the first box to reach the document', () => doc.getText().includes('- [x] a task'));
    await evaluate(clickTask(1));
    await waitForHost('the second box to reach the document', () => doc.getText().includes('- [ ] a done task'));

    await pause();
    assert.ok(await evaluate<boolean>(PAGE_IS_MARKED), 'the page was rebuilt to show a tick it had already drawn');
  });

  // The file is VS Code's to follow while it is open in a tab, and nobody's once
  // it is not. The preview used to go on showing the text from the moment the
  // tab was closed — and to use that text's line numbers, against a file that had
  // moved on, to decide where a tick should go. One click turned "Please" into
  // "Pl[x]e".
  test('follows a file whose tab is closed, and ticks the right line of it', async () => {
    const uri = await closedFixture('- [ ] first\n- [ ] second\n');

    const moved = '# Moved\n\nPlease keep this sentence.\n\nAnd this one.\n\n- [ ] first\n- [ ] second\n';
    await vscode.workspace.fs.writeFile(uri, Buffer.from(moved, 'utf8'));
    await waitFor('the change on disk to reach the page', `document.querySelector('.doc-title')?.textContent === 'Moved'`);
    await settle();

    await evaluate(clickTask(1));
    const text = (): string => vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString())?.getText() ?? '';
    await waitForHost('the tick to reach the document', () => text() !== moved && text() !== '');
    assert.strictEqual(text(), moved.replace('- [ ] second', '- [x] second'));
  });

  // The page and the document can disagree for as long as it takes to hear about
  // a change, and a click does not wait. Made to happen here by changing the text
  // in the same breath as the click, which lands inside the debounce every time.
  test('leaves the document alone when the box has moved since the page was drawn', async () => {
    const doc = await openFixture('- [ ] first\n- [ ] second\n');
    await preview(doc);

    const edit = new vscode.WorkspaceEdit();
    edit.insert(doc.uri, new vscode.Position(0, 0), '- [ ] put on top\n');
    await vscode.workspace.applyEdit(edit);
    const before = doc.getText();
    await evaluate(clickTask(0));

    await waitFor('the page to catch up', `document.querySelectorAll('.task-checkbox').length === 3`);
    await settle();
    assert.strictEqual(doc.getText(), before, 'a click changed a line it was not made on');
    assert.strictEqual(
      await evaluate<number>(countOf('.task-checkbox.checked')),
      0,
      'the page kept a tick that is not in the document'
    );
  });

  test('draws the callout halftone, which is only drawn where there is a layout', async () => {
    await preview(await openFixture(DOCUMENT));

    await waitFor<number>('the callout to render', countOf('#contentInner .callout'));
    const dots = await waitFor<number>(
      'the halftone dots to be drawn',
      countOf('#contentInner .callout .halftone-svg circle')
    );
    assert.ok(dots > 0, 'the halftone svg has no dots in it');
  });

  test('measures the scrollbar against a page that overflows', async () => {
    await preview(await openFixture(LONG_DOCUMENT));

    const pane = await evaluate<{ scroll: number; client: number; text: number }>(
      `(() => {
        const pane = document.querySelector('#contentPane');
        return { scroll: pane.scrollHeight, client: pane.clientHeight, text: (document.querySelector('#contentInner') || {}).textContent.length };
      })()`
    );
    assert.ok(
      pane.scroll > pane.client,
      `the fixture did not overflow the reading pane, so there is no scrollbar to measure: ${JSON.stringify(pane)}`
    );

    const height = await waitFor<string>(
      'the scrollbar thumb to be given a height',
      `(() => {
        const thumb = document.querySelector('.content-pane-wrap .scroll-thumb');
        return thumb && thumb.style.height ? thumb.style.height : null;
      })()`
    );
    assert.ok(parseFloat(height) > 0, `the thumb's height is ${height}`);
  });

  // The scroll-spy's own hard case, and the one no other layer can reach: it
  // needs a page that really scrolls and really lays out, which the BDD suite
  // and the graph-check double both lack. Scrolling stops when the document's
  // end meets the pane's bottom edge, so the last heading can only pass the
  // reading line if what follows it is at least as tall as the pane — and what
  // follows it here is one line. The sweep alone leaves the highlight on an
  // earlier section for ever; the end-of-scroll rule is what moves it.
  test('lights the last section when the page is scrolled to its end', async () => {
    await preview(await openFixture(SECTIONS_DOCUMENT));

    // The control, and it is not decoration: a page that lit its last row from
    // the first frame would satisfy the wait below without ever scrolling.
    const start = await waitFor<string>('the outline to light a row', ACTIVE_ROW);
    assert.strictEqual(start, 'First', `the highlight started on ${JSON.stringify(start)}`);

    await evaluate(`(() => {
      const pane = document.getElementById('contentPane');
      pane.scrollTop = pane.scrollHeight;
    })()`);

    await waitFor('the highlight to reach the last section', `${ACTIVE_ROW} === 'Last'`);
  });

  // The other half of the fold, and the half that is not geometry: a heading that
  // is not shown must not win the sweep. It is still on the page, for Ctrl+F to
  // find, and has a place there when asked for one. The fixture puts the fold on
  // the last section, and the end of the page is where the last heading wins: the
  // row it would light is for a heading nobody can see.
  test('does not light a heading that a fold has hidden', async () => {
    await preview(await openFixture(FOLD_LAST_DOCUMENT));

    const start = await waitFor<string>('the outline to light a row', ACTIVE_ROW);
    assert.strictEqual(start, 'First', `the highlight started on ${JSON.stringify(start)}`);

    // Both numbers are asserted rather than assumed: the first heading has to be
    // above the reading line and the last one below it, or the fold has no wrong
    // answer available to it and the test proves nothing.
    const placed = await evaluate<Placement>(scrollToHeading('body-first', -120, 'body-last'));
    assert.ok(
      placed.anchor < 80,
      `the first heading never reached the reading line, so it was not the answer to begin with: ${JSON.stringify(placed)}`
    );
    assert.ok(
      placed.other > 80,
      `the last heading is already above the reading line, so the reader is not where this test needs them: ${JSON.stringify(placed)}`
    );

    const after = await evaluate<string | null>(foldSection('body-last'));
    assert.strictEqual(
      after,
      'First',
      `the fold moved the highlight onto a heading it had hidden: ${JSON.stringify(after)}`
    );

    const scrolls = await evaluate<boolean>(`(() => {
      const pane = document.getElementById('contentPane');
      pane.scrollTop = pane.scrollHeight;
      return pane.scrollTop > 0;
    })()`);
    assert.ok(scrolls, 'the page fits its pane with the section folded, so it has no end to scroll to');
    await pause();
    assert.strictEqual(await evaluate(ACTIVE_ROW), 'Last', 'the end of the page lit a heading the fold had hidden');
  });

  // A folded section stays on the page so that Ctrl+F can look into it, and what
  // is on the page can take up room, or keep margins apart that used to meet.
  test('takes up no room with what is folded', async () => {
    await preview(await openFixture(FOLD_FIRST_DOCUMENT));
    await evaluate(foldSection('body-first'));
    const places = `[...document.querySelectorAll('.section-head')]
      .filter((head) => head.checkVisibility())
      .map((head) => head.getBoundingClientRect().top)`;
    const folded = await evaluate<number[]>(places);
    const gone = await evaluate<number[]>(`(() => {
      document.getElementById('body-first').style.display = 'none';
      return ${places};
    })()`);
    assert.strictEqual(folded.length, 2, `the fold did not hide the heading inside it: ${JSON.stringify(folded)}`);
    assert.deepStrictEqual(folded, gone, 'a folded section keeps what follows it further down than it should be');
  });

  // The box is VS Code's own, and only has to be asked for. Looking into a folded
  // section, and opening it for what is found there, is the page's half (#42).
  test('finds a word in a folded section, and opens every section around it', async () => {
    await preview(await openFixture(FOLD_LAST_DOCUMENT));
    await evaluate(foldSection('body-nested'));
    await evaluate(foldSection('body-last'));
    const folded = countOf('.section-body.collapsed');
    assert.strictEqual(await evaluate<number>(folded), 2, 'the sections did not fold');

    await findInPreview('under the nested one');

    await waitFor('both sections to open', `${folded} === 0`);
    assert.strictEqual(await evaluate<number>(countOf('.chev.collapsed')), 0, 'an arrow still says its section is folded');
    const found = await evaluate<{ top: number; pane: number }>(`(() => {
      const pane = document.getElementById('contentPane').getBoundingClientRect();
      return { top: document.querySelector('#body-nested p').getBoundingClientRect().top - pane.top, pane: pane.height };
    })()`);
    assert.ok(found.top >= 0 && found.top < found.pane, `the match is not on screen: ${JSON.stringify(found)}`);

    // The next page is told what this one was left like, and that has to include it.
    await evaluate(MARK_PAGE);
    await vscode.commands.executeCommand('graphiteMd.refresh');
    await waitFor('the page to be rebuilt', `!(${PAGE_IS_MARKED}) && document.getElementById('body-nested') !== null`);
    await settle();
    assert.strictEqual(await evaluate<number>(folded), 0, 'the sections folded again on the next page');
  });

  // And the fold that takes away the heading the reader is actually on. Nothing
  // asks the sweep again on its own: a fold fires no scroll event, and a browser
  // has no reason to fire one for content that vanished inside the viewport. So
  // without the ask, the highlight keeps a row whose heading is no longer on the
  // page — and the pane goes on saying the reader is somewhere they are not.
  //
  // "Last" rather than "First", and that is the geometry rather than a
  // preference: the fold takes a section's worth of content out from under the
  // reader, everything below it moves up by that much, and the last heading ends
  // up above the reading line. Which heading the reader lands on is the layout's
  // business; that it is one they can see is this test's.
  test('moves the highlight when a fold takes the heading being read away', async () => {
    await preview(await openFixture(FOLD_FIRST_DOCUMENT));

    const start = await waitFor<string>('the outline to light a row', ACTIVE_ROW);
    assert.strictEqual(start, 'First', `the highlight started on ${JSON.stringify(start)}`);

    const placed = await evaluate<Placement>(scrollToHeading('body-nested', 40, 'body-last'));
    assert.ok(
      placed.anchor < 80,
      `the nested heading never reached the reading line, so the reader was not on it: ${JSON.stringify(placed)}`
    );
    assert.ok(
      placed.other > 80,
      `the last heading is already above the reading line, so it is the answer already: ${JSON.stringify(placed)}`
    );

    // Waited for rather than read: the scroll is set from here and the sweep runs
    // when the browser gets round to telling the page about it. This is the step
    // that says the reader is on the nested section — the fold below is the only
    // thing that can take them off it.
    await waitFor('the outline to follow the reader onto the nested section', `${ACTIVE_ROW} === 'Nested'`);

    const after = await evaluate<string | null>(foldSection('body-first'));
    assert.strictEqual(
      after,
      'Last',
      `the highlight stayed on a heading the fold had hidden: ${JSON.stringify(after)}`
    );
  });

  test('folds the outline from the corner control, and the button turns with it', async () => {
    await preview(await openFixture(DOCUMENT));
    assert.strictEqual(await evaluate<boolean>(FOLDED), false, 'the outline started folded');

    await evaluate('document.querySelector("#outlineToggle").click()');
    await waitFor('the outline to fold', FOLDED);
    assert.strictEqual(await evaluate<string>('document.querySelector("#outlineToggle").getAttribute("aria-expanded")'), 'false');
    assert.strictEqual(await evaluate<string>('document.querySelector("#outlineToggle").getAttribute("aria-label")'), 'Show the outline');

    await evaluate('document.querySelector("#outlineToggle").click()');
    await waitFor('the outline to come back', `!(${FOLDED})`);
    assert.strictEqual(await evaluate<string>('document.querySelector("#outlineToggle").getAttribute("aria-label")'), 'Hide the outline');
  });

  // The one that would have caught a wrong fold state if the feature had been
  // built and never opened: the palette command has to cross the extension host
  // boundary to reach the page, and the page's answer has to survive being
  // thrown away and rebuilt — which is what a re-render is.
  test('folds the outline from the palette command, and the fold survives a re-render', async () => {
    const doc = await openFixture(DOCUMENT);
    await preview(doc);
    assert.strictEqual(await evaluate<boolean>(FOLDED), false, 'the outline started folded');

    await vscode.commands.executeCommand('graphiteMd.toggleOutline');
    await waitFor('the command to fold the outline', FOLDED);

    // Any edit re-renders: the host debounces for 200ms, then assigns
    // `webview.html` again, and the page that comes back is a new document with
    // the old one's state restored out of `vscode.setState`.
    const edit = new vscode.WorkspaceEdit();
    edit.insert(doc.uri, new vscode.Position(doc.lineCount, 0), '\nA paragraph added after the fold.\n');
    await vscode.workspace.applyEdit(edit);

    await waitFor(
      'the re-rendered page',
      'document.querySelector("#contentInner").textContent.includes("added after the fold")'
    );
    assert.strictEqual(await evaluate<boolean>(FOLDED), true, 'the fold was lost when the page was rebuilt');
  });

  // Surviving is not enough if the reader sees it being done. The fold used to be
  // put back by a script that had measured the page first, so every new page was
  // laid out with the pane open and then slid it shut. Asked here of a page whose
  // own script has not run, which is the page a reader could be shown.
  test('starts folded when the page before it was, rather than folding itself', async () => {
    await preview(await openFixture(DOCUMENT));
    const paneWidth = `document.getElementById('copy').contentDocument.querySelector('#tocPaneWrap').getBoundingClientRect().width`;

    await evaluate(pageInFrame('copy', false, { w: 800, h: 600 }));
    const open = await evaluate<number>(paneWidth);
    assert.ok(open > 0, 'the pane has no width to begin with, so a folded one would look the same');
    await evaluate('document.getElementById("copy").remove()');

    await evaluate(pageInFrame('copy', false, { w: 800, h: 600 }, { outlineCollapsed: true }));
    assert.strictEqual(await evaluate<number>(paneWidth), 0, 'the page was laid out with the outline open');
  });

  // A click in the preview makes the preview's column the active one, and a file
  // opened without being told where goes to the active column. So the file came
  // up over the page it was clicked on, and the preview was gone (#77).
  test('opens a linked file beside the preview, at the heading the link names', async () => {
    const target = await openFixture(`# Elsewhere\n\n## First\n\n${'Filler.\n\n'.repeat(80)}## 🚀 Setup & use\n\nHere.\n\n${'More.\n\n'.repeat(80)}`);
    const doc = await openFixture(`# Links\n\n[there](${markerOf(target)}.md#-setup--use)\n`);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await previewBeside(doc);
    await vscode.commands.executeCommand('workbench.action.focusSecondEditorGroup');

    await evaluate(clickLink('there'));
    await waitForHost('the file to open', () => vscode.window.activeTextEditor?.document === target);
    await shows(target);

    assert.strictEqual(vscode.window.activeTextEditor?.viewColumn, vscode.ViewColumn.One, 'the file did not open where its source is');
    assert.strictEqual(vscode.window.tabGroups.all.length, 2, 'a column was opened for it');
    await waitFor(
      'the page to open at the heading',
      `(() => {
        const top = document.getElementById('-setup--use').getBoundingClientRect().top;
        return Math.abs(top - document.getElementById('contentPane').getBoundingClientRect().top - 24) < 2;
      })()`
    );
  });

  test('opens a linked file in a column of its own when the preview has the only one', async () => {
    const target = await openFixture(DOCUMENT);
    const doc = await openFixture(`# Links\n\n[there](${markerOf(target)}.md)\n`);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await preview(doc);
    assert.strictEqual(vscode.window.tabGroups.all.length, 1, 'the preview did not open over its source');

    await evaluate(clickLink('there'));
    await waitForHost('the file to open', () => vscode.window.activeTextEditor?.document.uri.toString() === target.uri.toString());
    await shows(target);
    assert.strictEqual(vscode.window.tabGroups.all.length, 2, 'the file opened over the preview');
  });

  // The page a link like this leads to is the one it is on, so there is no
  // render to open at the heading.
  test('follows a link that names its own file', async () => {
    const doc = await openFixture('placeholder');
    const edit = new vscode.WorkspaceEdit();
    edit.insert(
      doc.uri,
      new vscode.Position(0, 0),
      `# Links\n\n[there](${markerOf(doc)}.md#far)\n\n${'Filler.\n\n'.repeat(80)}## Far\n\n${'More.\n\n'.repeat(80)}`
    );
    await vscode.workspace.applyEdit(edit);
    await previewBeside(doc);
    await evaluate(MARK_PAGE);

    await evaluate(clickLink('there'));
    await waitFor(
      'the page to move to the heading',
      `document.getElementById('far').getBoundingClientRect().top - document.getElementById('contentPane').getBoundingClientRect().top < 26`
    );
    assert.ok(await evaluate<boolean>(PAGE_IS_MARKED), 'the page was rebuilt to scroll it');
  });

  // The corner is shared, and the two things in it are drawn by different parts
  // of the page: the button is placed against the preview's top-right, and a
  // pane's scrollbar is positioned inside whichever pane reaches that edge.
  // Nothing else in the repo can see the collision — the BDD suite reads HTML
  // with no layout, and the graph-check double has no geometry at all — so this
  // is the only test that would notice the button drifting back over the bar.
  test('keeps the corner control clear of the scrollbar, open and folded', async () => {
    await preview(await openFixture(LONG_DOCUMENT));

    // Measured against the bar's lane rather than the track's own box: the
    // track is 6px wide and holds a thumb that grows to 8px and steps 1px
    // outward on hover, so the bar reaches one pixel past the element that
    // holds it — and a control that clears the box has not necessarily cleared
    // the bar.
    const THUMB_REACH = 1;
    interface Geometry {
      gap: number;
      button: { left: number; top: number; w: number; h: number };
      bar: { left: number; right: number; w: number };
      /** Carried for the failure message: the padding a webview injects was the
       * whole of the bug this test was written for, and it shows up here. */
      viewport: number;
    }
    const clearance = async (track: string): Promise<Geometry> =>
      evaluate<Geometry>(
        `(() => {
          const button = document.querySelector('#outlineToggle').getBoundingClientRect();
          const bar = document.querySelector(${JSON.stringify(track)}).getBoundingClientRect();
          return {
            gap: (bar.left - ${THUMB_REACH}) - button.right,
            button: { left: button.left, top: button.top, w: button.width, h: button.height },
            bar: { left: bar.left, right: bar.right, w: bar.width },
            viewport: document.documentElement.clientWidth,
          };
        })()`
      );
    const explain = (where: string, g: { gap: number }): string =>
      `${where}: the control sits ${String(g.gap)}px from the scrollbar's lane — ${JSON.stringify(g)}`;

    // While the pane is open, the button shares the corner with the outline's
    // own bar; once folded, the reading column's bar is the one underneath it.
    // The folded state is the one the overlap was reported in, and the one where
    // a pane that is merely zero-width (the animated fold) still lays its bar
    // out at the edge of the window.
    const open = await clearance('.toc-pane-wrap .scroll-track');
    assert.ok(open.gap >= 10, explain('while the pane is open', open));

    await evaluate('document.querySelector("#outlineToggle").click()');
    await waitFor('the outline to fold', FOLDED);
    // Then wait for the fold to finish — for the pane to be gone, not merely
    // small. The class lands at once while the width is animated, and the width
    // is not only the pane's own business: it is a flex item beside the reading
    // column, which takes up whatever the pane leaves — so a pane still
    // 1.15625px wide holds the column's right edge, and the bar under the
    // control, exactly that far from the shell's. A wait for `< 2` let that
    // frame through and CI measured the floor below short by it: a gap of
    // 8.84375px, the last frame of a 200ms animation. Both folds end at 0 —
    // the animated one's transition target, the instant one's `display: none` —
    // so 0 is the only width that means finished. Waiting on the pane's own
    // width rather than on a clock is what makes the same test right for the
    // instant fold, where the pane is gone before the next frame.
    await waitFor(
      'the pane to finish folding away',
      `document.querySelector('#tocPaneWrap').getBoundingClientRect().width === 0`
    );
    const folded = await clearance('.content-pane-wrap .scroll-track');
    assert.ok(folded.gap >= 10, explain('while the pane is folded', folded));

    // And the target is worth aiming at: the control is 32px square, which is
    // what the chevron was redrawn for. Read off the button rather than off the
    // stylesheet, so shrinking it back fails here rather than in somebody's hand.
    const size = await evaluate<{ w: number; h: number }>(
      `(() => {
        const rect = document.querySelector('#outlineToggle').getBoundingClientRect();
        return { w: rect.width, h: rect.height };
      })()`
    );
    assert.ok(size.w >= 32 && size.h >= 32, `the corner control measures ${String(size.w)}×${String(size.h)}`);
  });

  // The bug the guard exists for: VS Code hands the panel its document before
  // the panel around it has been laid out, so the page is written into a frame
  // with no size of its own, laid out at 300x150 — where the outline is most of
  // the viewport and there is no room left to read in. The panel in the test
  // editor is born at its real size, so this state cannot be reached by opening a
  // preview here. It is built instead, out of the page's own markup.
  test('hides itself in a frame with no size, and shows itself when the frame gets one', async () => {
    await preview(await openFixture(DOCUMENT));

    // Measured through an element rather than read as a string, so that whatever
    // notation this engine resolves a theme colour to is the notation the
    // comparisons below are made in.
    const colours = await evaluate<{ own: string; theme: string }>(
      `(() => {
        const own = getComputedStyle(document.body).backgroundColor;
        const probe = document.createElement('div');
        probe.style.background = 'var(--vscode-editor-background)';
        document.body.appendChild(probe);
        const theme = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return { own, theme };
      })()`
    );
    assert.notStrictEqual(
      colours.theme,
      'rgba(0, 0, 0, 0)',
      'this editor injects no --vscode-editor-background, so a page being held has only its own colour to paint with'
    );
    assert.notStrictEqual(
      colours.theme,
      colours.own,
      'the panel and the page are the same colour here, so this test cannot tell which one is being painted'
    );

    const held = await evaluate<FrameState>(pageInFrame('copy', false));
    assert.ok(held.styled, 'the copy came out with no stylesheet, so nothing about its layout can be measured');
    assert.strictEqual(held.visibility, 'hidden', `the page is drawn in a frame with no size: ${JSON.stringify(held)}`);
    // The half of it that is easy to lose: `display: none` would satisfy any test
    // written for "is it hidden", and would leave the page with nothing to
    // measure — every number the page takes at load, from the panes' heights to
    // where the scrollbar's thumb goes, is 0/0 on a document with no layout.
    assert.ok(held.shell.w > 0 && held.shell.h > 0, `the held page has no layout left: ${JSON.stringify(held)}`);
    assert.strictEqual(held.overflow, 'hidden', 'the held page can still be scrolled');
    // And the half that hiding the shell does not cover, which is the half a
    // reader sees: a page whose shell is hidden is still a rectangle of its own
    // `--bg`, wherever the frame happens to be. Painting that anyway is a small
    // dark box in the corner that grows — the report this guard was written for,
    // still there with the first fix in.
    assert.strictEqual(held.canvas, colours.theme, `the held page paints its own colour: ${JSON.stringify(held)}`);
    assert.strictEqual(held.body, colours.theme, `the held page's body draws a box: ${JSON.stringify(held)}`);

    await evaluate(sizeFrame('copy', 800, 600));
    await waitFor('the page to show itself once its frame has a size', `${frameState('copy')}.visibility === 'visible'`);
    const shown = await evaluate<FrameState>(frameState('copy'));
    assert.strictEqual(shown.frame.w, 800, 'the frame was never actually given a size');
    assert.notStrictEqual(shown.overflow, 'hidden', 'the page still refuses to scroll');
    assert.strictEqual(shown.body, colours.own, 'the page did not go back to its own background');
    // Transparent on the root is the page's ordinary state, and not an oversight:
    // with nothing on `html`, the body's background propagates to the canvas,
    // which is how the page is painted with `--bg` at all.
    assert.strictEqual(shown.canvas, 'rgba(0, 0, 0, 0)', 'the page is still painted with the panel\'s colour');
  });

  // Side by side on a laptop, the preview gets about 550px. The outline kept 300
  // of them and the reading column wanted 320 more, so the right of every line was
  // cut off (#76). The widths are read in the step that sets them, which is also
  // what says that the outline follows the panel and is not animated after it.
  test('fits the text into a narrow preview, and the outline gives way first', async () => {
    await preview(
      await openFixture(
        [
          '# Narrow',
          `A paragraph with https://example.com/${'path/'.repeat(30)} in it.`,
          `## A heading with \`${'long_name_'.repeat(8)}\``,
          `- [ ] a task with \`${'long_name_'.repeat(8)}\``,
          `> ${'quoted'.repeat(20)}`,
          '| a | b |\n|---|---|\n| 1 | 2 |',
        ].join('\n\n')
      )
    );
    await evaluate(pageInFrame('copy', true, { w: 1000, h: 600 }));

    const seen: { w: number; outline: number; column: number; cutOff: number }[] = [];
    for (const w of [1000, 700, 550, 420, 1000]) {
      await evaluate(sizeFrame('copy', w, 600));
      seen.push(
        await evaluate(`(() => {
          const page = document.getElementById('copy').contentDocument;
          const pane = page.getElementById('contentPane');
          return {
            w: ${w},
            outline: page.getElementById('tocPaneWrap').getBoundingClientRect().width,
            column: page.getElementById('contentInner').getBoundingClientRect().width,
            cutOff: pane.scrollWidth - pane.clientWidth,
          };
        })()`)
      );
    }
    const all = JSON.stringify(seen);
    assert.ok(seen.every((at) => at.cutOff === 0), `text runs past the edge of its pane: ${all}`);
    const [wide, , laptop, narrow, wideAgain] = seen;
    assert.strictEqual(wide?.outline, 300, `the outline gave way with room to spare: ${all}`);
    assert.strictEqual(wideAgain?.outline, 300, `the outline did not follow the panel back out: ${all}`);
    assert.ok(laptop && laptop.outline === 150 && laptop.column > 300, `the outline did not give way first: ${all}`);
    assert.ok(narrow && narrow.outline === 150 && narrow.column > 150, `the outline left no room for the text: ${all}`);
  });

  // A table is as wide as what is in it needs, and beside its document the
  // preview has no room for that. It ran past the edge, and the whole page went
  // sideways with it. Sized through the shell, which is what the page takes its
  // widths from.
  test('scrolls a wide table in its own box, and leaves one that fits as it was', async () => {
    await preview(await openFixture(WIDE_DOCUMENT));
    const at = (width: number): string => `(() => {
      document.querySelector('.shell').style.width = '${width}px';
      const pane = document.getElementById('contentPane');
      return {
        sideways: pane.scrollWidth - pane.clientWidth,
        column: document.getElementById('contentInner').getBoundingClientRect().width,
        tables: [...document.querySelectorAll('#contentInner table')].map((table) => ({
          width: table.getBoundingClientRect().width,
          outOfSight: table.parentElement.scrollWidth - table.parentElement.clientWidth,
        })),
      };
    })()`;
    interface Page { sideways: number; column: number; tables: { width: number; outOfSight: number }[] }

    const beside = await evaluate<Page>(at(550));
    const all = JSON.stringify(beside);
    assert.strictEqual(beside.sideways, 0, `the page still goes sideways: ${all}`);
    const [small, wide, html] = beside.tables;
    assert.ok(small?.width === beside.column && small.outOfSight === 0, `a table that fits no longer fills the column: ${all}`);
    assert.ok(wide && wide.outOfSight > 0 && html && html.outOfSight > 0, `a wide table does not scroll: ${all}`);
    await waitFor('both wide tables to fade out where there is more', `${countOf('.table-box.more')} === 2`);

    // With room beside the column, a table takes it before it scrolls.
    const roomy = await evaluate<Page>(at(1600));
    const spread = roomy.tables[1];
    assert.ok(
      spread && spread.width > roomy.column && spread.outOfSight === 0,
      `a table scrolls beside room it could have had: ${JSON.stringify(roomy)}`
    );
  });

  // The same bar as the panes have, lying down: over a wide table, over a line of
  // code, and at the foot of the page for HTML its author made too wide for it.
  test('gives whatever is too wide a bar the reader can drag', async () => {
    await preview(await openFixture(`${WIDE_DOCUMENT}\n\n\`\`\`\n${'a long line of code '.repeat(40)}\n\`\`\`\n\n<div style="width: 3000px">wide</div>`));
    for (const [what, wrap, body] of [
      ['a table', '.table-wrap:has(#wide)', '.table-box'],
      ['code', '.side-wrap:has(> pre)', 'pre'],
      ['the page', '.content-pane-wrap', '#contentPane'],
    ] as const) {
      const bar = await evaluate<{ hidden: string; travel: number; half: number; end: number; range: number }>(`(() => {
        const view = document.defaultView;
        const wrap = document.querySelector(${JSON.stringify(wrap)});
        const body = wrap.querySelector(${JSON.stringify(body)});
        const thumb = wrap.querySelector(':scope > .sideways > .scroll-thumb');
        const hidden = view.getComputedStyle(thumb).opacity;
        wrap.dispatchEvent(new view.PointerEvent('pointerenter'));
        const travel = thumb.parentElement.clientWidth - thumb.getBoundingClientRect().width;
        const mouse = (type, clientX) => new view.MouseEvent(type, { clientX, bubbles: true, cancelable: true });
        thumb.dispatchEvent(mouse('mousedown', 100));
        view.dispatchEvent(mouse('mousemove', 100 + travel / 2));
        const half = body.scrollLeft;
        view.dispatchEvent(mouse('mousemove', 101 + travel));
        const end = body.scrollLeft;
        view.dispatchEvent(mouse('mouseup', 0));
        view.dispatchEvent(mouse('mousemove', 0));
        return { hidden, travel, half, end, range: body.scrollWidth - body.clientWidth };
      })()`);
      const all = `${what}: ${JSON.stringify(bar)}`;
      assert.strictEqual(bar.hidden, '0', `the bar shows before the reader is there: ${all}`);
      assert.ok(bar.travel > 0 && bar.range > 0, `there is nothing to drag: ${all}`);
      // A mouse moves in whole pixels, and each of them is this much further along.
      const pixel = bar.range / bar.travel;
      assert.ok(Math.abs(bar.half - bar.range / 2) <= pixel + 1, `the thumb does not stay under the pointer: ${all}`);
      assert.ok(Math.abs(bar.end - bar.range) <= 1, `the bar does not reach the end: ${all}`);
    }
    await waitFor('the fade to go at the end of the table', `${countOf('.table-box.more #wide')} === 0`);
  });

  // What fits its pane has no bar. The one it was given back when it grew stayed
  // invisible, because what had hidden it was never undone (#78).
  test('shows the scrollbar again when a page outgrows its pane', async () => {
    await preview(await openFixture(DOCUMENT));
    const hidden = `document.querySelector('.content-pane-wrap > .scroll-track > .scroll-thumb').style.opacity === '0'`;
    await waitFor('the page that fits to have no bar', hidden);
    await evaluate(`(() => {
      const more = document.createElement('div');
      more.style.height = '5000px';
      document.getElementById('contentInner').append(more);
    })()`);
    await waitFor('the bar to come back', `!(${hidden})`);
  });

  // The way out that keeps a page from being stuck hidden for good: a panel that
  // really is 300x150 never sends a resize, so the page stops waiting when it has
  // finished loading. The frame is closed here and never resized, so the load
  // event is the only thing that can show it — which is what makes this the test
  // of that escape rather than of the other one.
  test('shows itself once it has loaded, in a frame that is never given a size', async () => {
    await preview(await openFixture(DOCUMENT));

    const held = await evaluate<FrameState>(pageInFrame('copy', true));
    assert.strictEqual(held.visibility, 'hidden', 'the page was not held back in a frame with no size of its own');

    await waitFor(
      'the page to stop waiting for a size it is never going to get',
      `${frameState('copy')}.visibility === 'visible'`
    );
  });

  // The same frame, reached from the other side: a preview that was hidden is
  // handed back with no size and given one a moment later (#72). Hidden for that
  // moment, as above — and still laid out at the size it had, or the text
  // re-wraps to a 300px column and back and the reader's place goes with it.
  test('keeps its layout while a preview that is shown again has no size', async () => {
    await preview(await openFixture(DOCUMENT));

    const before = await evaluate<FrameState>(pageInFrame('copy', false, { w: 800, h: 600 }));
    assert.ok(before.styled, 'the copy came out with no stylesheet, so nothing about its layout can be measured');
    assert.strictEqual(before.visibility, 'visible', 'the page was held back in a frame that has a size');

    await evaluate(sizeFrame('copy', 300, 150));
    const between = await evaluate<FrameState>(frameState('copy'));
    assert.deepStrictEqual(between.frame, { w: 300, h: 150 }, 'the frame never lost its size, so there is nothing to test');
    assert.strictEqual(between.visibility, 'hidden', `the miniature is on screen: ${JSON.stringify(between)}`);
    assert.deepStrictEqual(between.shell, before.shell, 'the page was laid out again for a size it is about to lose');

    await evaluate(sizeFrame('copy', 800, 600));
    await waitFor('the page to come back', `${frameState('copy')}.visibility === 'visible'`);
    assert.deepStrictEqual((await evaluate<FrameState>(frameState('copy'))).shell, before.shell);
  });

  // The glitch in #72. A page that is rebuilt puts back everything it can, and
  // still costs the reader whatever it cannot: the click they were making, the
  // word they had found, a frame or a second of a half-drawn page. None of these
  // actions changes the document, so none of them may touch the page.
  test('leaves the page alone when only the focus moves', async () => {
    const doc = await openFixture(LONG_DOCUMENT);
    const other = await openFixture(DOCUMENT);
    await previewBeside(doc);
    await evaluate(MARK_PAGE);

    const unchanged = async (what: string): Promise<void> => {
      await pause();
      assert.ok(await evaluate<boolean>(PAGE_IS_MARKED), `${what} rebuilt the preview, with nothing changed`);
    };
    await vscode.commands.executeCommand('workbench.action.focusSecondEditorGroup');
    await unchanged('moving into the preview');
    await vscode.commands.executeCommand('workbench.action.focusFirstEditorGroup');
    await unchanged('moving back to the editor');
    await doc.save();
    await unchanged('saving an unchanged file');
    // The control. Without it this test passes for a preview that has stopped
    // updating altogether.
    const edit = new vscode.WorkspaceEdit();
    edit.insert(doc.uri, new vscode.Position(0, 0), 'An opening line.\n\n');
    await vscode.workspace.applyEdit(edit);
    await waitFor('an edit to reach the page', `!(${PAGE_IS_MARKED})`);
    await vscode.window.showTextDocument(other, { viewColumn: vscode.ViewColumn.One });
    await shows(other);
  });

  // Nothing has changed, so the preview would not rebuild itself. A reader asks
  // for it when the page looks wrong, and wants to be where they were in it (#43).
  test('rebuilds the page when asked to, and keeps the reader their place', async () => {
    await preview(await openFixture(LONG_DOCUMENT));
    await evaluate(scrollTo(2500));
    // The page notes its place a frame after a scroll.
    await pause();
    await evaluate(MARK_PAGE);

    await vscode.commands.executeCommand('graphiteMd.refresh');

    await waitFor('the page to be rebuilt', `!(${PAGE_IS_MARKED}) && document.getElementById('contentPane') !== null`);
    await settle();
    assert.strictEqual(await evaluate<number>(SCROLL_TOP), 2500, 'the reader was moved');
  });

  test('comes back to its tab the way it was left', async () => {
    const doc = await openFixture(LONG_DOCUMENT);
    const code = await vscode.workspace.openTextDocument({ language: 'plaintext', content: 'something else' });
    await previewBeside(doc);
    await evaluate(scrollTo(2500));
    await evaluate(MARK_PAGE);
    // Every size the frame passes through while the tab is away, and what the
    // page looked like at each. VS Code 1.134 gives a frame back at 300x150 and
    // sizes it afterwards; later versions never let go of the size, and then the
    // list stays empty and there was nothing to get wrong.
    await evaluate(
      `(() => {
        const view = document.defaultView;
        const shell = document.querySelector('.shell');
        const width = shell.getBoundingClientRect().width;
        view.graphiteTestSizes = [];
        view.addEventListener('resize', () => {
          if (view.innerWidth !== 300 || view.innerHeight !== 150) return;
          view.graphiteTestSizes.push({
            hidden: view.getComputedStyle(shell).visibility === 'hidden',
            kept: shell.getBoundingClientRect().width === width,
          });
        });
      })()`
    );

    await vscode.window.showTextDocument(code, { viewColumn: vscode.ViewColumn.Two, preview: false });
    await pause();
    await vscode.commands.executeCommand('workbench.action.openEditorAtIndex', 0);
    await pause(800);

    assert.ok(await evaluate<boolean>(PAGE_IS_MARKED), 'the preview was rebuilt on the way back to its tab');
    assert.strictEqual(await evaluate<number>(SCROLL_TOP), 2500, 'the reader was moved');
    const unsized = await evaluate<{ hidden: boolean; kept: boolean }[]>('document.defaultView.graphiteTestSizes');
    assert.ok(
      unsized.every((frame) => frame.hidden && frame.kept),
      `the preview was drawn in a frame that had no size: ${JSON.stringify(unsized)}`
    );
  });

  test('keeps each document at its own place', async () => {
    const first = await openFixture(LONG_DOCUMENT);
    const second = await openFixture(LONG_DOCUMENT);
    await previewBeside(first);
    await evaluate(scrollTo(3000));
    await pause();

    await vscode.window.showTextDocument(second, { viewColumn: vscode.ViewColumn.One, preview: false });
    await shows(second);
    assert.strictEqual(await evaluate<number>(SCROLL_TOP), 0, 'a document opened for the first time did not start at its top');
    await evaluate(scrollTo(200));
    await pause();

    await vscode.window.showTextDocument(first, { viewColumn: vscode.ViewColumn.One, preview: false });
    await shows(first);
    assert.strictEqual(await evaluate<number>(SCROLL_TOP), 3000, 'the reader came back to somebody else\'s place');
  });

  // A picture has no height until it arrives, and all of them arrive again on
  // every page. The place was put back before they had, and moved when they came.
  test('keeps a reader below pictures where they were, through an edit', async () => {
    await vscode.workspace.fs.createDirectory(FIXTURES);
    await vscode.workspace.fs.writeFile(
      vscode.Uri.joinPath(FIXTURES, 'tall.svg'),
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="300" height="700"><rect width="300" height="700" fill="teal"/></svg>', 'utf8')
    );
    const doc = await openFixture(`# ${HEADING}\n\n${'![tall](tall.svg)\n\n'.repeat(3)}## Below\n\n${'Filler.\n\n'.repeat(80)}`);
    await previewBeside(doc);
    const arrived = `[...document.images].every((img) => img.complete && img.naturalHeight === 700)`;
    await waitFor('the pictures to arrive', arrived);
    const placed = await evaluate<Placement>(scrollToHeading('body-below', 40, 'body-below'));
    assert.strictEqual(Math.round(placed.anchor), 40, `the heading could not be scrolled into place: ${JSON.stringify(placed)}`);
    await pause();
    await evaluate(MARK_PAGE);

    const edit = new vscode.WorkspaceEdit();
    edit.insert(doc.uri, new vscode.Position(doc.lineCount, 0), '\nA line at the end.\n');
    await vscode.workspace.applyEdit(edit);
    await waitFor('the edit to reach the page', `!(${PAGE_IS_MARKED}) && ${arrived}`);
    await pause();
    const top = await evaluate<number>(
      `document.getElementById('below').getBoundingClientRect().top - document.getElementById('contentPane').getBoundingClientRect().top`
    );
    assert.strictEqual(Math.round(top), 40, 'the pictures moved the reader when they came back');
  });

  // VS Code swaps a new page in when it loads or 200 ms after writing it, and
  // every page shares the one timer. So a page whose load event is still to come
  // when the next one is written cancels the next one's timer, and the next one
  // is never shown. A document with large pictures does that at the right moment;
  // this page is made to do it at every moment.
  test('gives way to the next document even while this one is still loading', async () => {
    const first = await openFixture(DOCUMENT);
    const second = await openFixture(LONG_DOCUMENT);
    await previewBeside(first);
    await evaluate(
      `(() => {
        const view = document.defaultView;
        view.setInterval(() => view.dispatchEvent(new view.Event('load')), 1);
      })()`
    );
    await vscode.window.showTextDocument(second, { viewColumn: vscode.ViewColumn.One, preview: false });
    await shows(second);
  });

  test('sets mermaid drawing, and the drawing is the diagram', async () => {
    await preview(await openFixture(DIAGRAM_DOCUMENT));

    const labels = await waitFor<string>(
      'mermaid to draw the diagram',
      `(() => {
        const svg = document.querySelector('#contentInner .mermaid svg');
        const text = svg ? String(svg.textContent) : '';
        return text.includes('Start here') && text.includes('Finish there') ? text : null;
      })()`,
      30_000
    );
    assert.ok(labels.includes('Start here'), 'the diagram was drawn without its node labels');
  });

  // mermaid measures its labels as it draws. In a section that was not displayed
  // they had no size, so folding one and then editing the document left a dot
  // where its diagram had been.
  test('draws a diagram in a folded section the way it draws it in an open one', async () => {
    await preview(await openFixture(DIAGRAM_DOCUMENT.replace('```mermaid', `## ${SECTION}\n\n\`\`\`mermaid`)));
    const size = `(document.querySelector('#contentInner .mermaid svg')?.getAttribute('viewBox') ?? null)`;
    const open = await waitFor<string>('mermaid to draw the diagram', size, 30_000);

    await evaluate(foldSection('body-a-section'));
    await evaluate(MARK_PAGE);
    await vscode.commands.executeCommand('graphiteMd.refresh');
    const folded = await waitFor<string>(
      'mermaid to draw it in the folded section',
      `!(${PAGE_IS_MARKED}) && document.querySelector('#body-a-section.collapsed') !== null && ${size}`,
      30_000
    );
    assert.strictEqual(folded, open, 'the diagram came out another size in a folded section');
  });
});
