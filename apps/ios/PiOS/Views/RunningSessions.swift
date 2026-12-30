import PiOSCore
import SwiftUI

/// Stacked cards in the toolbar of a project's chat while any of its tasks,
/// or what they started, is at work; opens the list of them. Drawn as the
/// background jobs beside it are.
struct SessionsChip: View {
    let chatId: String
    @Environment(AppModel.self) private var model
    @State private var showing = false

    var body: some View {
        let running = RunningSession.under(chatId, in: model.subSessions).count
        if running > 0 {
            let label = running == 1 ? "1 session running" : "\(running) sessions running"
            Button { showing = true } label: {
                Image(systemName: "square.stack")
                    .overlay(alignment: .topTrailing) { CountBadge(count: running).offset(x: 7, y: -6) }
            }
            .help(label)
            .accessibilityLabel(label)
            .sheet(isPresented: $showing) {
                NavigationStack { SessionsSheet(chatId: chatId) }
                    .presentationDetents([.medium, .large]).sheetSize(width: 460, height: 420)
            }
        }
    }
}

private struct SessionsSheet: View {
    let chatId: String
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        List {
            ForEach(RunningSession.under(chatId, in: model.subSessions)) { running in
                Button {
                    dismiss()
                    model.open(running.id)
                } label: {
                    HStack(spacing: 10) {
                        Group {
                            if running.session.waiting { NewsDot() } else { JobDot() }
                        }
                        .frame(width: 16)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(running.session.name).font(.system(size: 15)).foregroundStyle(Theme.text)
                            TimelineView(.periodic(from: .now, by: 1)) { context in
                                Text(running.about(elapsed: clock(context.date.timeIntervalSince1970 * 1000 - running.session.startedAt)))
                                    .font(.system(size: 12).monospacedDigit())
                                    .foregroundStyle(Theme.muted)
                            }
                        }
                        .lineLimit(1)
                        Spacer(minLength: 4)
                    }
                    .contentShape(Rectangle())
                }
                .rowButton()
                .accessibilityHint("Opens it")
                .listRowBackground(Theme.panel)
            }
        }
        .themedList()
        .navigationTitle("Running sessions")
        .inlineTitle()
        .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
    }
}
