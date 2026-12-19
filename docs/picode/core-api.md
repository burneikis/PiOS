# picode-core: module contracts

`crates/picode-core` is everything below the screen, shared by the GTK app
(Rust, direct) and the SwiftUI app (through `crates/picode-ffi`, UniFFI).
Clients only draw and map platform key events to `Key`s. This file is the
contract between the core and the two apps; keep it in step with the code.

Paths: `Paths::from_env()` roots everything at `$PICODE_HOME`, default
`~/.picode`: `run/picode.sock`, `logs/`, `config.toml`, `keymap.toml`,
`modes.toml`, `themes/*.toml`, `hosts.toml`, `client/` (outbox, per host).

## config (`src/config.rs`)

`Config::load(&Paths) -> Config` reads `config.toml` (missing file or parse error
= defaults, error logged; `Config::load_checked` also returns the error text):
`theme = "minimal"`, `ask_user_timeout_hours = 24`. `ConfigWatcher::spawn(paths,
callback)` watches the file (`notify`) and calls back with the new `Config` on
change (debounced ~100 ms, only when the parsed value differs; a file that fails
to parse keeps the last good config), so a theme switch applies live. It watches
the parent directory and stops when the `ConfigWatcher` is dropped.

## theme (`src/theme.rs`)

- `Theme { id, name, colors: BTreeMap<String, Rgb>, terminal: TerminalPalette }`;
  `TerminalPalette { ansi: [Rgb; 16], fg, bg, cursor, selection }`.
- Tokens (all required in a resolved theme): `bg term-bg panel side surface
  raised line line2 text code text2 muted gutter accent needs ok danger sel
  visual cursorline accent-soft needs-soft needs-line add-bg del-bg kw type num
  comment`, and terminal `ansi0..ansi15 term-fg term-cursor term-sel`
  (`term-bg` is the terminal background).
- `Theme::colors` holds the interface tokens (`UI_TOKENS`, including `comment`
  and `term-bg`); the terminal ones live in `terminal`. Built-ins are TOML files
  in `crates/picode-core/themes/` in the same flat format as user themes.
- Built-ins `minimal` (default), `nord`, `tokyo-storm`, values from the mockups'
  `THEMES`, `COMMENT` and `ANSI` maps; brights from nordtheme/alacritty and
  tokyonight.nvim's kitty extra (Storm); Minimal uses low-saturation tints.
- `ThemeSet::load(&Paths) -> ThemeSet` = built-ins + `themes/*.toml`; per-file
  problems are in `ThemeSet::errors`, `ids()` lists the usable themes. A user file:
  `id`? (default: file stem), `name`?, `inherits = "<id>"`, then tokens as
  `accent = "#88C0D0"` (terminal tokens use the same flat names). Inheritance
  chains resolve; cycles and unknown parents are errors reported per file, and
  a bad file never hides the good ones.
- `ThemeSet::resolve(id) -> Theme` falls back to `minimal` for an unknown id.
- `Theme::gtk_css() -> String`: `@define-color <token_with_underscores> #rrggbb;`
  for every token, for a GTK CSS provider swapped at runtime.
- `Rgb { r, g, b }` with `hex()` and `from_hex("#rgb" | "#rrggbb")`.

## keymap (`src/keymap.rs`, defaults in `src/keymap_defaults.toml`)

- `Key { name: String, ctrl, alt, shift, super_ }`. Names: single printable
  chars as typed (`j`, `J`, `]`, `?`, `1`), and `Space Enter Escape Tab
  Backspace Up Down Left Right Home End PageUp PageDown F1..F12`. Shift is
  implied by an uppercase letter or symbol and never set for those; it is set
  for named keys (`Ctrl-Shift-Space`).
- Bind syntax: keys separated by spaces, chords with `-`: `"Space n"`, `"Ctrl-h"`,
  `"Ctrl-\\ Ctrl-n"`, `"g g"` and `"gg"` (a run of plain letters with no space is
  split into keys, so `gg`, `]g`, `gm` work), `"Ctrl-Shift-Space"`. `Key::parse_seq`
  and `Key::label()` round-trip.
