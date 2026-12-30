import * as vscode from 'vscode';
import * as path from 'path';
import { renderMarkdown } from './markdown';
import { isWebviewToHost } from './shared/protocol';
import type { HostToWebview } from './shared/protocol';
import { buildWebviewHtml } from './webviewHtml';
import {
  resolveContentWidth,
  resolveRemoteImages,
  resolveTypographer,
  resolveAnimation,
  REMOTE_IMAGES_DEFAULT,
  TYPOGRAPHER_DEFAULT,
  ANIMATION_DEFAULT,
  CONTENT_WIDTH_MIN,
} from './settings';
import { taskMarkerColumn } from './taskMarker';
import { planImageSource } from './sourceRef';
import { span, report } from './shared/perf';
import { log, setLogger, describeCause, oneLine } from './logger';

let currentPanel: vscode.WebviewPanel | undefined;
let currentDoc: vscode.TextDocument | undefined;

/**
 * What the page on screen was built from.
 *
 * Assigning `webview.html` throws the page away and loads another, and on a
 * slow machine the reader watches it happen: the top of the document, diagrams
 * as raw text, an empty outline, then the page again (#72). So a render has to
 * be able to tell that it would only rebuild the page already there, and this
 * is everything that reaches the page through that assignment. The reading
 * width and the fold's speed are not in it: they are pushed to the live page.
 *
 * The text rather than `document.version`, which starts again from 1 when a
 * file is closed and reopened, and would then call a changed file unchanged.
 */
interface RenderedPage {
  /** The page's own number, which its messages carry back — see WebviewToHost. */
  page: number;
  uri: string;
  source: string;
  remoteImages: boolean;
  typographer: boolean;
}
let rendered: RenderedPage | undefined;
let lastPage = 0;

/** Watches the folder the document is in — see `watchSource`. */
let sourceWatcher: vscode.FileSystemWatcher | undefined;

/** The heading a clicked link is on its way to, until its document is on the page. */
let linkedHeading: { uri: string; fragment: string } | undefined;

/**
 * What has already been said about the document on screen.
 *
 * Both are keyed on the document and reset when the preview moves to another
 * one, because every answer here is per file: a render line that is worth
 * reading once, and an image that is worth warning about once. Without the
 * second, a document holding five remote images would repeat all five on every
 * keystroke — which is the noise that makes a log unreadable at exactly the
 * moment somebody is reading it.
 */
let announcedDoc: string | undefined;
const refusedImages = new Set<string>();

/**
 * When `activate()` ran, on the same clock the render line uses.
 *
 * The stages split below starts counting at the render, which silently credits
 * everything before it — the extension host loading a 1.7 MB bundle it did not
 * have in memory a moment ago, the panel being created — to whatever stage
 * happens to come first. One number for that stretch names it instead of hiding
 * it, and it is the number that made a four-second freeze look like a render.
 */
let activatedAt = 0;

/**
 * How long the preview waits after the last keystroke before rendering.
 *
 * Trailing only, so a burst of typing costs one render rather than one per
 * character — which is what it used to cost, because the render *was* one per
 * character and each one rebuilt the whole page.
 *
 * 200 ms is below the point where a delay reads as lag in something the reader
 * is not looking at directly, and above the gap between two keystrokes at any
 * speed anyone types at. It is a number to tune from a measurement rather than
 * to defend: the profiler's own figures are in the Output Channel after any
 * render.
 */
const RENDER_DEBOUNCE_MS = 200;

let renderTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * The extension's own version, off the manifest VS Code has already loaded.
 *
 * Guarded rather than cast: `packageJSON` is typed `any`, and a version line
 * that prints "undefined" is worse than one that admits it does not know.
 */
function packageVersion(context: vscode.ExtensionContext): string {
  const manifest: unknown = context.extension.packageJSON;
  const version =
    typeof manifest === 'object' && manifest !== null
      ? (manifest as Record<string, unknown>).version
      : undefined;
  return typeof version === 'string' ? version : 'unknown version';
}

/**
 * A log line the webview sent.
 *
 * The webview is a separate context and its text originates in the document, so
 * nothing about it is trusted: it is one-lined and bounded here as well as at
 * the point it was written, because the two checks defend different things. The
 * sender's keeps its own message readable; this one holds even if the sender
 * turns out not to be this extension's webview at all.
 */
function logFromWebview(level: 'info' | 'warn' | 'error', message: string): void {
  const text = `webview: ${oneLine(message)}`;
  switch (level) {
    case 'info':
      log.info(text);
      return;
    case 'warn':
      log.warn(text);
      return;
    case 'error':
      log.error(text);
      return;
  }
}

