/**
 * The extension's own media files, as the page needs them: the text of the ones
 * that are written into it, and a version for the one it links.
 *
 * Deliberately free of `vscode`: it is `fs` over a path, so
 * scripts/media-version-check.ts can exercise it outside the editor.
 *
 * Neither function throws. The HTML is built outside the try/catch that renders
 * the error page, so a throw here is a blank panel with nothing to read.
 */
import * as fs from 'fs';

const texts = new Map<string, { mtimeMs: number; size: number; text: string }>();

/**
 * A media file's text, or nothing when it cannot be read.
 *
 * Kept until the file changes, because the page is built again on every edit.
 * "Changes" and not "for good": `npm run build` rewrites these files under an
 * extension host that is still running.
 */
export function mediaText(absPath: string): string {
  try {
    const { mtimeMs, size } = fs.statSync(absPath);
    const known = texts.get(absPath);
    if (known && known.mtimeMs === mtimeMs && known.size === size) return known.text;
    const text = fs.readFileSync(absPath, 'utf8');
    texts.set(absPath, { mtimeMs, size, text });
    return text;
  } catch {
    return '';
  }
}

/**
 * A version for a file the page links, to go in its URL.
 *
 * VS Code keeps a webview's files from one panel to the next, so an updated file
 * can go on being served as it was before the update, with no error. A URL that
 * changes with the file cannot.
 *
 * Its size and date, and not a hash of what is in it. The file is mermaid, at
 * over 3 MB, and on a machine that scans files as they are opened the first read
 * took 4.5 seconds, with every extension in the window waiting for it (#25).
 */
export function fileVersion(absPath: string): string {
  try {
    const { mtimeMs, size } = fs.statSync(absPath);
    return `${size.toString(36)}-${Math.trunc(mtimeMs).toString(36)}`;
  } catch {
    // A file that is not there is not served either, so nothing can be stale.
    return '0';
  }
}
