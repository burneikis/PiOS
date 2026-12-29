import SwiftUI

/// Every animation in the app, so the same kind of change moves the same way.
///
/// Under Reduce Motion nothing slides or grows: `move` and `scroll` are nil,
/// and the change is simply there. Fades stay, as they move nothing.
@MainActor
enum Motion {
    /// Position and size.
    static var move: Animation? { reducesMotion ? nil : .snappy(duration: 0.22) }
    /// Opacity and colour.
    static let fade = Animation.easeOut(duration: 0.15)
    /// A scroll the app makes itself.
    static var scroll: Animation? { reducesMotion ? nil : .default }

    /// In from an edge of the screen and back out.
    static func slide(_ edge: Edge) -> AnyTransition {
        reducesMotion ? .opacity : .move(edge: edge).combined(with: .opacity)
    }

    /// In where it is.
    static var pop: AnyTransition {
        reducesMotion ? .opacity : .opacity.combined(with: .scale(scale: 0.8))
    }
}

/// Content that opens and closes by its height, so what is around it slides
/// rather than jumps.
///
/// Not an `if` with a transition: that resizes the container at once and only
/// then fades, and a transcript held at its end drops by the whole height in
/// one frame. This takes its real height on every frame of the way.
///
/// While it closes the content stays as it last was: a card that is answered
/// or a tool that ends has something else to show by then, or nothing.
struct Fold<Content: View>: View {
    private let open: Bool
    private let content: () -> Content
    @State private var fraction: CGFloat
    @State private var present: Bool
    @State private var held = Held()

    /// - Parameter appears: opens on being added too, rather than being there from the start.
    init(open: Bool, appears: Bool = false, @ViewBuilder content: @escaping () -> Content) {
        self.open = open
        self.content = content
        _fraction = State(initialValue: open && !appears ? 1 : 0)
        _present = State(initialValue: open)
    }

    var body: some View {
        FoldLayout(fraction: fraction) {
            if open || present { shown }
        }
        .clipShape(FoldClip(folding: fraction != 1))
        .opacity(fraction)
        .allowsHitTesting(open)
        .accessibilityHidden(!open)
        .onAppear { if open, fraction == 0 { turn(open) } }
        .onChange(of: open) { _, open in turn(open) }
    }

    private var shown: Content? {
        if open { held.content = content() }
        return held.content
    }

    private func turn(_ open: Bool) {
        if open { present = true }
        withAnimation(Motion.move) { fraction = open ? 1 : 0 } completion: {
            // Opened again on the way out.
            guard fraction == 0 else { return }
            present = false
            held.content = nil
        }
    }

    /// A plain box: written as the content is drawn, which must not draw it again.
    private final class Held {
        var content: Content?
    }
}

extension Fold {
    /// Open while there is an item, and showing the last one as it closes.
    init<Item, Row: View>(item: Item?, appears: Bool = false, @ViewBuilder row: @escaping (Item) -> Row) where Content == Row? {
        self.init(open: item != nil, appears: appears) { item.map(row) }
    }
}

/// Cuts at the fold's edges while it folds; open content may reach past them.
/// A shape of its own, as the inset of a standard one would be animated too,
/// and let the content over what is below it.
private struct FoldClip: Shape {
    let folding: Bool

    func path(in rect: CGRect) -> Path { Path(rect.insetBy(dx: -40, dy: folding ? 0 : -40)) }
}

private struct FoldLayout: Layout {
    var fraction: CGFloat

    var animatableData: CGFloat {
        get { fraction }
        set { fraction = newValue }
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let content = subviews.first else { return .zero }
        let size = content.sizeThatFits(offer(proposal))
        return CGSize(width: size.width, height: size.height * min(max(fraction, 0), 1))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews.first?.place(at: bounds.origin, proposal: offer(ProposedViewSize(width: bounds.width, height: proposal.height)))
    }

    /// Folding cuts the content off; it does not squeeze it.
    private func offer(_ proposal: ProposedViewSize) -> ProposedViewSize {
        ProposedViewSize(width: proposal.width, height: nil)
    }
}

/// Rows that fold in as they come and out as they go.
struct FoldList<Item: Identifiable, Row: View>: View {
    let items: [Item]
    @ViewBuilder let row: (Item) -> Row
    /// The rows on screen, those on their way out included.
    @State private var held: [Item]
    /// There from the start, so not folded in.
    @State private var initial: Set<Item.ID>

    init(_ items: [Item], @ViewBuilder row: @escaping (Item) -> Row) {
        self.items = items
        self.row = row
        _held = State(initialValue: items)
        _initial = State(initialValue: Set(items.map(\.id)))
    }

    var body: some View {
        VStack(spacing: 0) {
            ForEach(shown) { item in
                Fold(item: items.first { $0.id == item.id }, appears: !initial.contains(item.id), row: row)
            }
        }
        .onChange(of: items.map(\.id)) {
            held = shown
            Task {
                try? await Task.sleep(for: .milliseconds(400))
                held = items
                initial.formIntersection(items.map(\.id))
            }
        }
    }

    /// What left keeps its place among the rest.
    private var shown: [Item] {
        var merged = items
        for (index, item) in held.enumerated() where !items.contains(where: { $0.id == item.id }) {
            let before = held[..<index].last { other in merged.contains { $0.id == other.id } }
            let at = before.flatMap { other in merged.firstIndex { $0.id == other.id } }.map { $0 + 1 } ?? 0
            merged.insert(item, at: at)
        }
        return merged
    }
}
