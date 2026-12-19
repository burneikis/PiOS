# S1 results: Linux shell (GTK4 + WebKitGTK 6)

Code: `spikes/s1-linux-shell/` (own `[workspace]`, own `target/`). Raw numbers: `results/*.txt`, focus log `results/focus-test.log`, screenshots `shots/`.

## Built

- `src/main.rs`: gtk4-rs app. Minimal core (unix socket, LF-split reader thread, `async_channel` into `glib::spawn_future_local`). Session `GtkListView` (j/k at window level, skipped while the webview has focus). Transcript `GtkListView` over a `gio::ListStore` of `Msg` GObjects (`text` property; row label updates via `notify::text`), wrapping `GtkLabel` + Pango markup, follows the bottom unless the user scrolls up. `webkit6::WebView` loading the real vite dev server on :5199. Capture-phase `EventControllerKey` on the window: Ctrl-h/Ctrl-l, Ctrl-\ then Ctrl-n. Per-frame instrumentation via `GdkFrameClock` (`update` start to `after-paint`).
- `src/bin/fake-daemon.rs`: `/tmp/picode-s1.sock`, 30 sessions, 2,000-message transcript (user / assistant prose of 1-12 sentences / code blocks / one-line tool calls), then streams 3-5k-token replies at ~50 tok/s in a loop.
- Env knobs: `S1_MODE=scroll|flick|idle|none`, `S1_NOSTREAM`, `S1_BLOCKS` (split streaming reply into one row per paragraph), `S1_SPEED` (px/s for flick), `S1_TRUNC=N` (cap chars per row), `S1_FIXED`, `S1_PLAIN`, `S1_FOCUS_TEST`, `S1_URL`.

## Versions

gtk4 0.11.5 (+ gdk4/gsk4 0.11.5, glib 0.22.11), webkit6 0.6.1 (webkit6-sys 0.6.0), features `gtk4/v4_12`. System GTK 4.24.2, local WebKitGTK 2.54.4, rustc/cargo 1.97.1. Build: `source ~/.wk6/env.sh; cargo build --release`.
GTK picked `GskVulkanRenderer`. Everything was run in **headless sway** (1440x900, 60 Hz virtual output, wlroots gles2), never on the real desktop. Whether Vulkan used the NVIDIA GPU or a software path was not verified; treat the absolute ms as indicative.

## PASS 1: scrolling while streaming stays under 16 ms: FAIL as specified (passes with changes)

Frame cost = `update` start to `after-paint`, ms, 20 s window, jump to top included. "over" = frames with cost > 16.7 ms. Interval p50 is ~16.95 (vsync); "interval > 16.7" is therefore always inflated (~all frames), so judge by cost.

| Scenario (streaming on unless noted) | frames | p50 | p95 | p99 | max | over |
|---|---|---|---|---|---|---|
| A. Spec stress: sweep whole 138k px in 4 s (570 px/frame), jumps | 606 | 22.8 | 74.3 | 107.3 | 254 | 370 |
| A'. same, no streaming | 615 | 19.5 | 77.8 | 101.6 | 252 | 332 |
| B. Fast flick 3000 px/s, jump to top at 10 s | 821 | 10.7 | 54.6 | 80.6 | 254 | 269 |
| B'. same, no streaming | 821 | 6.0 | 51.3 | 73.6 | 254 | 282 |
| C. Streaming only, pinned to bottom, one growing row | 945 | 16.6 | 31.8 | 33.6 | 34.5 | 468 |
| C'. same, streaming split into one row per paragraph (`S1_BLOCKS`) | 1244 | 0.73 | 1.43 | 1.67 | 2.2 | 0 |
| D. Flick 500 px/s + streaming, blocks | 1201 | 0.57 | 1.62 | 1.76 | 254 (jump) | 1 |
| E. Flick 1000 px/s + streaming, blocks | 1126 | 0.62 | 12.7 | 46.7 | 258 | 47 |
| F. Flick 3000 px/s + streaming, blocks | 809 | 8.9 | 53.1 | 72.1 | 254 | 294 |
| G. Flick 6000 px/s + streaming, blocks | 712 | 15.7 | 60.0 | 85.4 | 257 | 343 |
| H. Flick 3000 px/s, rows capped to 200 chars, blocks | 1151 | 5.8 | 13.3 | 22.6 | 125 | 30 |
| I. Flick 3000 px/s, rows capped to 400 chars | 1042 | 9.0 | 32.2 | 46.0 | 185 | 204 |
| J. Flick 3000 px/s, fixed single-line ellipsized rows, static | 1168 | 2.8 | 15.5 | 20.0 | 64 | 47 |

