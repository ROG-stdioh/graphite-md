// Finding the `[ ]` in a task item's source line — the one piece of the
// click-to-toggle path that is pure string work. It lives apart from
// extension.ts so it can be tested without standing up a VS Code host, which
// is how the blockquote case went unnoticed: the renderer, the message and the
// host guard were all covered, and only this was not.
//
// The line is matched as it is *written*, not as it renders, so everything
// Markdown allows ahead of the box belongs to the prefix: indentation, the `>`
// of every enclosing blockquote, and the marker of every list item that starts
// on the line, bulleted or numbered. The renderer draws a box for all of those,
// and a box this cannot find is one that ticks on the page and never in the
// file.

/**
 * The column at which a task's `[ ]` / `[x]` starts, or `undefined` when the
 * line has none where a task's would be.
 *
 * It says where the box is and not that there is one. `[ ]` opening an ordinary
 * paragraph is found as well, because the bullet a task belongs to can be on the
 * line above. Which lines are tasks is the renderer's answer.
 *
 * The whole prefix is matched because the caller replaces exactly the three
 * characters of the marker: a column that landed anywhere else would rewrite
 * the bullet or the quote instead of the box.
 */
export function taskMarkerColumn(lineText: string): number | undefined {
  const match = lineText.match(/^((?:\s*(?:>|(?:[-*+]|\d{1,9}[.)])(?=\s)))*\s*)\[[ xX]\]/);
  return match?.[1]?.length;
}
