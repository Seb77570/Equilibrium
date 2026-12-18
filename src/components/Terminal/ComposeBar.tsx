'use client';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { SendHorizontal, Table2, ChevronDown, MessageSquareText, PanelBottom, Layers } from 'lucide-react';
import { create } from 'zustand';
import { getOrCreateTerminalEntry } from '@/lib/terminalRegistry';
import {
  asTerminalPaste,
  continueList,
  INDENT,
  startList,
  shiftLines,
  TABLE_TEMPLATE,
  tsvToMarkdown,
  typedPath,
} from '@/lib/composeText';

// A real text box under a Claude tab. Claude's own input line is a terminal:
// no Shift+arrow selection, no undo, no mouse editing. Here you write like in
// any editor, then Enter drops the whole message into Claude's input and
// submits it.
//
// Kept per tab for the whole session (module scope, so switching tabs or
// panes doesn't lose them): the draft, the sent history, and whether the bar
// is folded away.
const drafts = new Map<string, string>();
const histories = new Map<string, string[]>();
const folded = new Set<string>();
const HISTORY_MAX = 50;
// Dropped files travel as bytes over IPC; past this, copy the path by hand.
const MAX_DROP_BYTES = 25 * 1024 * 1024;
// Claude takes a paste in asynchronously; Enter must arrive after it.
const SUBMIT_DELAY_MS = 120;
const MAX_HEIGHT_PX = 220;
// Docked under the terminal, the box keeps one height: growing line by line
// would resize the terminal (and Claude's screen) at every new line.
const DOCKED_HEIGHT_PX = 120;

// Two ways to show the box, for every Claude tab at once, kept on this
// machine: docked under the terminal, the terminal shortened to make room
// (the default), or floating over the bottom of the terminal.
const LAYOUT_KEY = 'eq.composeDocked';
export const useComposeLayout = create<{ docked: boolean; toggle: () => void }>((set) => ({
  docked: (() => {
    try { return typeof window === 'undefined' || localStorage.getItem(LAYOUT_KEY) !== '0'; } catch { return true; }
  })(),
  toggle: () =>
    set((s) => {
      const docked = !s.docked;
      try { localStorage.setItem(LAYOUT_KEY, docked ? '1' : '0'); } catch { /* not kept, fine */ }
      return { docked };
    }),
}));

