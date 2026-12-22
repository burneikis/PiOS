# Rendered mockups

PNG renders of the picode design canvas (`docs/picode/reference/mockups`),
for comparing against screenshots of the real apps. `support.js` is a tiny
stand-in for the canvas runtime: it evaluates each board's `renderVals()` and
expands `{{ }}`, `<sc-for>` and `<sc-if>`. To re-render a board:

    mkdir -p /tmp/mock && cp docs/picode/reference/mockups/*.html /tmp/mock/ && cp docs/picode/mockups/support.js /tmp/mock/
    chromium --headless=new --window-size=1440,900 --screenshot=out.png \
      "file:///tmp/mock/desktop-App.dc.html?screen=session&dock=terminal&theme=nord"

Desktop props: screen (hosts, session, new, automations, settings), dock (git,
terminal, editor, browser, ...), chat (work, ask, batch, sub), askStep (q1,
other, back, review; with chat=batch), overlay (none, whichkey), theme
(minimal, nord, tokyo-storm). Phone: screen (hosts, inbox, session, ask,
batch, new, git, terminal, browser, whichkey, ...), askStep (q1, other,
review; with screen=batch). `batch` and `askStep` are the after-M1 batched
ask_user card (`reference/ask-user-batch.md`); no PNGs of them yet.
