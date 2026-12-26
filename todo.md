# todo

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
- several machines, later if wanted: one session list across this computer
  and the always-on machine, each row marked; a Full session starting or
  reading sessions on the other machine (pair machines like devices, pass
  the session tools on, no relay change); moving a session between machines

## Milestone 9 (later, by use)

- pause option
- git line hints in the file view, like gitsigns
- fork, tree and rewind to a message
- themes, triggers, a mode picker
- Rust GTK4 Linux app (picode's apps/linux and picode-core as the starting point)
