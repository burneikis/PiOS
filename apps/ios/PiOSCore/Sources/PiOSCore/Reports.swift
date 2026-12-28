/// Whether a queued message is one the daemon wrote for the agent, a job's
/// result, a sub-session's answer, a session's question to the user or what
/// pilot passed on, rather than one the user typed.
public func isDaemonReport(_ text: String) -> Bool {
    JobResult(text: text) != nil || SubSessionResult(text: text) != nil || SessionQuestion(text: text) != nil
        || pilotMessage(text) != nil
}
