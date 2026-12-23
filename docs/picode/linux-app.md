# picode for Linux (apps/linux): structure and contracts

GTK4 via gtk4-rs 0.11, WebKitGTK 6 via webkit6 0.6 (feature `browser`, on by
default). Binary `picode`. Build: `source ~/.wk6/env.sh && cargo build -p picode-linux`
(the env file only while webkitgtk-6.0 is a local copy; see dev-env.md).

Everything below the screen comes from `picode-core` (docs/picode/core-api.md):
the client, inbox model, keymap resolver, themes, terminal state and vi mode.
The app draws and maps GTK events; it never hard-codes a key.

## Look

Match the rendered mockups in `docs/picode/mockups/` (`hosts.png`,
`session-git.png`, `new.png`, `ask.png`, `terminal.png`, `browser.png`,
`whichkey.png`, `nord.png`, `tokyo.png`). The mockups' top bar is gone; left inbox column ~296 px, headed by the host's
name, which leads to the host list; chat in the middle; panel on the right (~580 px, resizable with a
GtkPaned; `client/widths.json` keeps dragged widths, `client/folds.json` the folded inbox sections, `client/drafts.json` unsent prompts); status bar 26 px at the bottom with a mode badge (NORMAL / INSERT /
ASK / SPACE / VI), the focused pane ("panel · git"), key hints (none until `?` turns them on; a second `?` opens all keys), and on the
right "N running · N need you" (or "<host> offline") and the Claude plan. Fonts: Inter (UI, 13 px) and
JetBrains Mono (code, 12-12.5 px) when installed, else the system sans/mono.
Colours only through the theme's named colours (`@bg`, `@surface`, `@line`,
`@text`, `@muted`, `@accent`, `@needs`, `@sel`, `@add_bg`, ...), so a theme
switch is one CSS provider swap. State dots: needs you = filled dot in
`@needs`, done unread = filled dot in `@text`, running = ring in `@accent`,
idle = faint hollow ring in `@gutter`; never colour alone.

## Modules and owners

| Path | Owner | What |
|---|---|---|
| `src/main.rs`, `src/app.rs` | shell | startup (`--home DIR` overrides `PICODE_HOME`), `Paths`, `Config` + `ConfigWatcher`, `ThemeSet`, `Keymap`, `HostList`, one `Client` per host, event pump to the main loop |
| `src/theme.rs`, `src/style.css` | shell | CSS provider from `Theme::gtk_css()` + the app stylesheet; swapped live on config change; `fn current_theme() -> Theme` for others |
| `src/keys.rs` | shell | window capture-phase key controller: GDK event -> `picode_core::keymap::Key`, `Focus` from the focused pane, `KeyState::feed`, dispatch of actions, which-key timer (300 ms) |
| `src/ui/*.rs` | shell | host list, inbox, chat (transcript `GtkListView` of blocks), composer with pills, settings screen (`settings.rs`, context `settings`), new-session page + fuzzy picker, ask card, which-key popup, status bar, confirm dialog |
| `src/panel/*.rs` | panel | `Panel` (tab strip + stack), `terminal.rs` (GtkGLArea renderer + vi mode UI; the shell tab and lazygit), `browser.rs` (webview tab), `panel.css` |

## Contract between the shell and the panel

```rust
// src/panel/mod.rs
pub struct PanelCtx {
    pub client: std::sync::Arc<picode_core::client::Client>,
    pub session_id: String,
    pub cwd: String,
    /// The host is this machine: the browser loads localhost directly.
    pub local: bool,
}

impl Panel {
    pub fn new() -> Panel;                         // hidden until a session has a tab in it
    pub fn widget(&self) -> gtk4::Widget;
    /// A session was opened (or None: closed). Restores `layout`; None while
    /// the daemon hasn't sent it.
    pub fn set_session(&self, ctx: Option<PanelCtx>, layout: Option<PanelLayout>);
    /// Called whenever tabs/active/maximized change, to persist through
    /// `Client::set_panel_layout`.
    pub fn connect_layout_changed(&self, f: impl Fn(PanelLayout) + 'static);
    pub fn layout(&self) -> PanelLayout;
    /// Every ClientEvent of the panel's host, on the main thread (terminal
    /// output, http replies are callbacks instead).
    pub fn on_client_event(&self, event: &picode_core::client::ClientEvent);
    pub fn set_theme(&self, theme: &picode_core::theme::Theme);
    /// Keymap contexts for the focused tab, most specific first, without
    /// global (the shell appends it): e.g. [Context::PanelTerminal, Context::Panel].
    pub fn contexts(&self) -> Vec<picode_core::keymap::Context>;
    /// Typing while the terminal, lazygit, the page, the address bar or the editor
    /// owns the keyboard (including vi mode); Normal otherwise.
    pub fn mode(&self) -> picode_core::keymap::Mode;
    /// Runs an action the shell resolved while the panel had focus:
    /// `tab.next/prev` (both show a tab without giving it the keyboard), `list.*`,
    /// `keys.release`, `terminal.vi_toggle`, `browser.*`; `start_typing` is `i`.
    /// Returns false when the action isn't the panel's.
    pub fn handle_action(&self, action: &str) -> bool;
    /// `panel.git` / `panel.terminal` / `panel.browser` from anywhere:
    /// show (adding the tab if missing) and focus it.
    pub fn show_tab(&self, kind: &str);
    pub fn toggle_maximized(&self);
    pub fn is_maximized(&self) -> bool;
    pub fn grab_focus(&self);
    /// Text for the status bar while the panel has focus, e.g. "-- VISUAL LINE --  3 lines".
    pub fn status_text(&self) -> Option<String>;
    /// Asks the user to confirm (push, discard). The shell supplies the dialog.
    pub fn set_confirm(&self, f: impl Fn(&str, Box<dyn FnOnce(bool)>) + 'static);
}
```

