import AppKit
import PiOSCore
import UserNotifications

/// What a phone gets from its scene phase and from push, a Mac gets here:
/// whether the app is in front, waking from sleep, and notifications raised
/// from the open socket.
@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    private var model: AppModel?
    private var alerts = SessionAlerts()
    private var pilotAlerts = PilotAlerts()
    private var projectAlerts: [String: PilotAlerts] = [:]
    private var subscriptions: [Cancel] = []
    private var activity: NSObjectProtocol?

    func applicationDidFinishLaunching(_ notification: Notification) {
        // Panels, menus and text views follow the app, not the window.
        NSApp.appearance = NSAppearance(named: .darkAqua)
    }

    /// Closing the window keeps the app, and so its notifications, running.
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationDidBecomeActive(_ notification: Notification) { model?.setScenePhase(.active) }
    // Never `.background`: a Mac app keeps its socket, so coming back needs
    // no reconnect. Inactive is enough for the daemon to push elsewhere.
    func applicationDidResignActive(_ notification: Notification) { model?.setScenePhase(.inactive) }

    /// Called each time the window appears; only the first one counts.
    func start(_ model: AppModel) {
        guard self.model == nil else { return }
        self.model = model
        model.setScenePhase(NSApp.isActive ? .active : .inactive)
        // App Nap would hold up the socket, and with it the notifications.
        activity = ProcessInfo.processInfo.beginActivity(
            options: .userInitiatedAllowingIdleSystemSleep, reason: "Watching sessions"
        )
        NSWorkspace.shared.notificationCenter.addObserver(
            self, selector: #selector(didWake), name: NSWorkspace.didWakeNotification, object: nil
        )
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        // A test run has no one to answer the system's prompt.
        if ProcessInfo.processInfo.environment["PIOS_STORAGE"] == nil {
            center.requestAuthorization(options: [.alert, .sound]) { _, _ in }
        }
        subscriptions = [
            model.client.supervisor.stateChanged.add { [weak self] state in self?.announce(state.sessions) },
            model.client.pilot.changed.add { [weak self] pilot in self?.announce(pilot) },
            model.client.projects.changed.add { [weak self] projects in self?.announce(projects ?? []) },
        ]
        // What there is already is no news.
        _ = pilotAlerts.update(model.client.pilot.pilot, watching: nil)
        for project in model.client.projects.all ?? [] { _ = projectAlerts[project.projectId, default: PilotAlerts()].update(project, watching: nil) }
    }

    @objc private func didWake() { model?.client.supervisor.wake("system-wake") }

    /// The session on screen in the app in front, which is never announced.
    private var watching: String? { NSApp.isActive ? model?.selection : nil }

    private func announce(_ sessions: [SessionSummary]) {
        guard let model else { return }
        let chatIds = [model.pilot?.sessionId].compactMap { $0 } + model.activeProjects.map(\.projectId)
        let now = Date().timeIntervalSince1970 * 1000
        for alert in alerts.update(sessions, watching: watching, spokenFor: { id in
            chatIds.contains(id) || pilotSpeaks(for: id, chatIds: chatIds, subs: model.subSessions, now: now)
        }) { notify(alert) }
    }

    private func announce(_ pilot: Pilot?) {
        if let alert = pilotAlerts.update(pilot, watching: watching) { notify(alert) }
    }

    private func announce(_ projects: [PilotProject]) {
        for project in projects {
            if let alert = projectAlerts[project.projectId, default: PilotAlerts()].update(project, watching: watching) { notify(alert) }
        }
    }

    private func notify(_ alert: SessionAlert) {
        let content = UNMutableNotificationContent()
        content.title = alert.title
        content.body = alert.body
        content.sound = .default
        content.userInfo = ["sessionId": alert.sessionId]
        // Its own id per session: a later state replaces the earlier one.
        UNUserNotificationCenter.current().add(
            UNNotificationRequest(identifier: alert.sessionId, content: content, trigger: nil)
        )
    }

    private func open(_ sessionId: String) {
        model?.open(sessionId)
        NSApp.activate()
        // The window may be closed; asking the app to reopen, as a click on
        // its Dock icon does, brings back the scene.
        if !NSApp.windows.contains(where: { $0.isVisible && $0.canBecomeMain }) {
            NSWorkspace.shared.open(Bundle.main.bundleURL)
        }
    }
}

extension AppDelegate: UNUserNotificationCenterDelegate {
    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        // In front but on another session: still news.
        completionHandler([.banner, .sound])
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let sessionId = response.notification.request.content.userInfo["sessionId"] as? String
        Task { @MainActor in if let sessionId { self.open(sessionId) } }
        completionHandler()
    }
}
