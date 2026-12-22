 - add pause option
 - git status in session header
 - git integration / line hints similar to in my nvim (i think its called gitsigns)
 - simplify / clean ui
 - hide key hints by default, show with ?
 - simplify keybind setup / flow, make more global / obvious / clear, we have too many layers / exceptions currently
 - chat alacritty-like copy mode
 - file viewer/editor
 - fork/tree/rewind to messages
 - are there some threads that we never need to pay attention to in the sidebar? maybe keep them seperate/auto-resolve?
 - check how we handle subagent thread/session statuses, they are always under the parent prob?
 - new session open flow, open from current dir, unless changed, make easier for keyboard use, rather than requiring naving, just pop questions for settings quickly with sane defaults
 - why is my cursor so large when using picode?
 - can we add support for the typing/selecting cursor for when hovering text etc?
 - automated and/or subagent sessions should prob autoresolve, but we dont want to put any logic for thigns that arent picode's concern into picode yet

## M1 checks still open (spec: all 12 on both apps)
 - run the macOS app: it only compiles so far; socket path, key monitor and window behaviour untested
 - evening test on real pi: docs/picode/m1-checklist.md, every box unticked
 - a real push delivered to the iPhone (only tested at the daemon)
 - terminal GL area and frame times on the NVIDIA desktop (only run in headless sway on Mesa)
 - apple: panel layout restore (check 6) and the theme file watcher (check 11)
 - update docs/picode/status.md: it predates the editor, agent and panel tools, triggers and the Done state

## Keys (from the Dec 22 review; Space stays stage in git, < > = stay)
 - Ctrl-\ leaves every typing context, the composer and the ask card's Other box too
 - nothing overrides Alt-h/j/k/l: the editor's Alt-j/k line moves are the one hole
 - the terminal keeps its own Ctrl-h/j/k/l (backspace, clear); leave it with Ctrl-\ or Alt-h
 - drop 1-9 for panel tabs: they clash with git's 1-5 sections, and H L / Space g t b e reach every tab
 - one scroll rule: Ctrl-d Ctrl-u everywhere, drop d u in the chat and views
 - cut duplicate binds: i and a both focus the composer, y and Ctrl-c both copy, q x Esc all close
 - move hard-coded keys into the keymap: composer Enter/Alt-Enter/Shift-Enter/Tab, picker Ctrl-n/p, confirm y/n/q, help sheet, new-session pill Tab/arrows, multi-pick Enter, git diff Esc/h, file finder Esc
 - draw status-bar and panel hints from the keymap (app.rs and panel/mod.rs lists already disagree)

## UI (from the Dec 22 review)
 - drop the top bar: host name in the inbox header, plan usage at the right of the status bar
 - inbox rows: mode badge only for Plain and Bare, hide empty groups
 - composer: folder name not full path, locked pills hidden until it has focus
 - git tab: one list with section headings instead of five boxes, diff only when a file is open
 - one focus marker, not a pane border plus a composer border
 - auto-resolve by rule: a config list such as auto_resolve = ["agent", "trigger:ci"] matched on the session's origin
