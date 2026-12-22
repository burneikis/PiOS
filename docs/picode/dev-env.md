# picode dev environment

Paths under `~/.local/opt` and `~/.wk6` describe the home machine; elsewhere, install
the same tools from the distro where it has them.

What the M1 build needed beyond the repo, all installed without root.

| Need | Where | Notes |
|---|---|---|
| WebKitGTK 6.0 (GTK4 webview) | `~/.local/opt/webkitgtk-6.0` | Arch package 2.54.4 unpacked; its libexec path is binary-patched to `~/.wk6/lib6` (a symlink). `source ~/.wk6/env.sh` sets `PKG_CONFIG_PATH`, `LD_LIBRARY_PATH` and `WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=1` (the bubblewrap sandbox can't see libraries under `$HOME`). Replace with `sudo pacman -S webkitgtk-6.0` and drop the env file. |
| Zig 0.17.1 | `~/.local/opt/zig-x86_64-linux-0.17.1`, linked from `~/.local/opt/picode-tools/bin/zig` | libghostty-vt 1.1.0 requires exactly 0.17 |
| libghostty-vt 1.1.0 | `~/.local/opt/ghostty-vt/{include,lib}` | Built from the release tarball with its deps tarball (`--system`). `crates/ghostty-vt-sys` finds it through `GHOSTTY_VT_DIR` (default that path) |
| Headless Wayland for GUI tests | `scripts/gui-test/headless-sway` (needs `sway`, `ss`) | `eval "$(headless-sway start NAME)"` gives a private 1440x900 sway (own `WAYLAND_DISPLAY`, `SWAYSOCK`); `headless-sway stop NAME`. Never test on Alex's live desktop. |
| Key injection | `~/.local/opt/picode-tools/bin/wtype` | Built from source. The first key after connecting can be lost: send a harmless key first. |
| The terminal in a headless sway | release build, `__EGL_VENDOR_LIBRARY_FILENAMES=/usr/share/glvnd/egl_vendor.d/50_mesa.json LIBGL_ALWAYS_SOFTWARE=1` | A debug build freezes for a long time as the first terminal opens |
| Screenshots | `grim` (system) | `grim out.png` under the headless `WAYLAND_DISPLAY` |
| Apple builds | `x86sim dev` (Swift 6.4.3, darwin SDK incl. MacOSX, xtool, XcodeGen) | macOS apps compile here but cannot run; the iOS simulator runs in x86sim |

Put tools on PATH with `export PATH=$HOME/.local/opt/picode-tools/bin:$PATH`.

## Rules for anything run here

- The PiOS service (`pios-server.service`, port 4111, `~/.pios`) must keep
  running untouched. picode's own daemon uses `~/.picode` (or a temp dir),
  its own socket and port 4141 (tests: port 0 and temp dirs).
- Never delete or rewrite anything under `~/.pi`. UI work runs against the
  stub pi (`packages/pi-host/test/fake-pi.ts`) and temp session dirs.
- Kill only PIDs you started. Never `pkill -f` (it matches your own shell).
