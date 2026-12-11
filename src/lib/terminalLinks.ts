import type { Terminal, ILink, ILinkHandler, ILinkProvider } from '@xterm/xterm';
import { invoke } from '@tauri-apps/api/core';
import { useWorkspaceStore } from '@/app/store/workspaceStore';
import { openInEquilibrium } from '@/lib/links';

// Links in the terminal open on Ctrl + click, in the default browser.
//
// Two kinds reach us:
//  - hyperlinks a program declares (OSC 8 — Claude Code does it for the URLs
//    it prints). xterm's own handler for those asks through a confirm() box
//    and then calls window.open(), which the app's webview does not turn into
//    a browser tab: the click looked dead. `terminalLinkHandler` replaces it.
//  - plain URLs in the text, which xterm does not detect by itself.
//    `urlLinkProvider` finds them.
//
// Ctrl is required because a plain click already means something in a
// terminal: focus, selection, or a click sent to the running program.

// Web addresses, and local files (file:///C:/…) — those open in a browser
// tab of the terminal's own workspace (local_files.rs serves them).
const URL_RE = /\b(?:https?:\/\/|file:\/\/\/)[^\s<>"'`]+/gi;
const TRAILING = /[.,;:!?)\]}'"»]+$/;
const HINT = 'Ctrl + click to open the link';
// A wrapped line longer than this is not a line someone reads a URL from.
const MAX_ROWS = 40;

/** Every http(s) URL in `text` with its [start, end) span. */
export function findUrls(text: string): { url: string; start: number; end: number }[] {
  return Array.from(text.matchAll(URL_RE)).map((m) => {
    const url = m[0].replace(TRAILING, '');
    const start = m.index ?? 0;
    return { url, start, end: start + url.length };
  });
}

function open(event: MouseEvent, url: string, tabId?: string): void {
  if (!(event.ctrlKey || event.metaKey)) return;
  if (/^file:\/\/\/[a-z]:[\\/]\S*$/i.test(url)) {
    const w = tabId ? useWorkspaceStore.getState().workspaces.find((x) => x.allTabs[tabId]) : undefined;
    if (w) {
      openInEquilibrium(url, { workspaceId: w.id }).catch((err) => console.error('open file failed:', err));
      return;
    }
  }
  // Terminal text is not ours: only ever hand a web address to the system.
  if (!/^https?:\/\/\S+$/i.test(url)) return;
  invoke('open_url', { url }).catch((err) => console.error('open link failed:', err));
}

function hint(term: Terminal, on: boolean): void {
  if (term.element) term.element.title = on ? HINT : '';
}

export function terminalLinkHandler(getTerm: () => Terminal | undefined, tabId?: string): ILinkHandler {
  return {
    activate: (event, uri) => open(event, uri, tabId),
    hover: () => { const t = getTerm(); if (t) hint(t, true); },
    leave: () => { const t = getTerm(); if (t) hint(t, false); },
  };
}

export function urlLinkProvider(term: Terminal, tabId?: string): ILinkProvider {
  return {
    provideLinks(lineNumber, callback) {
      const buf = term.buffer.active;
      const row = lineNumber - 1;
      // A long URL the terminal wrapped spans several rows of one line.
      let first = row;
      while (first > 0 && row - first < MAX_ROWS && buf.getLine(first)?.isWrapped) first--;
      let last = row;
      while (last - row < MAX_ROWS && buf.getLine(last + 1)?.isWrapped) last++;

      // The text, and for each character the cell it sits in (1-based).
      let text = '';
      const cells: { x: number; y: number; w: number }[] = [];
      for (let r = first; r <= last; r++) {
        const line = buf.getLine(r);
        if (!line) continue;
        for (let c = 0; c < line.length; c++) {
          const cell = line.getCell(c);
          if (!cell) continue;
          const w = cell.getWidth();
          if (w === 0) continue; // second half of a wide character
          const chars = cell.getChars() || ' ';
          for (let i = 0; i < chars.length; i++) cells.push({ x: c + 1, y: r + 1, w });
          text += chars;
        }
      }

      const links: ILink[] = [];
      for (const { url, start, end } of findUrls(text)) {
        const a = cells[start];
        const b = cells[end - 1];
        if (!a || !b || a.y > lineNumber || b.y < lineNumber) continue;
        links.push({
          text: url,
          range: { start: { x: a.x, y: a.y }, end: { x: b.x + b.w - 1, y: b.y } },
          activate: (event, linkText) => open(event, linkText, tabId),
          hover: () => hint(term, true),
          leave: () => hint(term, false),
        });
      }
      callback(links.length ? links : undefined);
    },
  };
}