export default function ComposeBar({ tabId }: { tabId: string }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [value, setValue] = useState(() => drafts.get(tabId) ?? '');
  const [collapsed, setCollapsed] = useState(() => folded.has(tabId));
  const [dragOver, setDragOver] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const docked = useComposeLayout((s) => s.docked);
  const toggleLayout = useComposeLayout((s) => s.toggle);
  // While browsing the history with ↑/↓: where we are, and the draft to give
  // back when ↓ walks past the newest entry.
  const historyIndex = useRef<number | null>(null);
  const stashed = useRef('');

  useEffect(() => {
    drafts.set(tabId, value);
  }, [tabId, value]);

  useEffect(() => {
    if (collapsed) folded.add(tabId);
    else folded.delete(tabId);
  }, [tabId, collapsed]);

  // Grow with the text up to a cap, then scroll inside.
  //
  // Measuring (height: auto) sends the box's scroll back to the top: past the
  // cap, a new line (Shift+Enter, typing, a paste) was written out of sight
  // under the bottom edge. The scroll is put back, and when the caret is on
  // the last line the box follows it down.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const scroll = el.scrollTop;
    if (docked) {
      el.style.height = `${DOCKED_HEIGHT_PX}px`;
    } else {
      el.style.height = 'auto';
      el.style.height = `${Math.min(el.scrollHeight, MAX_HEIGHT_PX)}px`;
    }
    el.scrollTop = scroll;
    const caretOnLastLine = !el.value.slice(el.selectionEnd).includes('\n');
    if (document.activeElement === el && caretOnLastLine) el.scrollTop = el.scrollHeight;
  }, [value, collapsed, docked]);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 3500);
    return () => clearTimeout(t);
  }, [notice]);

  // Typing through execCommand keeps the box's own undo history (Ctrl+Z)
  // working; setting the value directly would wipe it.
  const insert = (text: string) => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    document.execCommand('insertText', false, text);
  };

  const send = async () => {
    const text = value.replace(/\s+$/, '');
    if (!text.trim()) return;
    const term = getOrCreateTerminalEntry(tabId).term;
    try {
      await invoke('write_to_terminal', { id: tabId, data: asTerminalPaste(text, term.modes.bracketedPasteMode) });
      await new Promise((r) => setTimeout(r, SUBMIT_DELAY_MS));
      await invoke('write_to_terminal', { id: tabId, data: '\r' });
    } catch (err) {
      console.error('Compose send failed:', err);
      setNotice('Could not send — the terminal is not responding.');
      return;
    }
    const history = histories.get(tabId) ?? [];
    if (history[history.length - 1] !== text) history.push(text);
    if (history.length > HISTORY_MAX) history.shift();
    histories.set(tabId, history);
    historyIndex.current = null;
    setValue('');
  };

  const browseHistory = (direction: -1 | 1): boolean => {
    const history = histories.get(tabId) ?? [];
    if (history.length === 0) return false;
    if (historyIndex.current === null) {
      if (direction === 1) return false;
      stashed.current = value;
      historyIndex.current = history.length;
    }
    const next = historyIndex.current + direction;
    if (next < 0) return true;
    if (next >= history.length) {
      historyIndex.current = null;
      setValue(stashed.current);
      return true;
    }
    historyIndex.current = next;
    setValue(history[next]);
    return true;
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    const el = e.currentTarget;
    const start = el.selectionStart;
    const end = el.selectionEnd;

    // Enter sends; Shift+Enter is a new line.
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      void send();
      return;
    }

    // "1." or "-" then a space at the start of a line opens an indented list.
    if (e.key === ' ' && start === end) {
      const lineStart = value.lastIndexOf('\n', start - 1) + 1;
      const item = startList(value.slice(lineStart, start));
      if (item) {
        e.preventDefault();
        el.setSelectionRange(lineStart, start);
        insert(item);
        return;
      }
    }

    // Shift+Enter inside a list carries the list on (1. → 2., - → -), and on
    // an empty item steps out one level (the top level ends the list).
    if (e.key === 'Enter' && e.shiftKey && start === end) {
      const lineStart = value.lastIndexOf('\n', start - 1) + 1;
      const c = continueList(value.slice(lineStart, start));
      if (c.kind === 'next') {
        e.preventDefault();
        insert(`\n${c.prefix}`);
      } else if (c.kind === 'end') {
        e.preventDefault();
        el.setSelectionRange(lineStart, start);
        insert(c.indent.slice(INDENT.length));
      }
      return;
    }

    // Tab / Shift+Tab indent or outdent the line(s) under the selection.
    if (e.key === 'Tab') {
      e.preventDefault();
      const lineStart = value.lastIndexOf('\n', start - 1) + 1;
      const endNl = value.indexOf('\n', end);
      const lineEnd = endNl < 0 ? value.length : endNl;
      const block = value.slice(lineStart, lineEnd);
      const shifted = shiftLines(block, e.shiftKey);
      if (shifted === block) return;
      el.setSelectionRange(lineStart, lineEnd);
      insert(shifted);
      if (start === end) {
        const caret = Math.max(lineStart, start + (shifted.length - block.length));
        el.setSelectionRange(caret, caret);
      } else {
        el.setSelectionRange(lineStart, lineStart + shifted.length);
      }
      return;
    }

    // ↑ on the first line of an empty box (or while browsing) recalls the
    // previous messages; ↓ walks back to the draft.
    if (e.key === 'ArrowUp' && start === end && !value.slice(0, start).includes('\n')) {
      if ((value === '' || historyIndex.current !== null) && browseHistory(-1)) e.preventDefault();
      return;
    }
    if (e.key === 'ArrowDown' && start === end && !value.slice(end).includes('\n')) {
      if (historyIndex.current !== null && browseHistory(1)) e.preventDefault();
      return;
    }

    // Escape hands the keyboard back to the terminal.
    if (e.key === 'Escape') {
      e.preventDefault();
      getOrCreateTerminalEntry(tabId).term.focus();
    }
  };

  const onPaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    // A grid copied from Excel first: Excel also puts a picture of the cells
    // on the clipboard, which must not win over the cells themselves.
    const text = e.clipboardData.getData('text/plain');
    const table = text ? tsvToMarkdown(text) : null;
    if (table) {
      e.preventDefault();
      const el = e.currentTarget;
      const atLineStart = el.selectionStart === 0 || value[el.selectionStart - 1] === '\n';
      insert(`${atLineStart ? '' : '\n'}${table}\n`);
      return;
    }
    const image = Array.from(e.clipboardData.items).find((i) => i.type.startsWith('image/'));
    const file = image?.getAsFile();
    if (!image || !file) return;
    e.preventDefault();
    try {
      const bytes = Array.from(new Uint8Array(await file.arrayBuffer()));
      const ext = image.type.split('/')[1] || 'png';
      const path = await invoke<string>('save_clipboard_image', { bytes, ext });
      insert(`${typedPath(path)} `);
    } catch (err) {
      console.error('Image paste failed:', err);
      setNotice('Could not paste the image.');
    }
  };

  // Files dropped from Explorer. Native file drops are off (the tab strip
  // needs HTML drag and drop), so the webview hands over contents, not the
  // original path: each file is copied, under its own name, and that copy's
  // path is typed for Claude.
  const isFileDrag = (e: React.DragEvent) => Array.from(e.dataTransfer.types).includes('Files');
  const onDrop = async (e: React.DragEvent) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    setDragOver(false);
    const paths: string[] = [];
    const skipped: string[] = [];
    for (const file of Array.from(e.dataTransfer.files)) {
      if (file.size > MAX_DROP_BYTES) {
        skipped.push(file.name);
        continue;
      }
      try {
        const bytes = Array.from(new Uint8Array(await file.arrayBuffer()));
        paths.push(await invoke<string>('save_dropped_file', { name: file.name, bytes }));
      } catch (err) {
        console.error('Drop failed:', err);
        skipped.push(file.name);
      }
    }
    if (paths.length) insert(`${paths.map(typedPath).join(' ')} `);
    if (skipped.length) setNotice(`Not added (too large or unreadable): ${skipped.join(', ')}`);
  };

  if (collapsed) {
    return (
      <div className={docked ? 'shrink-0 flex justify-end px-2 py-0.5 border-t border-white/10' : 'absolute bottom-1 right-2 z-10'}>
        <button
          onClick={() => {
            setCollapsed(false);
            requestAnimationFrame(() => ref.current?.focus());
          }}
          title="Show the message box"
          className="flex items-center gap-1.5 rounded bg-[#121318]/80 px-2 py-0.5 text-[10px] uppercase tracking-wider font-bold text-white/35 hover:text-brand transition-colors"
        >
          <MessageSquareText size={12} /> Message box
        </button>
      </div>
    );
  }

  const iconButton = 'p-1 rounded text-white/35 hover:text-white hover:bg-white/5 transition-colors disabled:opacity-30 disabled:hover:bg-transparent';
  // Empty, the box lets Claude's input line and status (model, permissions)
  // show through; with text in it, it turns solid so the two don't mix.
  // Docked, nothing shows through: always solid.
  const empty = value === '' && !docked;

  return (
    <div
      className={docked ? 'shrink-0 px-2 pt-1.5 pb-1 border-t border-white/10' : 'absolute inset-x-0 bottom-0 z-10 px-2 pt-1.5 pb-1'}
      onDragOver={(e) => {
        if (!isFileDrag(e)) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = 'copy';
        setDragOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragOver(false);
      }}
      onDrop={(e) => void onDrop(e)}
    >
      <div
        className={`flex items-end gap-1 rounded-md border px-2 py-1 transition-colors ${
          dragOver
            ? 'border-brand bg-brand/10'
            : empty
              ? 'border-white/50 bg-[#262A33]/40 focus-within:border-white/80'
              : 'border-white bg-[#262A33] focus-within:shadow-[0_0_0_3px_rgba(255,255,255,0.12)]'
        }`}
      >
        <textarea
          ref={ref}
          rows={6}
          value={value}
          spellCheck
          onChange={(e) => {
            historyIndex.current = null;
            setValue(e.target.value);
          }}
          onKeyDown={onKeyDown}
          onPaste={(e) => void onPaste(e)}
          className="flex-1 min-w-0 resize-none bg-transparent py-1 text-[13px] leading-5 text-white/90 outline-none custom-scrollbar"
        />
        {/* One column on the right: the text gets the full width. Send stays
            at the bottom, where the eye ends the message. */}
        <div className="flex shrink-0 flex-col items-center gap-0.5 self-stretch justify-end">
          <button onClick={() => setCollapsed(true)} title="Hide the message box" className={iconButton}>
            <ChevronDown size={14} />
          </button>
          <button
            onClick={toggleLayout}
            title={docked ? 'Float the box over the terminal' : 'Put the box under the terminal'}
            className={iconButton}
          >
            {docked ? <Layers size={14} /> : <PanelBottom size={14} />}
          </button>
          <button
            onClick={() => {
              const el = ref.current;
              const atLineStart = !el || el.selectionStart === 0 || value[el.selectionStart - 1] === '\n';
              insert(`${atLineStart ? '' : '\n'}${TABLE_TEMPLATE}`);
            }}
            title="Insert a table"
            className={iconButton}
          >
            <Table2 size={14} />
          </button>
          <button onClick={() => void send()} disabled={!value.trim()} title="Send (Enter)" className={`${iconButton} hover:text-brand`}>
            <SendHorizontal size={14} />
          </button>
        </div>
      </div>
      {notice && <div className="px-1 pt-0.5 text-[10px] text-white/50 truncate">{notice}</div>}
    </div>
  );
}
