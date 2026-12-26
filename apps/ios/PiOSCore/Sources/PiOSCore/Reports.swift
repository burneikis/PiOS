/// Whether a queued message is one the daemon wrote for the agent, a job's
/// result, a sub-session's answer or a session's question to the user, rather
/// than one the user typed.
public func isDaemonReport(_ text: String) -> Bool {
    JobResult(text: text) != nil || SubSessionResult(text: text) != nil || SessionQuestion(text: text) != nil
}
