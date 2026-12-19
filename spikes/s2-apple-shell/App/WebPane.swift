import SwiftUI
import WebKit

let devURL = URL(string: "http://127.0.0.1:5199")!
let fallbackURL = URL(string: "https://example.com")!

final class WebDelegate: NSObject, WKNavigationDelegate {
    var triedFallback = false
    func fail(_ web: WKWebView) {
        guard !triedFallback else { return }
        triedFallback = true
        web.load(URLRequest(url: fallbackURL))
    }
    func webView(_ w: WKWebView, didFailProvisionalNavigation n: WKNavigation!, withError e: Error) { fail(w) }
    func webView(_ w: WKWebView, didFail n: WKNavigation!, withError e: Error) { fail(w) }
}

func makeWebView(_ d: WebDelegate) -> WKWebView {
    let web = WKWebView(frame: .zero)
    web.navigationDelegate = d
    if #available(iOS 16.4, macOS 13.3, *) { web.isInspectable = true }
    web.load(URLRequest(url: devURL))
    return web
}

#if os(macOS)
struct WebPane: NSViewRepresentable {
    func makeCoordinator() -> WebDelegate { WebDelegate() }
    func makeNSView(context: Context) -> WKWebView { makeWebView(context.coordinator) }
    func updateNSView(_ v: WKWebView, context: Context) {}
}
#else
struct WebPane: UIViewRepresentable {
    func makeCoordinator() -> WebDelegate { WebDelegate() }
    func makeUIView(context: Context) -> WKWebView { makeWebView(context.coordinator) }
    func updateUIView(_ v: WKWebView, context: Context) {}
}
#endif
