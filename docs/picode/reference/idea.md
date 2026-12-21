Similar to ../PiOS and ../t3code
combined

single agent interface for all my agentic dev work, with session inbox style interface for managing tasks, conversations, and outputs.
the chat view should support a secondary panel per session, where I can dock a browser, lazygit-like interface, a terminal, agent tool output, md viewer, give agent tool to put what it wants here, file explorer/viewer?

its built around pi, using my existing setup and extensions, wrapping them into a gui.

ideally i can do all my dev work at home using this, and access it remotely from my phone.

also, ideally this could work over tailscale or over a relay

also, when im at work, i dont want to need to open terminals or browsers to test things
I want it to integrate with my existing flows

I also want to build scheduled tasks,
ways to hook events, which shouldnt be baked into the core product, but be extensible
e.g. we should bundle an example github setup that can trigger tasks based on events like PRs, issues, replies, etc.
then, at work, I use phabricator, so I would be able to hook it up with that myself, but not as part of the core project.

similarly to t3code, using this gui interface, should give my pi core more tools to interact with the interface/harness, allowing it to call subagents/sessions that I can view in the harness.
I dont want to waste context though, so this needs to be tight, simple, clean, smart

i also want to be able to start sessions that dont interact with our interface, and dont have the extra context, optionally, for simple tasks
i also might want to be able to spawn no tools no context agents just for quick questions, and I may want to determine which skills to enable for a session, or if it picks up agent mds etc

I may want to have one remote app with multiple logins to desktop setups that I can swap between and view the sessions for different ones.
e.g. work and personal setups.

ask user tool, show in gui.

keyboard navigable, vim style