/**
 * Renders once the typing stops.
 *
 * Every change restarts the timer, so a burst of typing ends in one render
 * instead of one per character.
 *
 * A hidden panel is skipped rather than deferred. Nobody is looking at it, the
 * work would be thrown away by the next keystroke anyway, and nothing is lost by
 * dropping it: a render reads the document rather than a queue of edits, so the
 * one that runs when the panel comes back carries every change that happened
 * while it was away. `onDidChangeViewState` is where that one is triggered.
 *
 * Saving a file with nothing changed arrives here as a change event too, which
 * is one of the reasons the render at the end is conditional.
 */
function scheduleRender(context: vscode.ExtensionContext): void {
  cancelScheduledRender();
  renderTimer = setTimeout(() => {
    renderTimer = undefined;
    if (currentPanel?.visible !== true) return;
    renderIfStale(context);
  }, RENDER_DEBOUNCE_MS);
}

function cancelScheduledRender(): void {
  if (renderTimer === undefined) return;
  clearTimeout(renderTimer);
  renderTimer = undefined;
}

/** Points the preview at a document. The render is the caller's to ask for. */
function track(context: vscode.ExtensionContext, doc: vscode.TextDocument): void {
  const moved = doc.uri.toString() !== currentDoc?.uri.toString();
  currentDoc = doc;
  if (currentPanel) currentPanel.title = path.basename(doc.fileName);
  if (moved || !sourceWatcher) watchSource(context, doc.uri);
}

/**
 * Hears of the file changing on disk while it is open in no tab.
 *
 * An open document is VS Code's to keep in step with its file, and says so
 * through `onDidChangeTextDocument`. A closed one is nobody's: a `git checkout`
 * or another editor changed the file, and the preview went on showing the text
 * it had (#73).
 */
function watchSource(context: vscode.ExtensionContext, uri: vscode.Uri): void {
  sourceWatcher?.dispose();
  sourceWatcher = undefined;
  // Undefined for a scheme with no file system behind it, such as an untitled
  // document or a notebook cell, and there is nothing there to watch.
  if (vscode.workspace.fs.isWritableFileSystem(uri.scheme) === undefined) return;

  // The folder and a comparison rather than the name. A pattern is a glob, and
  // `[draft].md` is a name that is not the glob it looks like.
  const folder = new vscode.RelativePattern(vscode.Uri.joinPath(uri, '..'), '*');
  const changed = (file: vscode.Uri): void => {
    if (file.toString() === uri.toString() && currentDoc?.isClosed === true) scheduleRender(context);
  };
  sourceWatcher = vscode.workspace.createFileSystemWatcher(folder);
  sourceWatcher.onDidChange(changed);
  // Plenty of tools save by writing a new file over the old one.
  sourceWatcher.onDidCreate(changed);
}

/**
 * The document the preview is showing, as it is now.
 *
 * VS Code closes a document some time after its last tab goes. The object lives
 * on with the text it had at that moment, so reading it is reading the past.
 * Opening it again reads the file, and gives back an object that follows it. An
 * untitled document has no file, and its last text is all there is of it.
 */
async function sourceDocument(): Promise<vscode.TextDocument | undefined> {
  const doc = currentDoc;
  if (!doc?.isClosed || doc.isUntitled) return doc;
  const reopened = await vscode.workspace.openTextDocument(doc.uri);
  // The preview can have moved to another document while this one was read.
  if (currentDoc === doc) currentDoc = reopened;
  return currentDoc;
}

