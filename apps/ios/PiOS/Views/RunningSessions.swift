import PiOSCore
import SwiftUI

/// Two bubbles in the toolbar of a project's chat while any of its tasks,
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
                Image(systemName: "bubble.left.and.bubble.right")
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
            Section {
                ForEach(RunningSession.under(chatId, in: model.subSessions)) { running in
                    RunningSessionRow(running: running) {
                        dismiss()
                        model.open(running.id)
                    }
                    .listRowBackground(Theme.panel)
                }
            } footer: {
                Text("Stopping a session also stops its background jobs and the sessions it started.").foregroundStyle(Theme.muted)
            }
        }
        .themedList()
        .navigationTitle("Running sessions")
        .inlineTitle()
        .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
    }
}

private struct RunningSessionRow: View {
    let running: RunningSession
    let open: () -> Void
    @Environment(AppModel.self) private var model
    /// It takes a moment to wind down, and the row stays until it has.
    @State private var stopping = false

    var body: some View {
        HStack(spacing: 10) {
            // Styled, both of them, or a tap anywhere in the row presses both.
            Button(action: open) {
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
            .buttonStyle(.plain)
            .accessibilityHint("Opens it")
            Button(stopping ? "Stopping" : "Stop") { stopping = model.client.stopSession(running.id) }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(stopping)
                .accessibilityLabel("Stop \(running.session.name)")
        }
    }
}
