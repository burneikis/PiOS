import PiOSCore
import SwiftUI

/// `ask_user`'s questions, as a card in the chat.
///
/// One question at a time in a paged `TabView` (on a Mac, which has none,
/// the page alone) at one height, so the
/// transcript doesn't move while you swipe through them; a long list scrolls
/// inside its page. Every question with options also takes an answer of your
/// own, typed in the card. The composer stays for steering.
struct QuestionCardView: View {
    let request: ExtensionUiRequest
    let questions: [AskQuestion]
    /// Set when it is another session's question, shown in pilot's chat.
    var asker: Asker?
    let send: (String) -> Void
    let decline: () -> Void
    @Environment(AppModel.self) private var model

    /// Who asks, and the way there.
    struct Asker {
        var name: String
        var open: () -> Void
    }

    /// Room for a question and four rows.
    static let bodyHeight: CGFloat = 228

    private var draft: QuestionDraft { model.questionDraft(request.id, count: questions.count) }
    private var single: Bool { questions.count == 1 }
    /// The last page: the check before sending, or the only question.
    private var last: Int { single ? 0 : questions.count }
    private var step: Int { min(draft.step, last) }

    var body: some View {
        VStack(spacing: 0) {
            header
            #if os(macOS)
            Group { if !single, step == last { review } else { page(step) } }
                .id(step)
                .frame(height: Self.bodyHeight)
            #else
            TabView(selection: Binding(get: { step }, set: { value in update { $0.step = value } })) {
                ForEach(questions.indices, id: \.self) { index in
                    page(index).tag(index)
                }
                if !single {
                    review.tag(questions.count)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: .never))
            .frame(height: Self.bodyHeight)
            #endif
            if let asker { footer(asker) }
        }
        .background(Theme.panel, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Theme.line))
        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Questions from the agent")
    }

    // MARK: Header

    private var header: some View {
        HStack(spacing: 4) {
            Text(label)
                .font(.system(size: 13))
                .foregroundStyle(Theme.muted)
                .lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
            if !single {
                HStack(spacing: 0) {
                    ForEach(0...last, id: \.self) { index in
                        Button { go(index) } label: {
                            Capsule()
                                .fill(index == step ? Theme.text : Theme.line)
                                .frame(width: index == step ? 16 : 6, height: 6)
                                .frame(width: 22, height: 32)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(index == last ? "Check before sending" : "Question \(index + 1)")
                    }
                }
            }
            if single {
                // There is no check before sending to hold it, so it sits up here.
                Button("Don't answer") { decline() }
                    .font(.system(size: 13))
                    .foregroundStyle(Theme.muted)
                    .padding(.horizontal, 10)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                    .fixedSize()
                    .iconButton()
                Button("Send") { finish() }
                    .iconButton()
                    .font(.system(size: 15, weight: .semibold))
                    .disabled(draft.answeredCount == 0)
                    .padding(.horizontal, 10)
                    .frame(minHeight: 44)
            } else if step < last {
                Button(step == last - 1 ? "Review" : "Next") { go(step + 1) }
                    .iconButton()
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(Theme.text)
                    .padding(.horizontal, 10)
                    .frame(minHeight: 44)
            }
        }
        .padding(.leading, 14)
        .padding(.trailing, 4)
        .frame(height: 44)
        .animation(.snappy(duration: 0.18), value: step)
    }

    private func footer(_ asker: Asker) -> some View {
        HStack(spacing: 8) {
            Text("Your answer goes straight to \(asker.name).")
                .foregroundStyle(Theme.muted)
                .lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button("Open", action: asker.open)
                .iconButton()
                .foregroundStyle(Theme.link)
                .frame(minWidth: 44, minHeight: 40)
                .contentShape(Rectangle())
        }
        .font(.system(size: 13))
        .padding(.leading, 14)
        .padding(.trailing, 4)
        .overlay(alignment: .top) { Divider().overlay(Theme.line) }
    }

    private var label: String {
        if let asker, step == 0 { return "\(asker.name) asks" }
        if single { return "Question" }
        return step == last ? "Check before sending" : "Question \(step + 1) of \(questions.count)"
    }

    // MARK: A question

    private func page(_ index: Int) -> some View {
        let question = questions[index]
        let answer = draft.answers[index] ?? QuestionAnswer()
        return ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                (Text(stripAnsi(question.question)).font(.system(size: 15, weight: .semibold))
                    + Text(question.multi ? "  Pick any" : "").font(.system(size: 13)).foregroundColor(Theme.muted))
                    .foregroundStyle(Theme.text)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 14)
                    .padding(.bottom, 10)
                if question.options.isEmpty {
                    TextField("Type your answer", text: typed(index, multi: false), axis: .vertical)
                        .textFieldStyle(.plain)
                        .lineLimit(3...6)
                        .padding(10)
                        .background(Theme.bg, in: RoundedRectangle(cornerRadius: 10))
                        .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.line))
                        .padding(.horizontal, 14)
                    Text("Optional, leave it empty to skip")
                        .font(.system(size: 13))
                        .foregroundStyle(Theme.muted)
                        .padding(.horizontal, 14)
                        .padding(.top, 6)
                } else {
                    ForEach(question.options, id: \.self) { option in
                        Divider().overlay(Theme.line)
                        Button {
                            pick(option, at: index)
                        } label: {
                            HStack {
                                Text(stripAnsi(option))
                                    .foregroundStyle(Theme.text)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                if answer.picks.contains(option) {
                                    Image(systemName: "checkmark").foregroundStyle(Theme.link)
                                }
                            }
                            .font(.system(size: 16))
                            .padding(.horizontal, 14)
                            .frame(minHeight: 44)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(TapButtonStyle())
                        .accessibilityAddTraits(answer.picks.contains(option) ? .isSelected : [])
                    }
                    Divider().overlay(Theme.line)
                    HStack {
                        Image(systemName: "pencil").foregroundStyle(Theme.muted)
                        TextField("Other answer", text: typed(index, multi: question.multi))
                            .textFieldStyle(.plain)
                            .submitLabel(.next)
                            .onSubmit { go(index + 1) }
                        if !answer.text.trimmingCharacters(in: .whitespaces).isEmpty {
                            Image(systemName: "checkmark").foregroundStyle(Theme.link)
                        }
                    }
                    .font(.system(size: 16))
                    .padding(.horizontal, 14)
                    .frame(minHeight: 44)
                }
            }
            .padding(.top, 2)
            .padding(.bottom, 12)
        }
        .scrollBounceBehavior(.basedOnSize)
        .scrollDismissesKeyboard(.interactively)
    }

    // MARK: The check before sending

    private var review: some View {
        ScrollView {
            VStack(spacing: 0) {
                ForEach(questions.indices, id: \.self) { index in
                    if index > 0 { Divider().overlay(Theme.line) }
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(stripAnsi(questions[index].question))
                            .font(.system(size: 13))
                            .foregroundStyle(Theme.muted)
                            .lineLimit(1)
                            .frame(width: 96, alignment: .leading)
                        Text(draft.answers[index]?.summary ?? "Skipped")
                            .font(.system(size: 15))
                            .foregroundStyle(Theme.text)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        Button("Edit") { go(index) }
                            .iconButton()
                            .font(.system(size: 14))
                            .foregroundStyle(Theme.link)
                            .buttonStyle(TapButtonStyle())
                    }
                    .padding(.vertical, 12)
                }
                Button { finish() } label: {
                    Text(sendLabel)
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(Theme.onAccent)
                        .frame(maxWidth: .infinity, minHeight: 44)
                        .background(Theme.accent, in: Capsule())
                        .opacity(draft.answeredCount == 0 ? 0.4 : 1)
                }
                .buttonStyle(TapButtonStyle())
                .disabled(draft.answeredCount == 0)
                .padding(.top, 6)
                Button(role: .destructive) { decline() } label: {
                    Text("Don't answer")
                        .font(.system(size: 13))
                        .foregroundStyle(Theme.error)
                        .padding(.horizontal, 14)
                        .frame(minHeight: 36)
                }
                .iconButton()
                .buttonStyle(TapButtonStyle())
            }
            .padding(.horizontal, 14)
            .padding(.bottom, 12)
        }
        .scrollBounceBehavior(.basedOnSize)
    }

    private var sendLabel: String {
        let answered = draft.answeredCount
        return answered == questions.count ? "Send \(answered) answers" : "Send \(answered) of \(questions.count) answers"
    }

    // MARK: Changes

    private func update(_ change: (inout QuestionDraft) -> Void) {
        model.updateQuestionDraft(request.id, count: questions.count, change)
    }

    private func go(_ index: Int) {
        withAnimation(.snappy(duration: 0.25)) {
            update { $0.step = max(0, min(last, index)) }
        }
    }

    private func pick(_ option: String, at index: Int) {
        let multi = questions[index].multi
        update { $0.pick(option, at: index, multi: multi) }
        // A single choice is answered by the pick, so move on to the next one.
        if !multi, !single {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { go(index + 1) }
        }
    }

    private func typed(_ index: Int, multi: Bool) -> Binding<String> {
        Binding(
            get: { draft.answers[index]?.text ?? "" },
            set: { text in update { $0.type(text, at: index, multi: multi) } }
        )
    }

    private func finish() {
        send(QuestionCard.encode(draft.answers))
        model.forgetQuestionDraft(request.id)
    }
}

/// For buttons in the card's own scroll view. Nested in the transcript's, a
/// slow drag scrolls the list and still presses a standard button under the
/// finger; a tap fails as soon as the finger moves.
private struct TapButtonStyle: PrimitiveButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        #if os(macOS)
        // Dragging a mouse doesn't scroll, and a real button keeps the keyboard.
        Button(configuration).buttonStyle(.plain)
        #else
        configuration.label
            .contentShape(Rectangle())
            .onTapGesture { configuration.trigger() }
        #endif
    }
}
