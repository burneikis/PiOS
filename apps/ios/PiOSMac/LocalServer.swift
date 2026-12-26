import Foundation
import PiOSCore

/// The pios-server behind "This Mac": started by the app the first time a
/// session runs here, on loopback, and stopped when the app quits. A daemon
/// already answering on that port is used as it is and never stopped.
///
/// Sessions here stop while the Mac sleeps; that is the trade for not
/// needing a launchd unit or a pairing link.
@MainActor
final class LocalServer {
    enum Failure: LocalizedError {
        case notInstalled
        case exited(String)
        case timedOut
        case noPairingLink(String)

        var errorDescription: String? {
            switch self {
            case .notInstalled:
                return "pios-server isn't installed on this Mac. Run packages/server/packaging/install.sh in a pios checkout, then try again."
            case let .exited(log):
                return "pios-server stopped while starting." + (log.isEmpty ? "" : "\n\(log)")
            case .timedOut:
                return "pios-server didn't answer on this Mac in time. Its log is in ~/Library/Logs/PiOS."
            case let .noPairingLink(output):
                return "pios-server didn't print a pairing link." + (output.isEmpty ? "" : "\n\(output)")
            }
        }
    }

    let url = Machine.localURL
    private var process: Process?
    private var starting: Task<Void, Error>?

    private static let logURL = FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent("Library/Logs/PiOS/pios-server.log")

    func isUp() async -> Bool {
        await MachineAPI(base: url, token: nil).isUp(timeout: 1.5)
    }

    /// Returns once the daemon answers; one start at a time, however many ask.
    func ensureRunning() async throws {
        if await isUp() { return }
        if let starting { return try await starting.value }
        let task = Task { try await start() }
        starting = task
        defer { starting = nil }
        try await task.value
    }

    /// A fresh pairing token for this app, minted by the CLI on the daemon's
    /// own store, as `pios-server pair --local` does for anyone at the Mac.
    func pairingLink() async throws -> String {
        let output = try await Self.run(["pair", "--local"])
        if output.status == LocalServerCommand.notInstalled { throw Failure.notInstalled }
        guard let link = LocalServerCommand.pairingLink(in: output.text) else {
            throw Failure.noPairingLink(Self.lastLines(output.text))
        }
        return link
    }

    /// Only the daemon this app started: one that was already running is
    /// someone else's to stop.
    func stop() {
        process?.terminate()
        process = nil
    }

    private func start() async throws {
        if process?.isRunning != true { try launch() }
        let deadline = Date().addingTimeInterval(30)
        while Date() < deadline {
            try await Task.sleep(nanoseconds: 300_000_000)
            if await isUp() { return }
            if let process, !process.isRunning {
                self.process = nil
                if process.terminationStatus == LocalServerCommand.notInstalled { throw Failure.notInstalled }
                throw Failure.exited(Self.lastLines((try? String(contentsOf: Self.logURL, encoding: .utf8)) ?? ""))
            }
        }
        throw Failure.timedOut
    }

    private func launch() throws {
        let environment = ProcessInfo.processInfo.environment
        let process = Process()
        process.executableURL = URL(fileURLWithPath: LocalServerCommand.shell(from: environment))
        process.arguments = LocalServerCommand.arguments(["serve"])
        process.standardInput = FileHandle.nullDevice
        let log = try Self.openLog()
        process.standardOutput = log
        process.standardError = log
        try process.run()
        self.process = process
    }

    private static func openLog() throws -> FileHandle {
        let manager = FileManager.default
        try manager.createDirectory(at: logURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        // A fresh log per start: the last run's is the one worth reading.
        manager.createFile(atPath: logURL.path, contents: nil)
        return try FileHandle(forWritingTo: logURL)
    }

    private static func run(_ subcommand: [String]) async throws -> (status: Int32, text: String) {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: LocalServerCommand.shell(from: ProcessInfo.processInfo.environment))
        process.arguments = LocalServerCommand.arguments(subcommand)
        process.standardInput = FileHandle.nullDevice
        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = pipe
        return try await withCheckedThrowingContinuation { continuation in
            process.terminationHandler = { finished in
                let data = pipe.fileHandleForReading.readDataToEndOfFile()
                continuation.resume(returning: (finished.terminationStatus, String(decoding: data, as: UTF8.self)))
            }
            do {
                try process.run()
            } catch {
                process.terminationHandler = nil
                continuation.resume(throwing: error)
            }
        }
    }

    private static func lastLines(_ text: String) -> String {
        text.split(separator: "\n").suffix(4).joined(separator: "\n")
    }
}
