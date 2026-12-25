import PiOSCore
import SwiftUI

/// Pairs this phone with a machine running `pios-server`.
///
/// The printed link carries a one-shot token in its fragment; it is traded
/// for a long-lived device token, which goes straight to the Keychain.
struct PairingView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    @State private var url = ""
    @State private var token = ""
    @State private var label = ""
    @State private var error: String? = nil
    @State private var busy = false
    @State private var scanning = false
    /// Pushed onto another screen's stack rather than shown as a sheet.
    var pushed = false

    #if os(macOS)
    private let pairingHint: LocalizedStringKey = "Run `pios-server pair` on the machine, then paste its link, or type the address and token."
    #else
    private let pairingHint: LocalizedStringKey = "Run `pios-server pair` on the machine, then scan its link as a QR code, paste it, or type the address and token."
    #endif

    var body: some View {
        Form {
            Section {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Pair with a machine").font(.title2.bold())
                    Text(pairingHint)
                        .font(.callout)
                        .foregroundStyle(Theme.muted)
                }
                .listRowBackground(Color.clear)
            }

            if let notice = model.pairingNotice {
                Section { Label(notice, systemImage: "exclamationmark.triangle").foregroundStyle(Theme.warn) }
            }

            Section {
                Button {
                    if let text = Clipboard.string { apply(link: text) }
                } label: {
                    Label("Paste pairing link", systemImage: "doc.on.clipboard")
                }
                #if os(iOS)
                if QRScanner.isSupported {
                    Button { scanning = true } label: { Label("Scan QR code", systemImage: "qrcode.viewfinder") }
                }
                #endif
            }

            Section("Machine") {
                TextField("Address", text: $url, prompt: Text(verbatim: "https://pios-relay.you.workers.dev"))
                    .urlKeyboard()
                    .verbatimInput()
                TextField("Pairing link or token", text: $token)
                    .verbatimInput()
                    .onChange(of: token) { _, value in apply(link: value) }
                TextField("Device label", text: $label)
            }

            if let error {
                Section { Text(error).foregroundStyle(Theme.error) }
            }

            Section {
                Button {
                    Task { await submit() }
                } label: {
                    HStack {
                        Text(busy ? "Pairing..." : "Pair")
                        if busy { Spacer(); ProgressView() }
                    }
                }
                .disabled(busy || token.trimmingCharacters(in: .whitespaces).isEmpty || url.isEmpty)
            }
        }
        .themedList()
        .navigationTitle("PiOS")
        .toolbar {
            // Pushed from Settings, the back button already leaves.
            if model.isPaired, !pushed {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            }
        }
        #if os(iOS)
        // Pushed, not a sheet: from Settings this screen is already one
        // level in, and a sheet on it would be a third layer.
        .navigationDestination(isPresented: $scanning) {
            QRScanner { payload in
                scanning = false
                apply(link: payload)
            }
            .ignoresSafeArea(edges: .bottom)
            .navigationTitle("Scan QR code")
            .inlineTitle()
        }
        #endif
        .onAppear {
            if label.isEmpty { label = deviceName }
            if let link = model.pendingPairingLink {
                model.pendingPairingLink = nil
                apply(link: link)
            }
        }
    }

    private func apply(link: String) {
        guard let parsed = MachineAPI.parsePairingLink(link) else { return }
        url = parsed.origin.absoluteString
        token = parsed.token
    }

    private func submit() async {
        busy = true
        error = nil
        defer { busy = false }
        guard let base = URL(string: url.trimmingCharacters(in: .whitespaces)), base.scheme != nil, base.host != nil else {
            error = "The machine URL is not valid, e.g. https://pios-relay.you.workers.dev"
            return
        }
        do {
            try await model.pair(url: base, pairingToken: token.trimmingCharacters(in: .whitespaces), label: label)
            dismiss()
        } catch {
            self.error = error.localizedDescription
        }
    }
}
