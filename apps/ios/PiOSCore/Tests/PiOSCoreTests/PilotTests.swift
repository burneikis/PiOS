import XCTest
@testable import PiOSCore

final class PilotProtocolTests: XCTestCase {
    func testASessionsQuestionReadsBackAsAQuestion() throws {
        let text = """
        <pios-session-question handle="s3" name="the &quot;flaky&quot; test &amp; more" request="0b9f-1">
        Session s3 ("the "flaky" test & more") stopped to ask the user a question.
        The user sees it in this chat as a card and can answer it there; the answer goes straight to the session.
        It asks:
        Collapse folders? (Yes, No)
        It asks:
        Anything else?
        </pios-session-question>
        """
        let question = try XCTUnwrap(SessionQuestion(text: text))
        XCTAssertEqual(question.handle, "s3")
        XCTAssertEqual(question.name, #"the "flaky" test & more"#)
        XCTAssertEqual(question.requestId, "0b9f-1")
        XCTAssertEqual(question.text, "Collapse folders? (Yes, No)\nIt asks:\nAnything else?")
        XCTAssertTrue(isDaemonReport(text), "never handed back to the user to edit")
        XCTAssertNil(SubSessionResult(text: text), "nor mistaken for an answer")
        XCTAssertNil(SessionQuestion(text: text + "\nand something typed after it"))
    }

    func testFramesRecordedFromTheDaemonParse() throws {
        let full = try ServerFrame(text: #"""
        {"v":2,"type":"pilot","sessionId":"p1","cwd":"/home/me","summary":{"sessionId":"p1","name":"pilot","cwd":"/home/me","status":"idle","awaitingInput":false,"trusted":false,"leafId":"e9","lastSeq":12,"updatedAt":1766755200000,"thinkingLevels":["off"]},"alert":{"text":"cache is asking you: Which?","at":5}}
        """#)
        guard case let .pilot(pilot) = full.body else { return XCTFail("not a pilot frame") }
        XCTAssertEqual(pilot.session.leafId, "e9")
        XCTAssertTrue(pilot.session.trusted, "trust is not asked about a chat that loads no project")
        XCTAssertEqual(pilot.alert, Pilot.Alert(text: "cache is asking you: Which?", at: 5))

        let early = try ServerFrame(text: #"{"v":2,"type":"pilot","sessionId":"p1","cwd":"/home/me"}"#)
        guard case let .pilot(unused) = early.body else { return XCTFail("not a pilot frame") }
        XCTAssertEqual(unused.session.status, .cold)
        XCTAssertEqual(unused.session.name, "pilot")

        let subs = try ServerFrame(text: #"""
        {"v":2,"type":"sub_sessions","now":2,"sessions":[{"sessionId":"c1","parentId":"p1","handle":"s1","name":"cache","status":"running","waiting":true,"startedAt":1,"cwd":"/home/me/code","dialog":{"type":"extension_ui_request","id":"q1","method":"input","title":"Which?","placeholder":"pios-questions:{\"questions\":[{\"question\":\"Which?\"}]}","timeout":86400000}}]}
        """#)
        guard case let .subSessions(list) = subs.body else { return XCTFail("not a sub_sessions frame") }
        XCTAssertEqual(list.first?.cwd, "/home/me/code")
        XCTAssertEqual(list.first?.dialog?.id, "q1")
        XCTAssertEqual(list.first?.dialog?.questions?.map(\.question), ["Which?"])
    }

    func testAListWithRowsThisBuildCannotReadIsNoList() {
        func listed(_ state: String) -> [ListedSession]? {
            ToolExecution(toolCallId: "t", toolName: "sessions_list", args: nil, result: [
                "content": [], "details": ["sessions": [["sessionId": "a", "name": "api", "cwd": "/p", "state": .string(state), "at": 1]]],
            ]).listedSessions
        }
        XCTAssertEqual(listed("needs_you")?.first?.state, .needsYou)
        XCTAssertNil(listed("paused"))
    }
}

final class PilotModeTests: XCTestCase {
    private func session(_ id: String, _ status: String = "idle", awaiting: Bool = false, at: Double = 1) -> SessionSummary {
        SessionSummary(json: [
            "sessionId": .string(id), "name": .string(id), "cwd": "/p", "status": .string(status),
            "awaitingInput": .bool(awaiting), "updatedAt": .number(at),
        ])!
    }

    private func sub(_ status: String, endedAt: Double? = nil) -> SubSession {
        SubSession(json: .compact([
            "sessionId": "c", "parentId": "p", "handle": "s1", "name": "c", "status": .string(status), "startedAt": 0,
            "endedAt": endedAt.map(JSON.number),
        ]), skew: 0)!
    }

    func testTheSidebarListsWhatWaitsRunsOrIsNews() {
        let groups = PilotGroups([
            session("quiet"), session("old news", at: 2), session("news", at: 3), session("busy", "running"),
            session("asks", "running", awaiting: true), session("asleep", "cold", awaiting: true),
        ]) { $0.sessionId.contains("news") }
        XCTAssertEqual(groups.waiting.map(\.sessionId), ["asks"], "a cold session holds no open question")
        XCTAssertEqual(groups.running.map(\.sessionId), ["busy"])
        XCTAssertEqual(groups.finished.map(\.sessionId), ["news", "old news"])
        XCTAssertEqual(groups.line, "1 waiting on you, 1 running, 2 finished")
        XCTAssertEqual(PilotGroups([]) { _ in true }.line, "nothing running")
    }

    func testTheDotMeansSomethingNewNotStillTalking() {
        func pilot(_ status: String, awaiting: Bool = false) -> Pilot {
            Pilot(sessionId: "p", cwd: "/", summary: session("p", status, awaiting: awaiting))
        }
        XCTAssertTrue(pilot("idle").hasNews(unseen: true))
        XCTAssertFalse(pilot("idle").hasNews(unseen: false))
        XCTAssertFalse(pilot("running").hasNews(unseen: true))
        XCTAssertTrue(pilot("running", awaiting: true).hasNews(unseen: false), "a question is news at once")
    }

    func testAChatIsNewsOnceSomethingIsSaidInItAndNotBefore() {
        func chat(_ at: Double) -> SessionSummary { Pilot(sessionId: "p", cwd: "/", summary: session("p", "idle", at: at)).session }
        var marks = ReadMarks()
        XCTAssertFalse(marks.isUnseen(chat(7)), "not met yet")
        XCTAssertTrue(marks.meet([chat(0)]))
        XCTAssertFalse(marks.isUnseen(chat(0)))
        XCTAssertTrue(marks.isUnseen(chat(7)), "its first answer, though it was never opened")
        XCTAssertFalse(marks.meet([chat(7)]), "only opening it reads it")
        XCTAssertTrue(marks.read(chat(7)))
        XCTAssertFalse(marks.isUnseen(chat(7)))
        XCTAssertFalse(marks.read(chat(0)), "a daemon just started may not know its time yet")
        XCTAssertFalse(marks.isUnseen(chat(7)))
    }

    func testAPauseIsMarkedOnlyWhenItSaysSomething() {
        let at = 1_000_000.0
        XCTAssertNil(gapText(from: at, to: at + 4 * 60_000))
        XCTAssertNil(gapText(from: nil, to: at))
        XCTAssertEqual(gapText(from: at, to: at + 8 * 60_000), "8 minutes later")
        XCTAssertEqual(gapText(from: at, to: at + 61 * 60_000), "an hour later")
        XCTAssertEqual(gapText(from: at, to: at + 26 * 3_600_000), "a day later")
    }

    func testASessionIsLeftToPilotUntilPilotHasHadItsAnswer() {
        XCTAssertTrue(pilotSpeaks(for: "c", chatIds: ["p"], subs: [sub("running")], now: 0))
        let done = sub("done", endedAt: 10_000)
        XCTAssertTrue(pilotSpeaks(for: "c", chatIds: ["p"], subs: [done], now: 11_000))
        XCTAssertFalse(pilotSpeaks(for: "c", chatIds: ["p"], subs: [done], now: 60_000), "a later turn is the user's own")
        XCTAssertFalse(pilotSpeaks(for: "c", chatIds: ["other"], subs: [sub("running")], now: 0))

        var alerts = SessionAlerts()
        _ = alerts.update([session("c", "running")], watching: nil)
        XCTAssertEqual(alerts.update([session("c")], watching: nil, spokenFor: { _ in true }), [])
    }

    func testPilotsAlertsAreAnnouncedOnceAndNeverOnArrival() {
        func pilot(_ at: Double?, id: String = "p") -> Pilot {
            Pilot(sessionId: id, cwd: "/", alert: at.map { Pilot.Alert(text: "news \($0)", at: $0) })
        }
        var alerts = PilotAlerts()
        XCTAssertNil(alerts.update(Pilot(sessionId: "p", cwd: "/", live: false), watching: nil), "only remembered")
        XCTAssertNil(alerts.update(pilot(5), watching: nil), "there before the app was")
        XCTAssertNil(alerts.update(pilot(5), watching: nil))
        XCTAssertEqual(alerts.update(pilot(6), watching: nil)?.body, "news 6.0")
        XCTAssertNil(alerts.update(pilot(7), watching: "p"), "its chat is on screen")
        XCTAssertNil(alerts.update(pilot(7), watching: nil))
        XCTAssertNil(alerts.update(pilot(9, id: "elsewhere"), watching: nil), "another machine's old news")
    }
}

@MainActor
final class PilotStoreTests: XCTestCase {
    private let credentials = Credentials(url: URL(string: "wss://relay.example/ws")!, deviceToken: "tok")

    private func connect(_ storage: MemoryStorage) async -> (PiosClient, FakeTransport) {
        let pool = TransportPool()
        let client = PiosClient(createTransport: pool.factory, storage: storage, scheduler: FakeScheduler(), clientVersion: "test")
        client.start(credentials)
        await settle()
        pool.last.acceptHello()
        return (client, pool.last)
    }

    private func summary(_ id: String, _ status: String) -> JSON {
        ["sessionId": .string(id), "cwd": "/home/me", "status": .string(status), "updatedAt": 7, "model": ["provider": "anthropic", "modelId": "opus", "name": "Opus"]]
    }

    func testPilotIsKnownBeforeTheSocketIsUpOnTheNextLaunch() async {
        let storage = MemoryStorage()
        let (client, socket) = await connect(storage)
        XCTAssertNil(client.pilot.pilot)
        socket.emit(["type": "pilot", "sessionId": "p", "cwd": "/home/me", "summary": summary("p", "running")])
        XCTAssertEqual(client.pilot.pilot?.session.status, .running)
        XCTAssertTrue(client.view("p").running)

        let relaunched = PiosClient(createTransport: TransportPool().factory, storage: storage, clientVersion: "test")
        XCTAssertEqual(relaunched.pilot.pilot?.sessionId, "p")
        XCTAssertEqual(relaunched.pilot.pilot?.session.status, .cold)
        XCTAssertEqual(relaunched.pilot.pilot?.session.model?.modelId, "opus", "the composer names its model from the start")
        relaunched.pilot.forget()
        XCTAssertNil(PiosClient(createTransport: TransportPool().factory, storage: storage, clientVersion: "test").pilot.pilot)
    }

    func testTheNextLaunchOpensOnTheCardsAndTheCostTheLastOneShowed() async {
        let storage = MemoryStorage()
        let (client, socket) = await connect(storage)
        socket.emit(["type": "sub_sessions", "sessions": [[
            "sessionId": "c", "parentId": "p", "handle": "s1", "name": "cache", "cwd": "/w", "status": "running", "waiting": true, "startedAt": 5,
            "dialog": ["id": "q1", "method": "select", "title": "Which?", "options": ["Redis", "SQLite"]],
        ]]])
        socket.emit(["type": "session_stats", "sessionId": "p", "stats": ["cost": 0.5]])

        let relaunched = PiosClient(createTransport: TransportPool().factory, storage: storage, clientVersion: "test")
        XCTAssertEqual(relaunched.subSessions.all, client.subSessions.all)
        XCTAssertEqual(relaunched.subSessions.all.first?.dialog?.options, ["Redis", "SQLite"])
        XCTAssertEqual(relaunched.stats("p")?.cost, 0.5)

        relaunched.forgetMachine()
        let another = PiosClient(createTransport: TransportPool().factory, storage: storage, clientVersion: "test")
        XCTAssertTrue(another.subSessions.all.isEmpty)
        XCTAssertNil(another.stats("p"))
    }

    func testItsStateFollowsTheOpenChatsAndNobodyElses() async {
        let (client, socket) = await connect(MemoryStorage())
        socket.emit(["type": "pilot", "sessionId": "p", "cwd": "/home/me"])
        socket.emit(["type": "session_state", "sessionId": "other", "summary": summary("other", "running")])
        XCTAssertEqual(client.pilot.pilot?.session.status, .cold)
        socket.emit(["type": "session_state", "sessionId": "p", "summary": summary("p", "running")])
        XCTAssertEqual(client.pilot.pilot?.session.status, .running)
        XCTAssertEqual(client.pilot.pilot?.session.name, "pilot")
    }

    func testADaemonThatSaysNothingOfPilotHasNone() async {
        let (client, socket) = await connect(MemoryStorage())
        let listed: JSON = ["type": "sessions", "sessions": [], "offset": 0, "total": 0, "hasMore": false]
        socket.emit(["type": "pilot", "sessionId": "p", "cwd": "/home/me"])
        socket.emit(listed)
        XCTAssertNotNil(client.pilot.pilot)
        socket.acceptHello()
        XCTAssertNotNil(client.pilot.pilot, "not yet: its frame is on the way")
        socket.emit(listed)
        XCTAssertNil(client.pilot.pilot)
    }

    func testAToolResultReadFromHistoryKeepsItsDetails() async {
        let (client, socket) = await connect(MemoryStorage())
        socket.emit([
            "type": "entries", "sessionId": "p", "reset": true, "offset": 0, "total": 2, "leafId": "e2",
            "entries": [
                ["id": "e1", "type": "message", "message": [
                    "role": "assistant", "timestamp": 1, "content": [["type": "toolCall", "id": "t1", "name": "sessions_list", "arguments": [:]]],
                ]],
                ["id": "e2", "type": "message", "message": [
                    "role": "toolResult", "toolCallId": "t1", "toolName": "sessions_list", "content": [], "timestamp": 2,
                    "details": ["sessions": [["sessionId": "a", "name": "api", "cwd": "/p", "state": "running", "at": 1]]],
                ]],
            ],
        ])
        XCTAssertEqual(client.view("p").tools["t1"]?.listedSessions?.map(\.name), ["api"])
    }
}

final class PilotTabsTests: XCTestCase {
    private func subs(_ rows: String) throws -> [SubSession] {
        let frame = try ServerFrame(text: #"{"v":2,"type":"sub_sessions","now":\#(Date().timeIntervalSince1970 * 1000),"sessions":[\#(rows)]}"#)
        guard case let .subSessions(list) = frame.body else { return [] }
        return list
    }

    private func row(_ id: String, _ fields: String, parent: String = "pilot") -> String {
        #"{"sessionId":"\#(id)","parentId":"\#(parent)","handle":"s1","name":"\#(id)","cwd":"/p/api",\#(fields)}"#
    }

    func testATaskStandsAsItsSessionAndTheOnesUnderItDo() throws {
        let now = Date().timeIntervalSince1970 * 1000
        let day = 24 * 60 * 60_000.0
        let list = try subs([
            row("fresh", #""status":"done","waiting":false,"busy":false,"startedAt":1,"endedAt":\#(now - 10),"scratch":true,"todo":2,"outcome":"All done.""#),
            row("broke", #""status":"failed","waiting":false,"busy":false,"startedAt":2,"endedAt":\#(now - 20)"#),
            row("old", #""status":"done","waiting":false,"startedAt":1,"endedAt":\#(now - 8 * day)"#),
            row("again", #""status":"done","waiting":false,"busy":true,"startedAt":5,"endedAt":6,"activity":"bash pnpm test""#),
            row("beds", #""status":"running","waiting":false,"busy":true,"startedAt":4,"branch":"beds","activity":"edit a.txt""#, parent: "garden"),
            row("elsewhere", #""status":"running","waiting":false,"busy":true,"startedAt":4"#, parent: "another"),
            row("asks", #""status":"running","waiting":true,"busy":true,"startedAt":9,"dialog":{"type":"extension_ui_request","id":"q","method":"confirm","title":"Go on?"}"#),
            row("stuck", #""status":"done","waiting":false,"busy":false,"startedAt":8,"endedAt":9"#),
            row("deep", #""status":"running","waiting":true,"startedAt":9"#, parent: "stuck"),
        ].joined(separator: ","))
        let tasks = PilotTasks(list, chatIds: ["pilot", "garden"], now: now)
        XCTAssertEqual(tasks.needsYou.map(\.id), ["asks", "stuck"])
        XCTAssertEqual(tasks.needsYou.map(\.detail), ["asks: Go on?", "deep asks a question"])
        XCTAssertEqual(tasks.needsYou[1].about(folder: "api"), "api · 1 more session · deep asks a question")
        XCTAssertEqual(tasks.working.map(\.detail), ["bash pnpm test", "edit a.txt"])
        XCTAssertEqual(tasks.working[1].about(folder: "Garden"), "Garden · beds · edit a.txt")
        XCTAssertEqual(tasks.finished.map(\.id), ["fresh", "broke"])
        XCTAssertEqual(tasks.finished[0].about(folder: "scratch folder"), "scratch folder · todo 2 · All done.")
        XCTAssertEqual(tasks.finished.map(\.failed), [false, true])
        XCTAssertTrue(PilotTasks(list, chatIds: [], now: now).isEmpty)
    }

    func testWhatRunsUnderAChatIsItsTasksAndWhatTheyStarted() throws {
        let list = try subs([
            row("done", #""status":"done","waiting":false,"busy":false,"startedAt":9,"endedAt":10"#, parent: "garden"),
            row("older", #""status":"running","waiting":false,"busy":true,"startedAt":1,"activity":"edit a.ts""#, parent: "garden"),
            row("handed on", #""status":"done","waiting":false,"busy":false,"startedAt":2,"endedAt":3"#, parent: "garden"),
            row("part", #""status":"running","waiting":false,"startedAt":3"#, parent: "handed on"),
            row("asks", #""status":"running","waiting":true,"busy":true,"startedAt":4,"dialog":{"type":"extension_ui_request","id":"q","method":"confirm","title":"Go on?"}"#, parent: "garden"),
            row("elsewhere", #""status":"running","waiting":false,"busy":true,"startedAt":4"#),
        ].joined(separator: ","))
        XCTAssertEqual(
            RunningSession.under("garden", in: list).map { "\($0.id): \($0.about(elapsed: "0:05"))" },
            ["asks: asks: Go on?", "part: handed on · 0:05 · working", "older: 0:05 · edit a.ts"]
        )
    }

    @MainActor
    func testATickShowsAtOnceAndTheDaemonHasTheLastWord() throws {
        let frame = try ServerFrame(text: #"{"v":2,"type":"todos","todos":[{"number":2,"text":"tidy up","done":false,"sessionId":"c1"}]}"#)
        let storage = MemoryStorage()
        var sent: [TodoChange] = []
        var online = true
        let store = TodoStore(storage: storage) { change in
            if online { sent.append(change) }
            return online
        }
        XCTAssertTrue(store.onFrame(frame))
        XCTAssertTrue(store.change(.tick(2, done: true)))
        XCTAssertTrue(store.change(.add("more")))
        XCTAssertEqual(store.all.map(\.number), [2, 3])
        XCTAssertEqual(store.all.map(\.done), [true, false])
        XCTAssertTrue(store.onFrame(frame))
        XCTAssertEqual(store.all.map(\.done), [false], "refused")
        online = false
        XCTAssertFalse(store.change(.remove(2)))
        XCTAssertEqual(store.all.count, 1, "what could not be sent did not happen")
        XCTAssertEqual(TodoStore(storage: storage) { _ in true }.all.first?.sessionId, "c1", "kept for the next launch")

        XCTAssertEqual(
            ClientCommand.todosChange(sent[0]).frame(commandId: "c"),
            ["v": 2, "commandId": "c", "type": "todos_change", "change": ["update": [["number": 2, "done": true]]]]
        )
    }

    func testATodosResultIsACardOnlyWhenItCarriesTodos() {
        func shown(_ details: JSON) -> [Todo]? {
            ToolExecution(toolCallId: "t", toolName: "todos", args: nil, result: ["content": [], "details": details]).shownTodos
        }
        XCTAssertEqual(shown(["todos": [["number": 1, "text": "a", "done": true]]])?.first?.done, true)
        XCTAssertNil(shown([:]))
        XCTAssertNil(shown(["todos": [["text": "no number"]]]))
    }
}

@MainActor
final class ProjectTests: XCTestCase {
    /// As the daemon sends them.
    private let frame = #"""
    {"v":2,"type":"projects","projects":[{"projectId":"g","name":"Garden","cwd":"/g","createdAt":3,"todos":[{"number":1,"text":"water it","done":false}],"summary":{"sessionId":"g","name":"Garden","cwd":"/g","status":"running","awaitingInput":false,"trusted":false,"leafId":"e1","lastSeq":3,"updatedAt":4,"thinkingLevels":["off"]},"alert":{"text":"beds finished.","at":5}},{"projectId":"s","name":"Old","cwd":"/s","createdAt":1,"archived":true,"todos":[]}]}
    """#

    private func store(_ storage: MemoryStorage, send: @escaping (ClientCommand) -> Bool = { _ in true }) throws -> ProjectStore {
        let store = ProjectStore(storage: storage, send: send)
        store.onFrame(try ServerFrame(text: frame))
        return store
    }

    func testProjectsAreKnownFromTheirFrameAndOnTheNextLaunch() throws {
        let storage = MemoryStorage()
        XCTAssertNil(ProjectStore(storage: storage) { _ in true }.all, "a daemon that keeps none never says so")
        let projects = try store(storage)
        XCTAssertEqual(projects.all?.map(\.archived), [false, true])
        XCTAssertEqual(projects.project("g")?.session.status, .running)
        XCTAssertEqual(projects.project("g")?.session.trusted, true)
        XCTAssertEqual(projects.project("s")?.session.name, "Old", "its chat has a name before its first message")

        let relaunched = ProjectStore(storage: storage) { _ in true }
        XCTAssertEqual(relaunched.project("g")?.todos.map(\.text), ["water it"])
        XCTAssertEqual(relaunched.project("g")?.session.status, .cold)
        XCTAssertEqual(relaunched.project("g")?.live, false)
        XCTAssertEqual(relaunched.project("s")?.session.name, "Old")
    }

    func testAChangeStaysWithItsProjectAndTheDaemonHasTheLastWord() throws {
        var sent: [JSON] = []
        var online = true
        let projects = try store(MemoryStorage()) { command in
            if online { sent.append(command.frame(commandId: "c")) }
            return online
        }
        XCTAssertTrue(projects.change(.add("weed"), in: "g"))
        XCTAssertTrue(projects.setArchived("g", true))
        XCTAssertTrue(projects.create("new", name: "Book", cwd: "/b", trust: true))
        XCTAssertEqual(projects.all?.map(\.todos.count), [2, 0])
        XCTAssertEqual(projects.project("g")?.archived, true)
        XCTAssertEqual(sent, [
            ["v": 2, "commandId": "c", "type": "todos_change", "projectId": "g", "change": ["add": ["weed"]]],
            ["v": 2, "commandId": "c", "type": "project_update", "projectId": "g", "archived": true],
            ["v": 2, "commandId": "c", "type": "project_create", "projectId": "new", "name": "Book", "cwd": "/b", "trustProject": true],
        ])
        projects.onFrame(try ServerFrame(text: frame))
        XCTAssertEqual(projects.project("g")?.archived, false, "refused")
        online = false
        XCTAssertFalse(projects.setArchived("g", true))
        XCTAssertEqual(projects.project("g")?.archived, false, "what could not be sent did not happen")
    }

    func testTheProjectsTabGoesBackToTheChatItWasLeftOnWhileThatProjectIsInUse() throws {
        let projects = try store(MemoryStorage())
        var left = ProjectLeftOpen()
        XCTAssertEqual(left.comeBack(to: projects.all), [], "never left")
        left.leave(["g"])
        XCTAssertEqual(left.comeBack(to: projects.all), ["g"])
        XCTAssertEqual(left.comeBack(to: projects.all), [], "only once")
        left.leave(["g"])
        left.leave([])
        XCTAssertEqual(left.comeBack(to: projects.all), [], "left on the list since")
        left.leave(["g"])
        XCTAssertTrue(projects.setArchived("g", true))
        XCTAssertEqual(left.comeBack(to: projects.all), [], "put away meanwhile")
        left.leave(["gone"])
        XCTAssertEqual(left.comeBack(to: projects.all), [])
        left.leave(["g"])
        XCTAssertEqual(left.comeBack(to: nil), [], "a machine that keeps none")
    }

    func testAQuestionIsNotReplacedByLaterNewsOfItsChat() throws {
        var alerts = PilotAlerts()
        func news(_ at: Double, tag: String?) throws -> SessionAlert? {
            var alert: [String: JSON] = ["text": "news", "at": .number(at)]
            if let tag { alert["tag"] = .string(tag) }
            let pilot = try XCTUnwrap(Pilot(json: ["sessionId": "p", "cwd": "/", "alert": .object(alert)]))
            return alerts.update(pilot, watching: nil)
        }
        XCTAssertNil(try news(1, tag: nil), "there before the app was")
        var shown: [SessionAlert] = []
        for (at, tag) in [(2.0, "session:p"), (3.0, "question:a:q1"), (4.0, "question:b:q1"), (5.0, "session:p")] {
            shown.append(try XCTUnwrap(try news(at, tag: tag)))
        }
        XCTAssertEqual(shown.map(\.id), ["session:p", "question:a:q1", "question:b:q1", "session:p"])
        XCTAssertEqual(Set(shown.map(\.sessionId)), ["p"], "a click opens the chat, whatever the notification's id")
        XCTAssertEqual(try news(6, tag: nil)?.id, "p", "an older daemon")
    }

    func testAProjectsNewsComesInItsNameAndOnlyOnce() throws {
        var project = try XCTUnwrap(try store(MemoryStorage()).project("g"))
        var alerts = PilotAlerts()
        XCTAssertNil(alerts.update(project, watching: nil), "there before the app was")
        project.alert = Pilot.Alert(text: "store is asking you: Which?", at: 6)
        XCTAssertEqual(alerts.update(project, watching: nil), SessionAlert(sessionId: "g", title: "Garden", body: "store is asking you: Which?"))
        XCTAssertNil(alerts.update(project, watching: nil))
    }

    func testWhatPilotPassesOnReadsAsItsWords() {
        let text = "<pios-pilot-message from=\"pilot\">\nwater it\n\n<b>today</b>\n</pios-pilot-message>"
        XCTAssertEqual(pilotMessage(text), "water it\n\n<b>today</b>")
        XCTAssertTrue(isDaemonReport(text))
        XCTAssertNil(pilotMessage("water it"))
    }
}
