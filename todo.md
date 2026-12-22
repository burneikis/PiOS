 - add pause option
 - git integration / line hints similar to in my nvim (i think its called gitsigns)
 - simplify / clean ui
 - simplify keybind setup / flow, make more global / obvious / clear, we have too many layers / exceptions currently
 - chat alacritty-like copy mode
 - file viewer/editor
 - fork/tree/rewind to messages
 - check how we handle subagent thread/session statuses, they are always under the parent prob?
 - new session flow: build option A, "just type" (chosen Dec 22, see the picode mockups' new session section)
   - Space n opens an empty session with the composer focused; remove the title, mode cards and pills from newsession.rs
   - one quiet settings line in the composer: folder · branch · mode (e.g. picode · main · Full)
   - folder defaults to the session you came from (Apple currently takes the top inbox row; fix that too)
   - Ctrl-\ then f, b or m changes folder, branch or mode; keys live in the keymap, not hard-coded
   - done when: Space n, type, Enter starts a session in the current folder on both apps, with no extra screen
 - why is my cursor so large when using picode?
   - only on the work machine (Ubuntu, sway); on sponge-pc sway draws it at 24px. Guess: older GTK draws it itself from the GNOME settings
   - check there: `WAYLAND_DEBUG=1 picode 2>&1 | grep -E 'set_shape|set_cursor'`; `set_cursor` means GTK draws it
   - then match `gsettings get org.gnome.desktop.interface cursor-size` / `cursor-theme` with sway's `seat * xcursor_theme`
 - can we add support for the typing/selecting cursor for when hovering text etc?
 - should we just embed lazygit rather than reimplementing all of it?
 - disable vim mode setting, settings menu in general
 - keep draft prompts from chat input, dont close drafts from session picker immediately if they have a prompt typed in them, store them

## M1 checks still open (spec: all 12 on both apps)
 - run the macOS app: it only compiles so far; socket path, key monitor and window behaviour untested
 - evening test on real pi: docs/picode/m1-checklist.md, some box unticked
 - a real push delivered to the iPhone (only tested at the daemon)
 - apple: panel layout restore (check 6) and the theme file watcher (check 11)
 - update docs/picode/status.md: it predates the editor, agent and panel tools, triggers and the Done state

## UI (from the Dec 22 review)
 - git tab: one list with section headings instead of five boxes, diff only when a file is open
