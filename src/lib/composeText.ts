// Text helpers for the compose bar under Claude tabs. Plain functions, no DOM,
// so they can be tested on their own. Claude reads Markdown natively, so the
// bar helps write Markdown — numbered lists, bullets, tables — rather than
// rich text a terminal could never show.

export const INDENT = '   ';

const NUMBERED = /^(\s*)(\d+)([.)])\s(.*)$/;
const BULLET = /^(\s*)([-*•])\s(.*)$/;

export type ListContinuation =
  | { kind: 'none' }
  /** Shift+Enter on an empty item: the list ends, the marker goes away. */
  | { kind: 'end'; indent: string }
  /** Shift+Enter on a filled item: the next line starts with this. */
  | { kind: 'next'; prefix: string };

/** What Shift+Enter should do at the end of `line`. */
export function continueList(line: string): ListContinuation {
  const n = line.match(NUMBERED);
  if (n) {
    const [, indent, num, sep, rest] = n;
    if (!rest.trim()) return { kind: 'end', indent };
    return { kind: 'next', prefix: `${indent}${Number(num) + 1}${sep} ` };
  }
  const b = line.match(BULLET);
  if (b) {
    const [, indent, mark, rest] = b;
    if (!rest.trim()) return { kind: 'end', indent };
    return { kind: 'next', prefix: `${indent}${mark} ` };
  }
  return { kind: 'none' };
}

/**
 * Like WhatsApp: typing "1." or "-" then a space at the very start of a line
 * turns the line into an indented list item. `typed` is the line up to the
 * caret, before the space. Returns what the line should become, or null.
 */
export function startList(typed: string): string | null {
  return /^(\d+[.)]|[-*•])$/.test(typed) ? `${INDENT}${typed} ` : null;
}

/** Indent (Tab) or outdent (Shift+Tab) every line of `block`. */
export function shiftLines(block: string, outdent: boolean): string {
  return block
    .split('\n')
    .map((l) => {
      if (!outdent) return INDENT + l;
      const lead = l.match(/^ {1,3}|^\t/);
      return lead ? l.slice(lead[0].length) : l;
    })
    .join('\n');
}

/**
 * A block copied from Excel / Google Sheets arrives as tab-separated rows.
 * Turned into a Markdown table (first row = header) so Claude reads it as a
 * table. Null when the text isn't a grid: at least two rows, every row with
 * the same number of tab-separated cells, two or more.
 */
export function tsvToMarkdown(text: string): string | null {
  const rows = text.replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n');
  if (rows.length < 2) return null;
  const cells = rows.map((r) => r.split('\t'));
  const width = cells[0].length;
  if (width < 2 || cells.some((c) => c.length !== width)) return null;
  const esc = (c: string) => c.trim().replace(/\|/g, '\\|') || ' ';
  const line = (c: string[]) => `| ${c.map(esc).join(' | ')} |`;
  return [line(cells[0]), `| ${cells[0].map(() => '---').join(' | ')} |`, ...cells.slice(1).map(line)].join('\n');
}

/** An empty Markdown table to fill in. */
export const TABLE_TEMPLATE = '| Column 1 | Column 2 |\n| --- | --- |\n|  |  |';

/**
 * What to write to the PTY to drop `text` into Claude's input in one piece.
 * Claude Code turns on bracketed paste: wrapped in its markers, newlines are
 * part of the message instead of submitting it line by line. Newlines become
 * \r, as a real terminal paste would send them. Submitting is a separate \r.
 */
export function asTerminalPaste(text: string, bracketed: boolean): string {
  const body = text.replace(/\r\n?/g, '\n').replace(/\n/g, '\r');
  return bracketed ? `\x1b[200~${body}\x1b[201~` : body;
}

/** A path as it should be typed for Claude: quoted when it has spaces. */
export function typedPath(path: string): string {
  return /\s/.test(path) ? `"${path}"` : path;
}
