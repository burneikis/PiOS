/// How the Mac app runs `pios-server` on the Mac itself: through the user's
/// login shell, because an app opened from the Finder gets launchd's bare
/// `PATH`, without the node, pi and pios-server a terminal would find.
public enum LocalServerCommand {
    public static let port = 4111

    /// The script the shell runs; the subcommand and its flags follow as
    /// `$@`. A daemon this app starts serves this Mac alone, so a relay or
    /// public URL from the user's profile must not make it a second host
    /// behind another machine's relay.
    public static let script = """
    unset PIOS_RELAY_URL PIOS_PUBLIC_URL
    export PIOS_PORT=\(port) PIOS_BIND=127.0.0.1
    server=$(command -v pios-server 2>/dev/null)
    [ -n "$server" ] || server="$HOME/.local/bin/pios-server"
    [ -x "$server" ] || exit 127
    exec "$server" "$@"
    """

    /// The status the script exits with when it finds no pios-server.
    public static let notInstalled: Int32 = 127

    /// The shell to run the script in. Its startup files set `PATH`, so it
    /// is the user's own, unless that one doesn't speak sh, like fish.
    public static func shell(from environment: [String: String]) -> String {
        let shell = environment["SHELL"] ?? ""
        let name = shell.split(separator: "/").last.map(String.init) ?? ""
        return ["zsh", "bash", "sh", "ksh", "dash"].contains(name) ? shell : "/bin/zsh"
    }

    /// Interactive as well as login: version managers like nvm add
    /// themselves to `.zshrc`, which a login shell alone doesn't read.
    public static func arguments(_ subcommand: [String]) -> [String] {
        ["-ilc", script, "pios-server"] + subcommand
    }

    /// The link `pios-server pair --local` prints, out of whatever else the
    /// shell's startup files printed around it.
    public static func pairingLink(in output: String) -> String? {
        output.split(whereSeparator: \.isWhitespace)
            .map(String.init)
            .first { $0.hasPrefix("http://") && $0.contains("#pt=") }
    }
}
