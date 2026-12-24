import PiOSCore
import SwiftUI

struct DialogAnswer {
    var value: String?
    var confirmed: Bool?
    var cancelled: Bool?
}

/// An extension dialog rendered natively. The agent is blocked until it is
/// answered here, on another device, or by the daemon's deadline.
///
/// Later, or a swipe down, closes it without answering, so the reader can
/// go back to the transcript or another session and answer from the banner
/// it leaves behind. Don't answer declines it, and the agent carries on.
struct DialogSheet: View {
    let request: ExtensionUiRequest
    let answer: (DialogAnswer) -> Void
    let later: () -> Void
    @State private var text = ""

    var body: some View {
        let title = request.title.map(stripAnsi) ?? "Extension"
        // A short title fits the bar; a question is the point of its sheet,
        // so a long one wraps in the sheet instead of being cut off there.
        let long = title.count > 28
        NavigationStack {
            Form {
                if long {
                    Section {
                        Text(title)
                            .font(.headline)
                            .foregroundStyle(Theme.text)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                if let message = request.message, !message.isEmpty {
                    Section { Text(stripAnsi(message)).textSelection(.enabled) }
                }
                switch request.method {
                case .select:
                    Section {
                        ForEach(request.choices, id: \.self) { option in
                            Button(stripAnsi(option)) { answer(DialogAnswer(value: option)) }.rowButton()
                        }
                    }
                    if request.takesOther {
                        let blank = text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        Section {
                            TextField("Other", text: $text)
                                .onSubmit { if !blank { answer(DialogAnswer(value: text)) } }
                            Button("Submit") { answer(DialogAnswer(value: text)) }
                                .disabled(blank)
                        }
                    }
                case .confirm:
                    Section {
                        Button("Yes") { answer(DialogAnswer(confirmed: true)) }
                        Button("No", role: .destructive) { answer(DialogAnswer(confirmed: false)) }
                    }
                case .input:
                    Section {
                        TextField(request.placeholder ?? "", text: $text)
                            .onSubmit { answer(DialogAnswer(value: text)) }
                        Button("Submit") { answer(DialogAnswer(value: text)) }
                    }
                case .editor:
                    Section {
                        TextEditor(text: $text)
                            .font(.system(.body, design: .monospaced))
                            .frame(minHeight: 240)
                        Button("Submit") { answer(DialogAnswer(value: text)) }
                    }
                default:
                    EmptyView()
                }
                Section {
                    Button("Don't answer", role: .destructive) { answer(DialogAnswer(cancelled: true)) }
                }
            }
            .themedList()
            .navigationTitle(long ? "" : title)
            .inlineTitle()
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Later") { later() }
                }
            }
        }
        .presentationDetents(request.method == .editor ? [.large] : [.medium, .large])
        .sheetSize(width: 480, height: request.method == .editor ? 520 : 420)
        .onAppear { text = request.prefill ?? "" }
    }
}
