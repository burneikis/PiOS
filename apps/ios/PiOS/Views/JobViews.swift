import PiOSCore
import SwiftUI

// Background jobs in the chat: the call that started one, the result that
// came back, and the chip that says one is still going. Kept short: a job
// runs beside the conversation, so its card shows the last few lines only.

/// A `bash_background` call: while its job runs, a live card with the latest
/// output and Stop; once it has ended, the plain tool row, since the result
/// shows where it came back.
struct BackgroundToolCard: View {
    let tool: ToolExecution
    let cwd: String?
    @Environment(AppModel.self) private var model

    var body: some View {
        if let id = tool.startedJobId, let job = model.jobs.first(where: { $0.jobId == id }), job.isRunning {
            RunningJobCard(job: job)
        } else {
            ToolCardView(tool: tool, cwd: cwd)
        }
    }
}

struct RunningJobCard: View {
    let job: BackgroundJob
    @Environment(AppModel.self) private var model
    @State private var open = false
    @State private var confirming = false
    @Environment(\.transcriptReader) private var reader

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                JobDot()
                // The command opens the card too, where it shows whole.
                Button {
                    TranscriptReader.toggle(reader) { open.toggle() }
                } label: {
                    Text(oneLine(job.command))
                        .font(Theme.mono(13))
                        .foregroundStyle(Theme.text)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityHint(open ? "Hides the full command" : "Shows the full command")
                TimelineView(.periodic(from: .now, by: 1)) { context in
                    Text("in background · \(clock(context.date.timeIntervalSince1970 * 1000 - job.startedAt))")
                        .font(.system(size: 12).monospacedDigit())
                        .foregroundStyle(Theme.muted)
                        .lineLimit(1)
                }
                Button("Stop") { confirming = true }
                    .font(.system(size: 13))
                    .buttonStyle(.bordered)
                    .controlSize(.small)
            }
            .padding(.leading, 12)
            .padding(.trailing, 6)
            .frame(minHeight: 40)

            Fold(open: open) { FullCommand(command: job.command) }

            Button {
                TranscriptReader.toggle(reader) { open.toggle() }
            } label: {
                VStack(alignment: .leading, spacing: 0) {
                    if job.tail.isEmpty {
                        Text("No output yet")
                    }
                    TailLines(tail: job.tail, always: 3, open: open)
                }
                .font(Theme.mono(11.5))
                .foregroundStyle(Theme.muted)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .background(Theme.bg)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(open ? "Show less output" : "Show more output")
            .overlay(alignment: .top) { Divider().overlay(Theme.line) }
        }
        .background(Theme.panel, in: RoundedRectangle(cornerRadius: Theme.radius))
        .clipShape(RoundedRectangle(cornerRadius: Theme.radius))
        .overlay(RoundedRectangle(cornerRadius: Theme.radius).stroke(Theme.line))
        .confirmationDialog("Stop \(job.command)?", isPresented: $confirming, titleVisibility: .visible) {
            Button("Stop job", role: .destructive) { model.client.jobs.stop(job.jobId) }
            Button("Keep running", role: .cancel) {}
        } message: {
            Text("The agent is told you stopped it.")
        }
    }
}

/// A job's result, where it came back into the conversation. One row; a
/// failure also shows its last two lines, since that is usually the reason.
struct JobResultCard: View {
    let result: JobResult
    @State private var open = false
    @Environment(\.transcriptReader) private var reader

    var body: some View {
        let ok = result.status == .done
        VStack(alignment: .leading, spacing: 0) {
            Button {
                TranscriptReader.toggle(reader) { open.toggle() }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: ok ? "checkmark" : "xmark")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(ok ? Theme.ok : Theme.error)
                        .frame(width: 16)
                    Text(oneLine(result.command))
                        .font(Theme.mono(13))
                        .foregroundStyle(Theme.text)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    Text(result.statusText)
                        .font(.system(size: 12))
                        .foregroundStyle(ok ? Theme.ok : Theme.error)
                        .lineLimit(1)
                        .fixedSize()
                    Image(systemName: "chevron.right")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(Theme.muted)
                        .rotationEffect(.degrees(open ? 90 : 0))
                        .animation(Motion.move, value: open)
                }
                .padding(.horizontal, 12)
                .frame(minHeight: 40)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            Fold(open: open) { FullCommand(command: result.command) }
            Fold(open: !result.tail.isEmpty && (open || !ok)) {
                VStack(alignment: .leading, spacing: 0) {
                    TailLines(tail: result.tail, always: ok ? result.tail.count : 2, open: open)
                }
                .font(Theme.mono(11.5))
                .foregroundStyle(Theme.muted)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .background(Theme.bg)
                .overlay(alignment: .top) { Divider().overlay(Theme.line) }
            }
        }
        .background(Theme.panel, in: RoundedRectangle(cornerRadius: Theme.radius))
        .clipShape(RoundedRectangle(cornerRadius: Theme.radius))
        .overlay(RoundedRectangle(cornerRadius: Theme.radius).stroke(Theme.line))
    }
}

/// Two gears in the chat's toolbar while any job of this session runs, or in a
/// project's chat any job of its sessions, with how many; opens the list of them. A plain glyph like the
/// branch, file and terminal beside it, since the bar draws them all in one
/// glass pill and a pill of its own inside that reads as clutter.
struct JobsChip: View {
    let sessionId: String
    @Environment(AppModel.self) private var model
    @State private var showing = false

