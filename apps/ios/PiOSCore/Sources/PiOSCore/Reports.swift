/// Whether a queued message is one the daemon wrote for the agent, a job's
/// result or a sub-session's answer, rather than one the user typed.
public func isDaemonReport(_ text: String) -> Bool {
    JobResult(text: text) != nil || SubSessionResult(text: text) != nil
}
