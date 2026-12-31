import XCTest
@testable import PiOSCore

final class JobTests: XCTestCase {
    func testTheJobListArrivesOnThisDevicesClock() throws {
        let now = Date().timeIntervalSince1970 * 1000
        let daemon = now - 60_000
        let frame = try ServerFrame(text: """
        {"v":2,"type":"jobs","now":\(daemon),"jobs":[{"jobId":"j1","sessionId":"s1","command":"pnpm test","status":"running","startedAt":\(daemon - 5_000),"tail":["a","b"]},{"jobId":"j0","sessionId":"s1","command":"ls","status":"timed_out","startedAt":1,"endedAt":2}]}
        """)
        guard case let .jobs(jobs) = frame.body else { return XCTFail("not a jobs frame") }
        XCTAssertEqual(jobs.map(\.jobId), ["j1", "j0"])
        XCTAssertEqual(jobs[0].tail, ["a", "b"])
        XCTAssertEqual(jobs[1].status, .timedOut)
        XCTAssertEqual(now - jobs[0].startedAt, 5_000, accuracy: 1_000)
    }

    func testAChatsJobsAreThoseOfItsTasksAndWhatTheyStarted() throws {
        func frame(_ body: String) throws -> ServerFrame { try ServerFrame(text: #"{"v":2,"now":0,\#(body)}"#) }
        func job(_ id: String, _ session: String, _ at: Int, _ status: String = "running") -> String {
            #"{"jobId":"\#(id)","sessionId":"\#(session)","command":"\#(id)","status":"\#(status)","startedAt":\#(at)}"#
        }
        func sub(_ id: String, _ parent: String) -> String {
            #"{"sessionId":"\#(id)","parentId":"\#(parent)","handle":"s1","name":"\#(id)","status":"done","startedAt":1}"#
        }
        let rows = [job("old", "task", 1), job("ended", "part", 5, "done"), job("parts", "part", 3), job("elsewhere", "other", 4)]
        guard case let .jobs(jobs) = try frame(#""type":"jobs","jobs":[\#(rows.joined(separator: ","))]"#).body,
              case let .subSessions(sessions) = try frame(
                  #""type":"sub_sessions","sessions":[\#(sub("task", "garden")),\#(sub("part", "task")),\#(sub("other", "pilot"))]"#
              ).body
        else { return XCTFail("not the frames") }
        let listed = ListedJob.under("garden", in: jobs, sessions: sessions)
        XCTAssertEqual(ListedJob.shown(listed).map { "\($0.id) \($0.session ?? "")" }, ["parts part", "old task", "ended part"])
        XCTAssertEqual(ListedJob.shown(listed, limit: 1).map(\.id), ["parts", "old"], "none that runs is left out")
        XCTAssertEqual(ListedJob.of("task", in: jobs).map(\.id), ["old"])
    }

    func testStopRidesOnTheSocket() {
        let frame = ClientCommand.jobStop(jobId: "j1").frame(commandId: "c")
        XCTAssertEqual(frame["type"], "job_stop")
        XCTAssertEqual(frame["jobId"], "j1")
        let session = ClientCommand.sessionStop(sessionId: "s1").frame(commandId: "c")
        XCTAssertEqual(session["type"], "session_stop")
        XCTAssertEqual(session["sessionId"], "s1")
    }

    func testAResultMessageReadsBackAsAResult() throws {
        let text = """
        <pios-job id="j1" status="failed" exit="1" duration="4m 12s">
        Background job j1 failed with exit code 1 after 4m 12s: pnpm test
        Full log: /data/jobs/j1.log
        Last 2 lines:
        ✗ one
          boom
        </pios-job>
        """
        let result = try XCTUnwrap(JobResult(text: text))
        XCTAssertEqual(result.jobId, "j1")
        XCTAssertEqual(result.status, .failed)
        XCTAssertEqual(result.exitCode, 1)
        XCTAssertEqual(result.command, "pnpm test")
        XCTAssertEqual(result.tail, ["✗ one", "  boom"])
        XCTAssertEqual(result.statusText, "job failed · exit 1")
        XCTAssertNil(JobResult(text: "hello"))

        let multi = """
        <pios-job id="j2" status="done" duration="2s">
        Background job j2 finished after 2s: for f in a b; do
          echo $f
        done
        Full log: /tmp/j2.log
        Last 2 lines:
        a
        b
        </pios-job>
        """
        let looped = try XCTUnwrap(JobResult(text: multi))
        XCTAssertEqual(looped.command, "for f in a b; do\n  echo $f\ndone")
        XCTAssertEqual(looped.tail, ["a", "b"])

        // The daemon's own words inside a command end neither it nor the output.
        let lookalike = "cat <<E\nFull log: x\nLast words\nLast 5 lines:\nE"
        let head = "<pios-job id=\"j3\" status=\"done\" duration=\"2s\">\nBackground job j3 finished after 2s: "
        let quoted = try XCTUnwrap(JobResult(
            text: head + lookalike + "\nFull log: /tmp/j3.log\nLast 2 lines:\na\nFull log: y\n</pios-job>"
        ))
        XCTAssertEqual(quoted.command, lookalike)
        XCTAssertEqual(quoted.tail, ["a", "Full log: y"])
        let silent = try XCTUnwrap(JobResult(text: head + lookalike + "\nFull log: /tmp/j3.log\n</pios-job>"))
        XCTAssertEqual(silent.command, lookalike)
        XCTAssertEqual(silent.tail, [])
        XCTAssertTrue(isDaemonReport(text))
        XCTAssertFalse(isDaemonReport("hello"))
    }
}