export function activate(context: vscode.ExtensionContext) {
  // Created before anything can fail and before any command can run. The
  // channel has to be in the Output dropdown while the extension is healthy,
  // because the moment a user goes looking for it is the moment something has
  // already gone wrong — and a channel created on first error is absent at
  // exactly that moment.
  const output = vscode.window.createOutputChannel('graphite.md', { log: true });
  context.subscriptions.push(output);

  setLogger({
    info: (message) => {
      output.info(message);
    },
    debug: (message) => {
      output.debug(message);
    },
    warn: (message, cause) => {
      output.warn(describeCause(message, cause));
    },
    error: (message, cause) => {
      output.error(describeCause(message, cause));
    },
  });

  activatedAt = performance.now();
  log.info(`graphite.md ${packageVersion(context)} · VS Code ${vscode.version} · ${process.platform}`);

  const openPreview = (column: vscode.ViewColumn) => {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.languageId !== 'markdown') {
      vscode.window.showInformationMessage('Open a Markdown file first.');
      return;
    }
    track(context, editor.document);

    if (currentPanel) {
      currentPanel.reveal(column);
    } else {
      currentPanel = vscode.window.createWebviewPanel('graphiteMd', 'graphite.md Preview', column, {
        ...webviewOptions(context, editor.document),
        retainContextWhenHidden: true,
        // Ctrl+F, the same box VS Code's own Markdown preview has.
        enableFindWidget: true,
      });

      currentPanel.onDidDispose(() => {
        currentPanel = undefined;
        rendered = undefined;
        sourceWatcher?.dispose();
        sourceWatcher = undefined;
        cancelScheduledRender();
        log.info('preview closed');
      });

      // The other half of the debounce's skip above: a panel that was hidden
      // while the document changed is showing content from before the edits, so
      // it renders once on the way back — however many edits it missed. The
      // event also fires when only the focus moved, with nothing hidden and
      // nothing missed, and then there is nothing to do.
      currentPanel.onDidChangeViewState((e) => {
        if (e.webviewPanel.visible) renderIfStale(context);
      });

      // `message` arrives as `any` — onDidReceiveMessage is typed that way, and
      // it is telling the truth: this is a different script in a different
      // context, and nothing about its shape is guaranteed. The guard is what
      // makes the parameter `unknown` and earns the narrowing that follows.
      currentPanel.webview.onDidReceiveMessage((message: unknown) => {
        if (!isWebviewToHost(message)) return;
        const doc = currentDoc;
        if (!doc) return;
        // From a page that has been replaced since. What it asks for is about
        // the document that page was showing, and the preview has moved on.
        if ('page' in message && message.page !== rendered?.page) return;
        // A switch with no default, so switch-exhaustiveness-check — the rule
        // this boundary exists to give work to — fails the build when a variant
        // is added here and not handled. An if/else would compile: the else
        // branch would just quietly become "everything that is not toggleTask".
        switch (message.type) {
          case 'toggleTask':
            toggleTask(context, message.line, message.checked).catch((err: unknown) => {
              log.error(`failed to change a task in ${oneLine(path.basename(doc.fileName))}`, err);
              // The box on the page changed when it was clicked. The file did not.
              renderIntoPanel(context);
            });
            return;
          case 'openLink':
            // Not `void openLink(...)`: that discards rejections, and openLink
            // awaits openExternal (which rejects when the OS has no handler for
            // the scheme) and Uri.parse (which can throw on a malformed href).
            // Losing those to an unhandled rejection leaves a click on a broken
            // link doing nothing at all, with nothing in the log.
            openLink(message.href, doc).catch((err: unknown) => {
              log.error(`failed to open link ${oneLine(message.href)}`, err);
            });
            return;
          case 'log':
            logFromWebview(message.level, message.message);
            return;
        }
      });

      maybeShowWidthTip(context);
      log.info(`preview opened · tracking ${oneLine(path.basename(editor.document.fileName))}`);
    }

    renderIfStale(context);
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('graphiteMd.open', () => {
      openPreview(vscode.ViewColumn.Active);
    }),
    vscode.commands.registerCommand('graphiteMd.openToSide', () => {
      openPreview(vscode.ViewColumn.Beside);
    }),

    // The keyboard route to the fold the webview's corner control offers. The
    // host asks and the page decides, because the folded state lives in the
    // webview — see the variant's note in src/shared/protocol.ts. With no
    // preview open there is nothing to ask, and the command is reachable in
    // that state from the palette, so it says so in the log rather than looking
    // broken.
    vscode.commands.registerCommand('graphiteMd.toggleOutline', () => {
      if (!currentPanel) {
        log.debug('toggleOutline: no preview is open');
        return;
      }
      const message: HostToWebview = { type: 'toggleOutline' };
      currentPanel.webview.postMessage(message);
    }),

    vscode.commands.registerCommand('graphiteMd.refresh', () => {
      if (!currentPanel) {
        log.debug('refresh: no preview is open');
        return;
      }
      refreshPreview(context).catch((err: unknown) => {
        log.error('failed to refresh the preview', err);
      });
    }),

    // The way in for a user who has not discovered the Output dropdown, or who
    // has it scrolled to some other channel. Deliberately outside the two
    // `editorLangId == markdown` restrictions above: whatever has gone wrong may
    // be that no Markdown file is open at all.
    vscode.commands.registerCommand('graphiteMd.showOutput', () => {
      output.show();
    }),

    // live-update as the user types, once the typing stops
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (currentPanel && currentDoc && e.document.uri.toString() === currentDoc.uri.toString()) {
        scheduleRender(context);
      }
    }),

    // switch which document the preview tracks when focus moves to another markdown file.
    // Not debounced: focus moving is a deliberate act, not something that arrives
    // in a burst, and it needs the immediate feedback the keystrokes do not.
    //
    // A hidden panel only has its title moved along. It renders when it is shown
    // again, like one that missed an edit.
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (currentPanel && editor && editor.document.languageId === 'markdown') {
        track(context, editor.document);
        cancelScheduledRender();
        if (currentPanel.visible) renderIfStale(context);
      }
    }),

    // settings.json edited directly -> push the new value to the webview
    // without a full re-render (full re-render would reset scroll position)
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (currentPanel && e.affectsConfiguration('graphiteMd.contentWidth')) {
        const message: HostToWebview = { type: 'contentWidth', value: getContentWidth() };
        currentPanel.webview.postMessage(message);
      }

      // The fold's speed is a display setting like the reading width, so it
      // takes the same path: a message rather than a re-render, because the
      // page a re-render replaces has a scroll position, a fold state and a
      // drawn diagram in it, and a rebuild throws all three away to change how
      // long an animation lasts.
      if (currentPanel && e.affectsConfiguration('graphiteMd.animation')) {
        const message: HostToWebview = { type: 'animation', value: getAnimation() };
        currentPanel.webview.postMessage(message);
      }

      // Remote images cannot take the message path above: the answer lives in
      // the page's CSP, which is part of the document, so changing it needs a
      // new one. Scroll position is lost, which is the honest cost of changing
      // what the page is allowed to load.
      //
      // The typographer rewrites the document's own text, so it takes the same
      // route. A hidden panel catches up when it is shown.
      if (
        currentPanel?.visible === true &&
        (e.affectsConfiguration('graphiteMd.remoteImages') || e.affectsConfiguration('graphiteMd.typographer'))
      ) {
        renderIfStale(context);
      }
    })
  );
}

