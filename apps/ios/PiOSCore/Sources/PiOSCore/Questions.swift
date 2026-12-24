import Foundation

/// Several questions asked at once by pios's `ask_user`, shown as a card in
/// the chat. They travel as one `input` dialog: the questions ride in its
/// placeholder after a marker, and the answers go back in its value after
/// another. The web client reads the same markers.
public struct AskQuestion: Hashable, Sendable {
    public var question: String
    public var options: [String]
    /// Several options may be picked.
    public var multi: Bool

    public init(question: String, options: [String] = [], multi: Bool = false) {
        self.question = question
        self.options = options
        self.multi = multi
    }
}

/// One question's answer: options picked and text typed.
public struct QuestionAnswer: Hashable, Sendable {
    public var picks: [String]
    public var text: String

    public init(picks: [String] = [], text: String = "") {
        self.picks = picks
        self.text = text
    }

    public var isAnswered: Bool { !picks.isEmpty || !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    /// One line, as the check before sending and the model both read it.
    public var summary: String? {
        guard isAnswered else { return nil }
        var parts = picks
        let typed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !typed.isEmpty { parts.append(picks.isEmpty ? "\"\(typed)\"" : "Other: \"\(typed)\"") }
        return parts.joined(separator: ", ")
    }
}

public enum QuestionCard {
    public static let questionsMarker = "pios-questions:"
    public static let answersMarker = "pios-answers:"
    public static let maxQuestions = 5

    /// The questions of an `ask_user` card, or nil for any other dialog.
    public static func questions(placeholder: String?) -> [AskQuestion]? {
        guard let placeholder, placeholder.hasPrefix(questionsMarker),
              let data = String(placeholder.dropFirst(questionsMarker.count)).data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let list = object["questions"] as? [Any], !list.isEmpty
        else { return nil }
        var questions: [AskQuestion] = []
        for raw in list.prefix(maxQuestions) {
            guard let item = raw as? [String: Any], let question = item["question"] as? String,
                  !question.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            else { return nil }
            let options = (item["options"] as? [Any] ?? []).compactMap { $0 as? String }
                .filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
            questions.append(AskQuestion(question: question, options: options, multi: item["multi"] as? Bool ?? false))
        }
        return questions
    }

    /// What Send hands over. A question left blank goes as skipped.
    public static func encode(_ answers: [QuestionAnswer?]) -> String {
        let list: [Any] = answers.map { answer -> Any in
            guard let answer, answer.isAnswered else { return NSNull() }
            var item: [String: Any] = ["picks": answer.picks]
            let typed = answer.text.trimmingCharacters(in: .whitespacesAndNewlines)
            if !typed.isEmpty { item["text"] = typed }
            return item
        }
        let data = (try? JSONSerialization.data(withJSONObject: ["answers": list], options: [.sortedKeys])) ?? Data("{\"answers\":[]}".utf8)
        return answersMarker + (String(data: data, encoding: .utf8) ?? "{\"answers\":[]}")
    }
}

public extension ExtensionUiRequest {
    /// The questions when this is an `ask_user` card, shown in the chat rather than as a sheet.
    var questions: [AskQuestion]? {
        method == .input ? QuestionCard.questions(placeholder: placeholder) : nil
    }
}

/// Answers being written on a card, kept until Send so leaving the chat keeps them.
public struct QuestionDraft: Hashable, Sendable {
    /// The question on screen; one past the last is the check before sending.
    public var step: Int
    public var answers: [QuestionAnswer?]

    public init(count: Int) {
        step = 0
        answers = Array(repeating: nil, count: count)
    }

    /// Picks an option: alone on a single choice, toggled on a multi one.
    /// On a single choice it replaces anything typed.
    public mutating func pick(_ option: String, at index: Int, multi: Bool) {
        guard answers.indices.contains(index) else { return }
        var answer = answers[index] ?? QuestionAnswer()
        if multi {
            if let at = answer.picks.firstIndex(of: option) { answer.picks.remove(at: at) } else { answer.picks.append(option) }
        } else {
            answer = QuestionAnswer(picks: [option])
        }
        answers[index] = answer
    }

    /// Types an answer of your own: beside the picks on a multi choice,
    /// instead of a pick otherwise.
    public mutating func type(_ text: String, at index: Int, multi: Bool) {
        guard answers.indices.contains(index) else { return }
        var answer = answers[index] ?? QuestionAnswer()
        answer.text = text
        if !multi, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { answer.picks = [] }
        answers[index] = answer
    }

    public var answeredCount: Int { answers.filter { $0?.isAnswered == true }.count }
}