Findings:
1. **Streaming into one growing label is the first problem.** C: re-laying out a 10-35 KB wrapped label on every token costs 16-34 ms per frame with no scrolling at all. Splitting the streaming reply into per-paragraph rows (C') drops it to 0.7 ms p50 / 2.2 ms max. The real app must render markdown as many small block rows, and stream only into the last block.
2. **Scrolling cost is Pango shaping/measuring of newly bound long wrapped labels.** Sampled stacks (gdb, 6 samples) were in `hb_shape_full` / `pango_shape_item` / `pango_layout_get_size` under `gtk_layout_manager_measure` / `gtk_widget_allocate`. Binding itself is cheap (about 10k binds, 0.1 s total; markup vs plain text made little difference). Cost scales with text per row: H (200 chars) is 30 frames over, I (400) 204, full rows (~100-1200 chars) 294.
3. **Speed matters.** At 500 px/s scrolling is clean (D: p99 1.8 ms), at 1000 px/s 4% of frames miss (E), at 3000 px/s and above it fails (F, G). The spec's stress sweep (A) moves about a full screen per frame and cannot pass with this row design. Even trivial single-line rows (J) miss on ~4% of frames at 3000 px/s, so some of that is listview/render cost, not Pango (one earlier run of J behaved far worse, 50 ms p50 and 140k binds, and was not reproducible: treat the GtkListView with 2,000 unmeasured variable rows as having occasional re-realize thrash).
4. **A jump to the top costs ~250 ms** (every scenario's max), as GtkListView has to realize and measure rows around a distant anchor from scratch. Unavoidable per jump, plus the height estimate for `upper` keeps shifting (138k to 141k px), which makes scrollbar position jitter during streaming.
5. Renderer choice: default Vulkan was best; `ngl` and `gl` were similar or worse and `cairo` was clearly worse (p95 184 ms in scenario A).
6. The webview is not the cost: replacing the page with `about:blank` changed nothing.

Why it cannot reach 16 ms for fast scroll with the row design used here: row height needs a Pango layout at the row width (height-for-width) and GtkListView creates/measures rows as they enter the viewport, so the CPU cost per frame is proportional to the new text revealed per frame. Mitigations to try in the real app, in order: (a) block rows (paragraph / code block / tool line), one `GtkLabel` each, capped height with "expand"; (b) cache the measured height per (item, width) and give the listview stable estimates; (c) keep `GtkLabel`s without markup where possible; (d) pre-warm Pango layouts for rows just outside the viewport on idle; (e) if still short, a custom virtualized widget (own `GtkWidget` with `snapshot`, cached `PangoLayout`s) instead of GtkListView. Not changed toolkit, as asked.

## PASS 2: focus returns from the webview: PASS

Headless sway, `wtype` driving a real keyboard device, webview focused before every key (the app re-grabs focus 150 ms after each handled key; the pre-state is logged at key time). Result in `results/focus-test.log`.

| Shortcut | Pre-state webview focused | Focus left webview after key | Page received key |
|---|---|---|---|
| Ctrl-h x50 | 50/50 | **50/50** | 0 |
| Ctrl-\ then Ctrl-n x50 | 50/50 | **50/50** | 0 (the Ctrl-\ and Ctrl-n are both swallowed) |

Positive control: the injected JS keydown listener (script message handler `keylog`, `UserScript` at document start) did report plain `a` and Ctrl-x typed into the focused webview, so "page saw 0" is meaningful. The capture-phase window controller returning `Propagation::Stop` is enough; WebKit never sees the key. Ctrl-l moves focus into the webview, j/k in the transcript/session panes moves the session selection (`shots/jk-session-nav.png`).

## Opening 2,000 messages

Build 2,000 `Msg` objects and `splice` into the store: **7.7-9.2 ms**. First `after-paint` after that: **270-390 ms** (measured with the follow-bottom jump included, so it realizes the bottom rows). Process start to transcript populated: 200-650 ms (includes webview creation). PASS for any reasonable "open" budget.

## Gotchas for the real app

- `WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=1` and `LD_LIBRARY_PATH` come from `~/.wk6/env.sh`; without it, `WebView` fails because bubblewrap cannot see libs under `$HOME`. Goes away with a system `webkitgtk-6.0`.
- `webkit6` focus: `web.has_focus()` was false right after `grab_focus()` returned true in a headless/inactive window; check `window.focus()` ancestry (as done here) rather than `has_focus()`. Once the compositor gives the window focus it works.
- `GtkWindow::focus()` name clashes with `GtkWidgetExt::focus` (direction move): call `GtkWindowExt::focus(&win)`.
- `FrameClock` handlers connected from `connect_realize` run after GTK's own, so per-phase (update/layout/paint) splits from them are unreliable; only total `update` to `after-paint` was used.
- `wtype` tooling: each invocation makes a new virtual keyboard and drops the first key; send all keys in one invocation (`-s ms` between) with a leading Shift_L. `headless-sway start NAME` is not idempotent: running it twice starts a second sway, so start once per session (I leaked 15 and cleaned them up by checking `SWAYSOCK` in `/proc/PID/environ`).
- The tool scenarios used synthetic text; real markdown rows (bold, inline code, links) add Pango work, so budget from scenario H/I, not from J.

## Screenshots (`shots/`)

- `webview-focused.png`: full layout, sessions left, transcript middle, real vite page (pairing UI) right.
- `jk-session-nav.png`: after Ctrl-h x2 and j/j/j/j/k (selection moved to session 3).
- `after-seq.png`: after 50 Ctrl-\ Ctrl-n sequences.
