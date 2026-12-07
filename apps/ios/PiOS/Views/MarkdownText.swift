import PiOSCore
import SwiftUI
import UIKit

/// Assistant markdown as one selectable text, so a selection can run from
/// a paragraph through a heading into a code block. Only tables stand apart:
/// they scroll sideways, which a wrapping text view cannot.
///
/// Foundation's parser handles inline syntax well and block syntax not at
/// all, so blocks (fences, headings, quotes, tables) are split here and each
/// paragraph's inline markup is left to `AttributedString`.
struct MarkdownText: View {
    let text: String

    var body: some View {
        let segments = markdownSegments(markdownBlocks(text))
        VStack(alignment: .leading, spacing: 12) {
            ForEach(Array(segments.enumerated()), id: \.offset) { _, segment in
                switch segment {
                case let .prose(blocks):
                    SelectableText(text: renderMarkdown(blocks))
                case let .table(content):
                    ScrollView(.horizontal, showsIndicators: false) {
                        Text(content)
                            .font(Theme.mono(12.5))
                            .lineSpacing(3)
                            .foregroundStyle(Theme.text)
                            .textSelection(.enabled)
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

enum MarkdownSegment {
    case prose([MarkdownBlock])
    case table(String)
}

func markdownSegments(_ blocks: [MarkdownBlock]) -> [MarkdownSegment] {
    var segments: [MarkdownSegment] = []
    var prose: [MarkdownBlock] = []
    for block in blocks {
        if case let .table(content) = block {
            if !prose.isEmpty { segments.append(.prose(prose)) }
            prose = []
            segments.append(.table(content))
        } else {
            prose.append(block)
        }
    }
    if !prose.isEmpty { segments.append(.prose(prose)) }
    return segments
}

/// Blocks in UIKit attributes. Gaps between blocks are paragraph spacing,
/// and wells, bars and rules are drawn by `DecorationLayoutManager` from
/// the `.piosBlock` ranges.
func renderMarkdown(_ blocks: [MarkdownBlock]) -> NSAttributedString {
    let gap: CGFloat = 12
    let pad = DecorationLayoutManager.codePadding
    let result = NSMutableAttributedString()
    for (index, block) in blocks.enumerated() {
        let last = index == blocks.count - 1
        let part: NSMutableAttributedString
        let style = NSMutableParagraphStyle()
        style.lineSpacing = Theme.bodySpacing
        var first = style.mutableCopy() as! NSMutableParagraphStyle
        var final = style.mutableCopy() as! NSMutableParagraphStyle
        switch block {
        case let .code(code, _):
            part = NSMutableAttributedString(string: code.isEmpty ? " " : code, attributes: [
                .font: UIFont.monospacedSystemFont(ofSize: 12.5, weight: .regular),
                .foregroundColor: UIColor(Theme.text),
                .piosBlock: MarkdownDecoration.code.rawValue,
                .piosCode: code,
            ])
            style.lineSpacing = 4
            style.firstLineHeadIndent = 12
            style.headIndent = 12
            style.tailIndent = -12
            first = style.mutableCopy() as! NSMutableParagraphStyle
            final = style.mutableCopy() as! NSMutableParagraphStyle
            first.paragraphSpacingBefore = pad
            // Room for the copy button beside the first line.
            first.tailIndent = -36
            final.paragraphSpacing = pad + (last ? 0 : gap)
        case let .heading(_, content):
            part = inlineMarkdown(content, font: .systemFont(ofSize: 15, weight: .semibold))
            first.paragraphSpacingBefore = 4
        case let .quote(content):
            part = inlineMarkdown(content, color: UIColor(Theme.muted))
            part.addAttribute(.piosBlock, value: MarkdownDecoration.quote.rawValue, range: NSRange(location: 0, length: part.length))
            style.firstLineHeadIndent = 12
            style.headIndent = 12
            first = style.mutableCopy() as! NSMutableParagraphStyle
            final = style.mutableCopy() as! NSMutableParagraphStyle
        case .rule:
            part = NSMutableAttributedString(string: " ", attributes: [
                .font: UIFont.systemFont(ofSize: 9),
                .piosBlock: MarkdownDecoration.rule.rawValue,
            ])
            first.paragraphSpacingBefore = 4
        case let .paragraph(content):
            part = inlineMarkdown(content)
        case let .table(content):
            part = NSMutableAttributedString(string: content, attributes: [
                .font: UIFont.monospacedSystemFont(ofSize: 12.5, weight: .regular),
                .foregroundColor: UIColor(Theme.text),
            ])
        }
        if case .code = block {} else if !last {
            final.paragraphSpacing = gap
        }
        if !last {
            // The separator ends this block's last paragraph, so it takes
            // this block's attributes, not the next one's.
            let attributes = part.length > 0 ? part.attributes(at: part.length - 1, effectiveRange: nil) : [:]
            part.append(NSAttributedString(string: "\n", attributes: attributes))
        }
        applyParagraphStyles(part, base: style, first: first, last: final)
        result.append(part)
    }
    return result
}

/// One style for the inner lines of a block, others for its first and last,
/// which carry the spacing around it.
private func applyParagraphStyles(
    _ text: NSMutableAttributedString, base: NSParagraphStyle, first: NSParagraphStyle, last: NSParagraphStyle
) {
    var ranges: [NSRange] = []
    let string = text.string as NSString
    string.enumerateSubstrings(in: NSRange(location: 0, length: string.length), options: [.byParagraphs, .substringNotRequired]) {
        _, _, enclosing, _ in ranges.append(enclosing)
    }
    if ranges.isEmpty { ranges = [NSRange(location: 0, length: string.length)] }
    for (index, range) in ranges.enumerated() {
        let style: NSParagraphStyle
        if ranges.count == 1 {
            let merged = last.mutableCopy() as! NSMutableParagraphStyle
            merged.paragraphSpacingBefore = first.paragraphSpacingBefore
            merged.tailIndent = first.tailIndent
            style = merged
        } else if index == 0 {
            style = first
        } else if index == ranges.count - 1 {
            style = last
        } else {
            style = base
        }
        text.addAttribute(.paragraphStyle, value: style, range: range)
    }
}

/// Inline markdown in UIKit attributes, with code spans drawn as in the
/// PWA: monospaced on a dark well. Links take the text colour and an
/// underline from `SelectableText`.
private func inlineMarkdown(
    _ content: String,
    font: UIFont = .systemFont(ofSize: 15),
    color: UIColor = UIColor(Theme.text)
) -> NSMutableAttributedString {
    let options = AttributedString.MarkdownParsingOptions(
        interpretedSyntax: .inlineOnlyPreservingWhitespace, failurePolicy: .returnPartiallyParsedIfPossible
    )
    let parsed = (try? AttributedString(markdown: content, options: options)) ?? AttributedString(content)
    let result = NSMutableAttributedString()
    for run in parsed.runs {
        let intent = run.inlinePresentationIntent ?? []
        var attributes: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: color]
        if intent.contains(.code) {
            attributes[.font] = UIFont.monospacedSystemFont(ofSize: 13.5, weight: .regular)
            attributes[.backgroundColor] = UIColor(Theme.well)
        } else {
            var traits: UIFontDescriptor.SymbolicTraits = []
            if intent.contains(.stronglyEmphasized) { traits.insert(.traitBold) }
            if intent.contains(.emphasized) { traits.insert(.traitItalic) }
            if !traits.isEmpty,
               let descriptor = font.fontDescriptor.withSymbolicTraits(font.fontDescriptor.symbolicTraits.union(traits)) {
                attributes[.font] = UIFont(descriptor: descriptor, size: font.pointSize)
            }
        }
        if intent.contains(.strikethrough) {
            attributes[.strikethroughStyle] = NSUnderlineStyle.single.rawValue
        }
        if let link = run.link {
            attributes[.link] = link
        }
        result.append(NSAttributedString(string: String(parsed[run.range].characters), attributes: attributes))
    }
    if result.length == 0 {
        result.append(NSAttributedString(string: " ", attributes: [.font: font, .foregroundColor: color]))
    }
    return result
}

enum MarkdownBlock: Hashable {
    case code(String, String?)
    case heading(Int, String)
    case quote(String)
    case table(String)
    case rule
    case paragraph(String)
}

/// Splits on fences first (an unclosed one while streaming still renders as
/// code), then groups the remaining lines by kind.
func markdownBlocks(_ text: String) -> [MarkdownBlock] {
    var blocks: [MarkdownBlock] = []
    var paragraph: [String] = []
    var quote: [String] = []
    var table: [String] = []
    var code: [String]?
    var language: String?

    func flush() {
        if !paragraph.isEmpty {
            blocks.append(.paragraph(paragraph.joined(separator: "\n")))
            paragraph = []
        }
        if !quote.isEmpty {
            blocks.append(.quote(quote.joined(separator: "\n")))
            quote = []
        }
        if !table.isEmpty {
            blocks.append(.table(table.joined(separator: "\n")))
            table = []
        }
    }

    for line in text.components(separatedBy: "\n") {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        if code != nil {
            if trimmed.hasPrefix("```") {
                blocks.append(.code(code!.joined(separator: "\n"), language))
                code = nil
            } else {
                code!.append(line)
            }
            continue
        }
        if trimmed.hasPrefix("```") {
            flush()
            code = []
            let tag = trimmed.dropFirst(3).trimmingCharacters(in: .whitespaces)
            language = tag.isEmpty ? nil : tag
            continue
        }
        if trimmed.isEmpty {
            flush()
            continue
        }
        if trimmed.hasPrefix("#"), let space = trimmed.firstIndex(of: " "), trimmed[..<space].allSatisfy({ $0 == "#" }) {
            flush()
            blocks.append(.heading(min(trimmed.distance(from: trimmed.startIndex, to: space), 3), String(trimmed[space...]).trimmingCharacters(in: .whitespaces)))
            continue
        }
        if trimmed == "---" || trimmed == "***" || trimmed == "___" {
            flush()
            blocks.append(.rule)
            continue
        }
        if trimmed.hasPrefix(">") {
            if !paragraph.isEmpty || !table.isEmpty { flush() }
            quote.append(String(trimmed.dropFirst()).trimmingCharacters(in: .whitespaces))
            continue
        }
        if trimmed.hasPrefix("|") {
            if !paragraph.isEmpty || !quote.isEmpty { flush() }
            // The separator row is layout, not content.
            if trimmed.allSatisfy({ "|-: ".contains($0) }) { continue }
            table.append(trimmed)
            continue
        }
        if !quote.isEmpty || !table.isEmpty { flush() }
        paragraph.append(listMarker(line))
    }
    if let code { blocks.append(.code(code.joined(separator: "\n"), language)) }
    flush()
    return blocks
}

/// `- item` and `* item` read better as bullets; numbered items stay as typed.
private func listMarker(_ line: String) -> String {
    let indent = line.prefix { $0 == " " }
    let rest = line.dropFirst(indent.count)
    if rest.hasPrefix("- ") || rest.hasPrefix("* ") || rest.hasPrefix("+ ") {
        return String(indent) + "\u{2022} " + String(rest.dropFirst(2))
    }
    return line
}
