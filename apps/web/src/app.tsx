import { useEffect, useMemo, useRef, useState } from "react";
import { pilotTasks, type Project } from "@pios/client-core";
import type { SessionSummary, TodoChange } from "@pios/protocol";
import {
  ClientProvider,
  useClient,
  useLiveTerminals,
  usePilot,
  useProjects,
  useSubSessions,
  useSupervisorState,
  useTodos,
} from "./client-provider.tsx";
import {
  activeMachine,
  deviceRevoked,
  httpBase,
  loadMachines,
  saveMachines,
  socketUrl,
  type Machine,
  type MachineStore,
} from "./machine.ts";
import { Banners } from "./components/banners.tsx";
import { ChatView } from "./components/chat-view.tsx";
import { DirectoryPicker } from "./components/directory-picker.tsx";
import { PairingScreen } from "./components/pairing-screen.tsx";
import { FolderIcon, PilotIcon, SettingsIcon } from "./components/icons.tsx";
import type { NativeCommand } from "./components/native-commands.ts";
import { SessionList } from "./components/session-list.tsx";
import { ModeSwitch } from "./components/mode-switch.tsx";
import { PilotSidebar } from "./components/pilot-sidebar.tsx";
import { PilotPane, PilotTabs } from "./components/pilot-tabs.tsx";
import { TasksView } from "./components/tasks-view.tsx";
import { TodoList } from "./components/todos-view.tsx";
import type { ProjectState } from "./project-line.ts";
import { NewProject, ProjectsView, type ProjectDraft } from "./components/projects-view.tsx";
import type { ChatNames } from "./components/from-pilot.tsx";
import { pilotGroups, pilotHasNews, useAppMode, type AppMode, type PilotTab } from "./pilot-mode.ts";
import { SessionLinksContext, type SessionLinks } from "./open-session.tsx";
import { basename, shortenPath } from "./format.ts";
import { SettingsView } from "./components/settings-view.tsx";
import { loadSettings, saveSettings, SettingsProvider, type Settings } from "./settings.ts";
import { adoptSandboxMachine } from "./sandbox.ts";
import { composerDrafts } from "./composer-drafts.ts";
import { isEmptyDraft, loadDrafts, saveDrafts, type Draft } from "./drafts.ts";
import { isUnseen, useUnreadMarks } from "./seen.ts";
import { useAttentionReport } from "./attention.ts";
import { useLaunchSession } from "./launch-session.ts";
import { useDrawer } from "./drawer.ts";
import { useKeepPushRegistered } from "./push.ts";
import { useDesktopNotifications } from "./desktop.ts";

export function App() {
  const [store, setStore] = useState<MachineStore>(() => adoptSandboxMachine() ?? loadMachines());
  const [settings, setSettingsState] = useState<Settings>(loadSettings);
  const [pairingNotice, setPairingNotice] = useState<string | null>(null);

  function update(next: MachineStore) {
    saveMachines(next);
    setStore(next);
  }

  function setSettings(next: Settings) {
    saveSettings(next);
    setSettingsState(next);
  }

  const machine = activeMachine(store);
  if (!machine) {
    return (
      <PairingScreen
        notice={pairingNotice}
        onPaired={(paired) => {
          setPairingNotice(null);
          update({ machines: [...store.machines, paired], activeId: paired.id });
        }}
      />
    );
  }

  return (
    <ClientProvider url={socketUrl(machine)} token={machine.deviceToken}>
      <SettingsProvider value={settings}>
        <Workspace
          machine={machine}
          settings={settings}
          onSettingsChange={setSettings}
          onForget={(reason) => {
            setPairingNotice(reason ?? null);
            update({
              machines: store.machines.filter((m) => m.id !== machine.id),
              activeId: null,
            });
          }}
        />
      </SettingsProvider>
    </ClientProvider>
  );
}

/** One list, so what is worked out from it is not worked out again each time. */
const NO_PROJECTS: readonly Project[] = [];

