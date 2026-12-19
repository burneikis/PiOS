import Foundation
import SwiftUI

/// Receives tokens on the Rust thread and hops to the main actor.
final class Listener: StreamListener, @unchecked Sendable {
    weak var model: Model?
    init(_ model: Model) { self.model = model }
    func onToken(token: String) {
        DispatchQueue.main.async { [weak self] in self?.model?.append(token) }
    }
    func onDone() {
        DispatchQueue.main.async { [weak self] in self?.model?.streaming = false }
    }
}

@MainActor
final class Model: ObservableObject {
    let core = Core()
    @Published var sessions: [SessionInfo] = []
    @Published var selected: String?
    @Published var messages: [Message] = []
    @Published var streamText = ""
    @Published var streaming = false
    @Published var tokenCount = 0
    @Published var loadMillis = 0.0
    @Published var maxTokenGapMillis = 0.0
    @Published var slowGaps = 0
    private var lastToken = Date()
    private var listener: Listener?

    init() {
        sessions = core.listSessions()
        select(sessions.first?.id)
    }

    func select(_ id: String?) {
        guard let id else { return }
        selected = id
        let t0 = Date()
        messages = core.transcript(sessionId: id)
        loadMillis = Date().timeIntervalSince(t0) * 1000
    }

    func move(_ delta: Int) {
        guard !sessions.isEmpty else { return }
        let i = sessions.firstIndex { $0.id == selected } ?? -1
        select(sessions[max(0, min(sessions.count - 1, i + delta))].id)
    }

    func startStream(tokens: UInt32 = 1500) {
        streamText = ""; tokenCount = 0; maxTokenGapMillis = 0; slowGaps = 0
        streaming = true
        lastToken = Date()
        let l = Listener(self)
        listener = l
        core.startStream(listener: l, tokens: tokens)
    }

    func append(_ token: String) {
        let now = Date()
        // Main-thread gap between tokens: > 20 ms means the UI was busy.
        if tokenCount > 0 {
            let gap = now.timeIntervalSince(lastToken) * 1000
            maxTokenGapMillis = max(maxTokenGapMillis, gap)
            if gap > 50 { slowGaps += 1 }
        }
        lastToken = now
        streamText += token
        tokenCount += 1
    }
}