function getContentWidth(): number {
  const config = vscode.workspace.getConfiguration('graphiteMd');
  // inspect() rather than a literal 60: the default belongs to the contribution
  // in package.json, and a second copy here is how the two drift apart.
  const declared = config.inspect<unknown>('contentWidth')?.defaultValue;
  const fallback = typeof declared === 'number' ? declared : CONTENT_WIDTH_MIN;
  const raw: unknown = config.get('contentWidth');
  return resolveContentWidth(raw, fallback);
}

function getRemoteImages(): boolean {
  const config = vscode.workspace.getConfiguration('graphiteMd');
  // Same reasoning as getContentWidth: the default belongs to the contribution
  // in package.json, and a second copy here is how the two drift apart.
  const declared = config.inspect<unknown>('remoteImages')?.defaultValue;
  const fallback = typeof declared === 'boolean' ? declared : REMOTE_IMAGES_DEFAULT;
  return resolveRemoteImages(config.get('remoteImages'), fallback);
}

function getAnimation(): boolean {
  const config = vscode.workspace.getConfiguration('graphiteMd');
  // Same reasoning as the three above: the default belongs to the contribution
  // in package.json, and a second copy here is how the two drift apart.
  const declared = config.inspect<unknown>('animation')?.defaultValue;
  const fallback = typeof declared === 'boolean' ? declared : ANIMATION_DEFAULT;
  return resolveAnimation(config.get('animation'), fallback);
}

function getTypographer(): boolean {
  const config = vscode.workspace.getConfiguration('graphiteMd');
  // And again: the two numbers this setting has — on here, off in VS Code's own
  // preview — both live in package.json rather than in this file.
  const declared = config.inspect<unknown>('typographer')?.defaultValue;
  const fallback = typeof declared === 'boolean' ? declared : TYPOGRAPHER_DEFAULT;
  return resolveTypographer(config.get('typographer'), fallback);
}

/**
 * What the webview is allowed to read off disk.
 *
 * The extension's own media folder is always there. The document's folder has
 * to be as well, or an image sitting beside the document cannot be served even
 * though its URL was built correctly — the webview refuses anything outside
 * these roots. Workspace folders come along because a document may reach
 * sideways (`![](../shared/logo.png)`) and because that is what VS Code's own
 * Markdown preview grants.
 *
 * Read once at panel creation and again whenever the preview switches to a
 * different document. Webview options are settable after creation, and the
 * value is consulted when `webview.html` is next assigned — which is the very
 * next thing renderIntoPanel does, so a switch takes effect on that render.
 */
function resourceRoots(
  context: vscode.ExtensionContext,
  doc: vscode.TextDocument | undefined
): vscode.Uri[] {
  const roots = [vscode.Uri.file(path.join(context.extensionPath, 'media'))];
  for (const folder of vscode.workspace.workspaceFolders ?? []) roots.push(folder.uri);
  if (doc) roots.push(vscode.Uri.joinPath(doc.uri, '..'));
  return roots;
}

