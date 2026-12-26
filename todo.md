# todo

- background jobs cant expand to read full command

- vim editing in desktop/browser desktop pios
- vim mode in the input box, as a toggleable setting
- start a session in a new branch or worktree
  - a worktree, not a branch switch: switching the folder's own checkout
    would move it under the editor and any other session open there
  - port picode's `prepareWorkspace` (`packages/server/src/worktrees.ts` on
    `picode-reference`): `git worktree add -b pios/<short-id> <path> HEAD`, or
    onto an existing branch if one is named; a subfolder stays a subfolder
  - worktrees live outside the repo, in the daemon's data dir:
    `worktrees/<repo>/<short-id>`; the source folder's trust carries over
  - a "New worktree" switch and an optional branch name in the new session
    sheet, beside the mode row; `session_start` gets the same option so
    sub-sessions working side by side never edit one checkout
  - no removal when a session ends (it can be woken, and may hold
    uncommitted work): a "Remove worktree" item in the session menu, refused
    while the tree is dirty, plus `git worktree prune` for folders gone
  - cost: the worktree shares git objects, but dependencies are installed
    again per worktree
- several machines: see sessions on every paired machine, and let a Full
  session list, read and start sessions on another one (MacBook or Linux box)
  - the apps already hold a token for each paired machine, so one session
    list across machines, each row marked with its machine, is app-only work
  - for the agent, a machine pairs with another as if it were a device
    (`pios-server peer add <pair link>`), keeps that token, and passes
    `session_start`/`session_read`/`session_result` with a `machine` argument
    on to the other daemon's `/agent/sessions` routes
  - the answer coming back: the starting daemon keeps a socket open to the
    other one and watches the child, then hands its answer to the parent as
    it does for a local sub-session
  - no relay change: a machine reaches another through that machine's own
    relay (or Tailscale or LAN) as a phone does; a relay change is needed only
    for machines to find each other without pairing
  - bigger than it looks:
    - the MacBook needs the macOS daemon first (path handling, a launchd
      unit), listed under Unplanned in plan.md
    - folders differ per machine: the same repo sits at another path, so the
      other machine's folder is picked there, or found by its git remote
    - the code has to be there: push a branch from one machine and fetch it
      on the other, which fits worktrees above
    - pi setup, models, logins and trust differ per machine
    - a paired machine can run anything on the other, like an SSH key, so
      peers are listed and revoked like devices
  - moving a session between machines (copying pi's session file and
    starting it in the other folder) comes after

## Milestone 9 (later, by use)

- pause option
- git line hints in the file view, like gitsigns
- fork, tree and rewind to a message
- themes, triggers, a mode picker
- Rust GTK4 Linux app (picode's apps/linux and picode-core as the starting point)
