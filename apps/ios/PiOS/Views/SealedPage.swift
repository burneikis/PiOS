import PiOSCore
import SwiftUI
import WebKit

/// A page an agent wrote, running where it can reach nothing.
///
/// Each gets a web view of its own that keeps nothing and is thrown away
/// with it. Nothing of the app's is in there: the login is in the keychain,
/// and the page has no way to call the app. Four things keep it from the
/// network, as each alone has a gap: the policy ahead of the page, a rule
/// that blocks every load, no calls (`RTCPeerConnection` asks neither), and
/// a delegate that lets it go nowhere after it is loaded.
@MainActor
final class SealedPageHost: NSObject, WKNavigationDelegate {
    var onLink: (URL) -> Void = { _ in }
    private var loaded = false

    /// WebKit's rules have no "or", and one for everything would stop the
    /// pictures a page carries inside it too.
    private static let rules = "[" + ["^https?:", "^wss?:", "^ftp:", "^file:"]
        .map { #"{"trigger":{"url-filter":"\#($0)"},"action":{"type":"block"}}"# }
        .joined(separator: ",") + "]"

    private static let noCalls = """
    for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection", "WebTransport"]) delete window[name];
    """

    func makeView() -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        // In every frame it makes too: each has its own.
        configuration.userContentController.addUserScript(
            WKUserScript(source: Self.noCalls, injectionTime: .atDocumentStart, forMainFrameOnly: false)
        )
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = self
        return view
    }

    /// Loads nothing at all unless the rules are in place first.
    func load(_ html: String, into view: WKWebView) {
        WKContentRuleListStore.default().compileContentRuleList(forIdentifier: "pios-artifacts", encodedContentRuleList: Self.rules) { [weak view] rules, _ in
            guard let view else { return }
            guard let rules else {
                view.loadHTMLString("<p>This page can't be shown safely here.</p>", baseURL: nil)
                return
            }
            view.configuration.userContentController.add(rules)
            view.loadHTMLString(html, baseURL: nil)
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        let main = action.targetFrame?.isMainFrame ?? false
        let address = action.request.url?.absoluteString ?? ""
        if main, !loaded, address == "about:blank" {
            loaded = true
            return .allow
        }
        // To another place in the page itself.
        if main, address.hasPrefix("about:blank#") { return .allow }
        if action.navigationType == .linkActivated, let url = openableLink(action.request.url) { onLink(url) }
        return .cancel
    }
}

#if os(iOS)
struct SealedPage: UIViewRepresentable {
    let html: String
    let onLink: (URL) -> Void

    func makeCoordinator() -> SealedPageHost { SealedPageHost() }

    func makeUIView(context: Context) -> WKWebView {
        let view = context.coordinator.makeView()
        context.coordinator.load(html, into: view)
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) { context.coordinator.onLink = onLink }
}
#else
struct SealedPage: NSViewRepresentable {
    let html: String
    let onLink: (URL) -> Void

    func makeCoordinator() -> SealedPageHost { SealedPageHost() }

    func makeNSView(context: Context) -> WKWebView {
        let view = context.coordinator.makeView()
        context.coordinator.load(html, into: view)
        return view
    }

    func updateNSView(_ view: WKWebView, context: Context) { context.coordinator.onLink = onLink }
}
#endif
