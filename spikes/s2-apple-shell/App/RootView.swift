import SwiftUI

struct RootView: View {
    @StateObject private var model = Model()
    @State private var follow = true
    @State private var visibility = NavigationSplitViewVisibility.all

    var body: some View {
        NavigationSplitView(columnVisibility: $visibility) {
            SessionList(model: model)
                .navigationTitle("Sessions")
        } content: {
            TranscriptView(model: model, follow: $follow)
                .navigationTitle("Transcript")
        } detail: {
            WebPane()
                .navigationTitle("Web")
        }
        .onAppear { model.startStream() }
        // Bare-letter shortcuts: reliable with a hardware keyboard on iOS and macOS without
        // depending on which view has focus (onKeyPress did not fire on iOS here).
        .background {
            Group {
                Button("Next") { model.move(1) }.keyboardShortcut("j", modifiers: [])
                Button("Previous") { model.move(-1) }.keyboardShortcut("k", modifiers: [])
            }
            .opacity(0).allowsHitTesting(false)
        }
    }
}

struct SessionList: View {
    @ObservedObject var model: Model
    var body: some View {
        ScrollViewReader { proxy in
            List(model.sessions, id: \.id) { s in
                VStack(alignment: .leading, spacing: 2) {
                    Text(s.title).lineLimit(1)
                    Text(s.cwd).font(.caption).foregroundStyle(.secondary)
                }
                .padding(.vertical, 2)
                .listRowBackground(s.id == model.selected ? Color.accentColor.opacity(0.25) : Color.clear)
                .contentShape(Rectangle())
                .onTapGesture { model.select(s.id) }
                .accessibilityIdentifier("session-\(s.id)")
                .accessibilityAddTraits(s.id == model.selected ? .isSelected : [])
                .id(s.id)
            }
            .listStyle(.plain)
            .onChange(of: model.selected) { _, new in
                if let new { proxy.scrollTo(new) }
            }
        }
    }
}

struct TranscriptView: View {
    @ObservedObject var model: Model
    @Binding var follow: Bool

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text("\(model.messages.count) msgs, load \(Int(model.loadMillis)) ms")
                Spacer()
                Text("tok \(model.tokenCount), max gap \(Int(model.maxTokenGapMillis)) ms, >50ms \(model.slowGaps)")
                Toggle("Follow", isOn: $follow).fixedSize().accessibilityIdentifier("follow")
                Button("Stream") { model.startStream() }.accessibilityIdentifier("stream")
            }
            .font(.caption.monospacedDigit())
            .padding(8)
            Divider()
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 8) {
                        ForEach(model.messages, id: \.id) { m in
                            MessageRow(role: m.role, text: m.text).id(Int(m.id))
                        }
                        MessageRow(role: .assistant, text: model.streamText + (model.streaming ? "|" : ""))
                            .id("stream")
                            .accessibilityIdentifier("stream-reply")
                    }
                    .padding(.horizontal, 10)
                }
                .onChange(of: model.tokenCount) { _, _ in
                    if follow { proxy.scrollTo("stream", anchor: .bottom) }
                }
                .onChange(of: model.selected) { _, _ in
                    proxy.scrollTo("stream", anchor: .bottom)
                }
                .onAppear { proxy.scrollTo("stream", anchor: .bottom) }
            }
        }
    }
}

struct MessageRow: View {
    let role: Role
    let text: String
    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label).font(.caption.bold()).foregroundStyle(color)
            Text(text).font(role == .tool ? .system(.footnote, design: .monospaced) : .body)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(8)
        .background(color.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
    }
    private var label: String { switch role { case .user: "you"; case .assistant: "pi"; case .tool: "tool" } }
    private var color: Color { switch role { case .user: .blue; case .assistant: .green; case .tool: .orange } }
}
