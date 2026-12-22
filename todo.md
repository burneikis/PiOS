 - add pause option
 - git status in session header
 - git integration / line hints similar to in my nvim (i think its called gitsigns)
 - simplify / clean ui
 - simplify keybind setup / flow, make more global / obvious / clear, we have too many layers / exceptions currently
 - chat alacritty-like copy mode
 - file viewer/editor
 - fork/tree/rewind to messages
 - are there some threads that we never need to pay attention to in the sidebar? maybe keep them seperate/auto-resolve?
 - check how we handle subagent thread/session statuses, they are always under the parent prob?
 - new session open flow, open from current dir, unless changed, make easier for keyboard use, rather than requiring naving, just pop questions for settings quickly with sane defaults
 - why is my cursor so large when using picode?
   - only on the work machine (Ubuntu, sway); on sponge-pc sway draws it at 24px. Guess: older GTK draws it itself from the GNOME settings
   - check there: `WAYLAND_DEBUG=1 picode 2>&1 | grep -E 'set_shape|set_cursor'`; `set_cursor` means GTK draws it
   - then match `gsettings get org.gnome.desktop.interface cursor-size` / `cursor-theme` with sway's `seat * xcursor_theme`
 - can we add support for the typing/selecting cursor for when hovering text etc?
 - automated and/or subagent sessions should prob autoresolve, but we dont want to put any logic for thigns that arent picode's concern into picode yet
 - allow minimise sidebar sections
 - terminal bell / window urgent when a session is done / needs user input
 - when closing sidebar, dont move focus to chat list, move focus to chat
 - ctrl +hjkl work, but so should + arrow keys

## M1 checks still open (spec: all 12 on both apps)
 - run the macOS app: it only compiles so far; socket path, key monitor and window behaviour untested
 - evening test on real pi: docs/picode/m1-checklist.md, every box unticked
 - a real push delivered to the iPhone (only tested at the daemon)
 - terminal GL area and frame times on the NVIDIA desktop (only run in headless sway on Mesa)
 - apple: panel layout restore (check 6) and the theme file watcher (check 11)
 - update docs/picode/status.md: it predates the editor, agent and panel tools, triggers and the Done state

## UI (from the Dec 22 review)
 - drop the top bar: host name in the inbox header, plan usage at the right of the status bar
 - inbox rows: mode badge only for Plain and Bare, hide empty groups
 - composer: folder name not full path, locked pills hidden until it has focus
 - git tab: one list with section headings instead of five boxes, diff only when a file is open
 - one focus marker, not a pane border plus a composer border
 - auto-resolve by rule: a config list such as auto_resolve = ["agent", "trigger:ci"] matched on the session's origin
