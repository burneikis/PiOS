import XCTest
@testable import PiOSCore

final class QuestionTests: XCTestCase {
    private let placeholder = #"pios-questions:{"questions":[{"question":"Which store?","options":["Redis","SQLite"," "]},{"question":"Platforms?","options":["macOS","Linux"],"multi":true},{"question":"Anything else?"}]}"#

    func testAnInputWithTheMarkerIsACard() {
        let questions = QuestionCard.questions(placeholder: placeholder)
        XCTAssertEqual(questions, [
            AskQuestion(question: "Which store?", options: ["Redis", "SQLite"]),
            AskQuestion(question: "Platforms?", options: ["macOS", "Linux"], multi: true),
            AskQuestion(question: "Anything else?"),
        ])
    }

    func testAnyOtherDialogIsNot() {
        XCTAssertNil(QuestionCard.questions(placeholder: "Type here"))
        XCTAssertNil(QuestionCard.questions(placeholder: nil))
        XCTAssertNil(QuestionCard.questions(placeholder: "pios-questions:{oops"))
        XCTAssertNil(QuestionCard.questions(placeholder: #"pios-questions:{"questions":[]}"#))
    }

    func testAnswersGoBackInTheFormTheHarnessReads() {
        let value = QuestionCard.encode([
            QuestionAnswer(picks: ["Redis"]),
            QuestionAnswer(picks: ["macOS"], text: " FreeBSD "),
            QuestionAnswer(text: "   "),
        ])
        XCTAssertEqual(value, #"pios-answers:{"answers":[{"picks":["Redis"]},{"picks":["macOS"],"text":"FreeBSD"},null]}"#)
    }

    func testASingleChoiceKeepsOnePickAndTypingReplacesIt() {
        var draft = QuestionDraft(count: 1)
        draft.pick("Redis", at: 0, multi: false)
        draft.pick("SQLite", at: 0, multi: false)
        XCTAssertEqual(draft.answers[0], QuestionAnswer(picks: ["SQLite"]))
        draft.type("in memory", at: 0, multi: false)
        XCTAssertEqual(draft.answers[0], QuestionAnswer(picks: [], text: "in memory"))
        draft.pick("Redis", at: 0, multi: false)
        XCTAssertEqual(draft.answers[0], QuestionAnswer(picks: ["Redis"]))
    }

    func testAMultiChoiceTakesAnyNumberOfPicksAndATypedOne() {
        var draft = QuestionDraft(count: 2)
        for option in ["macOS", "Linux", "iOS", "Android"] { draft.pick(option, at: 1, multi: true) }
        draft.pick("Linux", at: 1, multi: true)
        draft.type("FreeBSD", at: 1, multi: true)
        XCTAssertEqual(draft.answers[1], QuestionAnswer(picks: ["macOS", "iOS", "Android"], text: "FreeBSD"))
        XCTAssertEqual(draft.answeredCount, 1)
        XCTAssertEqual(draft.answers[1]?.summary, #"macOS, iOS, Android, Other: "FreeBSD""#)
    }
}