function Workspace({ machine, settings, onSettingsChange, onForget }: {
  machine: Machine;
  settings: Settings;
  onSettingsChange: (settings: Settings) => void;
  onForget: (reason?: string) => void;
}) {
  const client = useClient();
  const state = useSupervisorState();
  const shells = useLiveTerminals();
  const { activeId, setActiveId, linked } = useLaunchSession(machine);
  const pilot = usePilot();
  const [wantedMode, setMode] = useAppMode(machine.id, linked);
  const mode: AppMode = pilot ? wantedMode : "sessions";
  const piloting = mode === "pilot";
  const projects = useProjects();
  const active = useMemo(() => (projects ?? NO_PROJECTS).filter((p) => !p.archived), [projects]);
  // What was opened from pilot, over its chat, one on another: a project, a
  // task of it, a session under that. Apart from the one open in Sessions, so
  // switching back finds that one where it was.
  const [pilotStack, setPilotStack] = useState<readonly string[]>([]);
  // Pilot's own list, swiped in over its chat on a phone.
  const [pilotList, setPilotList] = useState(false);
  // Narrow viewports show the list over the chat rather than instead of it,
  // so the open session keeps its scroll position and its composer draft.
  const [drawerOpen, setDrawerOpen, leaveChat] = useDrawer(Boolean(piloting ? pilotStack.length : activeId));
  // Back takes one off the stack. Read here too, so nothing else shows for a moment.
  const pilotOpen = pilotStack.at(piloting && drawerOpen ? -2 : -1) ?? null;
  useEffect(() => {
    if (!piloting || !drawerOpen) return;
    setPilotStack(pilotStack.slice(0, -1));
    if (pilotStack.length > 1) setDrawerOpen(false);
  }, [piloting, drawerOpen]);
  // In pilot, what lies under an open session is the tab it was opened from, not a list.
  const [pilotTab, setPilotTab] = useState<PilotTab>("chat");
  const pilotHome = pilotTab === "chat" ? pilot?.sessionId ?? null : null;
  const shownId = piloting ? (pilotOpen ?? pilotHome) : activeId;
  /** The tab on screen, when that is another than a chat. */
  const pane = piloting && !shownId && pilotTab !== "chat" ? pilotTab : null;
  const onPilotChat = piloting && shownId === pilot!.sessionId;
  const project = piloting ? projects?.find((p) => p.projectId === shownId) : undefined;
  const listOver = piloting ? pilotList && onPilotChat : drawerOpen;

  const chatNames = useMemo<ChatNames>(
    () => new Map([...(pilot ? [[pilot.sessionId, null] as const] : []), ...(projects ?? []).map((p) => [p.projectId, p.name] as const)]),
    [pilot?.sessionId, projects],
  );
  // Opening pilot's own chat, or a project's, reaches this client as a session of the list.
  const sessions = useMemo(() => state.sessions.filter((s) => !chatNames.has(s.sessionId)), [state.sessions, chatNames]);
  const everySession = useMemo(
    () => [...sessions, ...(pilot ? [pilot.session] : []), ...(projects ?? []).map((p) => p.session)],
    [sessions, pilot, projects],
  );
  const seen = useUnreadMarks(machine.id, everySession, state.sync === "synced", shownId);
  const news = pilot
    ? !onPilotChat && pilotHasNews(pilot, isUnseen(seen, pilot.sessionId, pilot.session.updatedAt))
    : false;
  const groups = useMemo(
    () => pilotGroups(sessions, (s) => s.sessionId !== shownId && isUnseen(seen, s.sessionId, s.updatedAt)),
    [sessions, seen, shownId],
  );

  const subs = useSubSessions();
  const tasks = useMemo(
    () => pilotTasks(subs, [...(pilot ? [pilot.sessionId] : []), ...active.map((p) => p.projectId)]),
    [subs, pilot?.sessionId, active],
  );
  const projectStates = useMemo<ProjectState[]>(
    () =>
      active.map((p) => ({
        project: p,
        tasks: pilotTasks(subs, [p.projectId]),
        news: p.projectId !== shownId && pilotHasNews(p, isUnseen(seen, p.projectId, p.session.updatedAt)),
      })),
    [active, subs, seen, shownId],
  );
  const projectNews = projectStates.some((s) => s.news);
  const todos = useTodos();
  const changeTodos = (change: TodoChange, projectId?: string) => {
    const sent = projectId ? client.projects.changeTodos(projectId, change) : client.todos.change(change);
    setNotice(sent ? null : "Not connected: your todos were not changed.");
    return sent;
  };
  const archive = (projectId: string, archived: boolean) => {
    const sent = client.projects.update(projectId, { archived });
    setNotice(sent ? null : "Not connected: the project was not changed.");
    if (sent && archived) showTab("projects");
  };
  // One being set up, and whether its folder is being picked.
  const [newProject, setNewProject] = useState<(ProjectDraft & { picking?: boolean }) | null>(null);
  // One asked for: its chat opens once the machine has it.
  const [awaited, setAwaited] = useState<string | null>(null);
  useEffect(() => {
    if (!awaited || !projects?.some((p) => p.projectId === awaited)) return;
    setAwaited(null);
    openProject(awaited);
  }, [awaited, projects]);

  // The directory the picker opens in; null closes it, empty lets the daemon
  // choose where to start.
  const [pickerStart, setPickerStart] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Draft[]>(() => loadDrafts(machine.id));
  const [search, setSearch] = useState("");
  const [showSettings, setShowSettings] = useState(false);
  // Session commands are not queued, so a dropped one has to be said out loud.
  const [notice, setNotice] = useState<string | null>(null);

  const session = useStickySummary(everySession, shownId);

  /** Opens a session where the user is: over what pilot shows, or from the list. */
  const openSession = (id: string) => {
    setPilotList(false);
    if (id === pilot?.sessionId) return openPilot();
    if (chatNames.has(id) && !piloting) return openProject(id);
    // One already under this is gone back to, not opened again on top.
    const at = pilotStack.indexOf(id);
    if (piloting) setPilotStack(at >= 0 ? pilotStack.slice(0, at + 1) : [...pilotStack, id]);
    else setActiveId(id);
    setDrawerOpen(false);
  };
  /** From pilot's sidebar, which goes straight there. */
  const jumpTo = (id: string) => {
    setPilotList(false);
    if (id === pilot?.sessionId) return openPilot();
    setPilotStack([id]);
    setDrawerOpen(false);
  };
  const openProject = (projectId: string) => {
    setMode("pilot");
    setPilotTab("projects");
    jumpTo(projectId);
  };
  const openPilot = () => {
    setMode("pilot");
    showTab("chat");
  };
  const showTab = (tab: PilotTab) => {
    setPilotTab(tab);
    setPilotStack([]);
    setPilotList(false);
    // Its history entry goes with it, or the next system back would do nothing.
    if (pilotStack.length) leaveChat();
  };
  const switchMode = (next: AppMode) => {
    setPilotList(false);
    if (next === mode) return;
    setPilotStack([]);
    setMode(next);
    if (next === "pilot") return;
    // A phone lands on the list, which is what the switch names.
    setDrawerOpen(true);
  };
  // A notification about pilot or a project names its chat, which is not one of the list's.
  useEffect(() => {
    if (!activeId || !chatNames.has(activeId)) return;
    setActiveId(null);
    if (activeId === pilot?.sessionId) openPilot();
    else openProject(activeId);
  }, [activeId, chatNames]);
  // Sub-session cards open other sessions, and name the one that started them.
  const sessionLinks = useMemo<SessionLinks>(
    () => ({
      open: openSession,
      label: (id) => {
        const found = everySession.find((s) => s.sessionId === id);
        return found ? (found.name ?? found.preview ?? shortenPath(found.cwd)) : undefined;
      },
    }),
    [everySession, piloting, pilotStack],
  );
  const draft = useMemo(
    () => drafts.find((d) => d.id === shownId) ?? null,
    [drafts, shownId],
  );
  const base = httpBase(machine);

  function updateDrafts(next: Draft[]) {
    saveDrafts(machine.id, next);
    setDrafts(next);
  }

  // The daemon owns the search: rows past the first page are not here to be
  // filtered. Debounced, so typing does not scan the store per keystroke.
  useEffect(() => {
    const timer = setTimeout(
      () => client.listSessions({ query: search.trim() || undefined }),
      search ? 200 : 0,
    );
    return () => clearTimeout(timer);
  }, [client, search, state.transport]);

  // The store changed on disk, e.g. the TUI started a session. The nudge
  // carries nothing: this client knows which page it is looking at.
  useEffect(() => client.onSessionsChanged(() => client.refreshSessions()), [client]);

  // A draft stops being a draft the moment its session exists.
  useEffect(() => {
    const live = new Set(state.sessions.map((s) => s.sessionId));
    const kept = drafts.filter((d) => !live.has(d.id));
    if (kept.length !== drafts.length) updateDrafts(kept);
  }, [state.sessions, drafts]);

  // An empty draft left behind holds no work; keeping it would only pile up
  // "New session" rows. Also runs at launch for ones left by earlier visits.
  useEffect(() => {
    const kept = drafts.filter(
      (d) => d.id === activeId || !isEmptyDraft(d.id, client.outbox.list(d.id).length),
    );
    if (kept.length !== drafts.length) updateDrafts(kept);
  }, [activeId]);

  // A rewind branches into a session of its own, so the app follows it there
  // and leaves the conversation it came from in the list, intact. The branch
  // opens with the turn it was cut before as its draft.
  useEffect(
    () =>
      client.onRewound((branchSessionId, text) => {
        composerDrafts.rewind(branchSessionId, text);
        if (piloting) setPilotStack((stack) => [...stack.slice(0, -1), branchSessionId]);
        else setActiveId(branchSessionId);
      }),
    [client, piloting],
  );

  /** pi reads trust at launch, so the daemon relaunches this session in
   *  place. Same id, same transcript, nothing to switch to. */
  function trustActive() {
    if (!session) return;
    const sent = client.setSessionTrust(session.sessionId, true);
    setNotice(sent ? null : "Not connected: the directory was not trusted.");
  }

  /**
   * pi's terminal commands that map to a screen this app already has, named
   * as pi names them so what is learned there works here.
   */
  function screenCommands(): NativeCommand[] {
    const commands: NativeCommand[] = [
      {
        name: "new",
        description: "Start a new session",
        run: () => setPickerStart(session?.cwd ?? ""),
      },
      {
        name: "sessions",
        description: "Back to the session list",
        // From pilot, the session left open in Sessions is still open there.
        run: () => (piloting ? switchMode("sessions") : setActiveId(null)),
      },
      {
        name: "settings",
        description: "Machine, notifications, delivery",
        run: () => setShowSettings(true),
      },
    ];
    if (session && !session.trusted) {
      commands.push({ name: "trust", description: "Trust this directory", run: trustActive });
    }
    return commands;
  }

  // A refused socket is not proof of anything on its own; a 401 from an
  // authenticated route is. A revoked device forgets the machine instead of
  // sitting on a banner it has no way to fix.
  useEffect(() => {
    if (state.transport !== "blocked") return;
    let live = true;
    void deviceRevoked(machine).then((revoked) => {
      if (live && revoked) onForget("This device was unpaired on the machine. Pair it again to reconnect.");
    });
    return () => {
      live = false;
    };
  }, [state.transport, machine]);

  useAttentionReport(client, shownId, state.transport);
  useKeepPushRegistered(base, machine.deviceToken);
  useDesktopNotifications(sessions, pilot, active, subs, shownId, openSession);

  // A rejected session command has no other place to appear: it is not queued
  // and it does not make the transcript stale.
  useEffect(
    () => client.onCommandError((error) => setNotice(`Rejected by the daemon: ${error.message}`)),
    [client],
  );

  // Below every hook: an early return above one changes the hook order.
  if (showSettings) {
    return (
      <SettingsView
        settings={settings}
        machine={machine}
        onChange={onSettingsChange}
        onForget={onForget}
        onClose={() => setShowSettings(false)}
      />
    );
  }

  if (pickerStart !== null && base) {
    return (
      <DirectoryPicker
        baseUrl={base}
        token={machine.deviceToken}
        startPath={pickerStart || null}
        onCancel={() => setPickerStart(null)}
        onPick={(cwd, trustProject, mode) => {
          // No daemon round trip: the session begins when the first prompt is
          // sent, under the id composed against here.
          const draft: Draft = {
            id: client.newSessionId(),
            cwd,
            trustProject,
            mode,
            createdAt: Date.now(),
          };
          updateDrafts([draft, ...drafts]);
          setMode("sessions");
          setActiveId(draft.id);
          setDrawerOpen(false);
          setPickerStart(null);
        }}
      />
    );
  }

  if (newProject?.picking && base) {
    return (
      <DirectoryPicker
        baseUrl={base}
        token={machine.deviceToken}
        title="Project folder"
        action="Use this"
        folderOnly
        startPath={newProject.folder?.cwd}
        onCancel={() => setNewProject({ ...newProject, picking: false })}
        onPick={(cwd, trust) =>
          setNewProject({ name: newProject.name || basename(cwd), folder: { cwd, trust } })
        }
      />
    );
  }
  if (newProject) {
    return (
      <NewProject
        draft={newProject}
        taken={active.map((p) => p.name)}
        onChange={setNewProject}
        onPickFolder={() => setNewProject({ ...newProject, picking: true })}
        onCancel={() => setNewProject(null)}
        onCreate={() => {
          const { name, folder } = newProject;
          const id = client.projects.create({ name: name.trim(), cwd: folder?.cwd, trustProject: folder?.trust });
          setNotice(id ? null : "Not connected: the project was not made.");
          setAwaited(id);
          setNewProject(null);
        }}
      />
    );
  }

  const machineButton = (
    <button type="button" className="ghost machine" title="Settings" onClick={() => setShowSettings(true)}>
      <span className={`dot ${state.transport}`} title={state.transport} />
      <span className="line">{machine.label}</span>
    </button>
  );
  const modeSwitch = pilot ? <ModeSwitch mode={mode} news={news || projectNews} onChange={switchMode} /> : null;
  const paneFrame = {
    top: <>{machineButton}{modeSwitch}</>,
    notice,
    onDismissNotice: () => setNotice(null),
  };

  return (
    <SessionLinksContext.Provider value={sessionLinks}>
    <div className={`workspace ${shownId || pane ? "chatting" : ""} ${piloting ? "piloting" : ""} ${listOver ? "drawer" : ""}`}>
      <aside className="sidebar">
        {/* Machine and link state are one subject, so they are one control;
            it opens the same screen the gear does. */}
        <header className="row">
          {machineButton}
          {/* The switch takes the gear's place: the machine's name opens the same screen. */}
          {modeSwitch ?? (
            <button
              type="button"
              className="ghost icon"
              aria-label="settings"
              onClick={() => setShowSettings(true)}
            >
              <SettingsIcon />
            </button>
          )}
        </header>

        {notice && !pane ? (
          <p className="banner error" onClick={() => setNotice(null)}>
            {notice}
          </p>
        ) : null}

        {piloting ? (
          <PilotSidebar
            groups={groups}
            projects={projectStates}
            chats={chatNames}
            news={news}
            pilotId={pilot!.sessionId}
            openId={shownId}
            onOpen={jumpTo}
          />
        ) : (
        <SessionList
          sessions={sessions}
          chats={chatNames}
          drafts={drafts}
          activeId={activeId}
          seen={seen}
          shells={shells}
          query={search}
          transport={state.transport}
          hasMore={state.hasMoreSessions}
          onQuery={setSearch}
          onSelect={(id) => {
            setActiveId(id);
            setDrawerOpen(false);
          }}
          // Starts in the open session's directory: a second agent on the
          // same project is the common case.
          onCreate={() => setPickerStart(session?.cwd ?? "")}
          onLoadMore={() =>
            client.listSessions({ query: search || undefined, offset: sessions.length })
          }
        />
        )}
      </aside>

      {/* Dismisses the drawer without acting on whatever is behind it. */}
      <button
        type="button"
        className="scrim"
        aria-label="close the session list"
        onClick={() => (piloting ? setPilotList(false) : setDrawerOpen(false))}
      />

      {pane === "projects" ? (
        <PilotPane
          {...paneFrame}
          title="Projects"
          detail="a chat, tasks and todos of their own"
          hint="A project is a folder with a chat of its own, which starts its tasks and works through its todos. It sees nothing of your other projects."
        >
          <ProjectsView
            states={projectStates}
            archived={(projects ?? []).filter((p) => p.archived)}
            onOpen={openSession}
            onNew={() => setNewProject({ name: "" })}
            onRestore={(id) => archive(id, false)}
          />
        </PilotPane>
      ) : pane === "tasks" ? (
        <PilotPane
          {...paneFrame}
          title="Tasks"
          detail="what pilot and your projects started for you"
          hint={
            tasks.needsYou.length + tasks.working.length + tasks.finished.length
              ? "Each task has a session of its own that does the work and can start more under it. Open one to see it."
              : "No tasks yet. Ask pilot to do something, and it shows up here."
          }
        >
          <TasksView tasks={tasks} chats={chatNames} onOpen={openSession} />
        </PilotPane>
      ) : pane === "todos" ? (
        <PilotPane
          {...paneFrame}
          title="Todos"
          detail="for you and pilot"
          hint="Name a todo in the chat, like “todo 2”, and pilot can read it, start on it and tick it off."
        >
          <TodoList title="Main chat" icon={<PilotIcon width={14} height={14} />} todos={todos} onChange={(change) => changeTodos(change)} />
          {active.map((p) => (
            <TodoList
              key={p.projectId}
              title={p.name}
              icon={<FolderIcon width={14} height={14} />}
              todos={p.todos}
              onChange={(change) => changeTodos(change, p.projectId)}
            />
          ))}
        </PilotPane>
      ) : shownId ? (
        <ChatView
          sessionId={shownId}
          pilotTop={
            onPilotChat ? (
              <>
                {machineButton}
                {modeSwitch}
              </>
            ) : undefined
          }
          project={project && { name: project.name, onArchive: () => archive(project.projectId, true) }}
          overPilot={piloting && !onPilotChat}
          session={session}
          draft={draft}
          state={state}
          baseUrl={base}
          deviceToken={machine.deviceToken}
          onBack={onPilotChat ? () => setPilotList(true) : piloting ? leaveChat : () => setDrawerOpen(true)}
          nativeCommands={screenCommands()}
          onTrust={trustActive}
        />
      ) : (
        <section className="empty">
          <Banners
            state={state}
            view={null}
            session={null}
            onTrust={() => {}}
            onStop={() => {}}
            onDismissNotice={() => {}}
          />
        </section>
      )}
      {piloting ? (
        <PilotTabs
          tab={pilotTab}
          news={news}
          projects={projects && { news: projectNews }}
          needsYou={tasks.needsYou.length}
          onChange={showTab}
        />
      ) : null}
    </div>
    </SessionLinksContext.Provider>
  );
}

/**
 * The open session's summary, kept while the list page does not hold it.
 *
 * The list is whatever page and search is on screen, and it is replaced on
 * every change to the store, which a running agent makes constantly. An open
 * session outside that page would otherwise lose its directory, title and
 * model on each refresh, and everything keyed on them would remount.
 */
function useStickySummary(
  sessions: SessionSummary[],
  activeId: string | null,
): SessionSummary | null {
  const last = useRef<SessionSummary | null>(null);
  const found = sessions.find((s) => s.sessionId === activeId) ?? null;
  if (found) last.current = found;
  else if (last.current?.sessionId !== activeId) last.current = null;
  return found ?? last.current;
}
