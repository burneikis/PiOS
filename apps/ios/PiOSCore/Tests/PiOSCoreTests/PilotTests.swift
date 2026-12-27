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

    func testAPauseIsMarkedOnlyWhenItSaysSomething() {
        let at = 1_000_000.0
        XCTAssertNil(gapText(from: at, to: at + 4 * 60_000))
        XCTAssertNil(gapText(from: nil, to: at))
        XCTAssertEqual(gapText(from: at, to: at + 8 * 60_000), "8 minutes later")
        XCTAssertEqual(gapText(from: at, to: at + 61 * 60_000), "an hour later")
        XCTAssertEqual(gapText(from: at, to: at + 26 * 3_600_000), "a day later")
    }

    func testASessionIsLeftToPilotUntilPilotHasHadItsAnswer() {
        XCTAssertTrue(pilotSpeaks(for: "c", pilotId: "p", subs: [sub("running")], now: 0))
        let done = sub("done", endedAt: 10_000)
        XCTAssertTrue(pilotSpeaks(for: "c", pilotId: "p", subs: [done], now: 11_000))
        XCTAssertFalse(pilotSpeaks(for: "c", pilotId: "p", subs: [done], now: 60_000), "a later turn is the user's own")
        XCTAssertFalse(pilotSpeaks(for: "c", pilotId: "other", subs: [sub("running")], now: 0))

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
