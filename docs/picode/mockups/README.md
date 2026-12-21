# Rendered mockups

PNG renders of the picode design canvas (`docs/picode/reference/mockups`),
for comparing against screenshots of the real apps. `support.js` is a tiny
stand-in for the canvas runtime: it evaluates each board's `renderVals()` and
expands `{{ }}`, `<sc-for>` and `<sc-if>`. To re-render a board:

    mkdir -p /tmp/mock && cp docs/picode/reference/mockups/*.html /tmp/mock/ && cp docs/picode/mockups/support.js /tmp/mock/
    chromium --headless=new --window-size=1440,900 --screenshot=out.png \
      "file:///tmp/mock/desktop-App.dc.html?screen=session&dock=terminal&theme=nord"

Desktop props: screen (hosts, session, new, automations, settings), dock (git,
terminal, editor, browser, ...), chat (work, ask, sub), overlay (none,
whichkey), theme (minimal, nord, tokyo-storm). Phone: screen (hosts, inbox,
session, ask, new, git, terminal, browser, whichkey, ...).