/**
 * What the webview may do. One function for the two places that set it, because
 * assigning `webview.options` replaces the lot: a second list that left out
 * `enableForms` allowed forms again at the first render (#78).
 */
function webviewOptions(context: vscode.ExtensionContext, doc: vscode.TextDocument): vscode.WebviewOptions {
  return {
    enableScripts: true,
    // Defaults to true whenever scripts are enabled, which is why it is written
    // out. A `<form>` in a document is markup an author can write, and filling
    // and sending one is not a preview's job. VS Code sets this for the same
    // reason. The page's CSP has `form-action 'none'` as well; this is what
    // stops the form being interactive at all.
    enableForms: false,
    localResourceRoots: resourceRoots(context, doc),
  };
}

/**
 * Turns an image `src` written in the document into a URL the webview can load.
 *
 * Only the host can do this: the renderer is a pure string function with no
 * idea where the document lives, and a relative URL inside a webview resolves
 * against the *webview's* origin rather than the document's folder. Without
 * this every image in every document was a broken box.
 *
 * A source naming a scheme is left exactly as written and never rewritten.
 * `data:` is admitted by the page's CSP and needs no help; `https:` is admitted
 * only when the user has turned remote images on, and the CSP is what enforces
 * that — so the policy lives in one place instead of being split between a
 * decision here and a permission there.
 */
function imageSourceResolver(
  webview: vscode.Webview,
  doc: vscode.TextDocument
): (src: string) => string | undefined {
  return (src) => {
    const folder = vscode.workspace.getWorkspaceFolder(doc.uri);
    const plan = planImageSource(src, folder !== undefined);

    switch (plan.kind) {
      case 'refuse':
        noteRefusedImage(doc, src, plan.reason);
        return undefined;
      case 'uri':
        try {
          return webview.asWebviewUri(vscode.Uri.parse(plan.uri)).toString();
        } catch {
          // Defensive rather than known: a source that cannot be turned into a
          // URI should cost one picture, and letting it throw would cost the
          // document, since the caller turns a render failure into an error page.
          return undefined;
        }
      case 'path': {
        // joinPath normalises "..", and keeps whatever scheme the document uses
        // (file:, vscode-remote:, …) instead of assuming a local disk.
        const docDir = vscode.Uri.joinPath(doc.uri, '..');
        const base = plan.from === 'folder' && folder ? folder.uri : docDir;
        return webview.asWebviewUri(vscode.Uri.joinPath(base, plan.path)).toString();
      }
    }
  };
}

/**
 * Says once, per document, that an image was left to the page's CSP.
 *
 * Only the remote case gets a word, and only while remote images are off. That
 * is the one refusal a reader can act on, and its symptom — a broken image with
 * nothing anywhere accounting for it — is half of what sends somebody looking
 * for a log in the first place. A `data:` image, a bare `#fragment`, a remote
 * image the user has already allowed: all silent, because a warning printed
 * against a picture that is about to load correctly teaches a reader to ignore
 * warnings.
 *
 * The source is one-lined before it goes in, because it is text out of the
 * document and a log entry a reader cannot trust is worse than no entry. Host
 * errors go in whole, stacks included — those are generated here, and a stack
 * that has been flattened to one line has lost the only thing it was for.
 */
function noteRefusedImage(doc: vscode.TextDocument, src: string, reason: 'remote' | 'other'): void {
  if (reason !== 'remote' || getRemoteImages()) return;
  const key = `${doc.uri.toString()}\u0000${src}`;
  if (refusedImages.has(key)) return;
  refusedImages.add(key);
  log.warn(
    `not loading ${oneLine(src)} — remote images are off. Set "graphiteMd.remoteImages" to load images from the network.`
  );
}

const WIDTH_TIP_DISMISSED_KEY = 'graphiteMd.hideWidthTip';

function maybeShowWidthTip(context: vscode.ExtensionContext): void {
  if (context.globalState.get<boolean>(WIDTH_TIP_DISMISSED_KEY, false)) return;

  vscode.window
    .showInformationMessage(
      'graphite.md: you can adjust the reading column width via the "graphiteMd.contentWidth" setting.',
      'Show me',
      'Dismiss',
      "Don't show again"
    )
    .then((choice) => {
      if (choice === 'Show me') {
        vscode.commands.executeCommand('workbench.action.openSettings', 'graphiteMd.contentWidth');
      } else if (choice === "Don't show again") {
        context.globalState.update(WIDTH_TIP_DISMISSED_KEY, true);
      }
    });
}

