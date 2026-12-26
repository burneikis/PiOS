# Setting up PiOS

PiOS has three parts:

- `pios-server`, a daemon on your machine that runs `pi` sessions as you.
- A route the phone talks to: a Cloudflare relay or `tailscale serve`.
  The relay is dialed out to, so nothing on your machine has to be reachable
  from the internet; tailscale keeps everything on your tailnet.
- The PWA, which the daemon serves through the relay and which you install to
  the home screen.

Linux with systemd is the supported host. On a Mac, the install only writes
the `pios-server` command, and the PiOS app runs the daemon itself for
sessions on This Mac (see below). Windows is not done yet.

## Requirements

- Node 22.18 or newer, and pnpm. The daemon runs its TypeScript sources
  directly, which needs Node's built-in type stripping.
- A C++ toolchain (`make`, `g++`, `python3`) for `pnpm install` to build
  `node-pty`, which the terminal runs on.
- `pi` on `PATH`, logged in to at least one provider. The daemon starts
  `pi --mode rpc` for each session and uses your existing pi config,
  credentials and sessions.
- For the relay route, a Cloudflare account (the free plan is enough). For the
  tailscale route, Tailscale on the machine and phone with HTTPS certificates
  enabled for the tailnet.

## Install the daemon

```
pnpm install
packages/server/packaging/install.sh
```

Run interactively, the script asks which route to use: relay or tailscale.
For tailscale it fills in the machine's `*.ts.net` name and runs
`tailscale serve --bg 4111`. To skip the prompt, set the URLs up front:

```
PIOS_RELAY_URL=https://pios-relay.<you>.workers.dev packages/server/packaging/install.sh
PIOS_PUBLIC_URL=https://<host>.<tailnet>.ts.net packages/server/packaging/install.sh
```

### Choosing a route

| | Cloudflare relay | Tailscale serve |
|---|---|---|
| Phone needs | any network | to be on your tailnet |
| Setup | deploy Worker, `relay enroll` | `tailscale serve --bg 4111` |
| Traffic passes through | Cloudflare | your tailnet only |

A daemon uses one route. Setting both `PIOS_RELAY_URL` and `PIOS_PUBLIC_URL`
is refused. Switching routes means reinstalling and pairing the phone again,
since the app lives on a different origin.

The script:

- builds the PWA into `apps/web/dist`;
- writes a `~/.local/bin/pios-server` shim with the current `node`, `pi`,
  relay URL and public URL baked in, because `systemd --user` starts with a minimal `PATH`;
- installs and starts `pios-server.service` as a user unit.

Enable lingering so sessions keep running after you log out (this needs sudo):

```
sudo loginctl enable-linger $USER
```

To pick up a code change, rebuild the app and restart the daemon:

```
pnpm build:web && systemctl --user restart pios-server
```

## Set up the relay

Skip this for a tailscale-only install. Otherwise follow `packages/relay/README.md` once: deploy the Worker, set its enrollment
secret, then enroll this machine with `pios-server relay enroll`. Only the
machine holding the enrolled key can act as the daemon behind that relay.

## Sessions on a Mac

A Mac that is only on some of the time can still run sessions of its own,
beside the always-on machine. On the Mac, in a pios checkout:

```
pnpm install
packages/server/packaging/install.sh
```

