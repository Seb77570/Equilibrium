'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Bold, Italic, Underline, AlignLeft, AlignCenter, AlignRight } from 'lucide-react';
import { useNoteStore, useNotes } from '@/app/store/noteStore';
import { LinkMenu, useLinkHover } from './LinkText';
import { LinkTarget, findLinks, openInEquilibrium, urlAt } from '@/lib/links';

// Rich-text note editor built on `contentEditable` + `document.execCommand`.
//
// execCommand is formally deprecated, but it is implemented everywhere and
// this app ships against a single known WebView — so it buys bold/italic/
// underline/alignment/size/font for no dependency at all, which matters more
// here than the deprecation notice. If the editor ever needs tables, lists
// with nesting, or collaborative editing, that's the moment to bring in a
// real editor library instead of extending this.
//
// `styleWithCSS` makes the commands emit `<span style>` rather than the
// legacy `<font>` element, which keeps the stored HTML readable.

const FONTS: { label: string; css: string }[] = [
  { label: 'Sans', css: 'Inter, system-ui, sans-serif' },
  { label: 'Serif', css: 'Georgia, "Times New Roman", serif' },
  { label: 'Mono', css: 'Consolas, "Courier New", monospace' },
];

// execCommand's `fontSize` only speaks the legacy 1–7 scale, so the UI offers
// presets rather than a free pixel value — an honest mapping beats a spinner
// that silently rounds.
const SIZES: { label: string; value: string }[] = [
  { label: 'S', value: '2' },
  { label: 'M', value: '3' },
  { label: 'L', value: '5' },
  { label: 'XL', value: '6' },
];

type Cmd = 'bold' | 'italic' | 'underline' | 'justifyLeft' | 'justifyCenter' | 'justifyRight';

// One highlight shared by every mounted note editor (views stay mounted, so
// two can coexist). Each editor adds and removes only its own ranges.
const NOTE_LINK_HIGHLIGHT = 'eq-note-link';

