'use client';
import { useEffect, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getOrCreateTerminalEntry } from '@/lib/terminalRegistry';
import ComposeBar, { useComposeLayout } from './ComposeBar';
import { useWorkspaceStore } from '@/app/store/workspaceStore';
import { heldElsewhere } from '@/lib/appWindow';
import '@xterm/xterm/css/xterm.css';

interface TerminalTabProps {
  id: string;
  shell?: string;
  cwd?: string;
  initialCommand?: string;
  // Set for Claude tabs: drives working/idle status keyed by this session id.
  agentSessionId?: string;
}

// Module-level guard so initialCommand is sent at most once even across
// React StrictMode mount/unmount/mount and tab-switch remounts.
const initialCommandsSent = new Set<string>();

// Per-terminal text size (Ctrl + / - / 0 and Ctrl + wheel).
const DEFAULT_FONT_SIZE = 13;
const MIN_FONT_SIZE = 8;
const MAX_FONT_SIZE = 32;

type Entry = ReturnType<typeof getOrCreateTerminalEntry>;

// The zoom saved on this tab, if any (persisted with its workspace).
function savedFontSize(tabId: string): number | undefined {
  for (const w of useWorkspaceStore.getState().workspaces) {
    const t = w.allTabs[tabId];
    if (t) return t.fontSize;
  }
  return undefined;
}

// Change ONE terminal's text size. A new size changes how many rows and
// columns fit, so ConPTY must be told at once or it keeps drawing for the old
// grid. Persisted on the tab so the zoom survives a restart.
function setTerminalFontSize(id: string, entry: Entry, next: number) {
  const size = Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, Math.round(next)));
  if (entry.term.options.fontSize === size) return;
  entry.term.options.fontSize = size;
  try {
    entry.fitAddon.fit();
    entry.term.refresh(0, Math.max(0, entry.term.rows - 1));
    const r = entry.term.rows, c = entry.term.cols;
    if (r !== entry.lastSentRows || c !== entry.lastSentCols) {
      entry.lastSentRows = r;
      entry.lastSentCols = c;
      invoke('resize_terminal', { id, rows: r, cols: c }).catch(() => {});
    }
  } catch (_) {}
  useWorkspaceStore.getState().setTabFontSize(id, size);
}

