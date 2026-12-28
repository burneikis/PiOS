import XCTest
@testable import PiOSCore

final class ReplyTests: XCTestCase {
    private let text = """
    <pios-reply entry="ab12" number="42" from="session">
    The user is replying to #42 in this chat, which came from a session on 2026-12-26 14:03. chat_history with around=42 reads what was said there.
    It said:
    s1 "x" done: fine
    It said:
    more
    </pios-reply>

    why?

    </pios-reply> stays
    """

    private func message(_ role: String, _ content: JSON) throws -> AgentMessage {
        try XCTUnwrap(AgentMessage(json: ["role": .string(role), "content": content]))
    }

    func testAReplyReadsBackAsWhatItAnswersAndItsOwnWords() throws {
        let reply = try XCTUnwrap(MessageReply(text: text))
        XCTAssertEqual(reply.to, ReplyTarget(entryId: "ab12", from: .session, text: "s1 \"x\" done: fine\nIt said:\nmore"))
        XCTAssertEqual(reply.number, 42)
        XCTAssertEqual(reply.text, "why?\n\n</pios-reply> stays")
        XCTAssertEqual(typedText(text), reply.text)
        XCTAssertFalse(isDaemonReport(text), "the user can take it back to edit")
        XCTAssertNil(MessageReply(text: "<pios-reply is what I typed"))
        XCTAssertEqual(typedText("water it"), "water it")
    }

    func testAMessageIsQuotedByItsWords() throws {
        let reply = try message("user", .string(text))
        XCTAssertEqual(ReplyTarget(reply, entryId: "e")?.text, "why?\n\n</pios-reply> stays", "not with its own quote")
        XCTAssertNil(ReplyTarget(reply, entryId: nil), "not on disk yet")
        let passedOn = try message("user", "<pios-pilot-message from=\"pilot\">\nwater it\n</pios-pilot-message>")
        XCTAssertEqual(ReplyTarget(passedOn, entryId: "e"), ReplyTarget(entryId: "e", from: .pilot, text: "water it"))
        let result = try message("user", "<pios-session handle=\"s3\" name=\"x\" status=\"done\" duration=\"1s\">\nh\nIts last answer:\nok\n</pios-session>")
        XCTAssertEqual(ReplyTarget(result, entryId: "e"), ReplyTarget(entryId: "e", from: .session, text: "s3 \"x\" done: ok"))
        let silent = try message("assistant", [["type": "toolCall", "id": "t", "name": "todos", "arguments": [:]]])
        XCTAssertNil(ReplyTarget(silent, entryId: "e"))
        XCTAssertEqual(ReplyTarget(entryId: "e", from: .agent, text: "## Done\n> **All** `green`\n\nnow").line, "Done All green now")
    }

    func testAPromptSaysWhatItRepliesTo() {
        func frame(_ replyTo: String?) -> JSON {
            ClientCommand.prompt(
                sessionId: "s", messageId: "m", text: "hi", images: [], replyTo: replyTo, streamingBehavior: nil, create: nil
            ).frame(commandId: "c")
        }
        XCTAssertEqual(frame("ab12")["replyTo"], "ab12")
        XCTAssertNil(frame(nil)["replyTo"])
    }

    func testAnOutboxFromBeforeRepliesStillReads() throws {
        let old = #"{"messageId":"m","commandId":"c","sessionId":"s","text":"hi","images":[],"createdAt":1,"attempts":0,"status":"queued"}"#
        let entry = try JSONDecoder().decode(OutboxEntry.self, from: Data(old.utf8))
        XCTAssertNil(entry.replyTo)
    }

    func testASteeringChatShowsWordsAndCardsAlone() throws {
        let looked = ToolCall(id: "a", name: "sessions_list", arguments: [:])
        let listed = ToolCall(id: "b", name: "sessions_list", arguments: [:])
        let tools = [
            "a": ToolExecution(toolCallId: "a", toolName: "sessions_list", result: ["content": [], "details": [:]]),
            "b": ToolExecution(toolCallId: "b", toolName: "sessions_list", result: ["content": [], "details": ["sessions": []]]),
        ]
        let parts: [ContentPart] = [
            .thinking("hm"), .text(" \n"), .text("Done."), .toolCall(looked), .toolCall(listed),
            .toolCall(ToolCall(id: "c", name: "chat_history", arguments: [:])), .toolCall(ToolCall(id: "d", name: "ask_user", arguments: [:])),
        ]
        XCTAssertEqual(parts.map { $0.showsInSteeringChat(tools) }, [false, false, true, false, true, false, true])
    }
}