/**
 * Ticks or unticks one task in the source.
 *
 * `line` is a place in the text the page was built from, so it is only used
 * where that text is still what the document says: everything down to the end of
 * the line has to be the same. A document that has changed above the box moved
 * it, and finding some other box on that line is how the wrong text got edited
 * (#73). Then nothing is changed, and the page is drawn again from the document
 * as it is, which also takes back the tick it drew when it was clicked.
 */
async function toggleTask(context: vscode.ExtensionContext, line: number, checked: boolean): Promise<void> {
  const shown = rendered;
  const doc = await sourceDocument();
  if (!shown || !doc) return;

  const start = taskOffset(doc, line, shown.source);
  // An untitled document that was closed has nowhere left to be edited.
  if (start === undefined || doc.isClosed) {
    renderIntoPanel(context);
    return;
  }

  const box = checked ? '[x]' : '[ ]';
  const edit = new vscode.WorkspaceEdit();
  edit.replace(doc.uri, new vscode.Range(doc.positionAt(start), doc.positionAt(start + box.length)), box);
  if (!(await vscode.workspace.applyEdit(edit))) {
    renderIntoPanel(context);
    return;
  }
  // The page drew the tick itself, so it is already the page this text makes.
  // Saying so is what saves rebuilding it for every box a reader ticks.
  const source = shown.source.slice(0, start) + box + shown.source.slice(start + box.length);
  if (rendered === shown && doc.getText() === source) rendered = { ...shown, source };
}

/**
 * Where a task's box starts in the document, given the text its line was counted
 * in, or `undefined` when that is no longer the text up to there.
 */
function taskOffset(doc: vscode.TextDocument, line: number, source: string): number | undefined {
  if (!Number.isInteger(line) || line < 0 || line >= doc.lineCount) return undefined;
  const { text, range } = doc.lineAt(line);
  const column = taskMarkerColumn(text);
  if (column === undefined) return undefined;
  const before = doc.getText(new vscode.Range(new vscode.Position(0, 0), range.end));
  if (!source.startsWith(before) || !/^(?:\r?\n|$)/.test(source.slice(before.length, before.length + 2))) {
    return undefined;
  }
  return doc.offsetAt(range.start) + column;
}

/**
 * Where a linked file opens: in a column the preview is not in.
 *
 * Left to itself `vscode.open` takes the active column, and a click in the
 * preview has just made that the preview's own. So the file opened on top of the
 * page it was clicked on (#77). The column holding the source comes first,
 * because that is where the reader's files already are.
 */
function columnForLink(source: vscode.Uri): vscode.ViewColumn {
  const others = vscode.window.tabGroups.all.filter((group) => group.viewColumn !== currentPanel?.viewColumn);
  const holdsSource = others.find((group) =>
    group.tabs.some((tab) => tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === source.toString())
  );
  return (holdsSource ?? others[0])?.viewColumn ?? vscode.ViewColumn.Beside;
}

/**
 * A link was clicked in the preview. Absolute URLs belong to the OS; anything
 * else is a path relative to the document on screen and opens in the editor —
 * the same split VS Code's own Markdown preview makes.
 *
 * This exists because the webview cannot tell the two apart: left to itself it
 * hands a bare "setup.md" to the OS as an external URL, and since .md is a real
 * TLD that opens a stranger's website rather than the file next to the doc.
 */
async function openLink(href: string, doc: vscode.TextDocument): Promise<void> {
  // A fragment is not part of the filename. In a link to another document it is
  // the heading to open that document at.
  const [rawPath, fragment] = href.split('#');

  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) {
    const uri = vscode.Uri.parse(href);
    // file: links are the user's own workspace — open them in the editor
    // rather than bouncing them out to the OS.
    if (uri.scheme === 'file') {
      await vscode.commands.executeCommand('vscode.open', uri, columnForLink(doc.uri)).then(undefined, () =>
        vscode.window.showWarningMessage(`graphite.md: cannot open ${href}`)
      );
    } else {
      await vscode.env.openExternal(uri);
    }
    return;
  }

  if (!rawPath) return; // pure "#fragment" — nothing to open

  let relative = rawPath;
  try {
    relative = decodeURIComponent(rawPath);
  } catch {
    // malformed percent-encoding — use the raw form rather than failing
  }

  // joinPath normalises "..", so ../notes/x.md works, and it keeps whatever
  // scheme the document uses (file:, vscode-remote:, …) instead of assuming
  // a local disk. A leading "/" is treated as document-relative, not
  // workspace-relative — rare in practice, and the built-in preview's
  // root-relative behaviour is not worth guessing at here.
  const target = vscode.Uri.joinPath(doc.uri, '..', relative);

  try {
    const stat = await vscode.workspace.fs.stat(target);
    if (stat.type === vscode.FileType.Directory) {
      await vscode.commands.executeCommand('revealInExplorer', target);
      return;
    }
    linkedHeading = fragment ? { uri: target.toString(), fragment } : undefined;
    await vscode.commands.executeCommand('vscode.open', target, columnForLink(doc.uri));
    // Still waiting, with its document on the page: that is a link from the
    // document to itself, and opening it gave the preview nothing to render.
    if (linkedHeading && linkedHeading.uri === rendered?.uri) {
      const message: HostToWebview = { type: 'goTo', fragment: linkedHeading.fragment };
      currentPanel?.webview.postMessage(message);
      linkedHeading = undefined;
    }
  } catch {
    vscode.window.showWarningMessage(
      `graphite.md: no file at "${relative}" — links resolve relative to ${path.basename(doc.uri.fsPath)}.`
    );
  }
}