- Actions are string ids with a description, registered as data
  (`ACTIONS: &[(&str, &str)]`). Unknown action ids in a user file are reported,
  not fatal. The value `"none"` unbinds.
- Contexts: `global hosts inbox chat composer new ask panel panel.git
  panel.terminal panel.browser`. `keymap.toml` sections use the same names.
- `Keymap::load(&Paths) -> (Keymap, Vec<Warning>)`: defaults, then overrides
  (`Keymap::defaults()`, `with_overrides(text)` for tests). `[panel.git]` is read
  as the nested table `panel` -> `git`. `Warning { message }`.
- `Keymap::binds_for(context) -> Vec<(seq, action)>` for help screens.
- `KeyState::new(Arc<Keymap>)` is the resolver: `feed(&mut self, key, &Focus) -> Outcome`.
  `Focus { contexts: Vec<Context> (most specific first, global last),
  mode: Normal | Insert | Passthrough }`.
  - `Outcome::Action(action_id)`, `Outcome::Pending { prefix: Vec<Key>, next:
    Vec<WhichKeyEntry{ key_label, action, description }> }`, `Outcome::Unhandled`
    (client lets the widget have the key; any pending prefix is dropped and the
    keys swallowed so far are NOT replayed), `Outcome::Cancelled` (Escape during a
    pending prefix).
  - Precedence: the first context in `contexts` with a matching bind (or
    prefix) wins, so a pane's binds beat global ones. A full match that is also
    a prefix of a longer bind in the same context waits for the next key.
  - Insert and Passthrough: only *escape actions* are considered:
    `focus.left/down/up/right`, `mode.normal`, `keys.release`,
    `terminal.vi_toggle` (an action property, so a rebound escape action stays
    one). Everything else goes to the widget.
  - `which_key_delay_ms() == 300`: the client shows `Pending.next` as a popup if
    no key arrives within that time.