This writes `~/.local/bin/pios-server` and nothing else. In the Mac app (or
the desktop app), the new session sheet then has a **Run on** row: pick
This Mac, and the app starts `pios-server` on `127.0.0.1:4111` through your
login shell, pairs with it, and switches to it. Sessions there stop while the
Mac sleeps, and the daemon stops when the app quits; one that was already
running is left alone. Its log is in `~/Library/Logs/PiOS/pios-server.log`
(the desktop app's, in its own logs folder). Picking the other machine
switches back; the session list shows the machine the app is on.

### How it sits beside the relay

The Mac's daemon never touches the relay or the tailnet. The app talks to it
on loopback, and to the always-on machine by whatever address that machine
was paired at:

```
  Mac (on some of the time)                Linux box (always on)
 +----------------------------+          +-------------------------+
 | PiOS app                   |          | pios-server :4111       |
 |   Run on: This Mac --------+--+       |   (systemd unit)        |
 |   Run on: Linux box ----+  |  |       +------------^------------+
 |                         |  |  |                    | loopback
 | pios-server :4111  <----+--+--+       +------------+------------+
 |  127.0.0.1 only,        |  | started  | relay connector, or     |
 |  no relay, no tailnet   |  | by the   | tailscale serve         |
 +-------------------------+--+ app      +------------^------------+
                           |                          |
                           +--- https / wss ----------+
                                 Cloudflare relay, or
                                 https://<box>.<tailnet>.ts.net
```

- **This Mac**: `http://127.0.0.1:4111`, plain HTTP on loopback. The app
  starts the daemon with `PIOS_RELAY_URL` and `PIOS_PUBLIC_URL` unset and
  `PIOS_BIND=127.0.0.1`, so it never dials a relay (where it would compete
  with the Linux box's enrollment) and nothing off the Mac can reach it.
  Its sessions show only in the app on that Mac: a phone can't reach them.
- **The Linux box**: the URL from its pairing link, unchanged. The app keeps
  one origin per machine and opens its socket and HTTP routes there; it has
  no idea which route is behind it. A relay origin and a `*.ts.net` origin
  are handled the same way.
- **Switching**: each machine has its own device token from its own
  pairing. Run on switches which one the app's single connection uses.

So a Linux box reached over Tailscale works as the remote, as long as the Mac
is on the tailnet with Tailscale running. When it isn't, the box doesn't
answer and the sheet marks it off.

## Pair a phone

```
pios-server pair
```

This prints a link that is valid for 10 minutes, plus a confirmation code. On
the phone:

1. Open the link in Safari. The pairing token is in the URL fragment, so it
   never reaches a server log.
2. Pair, then use Share > Add to Home Screen. Push notifications on iOS only
   work from the installed app.
3. In the installed app, turn on notifications in Settings.

For the desktop app on the machine that runs the daemon, `pios-server pair
--local` prints a `http://127.0.0.1:4111/#pt=...` link instead, so the app
talks to the daemon directly rather than through the relay or the tailnet.
Paste it into the app's pairing screen or File > Connect to a Machine.

Device management:

```
pios-server devices            # list paired devices
pios-server revoke <deviceId>  # or --all
```

A revoked device notices on its next connection, forgets the machine and
returns to the pairing screen.

## Configuration

All configuration is through environment variables. Put them in a drop-in such
as `~/.config/systemd/user/pios-server.service.d/override.conf`:

| Variable | Default | Meaning |
|---|---|---|
| `PIOS_RELAY_URL` | unset | The relay origin. Exclusive with `PIOS_PUBLIC_URL`. |
| `PIOS_PUBLIC_URL` | unset | An https reverse proxy to the daemon, such as `tailscale serve`. Without this or the relay the app only works on this machine. |
| `PIOS_BIND` | `127.0.0.1` | Listen address. The relay connector and `tailscale serve` both use loopback, so leave it. |
| `PIOS_PORT` | `4111` | Listen port. |
| `PIOS_HARNESS` | on | `off` stops the daemon loading `packages/harness` into the sessions it starts, which takes `ask_user` away from the agent everywhere. Only Full sessions load it: pick Normal or Bare on the new session screen, or as the default under Settings > New sessions. Sessions started in the TUI never have it. |
| `PIOS_ASK_TIMEOUT_HOURS` | `24` | How long a question from `ask_user` waits for an answer before the agent is told there was none. |
| `PIOS_DATA_DIR` | `~/.pios` | Device tokens (hashed), push keys, relay key, session index cache. |
| `PIOS_SESSION_DIR` | `~/.pi/agent/sessions` | pi's session store. This is the session list. |
| `PI_AGENT_DIR` | `~/.pi/agent` | pi's config: model scope and project trust. |
| `PIOS_TERMINAL_IDLE_MINUTES` | `720` | A terminal with no device attached for this long is closed. `0` keeps it until it exits. |
| `PIOS_HOST` | `subprocess` | `in-process` runs pi inside the daemon. One crash then takes every session down. |
| `PIOS_WEB_DIR` | `apps/web/dist` | Built PWA to serve. |
| `PIOS_PUSH_SUBJECT` | relay URL | VAPID subject for Web Push. |

## Troubleshooting

Logs:

```
journalctl --user -u pios-server -f
```

| Symptom | Likely cause |
|---|---|
| "Machine offline" banner | The daemon is not connected to the relay. Check the logs for `relay: online`. |
| `relay: this daemon is not enrolled` | Run `pios-server relay enroll`. |
| Sessions never start; `cannot run "pi"` in the logs | `pi` was not on `PATH` when `install.sh` ran. Rerun it from a shell where `pi` works. |
| App is back on the pairing screen | The device was revoked on the machine. Pair again. |
| No notifications on iPhone | The app must be installed to the home screen, and notifications enabled from Settings inside it. |
| Tailscale link does not load | Check `tailscale serve status` shows `127.0.0.1:4111`, and that the phone is on the tailnet. |

## Working on the app

Never point a development build at a real agent or a real repository. The
sandbox runs the real daemon against a stub pi, in temp directories only:

```
pnpm sandbox                         # live app + stub agent, prints a URL that pairs itself
pnpm sandbox list                    # scenarios
pnpm sandbox:shot --tap api          # phone-sized screenshots into .sandbox/shots
pnpm test                            # typecheck and every package's tests
pnpm test:browser                    # the PWA end to end in headless Chrome
```

Details, scenarios and the stub agent's magic words are in
`packages/sandbox/README.md`. `pnpm test:browser` needs Chrome or Chromium on
`PATH`, or `PIOS_CHROME` pointing at one.