/**
 * Renders, unless the page that would come out is the one already on screen.
 *
 * Every trigger goes through here. None of them can know on its own whether
 * anything changed: focus moves without an edit, a file is saved untouched, a
 * tab is shown again an hour later.
 */
function renderIfStale(context: vscode.ExtensionContext): void {
  if (!currentDoc) return;
  if (currentDoc.isClosed && !currentDoc.isUntitled) {
    const name = oneLine(path.basename(currentDoc.fileName));
    sourceDocument().then(
      () => { renderIfStale(context); },
      // The file is gone, or cannot be read just now. The page keeps what it
      // has, which is more use to a reader than an error in its place.
      (err: unknown) => { log.warn(`cannot read ${name}, so the preview keeps the text it had`, err); }
    );
    return;
  }
  const upToDate =
    rendered !== undefined &&
    rendered.uri === currentDoc.uri.toString() &&
    rendered.source === currentDoc.getText() &&
    rendered.remoteImages === getRemoteImages() &&
    rendered.typographer === getTypographer();
  if (!upToDate) renderIntoPanel(context);
}

/**
 * Builds the page again because the reader asked, changed or not: for a page
 * that looks wrong in a way a reload would settle (#43).
 */
async function refreshPreview(context: vscode.ExtensionContext): Promise<void> {
  cancelScheduledRender();
  try {
    await sourceDocument();
  } catch (err) {
    const name = oneLine(path.basename(currentDoc?.fileName ?? ''));
    log.warn(`cannot read ${name}, so the preview is built from the text it had`, err);
  }
  renderIntoPanel(context);
}

