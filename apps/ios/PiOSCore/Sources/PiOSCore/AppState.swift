import Foundation

public enum AppState: String, Sendable {
    case active, inactive, background
}

/// Translates lifecycle into supervisor commands. Under ten seconds away the
/// socket probably survived and a probe is enough; over it the OS may have
/// killed it under an attempt that still looks in flight.
@MainActor
public final class AppStatePolicy {
    public static let reconnectAfterMs: Double = 10_000

    public private(set) var appState: AppState = .active
    private let supervisor: ConnectionSupervisor
    private let scheduler: Scheduler
    private var backgroundedAt: Double?

    init(supervisor: ConnectionSupervisor, scheduler: Scheduler) {
        self.supervisor = supervisor
        self.scheduler = scheduler
    }

    public func set(_ next: AppState) {
        let previous = appState
        appState = next
        if next == .background {
            backgroundedAt = scheduler.now()
            supervisor.unwatched()
            return
        }
        if previous == .background { supervisor.settle() }
        guard next == .active, previous != .active else { return }
        let away = backgroundedAt.map { scheduler.now() - $0 } ?? 0
        backgroundedAt = nil
        if away >= Self.reconnectAfterMs {
            supervisor.wake("application-active-reconnect")
        } else {
            supervisor.probe()
        }
    }
}
