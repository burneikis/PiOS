import { useEffect, useMemo, useRef, useState } from "react";
import { pilotTasks } from "@pios/client-core";
import type { SessionSummary, TodoChange } from "@pios/protocol";
import {
  ClientProvider,
  useClient,
  useLiveTerminals,
  usePilot,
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
import { SettingsIcon } from "./components/icons.tsx";
import type { NativeCommand } from "./components/native-commands.ts";
import { SessionList } from "./components/session-list.tsx";
import { ModeSwitch } from "./components/mode-switch.tsx";
import { PilotSidebar } from "./components/pilot-sidebar.tsx";
import { PilotPane, PilotTabs } from "./components/pilot-tabs.tsx";
import { TasksView } from "./components/tasks-view.tsx";
import { TodosView } from "./components/todos-view.tsx";
import { pilotGroups, pilotHasNews, useAppMode, type AppMode, type PilotTab } from "./pilot-mode.ts";
import { SessionLinksContext, type SessionLinks } from "./open-session.tsx";
import { shortenPath } from "./format.ts";
import { SettingsView } from "./components/settings-view.tsx";
import { loadSettings, saveSettings, SettingsProvider, type Settings } from "./settings.ts";
import { adoptSandboxMachine } from "./sandbox.ts";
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
  // A session opened from pilot, over its chat. Apart from the one open in
  // Sessions, so switching back finds that one where it was.
  const [pilotOpen, setPilotOpen] = useState<string | null>(null);
  // Pilot's own list, swiped in over its chat on a phone.
  const [pilotList, setPilotList] = useState(false);
  // Narrow viewports show the list over the chat rather than instead of it,
  // so the open session keeps its scroll position and its composer draft.
  const [drawerOpen, setDrawerOpen, leaveChat] = useDrawer(Boolean(piloting ? pilotOpen : activeId));
  // In pilot, what lies under an open session is the tab it was opened from, not a list.
  const [pilotTab, setPilotTab] = useState<PilotTab>("chat");
  const pilotHome = pilotTab === "chat" ? pilot?.sessionId ?? null : null;
  const shownId = piloting ? (pilotOpen && !drawerOpen ? pilotOpen : pilotHome) : activeId;
  /** Tasks or Todos, when one of those is on screen instead of a chat. */
  const pane = piloting && !shownId && pilotTab !== "chat" ? pilotTab : null;
  const onPilotChat = piloting && shownId === pilot!.sessionId;
  const listOver = piloting ? pilotList && onPilotChat : drawerOpen;

  // Opening pilot's own chat reaches this client as a session of the list.
  const sessions = useMemo(
    () => state.sessions.filter((s) => s.sessionId !== pilot?.sessionId),
    [state.sessions, pilot?.sessionId],
  );
  const everySession = useMemo(() => (pilot ? [...sessions, pilot.session] : sessions), [sessions, pilot]);
  const seen = useUnreadMarks(machine.id, everySession, state.sync === "synced", shownId);
  const news = pilot
    ? !onPilotChat && pilotHasNews(pilot, isUnseen(seen, pilot.sessionId, pilot.session.updatedAt))
    : false;
  const groups = useMemo(
    () => pilotGroups(sessions, (s) => s.sessionId !== shownId && isUnseen(seen, s.sessionId, s.updatedAt)),
    [sessions, seen, shownId],
  );

  const subs = useSubSessions();
  const tasks = useMemo(() => pilotTasks(subs, pilot?.sessionId), [subs, pilot?.sessionId]);
  const todos = useTodos();
  const changeTodos = (change: TodoChange) => {
    const sent = client.todos.change(change);
    setNotice(sent ? null : "Not connected: your todos were not changed.");
    return sent;
  };

  // The directory the picker opens in; null closes it, empty lets the daemon
  // choose where to start.
  const [pickerStart, setPickerStart] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Draft[]>(() => loadDrafts(machine.id));
  const [search, setSearch] = useState("");
  const [showSettings, setShowSettings] = useState(false);
  // Session commands are not queued, so a dropped one has to be said out loud.
  const [notice, setNotice] = useState<string | null>(null);

  const session = useStickySummary(everySession, shownId);

  /** Opens a session where the user is: over pilot's chat, or from the list. */
  const openSession = (id: string) => {
    setPilotList(false);
    if (id === pilot?.sessionId) return openPilot();
    if (piloting) setPilotOpen(id);
    else setActiveId(id);
    setDrawerOpen(false);
  };
  const openPilot = () => {
    setMode("pilot");
    showTab("chat");
  };
  const showTab = (tab: PilotTab) => {
    setPilotTab(tab);
    setPilotOpen(null);
    setPilotList(false);
  };
  const switchMode = (next: AppMode) => {
    setPilotList(false);
    if (next === mode) return;
    setPilotOpen(null);
    setMode(next);
    if (next === "pilot") return;
    // A phone lands on the list, which is what the switch names.
    setDrawerOpen(true);
  };
  // A notification about pilot names its session, and its chat is not one of the list's.
  useEffect(() => {
    if (!pilot || activeId !== pilot.sessionId) return;
    setActiveId(null);
    openPilot();
  }, [activeId, pilot?.sessionId]);
  // Sub-session cards open other sessions, and name the one that started them.
  const sessionLinks = useMemo<SessionLinks>(
    () => ({
      open: openSession,
      label: (id) => {
        const found = everySession.find((s) => s.sessionId === id);
        return found ? (found.name ?? found.preview ?? shortenPath(found.cwd)) : undefined;
      },
    }),
    [everySession, piloting],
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
  // and leaves the conversation it came from in the list, intact.
  useEffect(
    () => client.onRewound((branchSessionId) => (piloting ? setPilotOpen : setActiveId)(branchSessionId)),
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
      { name: "sessions", description: "Back to the session list", run: () => setActiveId(null) },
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
  useDesktopNotifications(sessions, pilot, subs, shownId, openSession);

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

  const machineButton = (
    <button type="button" className="ghost machine" title="Settings" onClick={() => setShowSettings(true)}>
      <span className={`dot ${state.transport}`} title={state.transport} />
      <span className="line">{machine.label}</span>
    </button>
  );
  const modeSwitch = pilot ? <ModeSwitch mode={mode} news={news} onChange={switchMode} /> : null;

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
            news={news}
            pilotId={pilot!.sessionId}
            openId={shownId}
            onOpen={openSession}
          />
        ) : (
        <SessionList
          sessions={sessions}
          pilotId={pilot?.sessionId}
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
      {listOver ? (
        <button
          type="button"
          className="scrim"
          aria-label="close the session list"
          onClick={() => (piloting ? setPilotList(false) : setDrawerOpen(false))}
        />
      ) : null}

      {pane === "tasks" ? (
        <PilotPane
          top={<>{machineButton}{modeSwitch}</>}
          title="Tasks"
          detail="what pilot started for you"
          notice={notice}
          onDismissNotice={() => setNotice(null)}
          hint={
            tasks.needsYou.length + tasks.working.length + tasks.finished.length
              ? "Each task has a session of its own that does the work and can start more under it. Open one to see it."
              : "No tasks yet. Ask pilot to do something, and it shows up here."
          }
        >
          <TasksView tasks={tasks} onOpen={openSession} />
        </PilotPane>
      ) : pane === "todos" ? (
        <PilotPane
          top={<>{machineButton}{modeSwitch}</>}
          title="Todos"
          detail="for you and pilot"
          notice={notice}
          onDismissNotice={() => setNotice(null)}
          hint="Name a todo in the chat, like “todo 2”, and pilot can read it, start on it and tick it off."
        >
          <TodosView todos={todos} onChange={changeTodos} />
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