function renderIntoPanel(context: vscode.ExtensionContext) {
  if (!currentPanel || !currentDoc) return;
  // Captured because the guard above narrows the module-level `currentPanel`
  // only until the next statement that could reassign it — and the callbacks
  // below outlive that. `webview` is a const, so it stays narrowed.
  const webview = currentPanel.webview;

  // The document's folder has to be in the roots *before* the HTML that
  // references it is assigned, or the webview refuses the images it is about to
  // be handed. Both happen below, in that order, on every render.
  webview.options = webviewOptions(context, currentDoc);

  const docKey = currentDoc.uri.toString();
  const firstRenderForDoc = docKey !== announcedDoc;
  // Cleared before the render rather than after: the resolver runs inside
  // renderMarkdown, so the set has to be empty by the time it is called or the
  // first render of a new document would stay quiet about its own images.
  if (firstRenderForDoc) refusedImages.clear();

  // `getText()` is inside the span rather than above it: it copies the whole
  // document out of VS Code's buffer and is part of what one keystroke costs
  // the host, so leaving it outside would understate the number this is here to
  // measure.
  const doneRender = span('host: renderMarkdown');
  // Both timings are taken, and they are not the same measurement. This one is
  // always on, because the render line in the Output Channel is a product
  // feature; `span` above compiles out of releases, because the profiler is
  // not. Measuring one with the other's clock would tie a shipped feature to a
  // dev-only build.
  const startedAt = performance.now();
  const source = currentDoc.getText();
  const textDone = performance.now();
  // Before the render rather than after it, so that a document which cannot be
  // rendered counts as shown too: its error page is what this source produces,
  // and rebuilding it on every change of focus would produce it again.
  lastPage += 1;
  rendered = {
    page: lastPage,
    uri: docKey,
    source,
    remoteImages: getRemoteImages(),
    typographer: getTypographer(),
  };
  let result;
  try {
    result = renderMarkdown(source, {
      resolveImage: imageSourceResolver(webview, currentDoc),
      typographer: rendered.typographer,
    });
  } catch (err) {
    log.error('failed to render document', err);
    webview.html = `<body style="font-family:sans-serif;padding:20px;color:#c00;">
      graphite.md failed to render this document. The "graphite.md" output channel has the details.
    </body>`;
    return;
  }
  doneRender();
  const markdownDone = performance.now();
  announcedDoc = docKey;
  const { html, headings, tables, diagrams } = result;

  // Taken once. The reader arrives there now, and the next render of this
  // document is an edit to it.
  const fragment = linkedHeading?.uri === docKey ? linkedHeading.fragment : undefined;
  if (fragment !== undefined) linkedHeading = undefined;

  currentPanel.title = path.basename(currentDoc.fileName);
  const doneHtml = span('host: buildWebviewHtml');
  const pageHtml = buildWebviewHtml({
    mediaDir: path.join(context.extensionPath, 'media'),
    // Returns a string, not a Uri. asWebviewUri hands back a Uri, and a Uri
    // interpolated into a template happens to stringify correctly — but
    // "happens to" is the whole problem: it is the Uri's toString being relied
    // on implicitly at every call site. Converting once, here, where the
    // value's only purpose is to be written into an attribute, makes that
    // explicit and leaves the page builder interpolating plain strings.
    toWebviewUri: (absPath) => webview.asWebviewUri(vscode.Uri.file(absPath)).toString(),
    cspSource: webview.cspSource,
    remoteImages: rendered.remoteImages,
    contentWidth: getContentWidth(),
    animation: getAnimation(),
    page: rendered.page,
    document: docKey,
    fragment,
    bodyHtml: html,
    headings,
    tables,
    diagrams,
  });
  doneHtml();
  const htmlDone = performance.now();

  // The assignment is its own span rather than the tail of the one above it.
  // It hands the page to a different process, and on a panel's first render it
  // waits on a webview that does not exist yet — so folding it into
  // `buildWebviewHtml` reported a 0.4 ms string builder as the slowest stage of
  // the pipeline. A stage that is mislabelled is worse than one that is
  // missing: it sends the reader to optimise the wrong function.
  const doneAssign = span('host: setWebviewHtml');
  webview.html = pageHtml;
  const shown: HostToWebview = { type: 'shown' };
  webview.postMessage(shown);
  doneAssign();
  const assignDone = performance.now();

  // The host half of the profile. It is printed here rather than in the webview
  // because the two run in different processes: this line lands in the
  // Extension Host output, the webview's own report lands in the webview
  // DevTools console, and a reload writes one of each.
  report(
    `host render · ${path.basename(currentDoc.fileName)} · ${source.length} chars, ${source.split('\n').length} lines`
  );

  // Every render, at info. The first cut logged a document's first render at
  // info and the rest at debug to keep typing from filling the channel, which
  // rebuilt the exact failure this channel exists to remove: after the opening
  // line the log went quiet, and silence is indistinguishable from a preview
  // that has stopped responding. Somebody who opens the channel because the
  // preview is stuck needs the *current* state, not the state at load — so the
  // line a reader needs is the one this increments, and one line per render is
  // what that costs. PR 5's debounce is what turns it into one per pause.
  const elapsed = assignDone - startedAt;
  const summary =
    `${oneLine(path.basename(currentDoc.fileName))} · ${source.length} bytes · ` +
    `${headings.length} headings, ${tables.length} tables, ${diagrams.length} diagrams · ${elapsed.toFixed(0)} ms`;
  log.info(`rendered ${summary}`);
  // The split, for when the total is the thing being questioned — which it is
  // as soon as the total looks wrong. It follows the render line's own rule and
  // not the render line's level: a document's first render is the one that pays
  // every cold cost there is, so that is where the breakdown has to be visible
  // without anyone raising a level first. Later renders keep it at debug,
  // because the steady state is the thing being typed through.
  //
  // `pre` is the stretch before this function was entered — the host loading
  // the bundle, the panel being created. Without it those costs are credited to
  // whichever stage runs first, which is how a four-second freeze came to be
  // reported as a render.
  const stages =
    `  stages · pre ${(startedAt - activatedAt).toFixed(0)} · text ${(textDone - startedAt).toFixed(0)}` +
    ` · markdown ${(markdownDone - textDone).toFixed(0)} · html ${(htmlDone - markdownDone).toFixed(0)}` +
    ` · webview ${(assignDone - htmlDone).toFixed(0)} ms`;
  if (firstRenderForDoc) log.info(stages);
  else log.debug(stages);
}

export function deactivate() {}
