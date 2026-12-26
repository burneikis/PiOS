# todo

- animations: clean them all up, and do a pass for layout shift (nothing on
  screen should jump when something loads, answers or finishes)
- keep answered things in the thread: an ask_user question stays rendered
  with its answer once answered, and other cards like it stay too; when one
  shrinks to its answered form, animate the change in height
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
- local or remote: start a session on this computer (the MacBook, only on
  some of the time) or on the always-on machine, without any multi-host work
  - the apps already keep several paired machines with one active; the new
    session sheet gets a "Run on" row (This Mac, the Linux box) beside the
    mode row, with a machine that doesn't answer shown as off
  - the desktop and Mac apps start a local pios-server on loopback when
    "This Mac" is first picked, and pair with it themselves, so there is no
    launchd unit or pairing link to set up; the daemon already runs on macOS
    (the Mac UI tests use it)
  - the session list shows the active machine's sessions, as now; one list
    across both, each row marked, comes later
  - local sessions stop when the laptop sleeps or the app's daemon quits;
    that is the trade for not needing the Mac on
  - later, if wanted: a Full session starting or reading sessions on the
    other machine (pair machines like devices, pass the session tools on,
    no relay change), and moving a session between machines

## Milestone 9 (later, by use)

- pause option
- git line hints in the file view, like gitsigns
- fork, tree and rewind to a message
- themes, triggers, a mode picker
- Rust GTK4 Linux app (picode's apps/linux and picode-core as the starting point)