export default function NoteEditor({
  projectPath,
  workspaceId,
  compact = false,
  placeholder = 'Write anything — this note belongs to the project and saves itself.',
}: {
  projectPath: string;
  /** Set when the note is shown in a workspace side panel: links then open
   *  as a tab of that workspace instead of routing to the project's. */
  workspaceId?: string;
  compact?: boolean;
  placeholder?: string;
}) {
  useNotes();
  const loaded = useNoteStore((s) => s.loaded);
  const setHtml = useNoteStore((s) => s.setHtml);
  const flush = useNoteStore((s) => s.flush);
  const stored = useNoteStore((s) => s.notes[projectPath]?.html ?? '');

  const ref = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<Record<string, boolean>>({});
  const [empty, setEmpty] = useState(true);

  // Links in the note. The body is free rich text, so URLs stay plain text —
  // wrapping them in <a> would mutate what the user typed and saved. Instead
  // the URL under the pointer is found on the fly: hovering shows the
  // open/copy menu, Ctrl+click opens it. A plain click keeps meaning "put the
  // caret here", or a link inside a note could never be edited again.
  const hover = useLinkHover();
  const linkTarget: LinkTarget = workspaceId ? { workspaceId } : { projectPath };
  const [ctrlOverLink, setCtrlOverLink] = useState(false);

  const urlUnder = (x: number, y: number): { url: string; rect: DOMRect } | null => {
    const doc = document as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null };
    const caret = doc.caretRangeFromPoint?.(x, y);
    const node = caret?.startContainer;
    if (!caret || !node || node.nodeType !== Node.TEXT_NODE || !ref.current?.contains(node)) return null;
    const text = node.textContent ?? '';
    const offset = caret.startOffset;
    // On the right half of a link's last character the caret lands just past
    // it, so also try one character back.
    const url = urlAt(text, offset) ?? urlAt(text, offset - 1);
    if (!url) return null;
    const start = text.lastIndexOf(url, offset);
    if (start < 0) return null;
    const span = document.createRange();
    span.setStart(node, start);
    span.setEnd(node, start + url.length);
    // caretRangeFromPoint snaps to the nearest character even over blank space
    // past the end of a line — only count it when the pointer is on the glyphs.
    const hit = Array.from(span.getClientRects()).find(
      (b) => x >= b.left && x <= b.right && y >= b.top && y <= b.bottom
    );
    return hit ? { url, rect: hit } : null;
  };

  const onEditorMouseMove = (e: React.MouseEvent) => {
    const found = urlUnder(e.clientX, e.clientY);
    setCtrlOverLink(!!found && (e.ctrlKey || e.metaKey));
    if (found) {
      if (hover.menu?.url !== found.url) hover.show(found.url, found.rect);
      else hover.cancelHide();
    } else if (hover.menu) {
      hover.scheduleHide();
    }
  };
  const onEditorMouseLeave = () => {
    setCtrlOverLink(false);
    hover.scheduleHide();
  };
  const onEditorClick = (e: React.MouseEvent) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    const found = urlUnder(e.clientX, e.clientY);
    if (!found) return;
    e.preventDefault();
    hover.close();
    void openInEquilibrium(found.url, linkTarget);
  };

  // Paint the note's links blue. The body stays plain rich text: URLs are
  // coloured through the CSS Custom Highlight API instead of being wrapped in
  // <a>, so neither the saved HTML nor the caret is touched. A
  // MutationObserver repaints after any change — typing, paste, formatting,
  // or the body being reloaded from disk.
  useEffect(() => {
    const el = ref.current;
    const registry = (globalThis as any).CSS?.highlights;
    const HighlightCtor = (globalThis as any).Highlight;
    if (!el || !registry || !HighlightCtor) return; // no API: hover still works
    let shared = registry.get(NOTE_LINK_HIGHLIGHT);
    if (!shared) {
      shared = new HighlightCtor();
      registry.set(NOTE_LINK_HIGHLIGHT, shared);
    }
    let mine: Range[] = [];
    let frame = 0;
    const paint = () => {
      frame = 0;
      for (const r of mine) shared.delete(r);
      mine = [];
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        for (const { start, end } of findLinks(n.textContent ?? '')) {
          const r = document.createRange();
          r.setStart(n, start);
          r.setEnd(n, end);
          mine.push(r);
          shared.add(r);
        }
      }
    };
    // Coalesce a burst of mutations (one keystroke can fire several) into a
    // single repaint on the next frame.
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(paint);
    };
    const observer = new MutationObserver(schedule);
    observer.observe(el, { childList: true, characterData: true, subtree: true });
    paint();
    return () => {
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
      for (const r of mine) shared.delete(r);
    };
  }, []);

  // The editor is uncontrolled while it has the caret: writing `innerHTML` on
  // every render would send the cursor back to the start on each keystroke.
  //
  // But it can't be write-once either. Every view in the app stays mounted
  // (page.tsx hides them with opacity, it doesn't unmount them), so the Notes
  // tab's editor is alive while the same project is being edited in the
  // workspace panel. An unfocused editor therefore re-syncs from the store;
  // only the focused one is left alone.
  const seeded = useRef<string | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!loaded || !el) return;
    const first = seeded.current !== projectPath;
    if (!first && (document.activeElement === el || el.innerHTML === stored)) return;
    seeded.current = projectPath;
    el.innerHTML = stored;
    setEmpty(el.textContent?.trim().length === 0);
  }, [loaded, projectPath, stored]);

  // Switching project (or closing the panel) must not leave the last
  // keystrokes sitting in a pending timer.
  useEffect(() => {
    const path = projectPath;
    return () => {
      void flush(path);
    };
  }, [projectPath, flush]);

  const refreshActive = useCallback(() => {
    if (typeof document === 'undefined') return;
    const state: Record<string, boolean> = {};
    for (const c of ['bold', 'italic', 'underline', 'justifyLeft', 'justifyCenter', 'justifyRight']) {
      try {
        state[c] = document.queryCommandState(c);
      } catch {
        state[c] = false;
      }
    }
    setActive(state);
  }, []);

  // Toolbar highlighting follows the caret, but only while this editor holds
  // the selection — otherwise every click elsewhere in the app would repaint
  // the buttons.
  useEffect(() => {
    const onSelect = () => {
      const el = ref.current;
      if (!el) return;
      const sel = document.getSelection();
      if (!sel || sel.rangeCount === 0) return;
      if (!el.contains(sel.anchorNode)) return;
      refreshActive();
    };
    document.addEventListener('selectionchange', onSelect);
    return () => document.removeEventListener('selectionchange', onSelect);
  }, [refreshActive]);

  const emit = () => {
    const el = ref.current;
    if (!el) return;
    setEmpty(el.textContent?.trim().length === 0);
    setHtml(projectPath, el.innerHTML);
  };

  const run = (command: string, value?: string) => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    try {
      document.execCommand('styleWithCSS', false, 'true');
      document.execCommand(command, false, value);
    } catch (e) {
      console.error('[NoteEditor] command failed:', command, e);
      return;
    }
    emit();
    refreshActive();
  };

  // Paste arrives as plain text. Two reasons: it keeps the stored HTML to
  // markup this editor produced, and it means copying from a web page can't
  // smuggle arbitrary nodes into a document we later render back.
  const onPaste = (ev: React.ClipboardEvent<HTMLDivElement>) => {
    ev.preventDefault();
    const text = ev.clipboardData.getData('text/plain');
    if (!text) return;
    document.execCommand('insertText', false, text);
    emit();
  };

  const btn = (label: string, cmd: Cmd, icon: React.ReactNode) => (
    <button
      key={cmd}
      // Keep the selection: a button taking focus would collapse it and the
      // command would apply to nothing.
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => run(cmd)}
      title={label}
      className={`p-1.5 rounded transition-colors ${
        active[cmd] ? 'bg-brand/25 text-brand' : 'text-white/45 hover:text-white hover:bg-white/10'
      }`}
    >
      {icon}
    </button>
  );

  const iconSize = compact ? 13 : 15;
  const sep = <span className="w-px self-stretch my-1 bg-white/10" />;

  return (
    <div className="flex flex-col h-full min-h-0">
      <div
        className={`flex items-center gap-0.5 flex-wrap border-b border-white/10 shrink-0 ${
          compact ? 'px-1.5 py-1' : 'px-2 py-1.5'
        }`}
      >
        {btn('Bold', 'bold', <Bold size={iconSize} />)}
        {btn('Italic', 'italic', <Italic size={iconSize} />)}
        {btn('Underline', 'underline', <Underline size={iconSize} />)}
        {sep}
        {btn('Align left', 'justifyLeft', <AlignLeft size={iconSize} />)}
        {btn('Align center', 'justifyCenter', <AlignCenter size={iconSize} />)}
        {btn('Align right', 'justifyRight', <AlignRight size={iconSize} />)}
        {sep}
        {SIZES.map((s) => (
          <button
            key={s.value}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => run('fontSize', s.value)}
            title={`Text size ${s.label}`}
            className="px-1.5 py-1 rounded text-[11px] font-bold text-white/45 hover:text-white hover:bg-white/10 transition-colors"
          >
            {s.label}
          </button>
        ))}
        {sep}
        {FONTS.map((f) => (
          <button
            key={f.label}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => run('fontName', f.css)}
            title={`Font: ${f.label}`}
            style={{ fontFamily: f.css }}
            className="px-1.5 py-1 rounded text-[11px] text-white/45 hover:text-white hover:bg-white/10 transition-colors"
          >
            {f.label}
          </button>
        ))}
      </div>

      <div className="relative flex-1 min-h-0">
        {empty && (
          <span
            aria-hidden
            className={`absolute pointer-events-none text-white/20 italic ${
              compact ? 'top-2.5 left-3 text-[12px]' : 'top-4 left-5 text-sm'
            }`}
          >
            {placeholder}
          </span>
        )}
        <div
          ref={ref}
          contentEditable
          suppressContentEditableWarning
          spellCheck={false}
          onInput={emit}
          onBlur={() => void flush(projectPath)}
          onPaste={onPaste}
          onKeyUp={refreshActive}
          onMouseUp={refreshActive}
          onMouseMove={onEditorMouseMove}
          onMouseLeave={onEditorMouseLeave}
          onClick={onEditorClick}
          style={{ cursor: ctrlOverLink ? 'pointer' : undefined }}
          className={`note-body h-full overflow-y-auto custom-scrollbar outline-none text-white/85 leading-relaxed ${
            compact ? 'px-3 py-2.5 text-[12px]' : 'px-5 py-4 text-sm'
          }`}
        />
        {hover.menu && (
          <LinkMenu
            url={hover.menu.url}
            target={linkTarget}
            top={hover.menu.top}
            left={hover.menu.left}
            onEnter={hover.cancelHide}
            onLeave={hover.scheduleHide}
            onDone={hover.close}
          />
        )}
      </div>
    </div>
  );
}