    var body: some View {
        let running = model.jobs(shownIn: sessionId).filter(\.job.isRunning).count
        if running > 0 {
            Button { showing = true } label: {
                Image(systemName: "gearshape.2")
                    .overlay(alignment: .topTrailing) { CountBadge(count: running).offset(x: 7, y: -6) }
            }
            .help(running == 1 ? "1 background job running" : "\(running) background jobs running")
            .accessibilityLabel(running == 1 ? "1 background job running" : "\(running) background jobs running")
            .sheet(isPresented: $showing) {
                NavigationStack { JobsSheet(sessionId: sessionId) }
                    .presentationDetents([.medium, .large]).sheetSize(width: 460, height: 420)
            }
        }
    }
}

struct JobsSheet: View {
    let sessionId: String
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        List {
            Section {
                ForEach(ListedJob.shown(model.jobs(shownIn: sessionId))) { listed in
                    let job = listed.job
                    HStack(spacing: 10) {
                        if job.isRunning {
                            JobDot()
                        } else {
                            Image(systemName: job.status == .done ? "checkmark" : "xmark")
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(job.status == .done ? Theme.ok : Theme.error)
                        }
                        VStack(alignment: .leading, spacing: 2) {
                            // The whole command here: the sheet has the room.
                            Text(job.command).font(Theme.mono(13)).foregroundStyle(Theme.text).lineLimit(6)
                                .textSelection(.enabled)
                            TimelineView(.periodic(from: .now, by: 1)) { context in
                                let state = meta(job, now: context.date.timeIntervalSince1970 * 1000)
                                Text([listed.session, state].compactMap { $0 }.joined(separator: " · "))
                                    .font(.system(size: 12).monospacedDigit())
                                    .foregroundStyle(Theme.muted)
                            }
                        }
                        Spacer(minLength: 4)
                        if job.isRunning {
                            Button("Stop") { model.client.jobs.stop(job.jobId) }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                        }
                    }
                    .listRowBackground(Theme.panel)
                }
            } footer: {
                Text("Stopping a job tells the agent it was stopped.").foregroundStyle(Theme.muted)
            }
        }
        .themedList()
        .navigationTitle("Background jobs")
        .inlineTitle()
        .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
    }

    private func meta(_ job: BackgroundJob, now: Double) -> String {
        if job.isRunning { return "running \(clock(now - job.startedAt))" }
        switch job.status {
        case .done: return "done · exit 0"
        case .failed: return "failed · exit \(job.exitCode.map(String.init) ?? "?")"
        case .stopped: return "stopped"
        case .timedOut: return "timed out"
        case .interrupted: return "stopped by a restart"
        case .running: return "running"
        }
    }
}

/// A job still runs: a dot that breathes, not a spinner, since a job can
/// run for an hour and a spinner says "wait for me".
struct JobDot: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var dim = false

    var body: some View {
        Circle()
            .fill(Theme.warn)
            .frame(width: 7, height: 7)
            // Scoped to the opacity: withAnimation would also catch the first
            // layout, and the dot would drift in and out of its place forever.
            .animation(reduceMotion ? nil : Animation.easeInOut(duration: 0.8).repeatForever(autoreverses: true)) {
                $0.opacity(dim ? 0.35 : 1)
            }
            .onAppear { dim = !reduceMotion }
            .accessibilityHidden(true)
    }
}

/// m:ss, or h and m past an hour.
func clock(_ ms: Double) -> String {
    let seconds = max(0, Int(ms / 1000))
    let minutes = seconds / 60
    if minutes >= 60 { return "\(minutes / 60)h \(minutes % 60)m" }
    return "\(minutes):\(String(format: "%02d", seconds % 60))"
}

/// The newest `always` lines, with the ones before them folded above.
private struct TailLines: View {
    let tail: [String]
    let always: Int
    let open: Bool

    var body: some View {
        Fold(open: open && tail.count > always) {
            VStack(alignment: .leading, spacing: 0) { lines(tail.dropLast(always)) }
        }
        lines(tail.suffix(always))
    }

    private func lines(_ lines: ArraySlice<String>) -> some View {
        ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
            Text(line.isEmpty ? " " : line).lineLimit(1).truncationMode(.tail)
        }
    }
}

/// The command as typed, wrapped and selectable, for when the row cuts it.
private struct FullCommand: View {
    let command: String

    var body: some View {
        Text(command)
            .font(Theme.mono(12))
            .foregroundStyle(Theme.text)
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .overlay(alignment: .top) { Divider().overlay(Theme.line) }
    }
}

/// A row shows one line; a command over several reads as its first, with a mark.
private func oneLine(_ command: String) -> String {
    let lines = command.components(separatedBy: "\n")
    return lines.count > 1 ? lines[0] + " …" : command
}

/// How many, in a small amber disc on a toolbar glyph's corner.
struct CountBadge: View {
    let count: Int

    var body: some View {
        Text(count > 9 ? "9+" : String(count))
            .font(.system(size: 9, weight: .semibold).monospacedDigit())
            .foregroundStyle(Theme.bg)
            .padding(.horizontal, 3.5)
            .frame(minWidth: 14, minHeight: 14)
            .background(Theme.warn, in: Capsule())
            .accessibilityHidden(true)
    }
}