- **Terminal tab.** Terminal id `<session_id>:term:<n>`, opened with
  `Client::terminal_open(id, cwd, cols, rows)`; output arrives as
  `ClientEvent::TerminalOutput` and is fed to `picode_core::terminal::Terminal`;
  keys from the GLArea's own key controller go through `Terminal::encode_key`
  to `Client::terminal_input`. The shell lets keys through to the focused
  GLArea whenever `KeyState` answers `Unhandled` while typing. Only the global
  chords reach picode first: `Ctrl-Tab` (tab), `Ctrl-Shift-j`/`k` (session),
  `Ctrl-Shift-Space` (vi mode) and the other `Ctrl-Shift` leader chords. Two
  Escapes within 300 ms give the keys back to picode (`keys.rs`,
  `escape_leaves_panel`): the terminal stays visible and `i` gives the keys back
  to the shell. In vi mode keys go to `Terminal::vi_key`,
  `ViOutcome::Copy` puts the text on the GDK clipboard. Scrolling is by the pixel through `SmoothScroll`
  over an adjustment of its own; between two rows the grid gets one more (`Terminal::row_below`). The PTY lives on the
  daemon: closing the app leaves the shell running; reopening attaches to it.
- **Git tab.** A second `TerminalTab`, made with `Program::Lazygit`: PTY id
  `<session>:git:1`, opened with `program: "lazygit"` (`Client::lazygit_open`),
  context `panel.terminal` like the shell. It ends with the tab, and the tab with it.
- **Viewer tabs** (`panel/viewer.rs`, context `panel.view`). One per item the
  daemon keeps: markdown drawn with the chat's own rows, files and tool output
  in `panel/code_view.rs` diffs, images.
  j k Ctrl-d Ctrl-u gg G scroll (held, j and k follow the key itself as in the chat:
  `App::hold_scroll`), `]` `[` changes, `y` copies the selection or
  everything, `x` closes. `Panel::update_layout` merges a layout the daemon
  changed under an open session.
- **Editor** (`panel/editor.rs`, context `panel.view`). A file tab is
  `picode_core::editor` drawn by a read-only GtkSourceView that mirrors its
  edits; `MarkedView` paints the cursor and the `s` labels over the text. While
  it has the keyboard the panel is typing: the global chords are picode's, the
  rest vim's, and Escape from a resting Normal mode leaves (`Viewer::escape_leaves`). `:w` posts to
  `/panel/item`; a 409 means the file changed since it was read. Tabs with
  unsaved changes are kept when another session is shown, and asked about on
  closing them or the window. `Space e` finds a file (`App::open_file_finder`).
  With `editor_vim_mode = false` every key but the global chords is the plain
  editor's, and Escape gives the keyboard back at once.
- **Browser tab.** Address bar (default `http://localhost:5173`, remembered in
  the tab's `state.url`), back, reload, devtools (WebKit inspector). Loads
  only when `local`; otherwise one line: "Remote browsing comes later: the
  browser loads localhost on this machine only." Built without the `browser`
  feature it says so. The shell's capture-phase controller takes the global
  chords before the page sees them (spike S1 proved this); the address bar is
  a text box (`[text]`, Escape leaves), the page takes two quick Escapes.

## After M1: batched `ask_user` (M1.1, not built yet)

Spec: `reference/ask-user-batch.md`. Nothing below is built; M1's single-question `ask_user` above is what runs today.

- **Ask card** walks the questions one at a time: a step row (one segment per question plus Review, with a check once answered), "Question 2 of 3 · pick one", option rows with number keys, Other as the last row (a text box in place, INSERT in the status bar), a note under a picked option, Skip, and a Review step with Edit on each answer and "Submit 3 answers".
- Each change sends a draft, so the card can be finished on another device; Esc closes it and keeps the draft.
- Keys come from the `[ask]` context in core, like every other bind (`docs/picode/core-api.md`).
- Boards: `desktop-App.dc.html` with `chat=batch` and `askStep` q1, other, back, review.
