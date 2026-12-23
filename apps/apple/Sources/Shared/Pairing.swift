import SwiftUI
#if os(iOS)
import UIKit
#endif

/// Adds a machine from the link `picode-daemon pair` prints. The core redeems
/// it and keeps the host.
struct PairView: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.picode) var p
    @Environment(\.dismiss) private var dismiss
    @State var link: String
    @State private var error: String?
    @State private var busy = false

    private var trimmed: String { link.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack {
                Text("Add host").font(Fonts.ui(18, .semibold))
                Spacer()
                Button("Cancel") { dismiss() }.disabled(busy)
            }
            Text("On the machine, run `picode-daemon pair`, or press Pair a phone in picode's host list. Scan the code with the Camera app, or paste the link here. Tailscale has to be on.")
                .font(Fonts.ui(14)).foregroundStyle(p.text2)
                .fixedSize(horizontal: false, vertical: true)
            field
            if let error {
                Text(error).font(Fonts.ui(13)).foregroundStyle(p.danger)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("pair-error")
            }
            HStack(spacing: 12) {
                // The system's own button reads the clipboard without asking.
                PasteButton(payloadType: String.self) { texts in
                    guard let text = texts.first else { return }
                    Task { @MainActor in link = text }
                }
                Spacer()
                if busy { ProgressView() }
                Button { submit() } label: {
                    // The accent can be white, and so is the system's label on it.
                    Text(busy ? "Pairing" : "Pair").font(Fonts.ui(14, .semibold)).foregroundStyle(busy || trimmed.isEmpty ? p.muted : p.bg)
                }
                    .buttonStyle(.borderedProminent)
                    .disabled(busy || trimmed.isEmpty)
                    .accessibilityIdentifier("pair")
            }
            Spacer(minLength: 0)
        }
        .padding(20)
        #if os(macOS)
        .frame(width: 460)
        #endif
        .background(p.bg.ignoresSafeArea())
        .interactiveDismissDisabled(busy)
        #if os(iOS)
        .presentationDetents([.medium, .large])
        #endif
    }

    private var field: some View {
        TextField("picode://machine:4141/#pt=...", text: $link)
            .textFieldStyle(.plain).font(Fonts.mono(13)).padding(12).card(p)
            .autocorrectionDisabled()
            #if os(iOS)
            .textInputAutocapitalization(.never).keyboardType(.URL)
            #endif
            .onSubmit { submit() }
            .accessibilityIdentifier("pair-link")
    }

    private func submit() {
        guard !busy, !trimmed.isEmpty else { return }
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do {
                try await model.pair(link: trimmed, label: Self.deviceName)
            } catch let PairError.Failed(reason) {
                error = reason
            } catch { self.error = error.localizedDescription }
        }
    }

    private static var deviceName: String {
        #if os(iOS)
        UIDevice.current.name
        #else
        Host.current().localizedName ?? "Mac"
        #endif
    }
}