- Default binds (Alex's): see `keymap_defaults.toml`; every row of the spec's
  table is there.

## inbox (`src/inbox.rs`)

- `InboxModel::apply(&WireServer) -> bool` (true if changed) plus `replace`,
  `upsert`, `remove`, `set_show_archived`.
- `InboxModel` holds `SessionRow`s (from `picode_protocol`) keyed by id and
  applies `inbox_snapshot` (replace), `inbox_upsert`, `inbox_remove`.
- `rows() -> Vec<&SessionRow>` in display order: needs_you, done_unread,
  running, idle; newest `updatedAt` first within a group; archived rows only
  when `show_archived`.
- `groups() -> Vec<Group { state, label, rows }>` with labels "Needs you",
  "Done, unread", "Running", "Idle"; empty groups omitted.
- `counts() -> Counts { needs_you, running, done_unread, idle }` (host list).
- Navigation helpers over display order: `next(id)`, `prev(id)`,
  `next_needs_you(after: Option<&str>)` / `prev_needs_you(before: Option<&str>)` (wrapping), so J/K and ]/[
  behave the same in every client.

## terminal (`src/terminal/`)

- `Terminal::new(cols, rows, &TerminalPalette)` wraps a libghostty-vt terminal
  (`ghostty-vt-sys`); it is `Send`, not `Sync`. `feed(&[u8])`, `resize(cols, rows)`,
  `set_palette(&TerminalPalette)` (applies the 16 ANSI colours and default
  fg/bg/cursor to the library, so programs that query colours see them, and
  snapshots resolve against them). `TerminalPalette { ansi: [Rgb; 16], fg, bg,
  cursor, selection }` and `Rgb` are defined in the module until unified with
  `theme.rs`.
- `snapshot(&mut self) -> Grid { cols, rows, cells: Vec<Cell>, cursor: Option<Cursor>,
  scrollback: Scrollbar, generation: u64 }` (row-major, `grid.cell(col, row)`,
  `grid.text()` for tests). `Cell { text: String (grapheme, empty for blank and
  for a wide-char tail), width: u8 (1, 2, or 0 for the tail), fg: Rgb, bg: Rgb,
  bold, italic, faint, underline, strike, inverse_applied, selected,
  search_match, vi_cursor }`. Colours are resolved (palette, defaults, inverse
  already swapped; faint is only a flag), so clients just paint. `Cursor { col,
  row, visible, style: Block | Bar | Underline | BlockHollow }`, `None` when
  the program's cursor is outside the viewport. `Scrollbar { total, offset, len,
  from_bottom }` (`offset` = screen row at the top of the viewport, 0 = oldest;
  `from_bottom` = 0 when following output). `generation` changes on feed, resize,
  palette, scroll and any vi state change; two snapshots with the same value are
  identical.
- `encode_key(&TermKey) -> Vec<u8>` through libghostty-vt's key encoder, following
  the terminal's modes. `TermKey { name, text: Option<String>, ctrl, alt, shift,
  super_ }` uses the keymap's key names (single chars as typed, `Enter Escape
  Space Tab Backspace Up Down Left Right Home End PageUp PageDown Insert Delete
  F1..F12`); shift is implied by uppercase and shifted symbols. Builders:
  `TermKey::new(name).ctrl().alt().shift().with_text(t)`.
  `paste(&str) -> Vec<u8>` (bracketed when the program enabled mode 2004;
  `bracketed_paste()`). Also `alt_screen()`, `mouse_tracking()`.
- `scroll_viewport(delta_rows: i32)` (negative = toward older output),
  `scroll_to_bottom()`.
- Replies the terminal wants to send to the PTY (DA, DSR, colour queries) come out
  of `take_pty_replies() -> Vec<u8>`.
- Vi mode (`src/terminal/vi.rs`), Alacritty's default keys. State is `Terminal`
  methods: `toggle_vi() -> bool`, `is_vi()`, `vi_key(&TermKey) -> ViOutcome`
  (`None | Copy(String) | Exit`), `vi_state() -> Option<ViView { cursor:
  Option<(col, row)> in the viewport, screen_row, col, mode, search:
  Option<ViSearch { input, query, forward, total, current (1-based) }> }>`.
  `mode` is `VI`, `VISUAL`, `VISUAL LINE` or `VISUAL BLOCK`. The snapshot marks
  the vi cursor (`vi_cursor`), selection and visible search matches.
  - Entering starts at the program's cursor. The viewport top is pinned while
    output keeps arriving (the vi cursor and selection are in absolute screen rows,
    so they stay on their content); blank rows of the active area at the bottom
    of the pinned view fill in when new output lands there. `scroll_viewport`
    still works; the next motion scrolls back to the cursor.
  - Motions `h j k l` (arrows too), `w b e` (Alacritty semantic words: only
    `,|:"' ()[]{}<>` and tab and blank separate, so `a.b-c` is one word),
    `W B E` (blank separated), `0 ^ $` (`$` goes to the last occupied cell, then
    along a soft-wrapped line, then the last column), `gg G` (keep the column),
    `H M L` (first occupied column of the top, middle, bottom viewport row),
    `Ctrl-u Ctrl-d` (half a page; viewport and cursor move together, land on the
    first occupied column). Words and `Alt-v` follow soft wraps.
  - Search: `/` and `?` read a query (printable keys, Backspace, Enter commits,
    Escape cancels), `n` repeats in that direction, `N` reverses; wraps around.
    Plain substring over the whole scrollback and soft-wrapped lines, smart case
    (case-insensitive unless the query has an ASCII uppercase letter). The
    cursor moves to the match start and the viewport scrolls just enough.
  - Selections `v` char, `V` line, `Ctrl-v` block, `Alt-v` word, extended by
    motions; the same key again clears, another kind switches keeping the anchor.
    `y` returns `Copy(text)` and keeps the selection; soft-wrapped rows are
    joined, trailing blanks trimmed per row, a line selection ends with `\n`.
    `Escape` clears the selection (vi mode stays). `Ctrl-Shift-Space` or `i` leaves
    (`Exit`) and scrolls to the bottom.
  - Selection and search are implemented in the crate over screen rows, not through
    libghostty-vt's selection/search objects, so highlight, cursor and copied text
    share one coordinate system.

## client (`src/client/`) and `crates/picode-core-cli`

Specified separately once the daemon socket exists (transports, outbox,
transcript model, hosts).
