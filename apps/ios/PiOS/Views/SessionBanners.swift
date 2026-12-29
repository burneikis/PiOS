import PiOSCore
import SwiftUI

/// Everything the user has to know that is not a message, as status lines
/// above the composer. Nothing is swallowed: a failed extension, a retry or
/// a compaction all change what the agent does next.
struct SessionBanners: View {
    let sessionId: String
    let view: SessionView
    let summary: SessionSummary?
    @Environment(AppModel.self) private var model
    @State private var errorsDismissed = 0

    var body: some View {
        VStack(spacing: 0) {
            ConnectionBanner(spacing: gap)
            // A question put off here: the agent is still stopped on it.
            Fold(item: view.dialogs.first(where: { $0.questions == nil }).flatMap { model.laterDialogs.contains($0.id) ? $0 : nil }) { waiting in
                StatusLine(text: "Question waiting: \(waiting.title.map(stripAnsi) ?? "Extension")", tone: .warn) {
                    Button("Answer") { model.bringBack(dialog: waiting.id) }
                }
                .padding(.bottom, gap)
            }
            Fold(open: summary?.trusted == false) {
                StatusLine(text: "Untrusted directory: project extensions and settings are not loaded.", tone: .warn) {
                    Button("Trust") { model.client.setSessionTrust(sessionId, true) }
                }
                .padding(.bottom, gap)
            }
            Fold(item: view.status.retry) { retry in
                StatusLine(text: retryText("Provider error, retrying", retry), tone: .warn) {
                    Button("Stop") { model.client.interrupt(sessionId) }
                }
                .padding(.bottom, gap)
            }
            Fold(item: view.status.summarizationRetry) { retry in
                StatusLine(text: retryText("Summary failed, retrying", retry), tone: .warn) {
                    Button("Stop") { model.client.interrupt(sessionId) }
                }
                .padding(.bottom, gap)
            }
            Fold(item: view.status.compaction) { reason in
                StatusLine(text: "Compacting context (\(reason))...") {
                    Button("Stop") { model.client.interrupt(sessionId) }
                }
                .padding(.bottom, gap)
            }
            Fold(open: summary?.status == .crashed) {
                StatusLine(text: "The agent crashed. The next prompt restarts it.", tone: .error).padding(.bottom, gap)
            }
            FoldList(errors) { failure in
                StatusLine(text: extensionErrorText(failure.error), tone: .error) {
                    Button { errorsDismissed = view.status.extensionErrors.count } label: { Image(systemName: "xmark") }
                }
                .padding(.bottom, gap)
            }
            FoldList(view.notices) { notice in
                StatusLine(text: notice.message, tone: notice.type == "error" ? .error : notice.type == "warning" ? .warn : .muted) {
                    Button { model.client.sessions.dismissNotice(sessionId, notice.id) } label: { Image(systemName: "xmark") }
                }
                .padding(.bottom, gap)
            }
            Fold(open: !view.steering.isEmpty || !view.followUp.isEmpty) {
                QueueView(steering: view.steering, followUp: view.followUp) { model.client.dequeue(sessionId) }
                    .padding(.bottom, gap)
            }
        }
        // Each line brings the room under it, so it takes that along as it goes.
        .padding(.bottom, -gap)
    }

    private let gap: CGFloat = 6

    /// The last few not dismissed, each by its place among all of them.
    private var errors: [Failure] {
        view.status.extensionErrors.enumerated().map { Failure(id: $0.offset, error: $0.element) }
            .dropFirst(errorsDismissed).suffix(3)
    }

    private struct Failure: Identifiable {
        let id: Int
        let error: ExtensionError
    }

    private func retryText(_ prefix: String, _ retry: RetryStatus) -> String {
        let attempt = retry.maxAttempts.map { "\(retry.attempt)/\($0)" } ?? "\(retry.attempt)"
        let reason = retry.error.map { ": \(readableError($0))" } ?? ""
        return "\(prefix) (attempt \(attempt))\(reason)"
    }

    private func extensionErrorText(_ error: ExtensionError) -> String {
        let source = error.extensionPath.map { ($0 as NSString).lastPathComponent } ?? error.event ?? "extension"
        return "\(source): \(error.error)"
    }
}

/// Pending steering and follow-ups, quiet and in order.
struct QueueView: View {
    let steering: [String]
    let followUp: [String]
    /// Takes every typed message back into the composer, as pi's dequeue
    /// does. Reports to the agent stay queued.
    let onEdit: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(steering.enumerated()), id: \.offset) { _, text in
                    Label(typedText(text), systemImage: "arrow.turn.down.right").lineLimit(1)
                }
                ForEach(Array(followUp.enumerated()), id: \.offset) { _, text in
                    Label(typedText(text), systemImage: "text.append").lineLimit(1)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if !(steering + followUp).allSatisfy(isDaemonReport) {
                Button("Edit", action: onEdit)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(Theme.accent)
                    .buttonStyle(.plain)
            }
        }
        .font(.system(size: 12))
        .foregroundStyle(Theme.muted)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .glassSurface(cornerRadius: 10)
    }
}
