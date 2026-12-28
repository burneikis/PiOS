import SwiftUI
import UIKit

/// A segmented control that takes the height it is offered. SwiftUI's segmented
/// picker keeps its own, which in a bar is taller than a glass button beside it.
struct BarSegments<Value: Hashable>: UIViewRepresentable {
    let options: [(value: Value, title: String)]
    @Binding var selection: Value

    func makeUIView(context: Context) -> UISegmentedControl {
        let control = Control(items: options.map(\.title))
        control.addTarget(context.coordinator, action: #selector(Coordinator.changed(_:)), for: .valueChanged)
        return control
    }

    func updateUIView(_ control: UISegmentedControl, context: Context) {
        context.coordinator.parent = self
        let index = options.firstIndex { $0.value == selection } ?? UISegmentedControl.noSegment
        if control.selectedSegmentIndex != index { control.selectedSegmentIndex = index }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UISegmentedControl, context: Context) -> CGSize? {
        let own = uiView.intrinsicContentSize
        return CGSize(width: own.width, height: proposal.height ?? own.height)
    }

    /// UIKit draws the control a point taller than the height it lays out by.
    private final class Control: UISegmentedControl {
        override var alignmentRectInsets: UIEdgeInsets { .zero }
    }

    func makeCoordinator() -> Coordinator { Coordinator(parent: self) }

    final class Coordinator: NSObject {
        var parent: BarSegments

        init(parent: BarSegments) { self.parent = parent }

        @MainActor @objc func changed(_ control: UISegmentedControl) {
            guard parent.options.indices.contains(control.selectedSegmentIndex) else { return }
            parent.selection = parent.options[control.selectedSegmentIndex].value
        }
    }
}