export default function TerminalTab({ id, shell, cwd, initialCommand, agentSessionId }: TerminalTabProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const composeDocked = useComposeLayout((s) => s.docked);
  // While this conversation's Claude is working, the pane gets the same
  // green ring as its row in the sidebar.
  const working = useWorkspaceStore((s) => !!agentSessionId && s.agentStatus[agentSessionId] === 'working');

  useEffect(() => {
    if (!containerRef.current) return;

    const entry = getOrCreateTerminalEntry(id);
    const container = containerRef.current;
    // Restore this terminal's saved zoom BEFORE the first fit, so the very
    // first size ConPTY receives is already the zoomed grid.
    const zoom = savedFontSize(id);
    if (zoom && entry.term.options.fontSize !== zoom) entry.term.options.fontSize = zoom;

    // Move (or place) the persistent xterm wrapper into our React container.
    // appendChild on an already-attached node moves it; xterm's canvas and
    // helpers move with it without losing state.
    container.appendChild(entry.wrapper);

    // Full-viewport repaint. Fixes two WebView2 DOM-renderer artifacts:
    // 1. the intermittent "permanently black terminal" when xterm opened
    //    before the container had real dimensions, and
    // 2. stale glyphs — rows xterm believes are current but whose pixels
    //    were never recomposited (selecting text used to "reveal" the real
    //    characters by forcing exactly this kind of repaint).
    // 3. the canvas renderer's glyph cache going blank (after sleep, or when
    //    WebView2 reclaims GPU memory): only glyphs drawn afterwards — rare
    //    ones like "ê", "ô" — still show, plain letters vanish. Clearing the
    //    cache makes xterm redraw every glyph from the font.
    const repaintNow = () => {
      try {
        entry.term.clearTextureAtlas();
        entry.fitAddon.fit();
        entry.term.refresh(0, Math.max(0, entry.term.rows - 1));
      } catch (_) {}
    };

    if (!entry.opened) {
      entry.term.open(entry.wrapper);
      entry.opened = true;
      // Canvas renderer — must be loaded AFTER open(), it needs the screen
      // element to exist.
      //
      // The default DOM renderer lays each row out as HTML and lets the
      // browser place the glyphs; when the resulting width misses the
      // character grid (any glyph the font draws at a different advance —
      // ⚠, box drawing, accents), xterm squeezes the row back with a
      // transform: scaleX(...). That non-integer scale lands letters on
      // half-pixels, which is what produced the ghost glyphs ("vérifierr"),
      // the strike-through lines and the random offsets. Canvas draws each
      // cell clipped to its own box, so no row is ever stretched.
      //
      // Imported dynamically because the addon's bundle touches `self` at
      // module scope, which crashes Next's static prerender. Failing to load
      // is not fatal: xterm keeps the DOM renderer.
      import('@xterm/addon-canvas')
        .then(({ CanvasAddon }) => {
          try {
            entry.term.loadAddon(new CanvasAddon());
            entry.term.refresh(0, Math.max(0, entry.term.rows - 1));
          } catch (e) {
            console.error('[equil] canvas renderer refused, staying on DOM:', e);
          }
        })
        .catch((e) => console.error('[equil] canvas renderer unavailable:', e));
    }

    // Renderer kick on EVERY mount (first open, tab switches, split moves —
    // the wrapper is re-parented via appendChild and WebView2 sometimes keeps
    // stale pixels for the moved subtree). Invisible, no stray content.
    requestAnimationFrame(repaintNow);

    // Returning to the app window (alt-tab, other monitor) is another moment
    // WebView2 shows stale terminal pixels — repaint on re-focus/visibility.
    const onVisible = () => { if (!document.hidden) repaintNow(); };
    window.addEventListener('focus', repaintNow);
    document.addEventListener('visibilitychange', onVisible);

    // Bind keyboard shortcuts once per entry (attachCustomKeyEventHandler
    // REPLACES the handler, so this only needs to happen on first mount).
    if (!entry.keyHandlerBound) {
      entry.keyHandlerBound = true;

      //   Ctrl+V             → paste from clipboard (xterm sends raw ^V otherwise)
      //   Ctrl+Backspace     → backward-kill-word — readline / PSReadLine bind ^W there
      //   Ctrl+Alt+Space     → swallowed; reserved for the user's voice-input
      //                        global hotkey. Without this, xterm forwards it to
      //                        PSReadLine which interprets Ctrl+Space as
      //                        MenuComplete and loops while the key is held.
      entry.term.attachCustomKeyEventHandler((event) => {
        if (event.type !== 'keydown') return true;
        const ctrl = event.ctrlKey || event.metaKey;
        // Ctrl + = / + / - / 0 → this terminal's text size (0 resets). Keys
        // AND codes: on AZERTY, Ctrl+0 arrives as key 'à' / code 'Digit0'.
        if (ctrl && !event.altKey) {
          const k = event.key, code = event.code;
          const cur = entry.term.options.fontSize ?? DEFAULT_FONT_SIZE;
          let next: number | null = null;
          if (k === '+' || k === '=' || code === 'NumpadAdd') next = cur + 1;
          else if (k === '-' || code === 'NumpadSubtract') next = cur - 1;
          else if (k === '0' || code === 'Digit0' || code === 'Numpad0') next = DEFAULT_FONT_SIZE;
          if (next !== null) {
            event.preventDefault();
            setTerminalFontSize(id, entry, next);
            return false;
          }
        }
        if (ctrl && event.altKey && (event.key === ' ' || event.code === 'Space')) {
          event.preventDefault();
          return false;
        }
        // Ctrl+Tab / Ctrl+Shift+Tab → handled globally as pane-tab cycling;
        // never write to the PTY.
        if (ctrl && !event.altKey && event.key === 'Tab') {
          return false;
        }
        if (ctrl && (event.key === 'c' || event.key === 'C')) {
          // Copy. Two gestures, mirroring Windows Terminal / VS Code:
          //   Ctrl+Shift+C → always a copy; never reaches the PTY.
          //   Ctrl+C       → copy ONLY when text is selected. With no
          //                  selection it must stay the SIGINT interrupt
          //                  (\x03) so the user can still kill a running
          //                  process (or clear Claude Code's input line).
          // This is why plain Ctrl+C used to wipe Claude's input without
          // copying: it was forwarded to the PTY as an interrupt.
          if (event.shiftKey || entry.term.hasSelection()) {
            const selection = entry.term.getSelection();
            if (selection) {
              navigator.clipboard.writeText(selection).catch((err) => {
                console.error('Copy failed:', err);
              });
              entry.term.clearSelection();
            }
            event.preventDefault();
            return false;
          }
          // No selection → let xterm forward \x03 to the PTY as usual.
          return true;
        }
        if (ctrl && (event.key === 'v' || event.key === 'V')) {
          // preventDefault is critical: without it, the browser still fires a
          // native `paste` event on xterm's hidden textarea, and xterm's own
          // paste handler writes the clipboard a second time → double paste.
          event.preventDefault();
          // Read through Rust (read_clipboard_paste), not navigator.clipboard:
          // the webview's API made WebView2 ask "allow clipboard access?" on
          // the first paste of every launch.
          //   - an image (Win+Shift+S, Snipping Tool…) has no file path, so it
          //     is saved to %TEMP%\equilibrium-clipboard\… and its path is
          //     pasted, which Claude Code (or any image-aware CLI) picks up as
          //     a vision input;
          //   - otherwise the text is pasted.
          (async () => {
            try {
              const paste = await invoke<{ kind: 'image'; path: string } | { kind: 'text'; text: string } | { kind: 'empty' }>('read_clipboard_paste');
              const data = paste.kind === 'image' ? paste.path : paste.kind === 'text' ? paste.text : '';
              if (data) await invoke('write_to_terminal', { id, data });
            } catch (err) {
              console.error('Paste failed:', err);
            }
          })();
          return false;
        }
        if (event.ctrlKey && event.key === 'Backspace') {
          invoke('write_to_terminal', { id, data: '\x17' }).catch((err) => {
            console.error('Ctrl+Backspace write failed:', err);
          });
          return false;
        }
        return true;
      });
    }

    const t0 = performance.now();
    // Console-only diagnostics. We deliberately do NOT write these into xterm:
    // injected text corrupts full-screen TUIs (Claude Code in particular), and
    // the prompt-recovery path no longer depends on terminal log lines. Still
    // mirrored to devtools for cross-referencing with the Rust eprintln logs.
    const log = (msg: string, level: 'info' | 'warn' | 'error' = 'info') => {
      const ms = Math.round(performance.now() - t0);
      const line = `[equil +${ms}ms] ${msg}`;
      const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
      fn(`[TerminalTab:${id}] ${line}`);
    };

    let cancelled = false;
    let quietTimer: ReturnType<typeof setTimeout> | undefined;
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
    // Lost-prompt recovery. The reader thread's first `pty-output` event can be
    // dropped by a congested WebView2 IPC bridge at startup, so xterm never
    // shows the prompt. We watch for output; if none arrives but Rust HAS
    // buffered some, the event was dropped → replay the buffer once. In the
    // normal case output arrives live and we never replay (no duplication).
    let receivedOutput = false;
    let replayed = false;
    // Absolute position in the raw PTY stream where the next chunk must start.
    // Rust stamps every event with its own offset, so a mismatch proves
    // WebView2 dropped events — the usual cause of half-rewritten lines while
    // Claude streams. The hole is re-fetched from Rust's raw log and written
    // BEFORE the new chunk, so xterm never loses the escape sequence that
    // clears a line.
    let expectedOffset = 0;
    // Recovery is async; without a chain a later event could reach xterm
    // ahead of the repaired bytes and reorder the stream we just fixed.
    let writeChain: Promise<void> = Promise.resolve();
    let replayTimer: ReturnType<typeof setInterval> | undefined;

    // Anti-stale-glyph repaint during output. WebView2 sometimes skips
    // recompositing rows the DOM renderer updated, leaving wrong characters
    // on screen until something repaints (selection used to do it by hand).
    // Repaint 150ms after output goes quiet, and at most once per second
    // during sustained streaming (e.g. Claude's spinner) so long bursts
    // can't accumulate artifacts. Lives with the persistent PTY listener.
    let staleTimer: ReturnType<typeof setTimeout> | undefined;
    let lastStreamRepaint = 0;
    const repaintViewport = () => {
      lastStreamRepaint = Date.now();
      try { entry.term.refresh(0, Math.max(0, entry.term.rows - 1)); } catch (_) {}
    };
    const scheduleRepaint = () => {
      if (Date.now() - lastStreamRepaint > 1000) { repaintViewport(); return; }
      if (staleTimer) clearTimeout(staleTimer);
      staleTimer = setTimeout(repaintViewport, 150);
    };

    // Claude working/idle detection via its animated spinner glyph. While
    // generating/running tools Claude rotates a star glyph (✶ ✻ ✽ ✢ …) that
    // changes every frame — so it is re-emitted continuously on BOTH a real PTY
    // (WSL) and Windows ConPTY (where only changed cells stream, which is why
    // the static "esc to interrupt" hint, sent just once, was undetectable).
    // Idle screens carry no spinner glyph → no false positives. We also accept
    // the literal "interrupt" word as a secondary trigger (belt-and-suspenders).
    //
    // One sighting is NOT enough. Claude's idle UI already carries those
    // glyphs, so anything that makes the TUI repaint itself — switching tabs
    // (the pane unmounts one terminal and mounts the other), returning to the
    // window, resizing a split — replays them once, and that used to light up
    // the whole working → finished cycle on a session doing nothing at all.
    // A repaint is one isolated burst; a real spinner ticks at a steady beat.
    // So we look at the CADENCE: only sightings spaced like animation frames
    // count, and it takes GAPS_TO_CONFIRM of them in a row to believe it.
    // Two tab switches a second apart can produce two sightings, never three
    // at spinner tempo.
    const SPINNER = /[✠-❏]/; // dingbat stars/asterisks (✶ ✻ ✽ ✢ …)
    const GAP_MIN = 100;       // below this it is the same frame, split across chunks
    const GAP_MAX = 900;       // above this the beat is broken — not an animation
    const GAPS_TO_CONFIRM = 2; // two well-spaced gaps = three sightings in tempo
    const MIN_WORK_MS = 1200;  // shorter than this never earns a "finished" ring
    const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
    let agentCarry = '';
    let agentWorking = false;
    let agentPrevHitAt = 0;
    let agentGaps = 0;
    let agentStreakStartAt = 0;
    let agentWorkStartedAt = 0;
    let agentLastHitAt = 0;
    let agentIdleTimer: ReturnType<typeof setTimeout> | undefined;
    // Clear the "unread" notification dot — the user is interacting with /
    // looking at this conversation.
    const markRead = () => {
      if (agentSessionId) useWorkspaceStore.getState().setAgentUnread(agentSessionId, false);
    };
    const checkAgentMarker = (data: string) => {
      if (!agentSessionId) return;
      // Live in another window: that window reads the spinner and shares
      // working / finished with the others (workspaceSync). Reading it here
      // too lit a "finished" ring that only this window had.
      if (heldElsewhere(id)) return;
      const combined = stripAnsi(agentCarry + data);
      agentCarry = data.slice(-16);
      if (!SPINNER.test(combined) && !combined.toLowerCase().includes('interrupt')) return;
      const now = Date.now();
      agentLastHitAt = now;
      if (!agentWorking) {
        const gap = now - agentPrevHitAt;
        // Same frame arriving in several chunks: not a new beat, ignore it
        // entirely (keeping the previous timestamp) so a fast stream still
        // measures its gaps against real frames.
        if (agentPrevHitAt && gap < GAP_MIN) return;
        if (agentPrevHitAt && gap <= GAP_MAX) {
          if (agentGaps === 0) agentStreakStartAt = agentPrevHitAt;
          agentGaps += 1;
        } else {
          agentGaps = 0;
        }
        agentPrevHitAt = now;
        if (agentGaps < GAPS_TO_CONFIRM) return;
        agentWorking = true;
        // Count the work from the streak's first frame, not from here.
        agentWorkStartedAt = agentStreakStartAt;
        useWorkspaceStore.getState().setAgentStatus(agentSessionId, 'working');
        // New activity supersedes any pending "finished" notification.
        useWorkspaceStore.getState().setAgentUnread(agentSessionId, false);
      } else if (useWorkspaceStore.getState().agentStatus[agentSessionId] !== 'working') {
        // This listener outlives the mount that created it (it stays with
        // the entry), so switching tabs mid-work runs that mount's cleanup,
        // which marks the session idle while `agentWorking` here stays true.
        // Without this the ring stayed off until Claude finished. The
        // spinner is still ticking, so put the status back.
        useWorkspaceStore.getState().setAgentStatus(agentSessionId, 'working');
      }
      if (agentIdleTimer) clearTimeout(agentIdleTimer);
      agentIdleTimer = setTimeout(() => {
        agentWorking = false;
        agentPrevHitAt = 0;
        agentGaps = 0;
        useWorkspaceStore.getState().setAgentStatus(agentSessionId, 'idle');
        // Claude just finished → raise the unread ring until the user looks.
        // A burst too short to be real work leaves no ring behind.
        if (agentLastHitAt - agentWorkStartedAt >= MIN_WORK_MS) {
          useWorkspaceStore.getState().setAgentUnread(agentSessionId, true);
        }
      }, 1500);
    };

    // Whether spawn_terminal created a NEW session (true), reconnected to an
    // existing one (false), or hasn't answered yet (null). The initial
    // command must ONLY ever go to a brand-new session — after a frontend
    // reload the module-level initialCommandsSent guard starts empty again,
    // and re-typing e.g. `npm run dev` into a session that already ran it
    // was exactly the "ghost command at a weird offset" bug.
    let sessionIsNew: boolean | null = null;

    const sendInitialCommand = () => {
      if (cancelled || !initialCommand || sessionIsNew !== true || initialCommandsSent.has(id)) return;
      initialCommandsSent.add(id);
      if (quietTimer) { clearTimeout(quietTimer); quietTimer = undefined; }
      if (fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = undefined; }
      invoke('write_to_terminal', { id, data: initialCommand + '\r' })
        .then(() => log(`Initial command sent: ${initialCommand}`))
        .catch((e) => log(`Failed to send command: ${e}`, 'error'));
    };

    // Force ConPTY to repaint the entire visible screen with fresh absolute
    // cursor positions: shrink by one column, then restore. Used ONLY after
    // reconnect / buffer replay — the moments where ConPTY's idea of the
    // screen and xterm's are out of sync (the source of offset artifacts).
    // A single settled jiggle is safe for running TUIs (same as the user
    // resizing the window by a pixel); it's the resize BURSTS during TUI
    // startup that are dangerous, and this fires well after startup.
    const jiggleResize = (why: string) => {
      setTimeout(async () => {
        if (cancelled) return;
        try {
          const r = entry.term.rows, c = entry.term.cols;
          if (r < 2 || c < 20) return;
          await invoke('resize_terminal', { id, rows: r, cols: c - 1 });
          await new Promise((res) => setTimeout(res, 80));
          await invoke('resize_terminal', { id, rows: r, cols: c });
          entry.lastSentRows = r;
          entry.lastSentCols = c;
          log(`resize jiggle (${why}) — ConPTY full repaint forced at ${c}x${r}`);
        } catch (e) {
          log(`resize jiggle failed: ${e}`, 'warn');
        }
      }, 400);
    };

    // Focus on mount so the terminal is keyboard-ready immediately.
    // The actual fit() now happens inside initOnce BEFORE spawn_terminal
    // so the PTY is created with the right dimensions from the get-go —
    // critical because Windows ConPTY → WSL has flaky SIGWINCH propagation
    // and a wrong initial size garbles TUIs like Claude Code.
    const focusTimer = setTimeout(() => {
      try { entry.term.focus(); } catch (_) {}
      markRead(); // switching to / focusing the tab counts as reading it
    }, 50);

    // Debounce + dedupe resizes. Burst events fire during initial mount as
    // flexbox/react-resizable-panels settle; if any of those land *while*
    // claude (or another TUI) is starting up inside WSL, the SIGWINCH chain
    // through Windows ConPTY → wsl.exe → bash drops or reorders signals and
    // the TUI ends up rendering for the wrong size. Coalescing into one
    // settled-size resize avoids that.
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const fireResize = () => {
      try {
        entry.fitAddon.fit();
        // Repaint on every settle — when the container first gains real
        // dimensions (0 → N), this is what un-blanks a renderer that opened
        // against a zero-size element.
        entry.term.refresh(0, Math.max(0, entry.term.rows - 1));
        const r = entry.term.rows, c = entry.term.cols;
        if (r === entry.lastSentRows && c === entry.lastSentCols) return;
        entry.lastSentRows = r;
        entry.lastSentCols = c;
        invoke('resize_terminal', { id, rows: r, cols: c }).catch(() => {});
      } catch (_) {}
    };
    const resizeObserver = new ResizeObserver(() => {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(fireResize, 100);
    });
    resizeObserver.observe(container);

    // Clicking anywhere in the terminal clears the unread notification dot.
    container.addEventListener('mousedown', markRead);

    // Ctrl + wheel → this terminal's text size only. Capture phase so xterm
    // never scrolls on it, and preventDefault so the webview doesn't zoom the
    // whole app instead.
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      e.stopPropagation();
      const cur = entry.term.options.fontSize ?? DEFAULT_FONT_SIZE;
      setTerminalFontSize(id, entry, cur + (e.deltaY < 0 ? 1 : -1));
    };
    container.addEventListener('wheel', onWheel, { passive: false, capture: true });

    // PTY listener + spawn + onData run exactly once per terminal id.
    // After the first mount, the listener stays registered so output emitted
    // while the tab is hidden is still written into xterm and visible when
    // the user returns to the tab.
    const initOnce = async () => {
      if (entry.setupComplete) {
        log('initOnce: setupComplete=true, skipping init');
        return;
      }
      log(`mount started — shell="${shell || 'default'}" cwd="${cwd || 'none'}"`);

      try {
        // 1) IPC sanity check. If this hangs or fails, every subsequent
        //    invoke would too — and we'd rather fail loudly here than stall
        //    silently inside spawn_terminal.
        log('step 1/4 — pinging Rust IPC...');
        try {
          const pong = await invoke<string>('pty_ping', { tag: id.slice(0, 8) });
          log(`step 1/4 — ping OK: ${pong}`);
        } catch (e) {
          log(`step 1/4 — ping FAILED: ${e}`, 'error');
          throw e;
        }

        // 2) Attach the pty-output listener BEFORE spawn so we don't miss
        //    the very first prompt bytes the reader thread emits.
        log(`step 2/4 — calling listen('pty-output:${id.slice(0, 8)}…')...`);
        const unlistenFn = await listen<{ id: string; data: string; offset: number; next: number }>(
          `pty-output:${id}`,
          (event) => {
            const p = event.payload;
            if (p.data) {
              receivedOutput = true;
              checkAgentMarker(p.data);
            }
            writeChain = writeChain.then(async () => {
              if (p.offset > expectedOffset) {
                // Dropped events. Ask Rust for exactly the missing range —
                // bounded at p.offset so it can't hand back bytes we are
                // about to write ourselves.
                try {
                  const gap = await invoke<{ data: string; from: number; next: number }>(
                    'get_terminal_range',
                    { id, from: expectedOffset, to: p.offset }
                  );
                  if (gap?.data) {
                    log(`recovered ${gap.data.length} chars of dropped output`, 'warn');
                    entry.term.write(gap.data);
                  }
                } catch (e) {
                  log(`gap recovery failed: ${e}`, 'warn');
                }
              }
              // Claude redraws the whole conversation after a resize (taking
              // a tab over from another window, a window moved to another
              // screen): it wipes the scrollback (ESC[3J) and prints it all
              // again. A reader scrolled up even a little kept the same line
              // number — now the very top of the conversation — and had to
              // scroll all the way down. Back to the bottom instead.
              const redraw = p.data.includes('\x1b[3J');
              entry.term.write(p.data, redraw ? () => entry.term.scrollToBottom() : undefined);
              expectedOffset = p.next;
            });
            scheduleRepaint();
            if (initialCommand && !initialCommandsSent.has(id)) {
              if (quietTimer) clearTimeout(quietTimer);
              quietTimer = setTimeout(sendInitialCommand, 800);
            }
          }
        );
        log('step 2/4 — listen() resolved');

        if (cancelled) {
          log('cancelled after listen → disposing fresh listener', 'warn');
          unlistenFn();
          return;
        }
        if (entry.unlistenPty) {
          log('parallel mount already set unlistenPty → disposing fresh listener', 'warn');
          unlistenFn();
          return;
        }
        entry.unlistenPty = unlistenFn;
        log('step 2/4 — listener stored on entry');

        // Attach onData BEFORE spawning. xterm answers the shell's startup
        // cursor-position query (ESC[6n / DSR) by emitting the report through
        // onData; if no handler exists when that first reply is generated, it
        // is dropped and the shell blocks forever waiting for it → a terminal
        // that renders only a cursor and never shows a prompt. Attaching here
        // (before any PTY byte can arrive) closes that race. write_to_terminal
        // tolerates the session not existing yet (the reply only fires once
        // output arrives, i.e. after the session is registered).
        if (!entry.onDataDisposable) {
          entry.onDataDisposable = entry.term.onData((data) => {
            markRead(); // typing in the terminal clears the unread dot
            invoke('write_to_terminal', { id, data }).catch((e) => {
              console.error(`[TerminalTab:${id}] write_to_terminal failed:`, e);
            });
          });
          log('onData handler attached (pre-spawn)');
        }

        // 3) Spawn the PTY. spawn_terminal returns true=new, false=reconnect.
        if (!entry.spawnInitiated) {
          entry.spawnInitiated = true;

          // Wait for the container's width to be STABLE across two
          // consecutive frames before fitting. One rAF isn't enough — flex
          // layouts inside react-resizable-panels frequently settle over
          // 2-3 frames, and a fit() taken on a transient intermediate width
          // hands the PTY a too-small size that sticks (Windows ConPTY → WSL
          // SIGWINCH propagation is unreliable enough that the wrong initial
          // size is what TUIs like Claude Code end up rendering against).
          let stable = 0, lastW = -1;
          for (let i = 0; i < 8; i++) {
            await new Promise<void>((r) => requestAnimationFrame(() => r()));
            const w = container.clientWidth;
            if (w > 0 && w === lastW) {
              if (++stable >= 2) break;
            } else {
              stable = 0;
              lastW = w;
            }
          }
          let initRows = entry.term.rows;
          let initCols = entry.term.cols;
          try {
            entry.fitAddon.fit();
            initRows = entry.term.rows;
            initCols = entry.term.cols;
            entry.lastSentRows = initRows;
            entry.lastSentCols = initCols;
            // Force a repaint now that the container is stably sized — recovers
            // a renderer that opened blank against a 0-size container.
            entry.term.refresh(0, Math.max(0, entry.term.rows - 1));
            log(`pre-spawn fit: ${initCols}x${initRows} (container ${container.clientWidth}px stable)`);
          } catch (e) {
            log(`pre-spawn fit failed (using defaults ${initCols}x${initRows}): ${e}`, 'warn');
          }

          log(`step 3/4 — invoking spawn_terminal... shell=${shell || 'default'} cwd=${JSON.stringify(cwd)} cmd=${JSON.stringify(initialCommand)}`);
          const isNew = await invoke<boolean>('spawn_terminal', {
            id,
            shell: shell || null,
            cwd: cwd || null,
            rows: initRows,
            cols: initCols,
          });
          log(`step 3/4 — spawn_terminal returned isNew=${isNew}`);
          sessionIsNew = isNew;

          if (!isNew) {
            // Reconnected to a PTY that survived a frontend reload: this
            // xterm is brand-new and empty, but the shell lives on with its
            // old screen state. Three consequences handled here:
            // 1. permanently suppress the initial command for this session;
            // 2. restore the visible history from the Rust rolling buffer;
            // 3. jiggle the size so ConPTY repaints the live screen with
            //    fresh absolute positions (fixes offset artifacts).
            initialCommandsSent.add(id);
            if (quietTimer) { clearTimeout(quietTimer); quietTimer = undefined; }
            try {
              // Range, not plain buffer: it reports where the log ends, and
              // expectedOffset MUST land there or the next live event looks
              // like a gap and we would replay this history a second time.
              const hist = await invoke<{ data: string; from: number; next: number }>(
                'get_terminal_range', { id, from: 0, to: Number.MAX_SAFE_INTEGER }
              );
              if (hist?.data && !cancelled) {
                receivedOutput = true;
                writeChain = writeChain.then(() => {
                  entry.term.write(hist.data);
                  expectedOffset = hist.next;
                });
                scheduleRepaint();
                log(`reconnect — replayed ${hist.data.length} chars of history`);
              }
            } catch (e) {
              log(`reconnect history replay failed: ${e}`, 'warn');
            }
            jiggleResize('reconnect');
          }

          if (isNew && initialCommand && !initialCommandsSent.has(id)) {
            log(`scheduling fallback initial command ('${initialCommand}') in 8s if shell stays silent`);
            fallbackTimer = setTimeout(() => {
              log('shell stayed silent — sending initial command anyway', 'warn');
              sendInitialCommand();
            }, 8000);
          }

          // Lost-prompt recovery. Poll for ~12s: as soon as Rust has captured
          // output that never reached xterm (live event dropped under WebView2
          // IPC congestion), replay it once. If output arrived live,
          // receivedOutput short-circuits this and nothing is replayed.
          if (isNew) {
            let attempts = 0;
            replayTimer = setInterval(async () => {
              attempts += 1;
              if (cancelled || receivedOutput || replayed || attempts > 12) {
                clearInterval(replayTimer);
                replayTimer = undefined;
                return;
              }
              try {
                const hist = await invoke<{ data: string; from: number; next: number }>(
                  'get_terminal_range', { id, from: 0, to: Number.MAX_SAFE_INTEGER }
                );
                if (!cancelled && !receivedOutput && !replayed && hist?.data) {
                  replayed = true;
                  receivedOutput = true;
                  writeChain = writeChain.then(() => {
                    entry.term.write(hist.data);
                    expectedOffset = hist.next;
                  });
                  scheduleRepaint();
                  jiggleResize('lost-prompt replay');
                  log('recovered dropped initial output via buffer replay', 'warn');
                  clearInterval(replayTimer);
                  replayTimer = undefined;
                }
              } catch (e) {
                log(`get_terminal_buffer failed: ${e}`, 'warn');
              }
            }, 1000);
          }
        } else {
          log('step 3/4 — spawn already initiated by parallel mount, skipping');
        }

        entry.setupComplete = true;
        log('initOnce DONE — setupComplete=true');
      } catch (err) {
        if (!cancelled) log(`FATAL during initOnce: ${err}`, 'error');
        else log(`error after cancel (ignored): ${err}`, 'warn');
      }
    };

    initOnce();

    return () => {
      cancelled = true;
      clearTimeout(focusTimer);
      if (quietTimer) clearTimeout(quietTimer);
      if (fallbackTimer) clearTimeout(fallbackTimer);
      if (resizeTimer) clearTimeout(resizeTimer);
      if (replayTimer) clearInterval(replayTimer);
      if (agentIdleTimer) clearTimeout(agentIdleTimer);
      // A tab closed mid-work would otherwise stay "working" forever — a stuck
      // ring, and a PC kept out of sleep (KeepAwake). If it was only moved,
      // the remounted tab picks the spinner up again within a few frames.
      if (agentWorking && agentSessionId) useWorkspaceStore.getState().setAgentStatus(agentSessionId, 'idle');
      window.removeEventListener('focus', repaintNow);
      document.removeEventListener('visibilitychange', onVisible);
      container.removeEventListener('mousedown', markRead);
      container.removeEventListener('wheel', onWheel, { capture: true });
      resizeObserver.disconnect();
      // Detach the wrapper from this container — it stays alive in the
      // registry, ready to be re-attached on the next mount.
      try {
        if (entry.wrapper.parentElement === container) {
          container.removeChild(entry.wrapper);
        }
      } catch (_) {}
      // PTY listener and onData are NOT disposed here — they live with the
      // entry until the tab is killed via removeTab/removeWorkspace.
    };
  }, [id, shell, cwd, initialCommand, agentSessionId]);

  return (
    <div className="relative w-full h-full bg-[#0f1016] flex flex-col">
      <div className="relative flex-1 min-h-0">
        <div ref={containerRef} className="absolute inset-1 overflow-hidden" />
        {/* Claude tabs get a real text box to write in (see ComposeBar). It
            floats over the bottom of the terminal, where Claude's own input
            line is, and stays see-through while empty — or, docked, sits
            under the terminal, which is shortened to make room. */}
        {agentSessionId && !composeDocked && <ComposeBar tabId={id} />}
      </div>
      {agentSessionId && composeDocked && <ComposeBar tabId={id} />}
      {working && (
        <div
          aria-hidden
          className="ai-ring-working ai-ring-pane pointer-events-none"
          style={{ position: 'absolute', inset: 0, zIndex: 20 }}
        />
      )}
    </div>
  );
}
