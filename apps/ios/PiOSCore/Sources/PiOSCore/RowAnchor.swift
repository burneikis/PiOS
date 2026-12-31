import Foundation

/// A row's top on screen and in the transcript, read in one layout pass.
public struct RowSpot: Equatable, Sendable {
    public var screen: Double
    public var content: Double
    public var height: Double

    public init(screen: Double, content: Double, height: Double) {
        self.screen = screen
        self.content = content
        self.height = height
    }

    public func straddles(_ top: Double) -> Bool { screen <= top + 1 && screen + height > top + 1 }
}

/// Holds the row at the top of the screen where it is when the content above
/// it changes height, by saying how far the scroll offset has to follow.
///
/// A lazy stack re-estimates the rows it has not laid out as it is laid out
/// again, and moves the scroll offset with that estimate only some of the
/// time. With long replies the estimate is off by thousands of points, and it
/// changes several times in a row as a chat opens, so one change missed shows
/// the reader another part of the chat, or throws them back to its end.
public struct RowAnchor {
    private struct Mark {
        var id: String
        var spot: RowSpot
        var at: TimeInterval
    }

    private var anchor: Mark?
    /// The row last seen at the top other than the anchor, which takes over
    /// once the anchor has moved off it or has left the stack.
    private var next: Mark?
    /// The scroll's speed at the anchor's last report, in points a second:
    /// a guess at how far a pass that also changes the content scrolled.
    private var velocity = 0.0

    public init() {}

    /// Takes one row's place, and returns how far to move the scroll offset
    /// to undo a shift, if the scroll view did not follow it. `holds` is false
    /// while something else keeps the rows in place.
    public mutating func report(_ id: String, _ spot: RowSpot, top: Double, at now: TimeInterval, holds: Bool) -> Double? {
        if let held = anchor, held.id != id, let next, next.id == id, next.at > held.at {
            // A whole pass without the anchor: its row has left the stack.
            anchor = next
            self.next = nil
        }
        guard let held = anchor, held.id == id else {
            guard spot.straddles(top) else { return nil }
            let mark = Mark(id: id, spot: spot, at: now)
            if anchor == nil { anchor = mark } else { next = mark }
            return nil
        }
        // The offset leaps as replies land and it is kept at the end. That is
        // no speed to judge the reader's next scroll by.
        if !holds { velocity = 0 }
        let shift = missedShift(from: held, to: spot, at: now)
        if !holds { velocity = 0 }
        let correction = holds ? shift : nil
        // Where the correction puts the row: judged by where it was before,
        // it would be let go of just as more shifts follow.
        var placed = spot
        placed.screen -= correction ?? 0
        if correction == nil, !placed.straddles(top), let next, next.at > held.at {
            anchor = next
        } else {
            // Held on to while no other row is at the top: between two rows
            // there is none, and a shift then would have nothing to be read off.
            anchor = Mark(id: id, spot: placed, at: now)
        }
        // Seen before the correction, it is no place to go by after it.
        if correction != nil || anchor?.id != id { next = nil }
        return correction
    }

    private mutating func missedShift(from old: Mark, to spot: RowSpot, at now: TimeInterval) -> Double? {
        // How far the scroll moved, read off this row alone so that both
        // values come from the same layout pass.
        let scrolled = (spot.content - spot.screen) - (old.spot.content - old.spot.screen)
        let shift = spot.content - old.spot.content
        let elapsed = now - old.at
        guard abs(shift) >= 1 else {
            if abs(scrolled) > 0.01, elapsed > 0 { velocity = scrolled / elapsed }
            return nil
        }
        // A pass that only lays out moves the offset by exactly the shift
        // when the scroll view took care of it, and not at all when it did
        // not. A pass that also scrolls is judged on a guess at the scroll.
        let tolerance = abs(shift) / 2
        let guess = abs(scrolled) < 0.01 || abs(scrolled - shift) < 0.01 ? 0 : velocity * elapsed
        let followed = abs(scrolled - guess - shift) < tolerance
        let missed = abs(scrolled - guess) < tolerance
        return missed && !followed ? shift : nil
    }
}
