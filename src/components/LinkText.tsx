'use client';

import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ExternalLink, AppWindow, Copy, Check } from 'lucide-react';
import {
  LinkTarget,
  canOpenInApp,
  openInDefaultBrowser,
  openInEquilibrium,
  splitLinks,
} from '@/lib/links';

/** Show/hide timing shared by every link hover. The short grace period lets
 *  the pointer travel from the link into the menu without it vanishing. */
export function useLinkHover() {
  const [menu, setMenu] = useState<{ url: string; top: number; left: number } | null>(null);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelHide = () => {
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = null;
  };
  const scheduleHide = () => {
    cancelHide();
    hideTimer.current = setTimeout(() => setMenu(null), 200);
  };
  const show = (url: string, rect: { bottom: number; left: number }) => {
    cancelHide();
    setMenu({ url, top: rect.bottom + 4, left: rect.left });
  };
  const close = () => {
    cancelHide();
    setMenu(null);
  };
  useEffect(() => cancelHide, []);
  return { menu, show, scheduleHide, cancelHide, close };
}

/** The three-action menu shown over a hovered link. Portaled to <body>: to-do
 *  rows can sit in a drag-and-drop list whose transformed ancestors would
 *  otherwise carry a `position: fixed` menu along with them. */
export function LinkMenu({
  url,
  target,
  top,
  left,
  onEnter,
  onLeave,
  onDone,
}: {
  url: string;
  target: LinkTarget;
  top: number;
  left: number;
  onEnter: () => void;
  onLeave: () => void;
  onDone: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const inApp = canOpenInApp(target);
  const btn =
    'flex items-center gap-1.5 px-2 py-1 text-[11px] text-white/70 hover:text-white hover:bg-white/10 transition-colors whitespace-nowrap';

  return createPortal(
    <div
      onMouseEnter={onEnter}
      onMouseLeave={onLeave}
      // Keep focus (and a note's caret) where it was while clicking a button.
      onMouseDown={(e) => e.preventDefault()}
      className="fixed z-[300] flex items-center bg-[#18181b] border border-white/10 shadow-2xl p-0.5"
      style={{ top, left }}
    >
      <button
        className={btn}
        title="Open in your default browser"
        onClick={() => {
          void openInDefaultBrowser(url);
          onDone();
        }}
      >
        <ExternalLink size={12} /> Browser
      </button>
      {inApp && (
        <button
          className={btn}
          title="Open in an Equilibrium tab"
          onClick={() => {
            void openInEquilibrium(url, target);
            onDone();
          }}
        >
          <AppWindow size={12} /> Equilibrium
        </button>
      )}
      <button
        className={btn}
        title="Copy link"
        onClick={() => {
          void navigator.clipboard.writeText(url);
          setCopied(true);
          setTimeout(onDone, 700);
        }}
      >
        {copied ? <Check size={12} /> : <Copy size={12} />} {copied ? 'Copied' : 'Copy'}
      </button>
    </div>,
    document.body
  );
}

/** Plain text with its URLs turned into clickable links. A click opens the
 *  link in Equilibrium (or the default browser for Inbox items); hovering
 *  offers the three explicit choices. */
export function LinkText({ text, target }: { text: string; target: LinkTarget }) {
  const segments = useMemo(() => splitLinks(text), [text]);
  const hover = useLinkHover();
  const lastOpen = useRef(0);

  if (!segments.some((s) => s.url)) return <>{text}</>;

  return (
    <>
      {segments.map((s, i) =>
        s.url ? (
          <span
            key={i}
            onMouseEnter={(e) => hover.show(s.url!, e.currentTarget.getBoundingClientRect())}
            onMouseLeave={hover.scheduleHide}
            onClick={(e) => {
              e.stopPropagation();
              // A double-click is two clicks: without this it opened two tabs.
              const now = Date.now();
              if (now - lastOpen.current < 600) return;
              lastOpen.current = now;
              hover.close();
              void openInEquilibrium(s.url!, target);
            }}
            // Double-clicking a to-do's text edits it — but not on the link.
            onDoubleClick={(e) => e.stopPropagation()}
            className="text-sky-300 underline decoration-sky-300/40 underline-offset-2 hover:decoration-sky-300 cursor-pointer"
          >
            {s.text}
          </span>
        ) : (
          <Fragment key={i}>{s.text}</Fragment>
        )
      )}
      {hover.menu && (
        <LinkMenu
          url={hover.menu.url}
          target={target}
          top={hover.menu.top}
          left={hover.menu.left}
          onEnter={hover.cancelHide}
          onLeave={hover.scheduleHide}
          onDone={hover.close}
        />
      )}
    </>
  );
}
