 - add pause option
 - git integration / line hints similar to in my nvim (i think its called gitsigns)
 - simplify / clean ui
 - simplify keybind setup / flow, make more global / obvious / clear, we have too many layers / exceptions currently
 - chat alacritty-like copy mode
 - file viewer/editor
 - fork/tree/rewind to messages
 - check how we handle subagent thread/session statuses, they are always under the parent prob?
 - why is my cursor so large when using picode?
   - only on the work machine (Ubuntu, sway); on sponge-pc sway draws it at 24px. Guess: older GTK draws it itself from the GNOME settings
   - check there: `WAYLAND_DEBUG=1 picode 2>&1 | grep -E 'set_shape|set_cursor'`; `set_cursor` means GTK draws it
   - then match `gsettings get org.gnome.desktop.interface cursor-size` / `cursor-theme` with sway's `seat * xcursor_theme`
 - another full keybinds reset/audit/simplification. Start without vim mode stuff for the picode app, keep vim in editor/lazygit

## M1 checks still open (spec: all 12 on both apps)
 - run the macOS app: it only compiles so far; socket path, key monitor and window behaviour untested
 - evening test on real pi: docs/picode/m1-checklist.md, some box unticked
 - a real push delivered to the iPhone (only tested at the daemon)
 - apple: panel layout restore (check 6) and the theme file watcher (check 11)
