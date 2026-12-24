# PiOS desktop

The web app in a window of its own, for Linux and the Mac. It loads the web
app that `pios-server` already serves, from the daemon's own origin, so the
app and its API share one origin, pairing works from the printed link, and
the UI is always the version the daemon runs. On this machine it connects
straight to `127.0.0.1`; nothing goes through the relay.

What it adds to a browser tab:

- **Notifications** when a session finishes, fails or asks you something,
  from the open socket (Web Push has no push service inside Electron). A
  click opens that session. Only while the app is open; the phone's push is
  unchanged.
- **One window**, which remembers its size and place. A second launch, or a
  `pios://` link, comes back to it.
- **Pairing links**: `pios://<host>/#pt=...`, as the iOS app takes them, and
  File > Connect to a Machine for a pasted link or address. A link from
  outside the app asks before it switches machines.
- **Links leave the app**: anything off the machine's origin opens in the
  system browser.

## Run it

```sh
pnpm install
pnpm build:web                     # the daemon serves apps/web/dist
pnpm -F @pios/desktop start        # build main + preload, open the window
```

It loads `http://127.0.0.1:$PIOS_PORT/` (default 4111). On the daemon's own
machine the web app's pairing screen appears: run `pios-server pair --local`
and paste the link there. When nothing answers on this computer on first
run, the app asks for a link instead: run `pios-server pair` on the machine
with the daemon and paste the relay or `*.ts.net` link it prints. To try it against the sandbox, start a sandbox daemon
that serves the built app and point the window at it with
`PIOS_PORT=4311`.

## Package it

```sh
pnpm -F @pios/desktop dist         # Linux: AppImage and .deb in release/
pnpm -F @pios/desktop dist:mac     # macOS: unsigned universal .dmg (on a Mac)
```

The `.deb` registers the `pios://` handler and depends on `libnotify4` for
notifications.

## Layout

| Path | What |
|---|---|
| `src/main.ts` | The window, menu, links, notifications |
| `src/preload.ts` | `window.piosDesktop`: `notify` and `onOpenSession`, nothing else |
| `src/links.ts` | Reading addresses and `pios://` links (pure, tested) |
| `src/settings.ts` | The machine address and window bounds on disk (pure, tested) |
| `pages/` | The two local pages: connect, and daemon not reachable |
