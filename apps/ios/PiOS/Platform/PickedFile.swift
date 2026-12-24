import CoreTransferable
import Foundation
import UniformTypeIdentifiers

/// A file from the photo library under its own name. The system deletes what
/// it hands over once the import returns, so it is copied out first.
struct PickedFile: Transferable {
    let url: URL

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .item) { received in
            PickedFile(url: try temporaryPlace(for: received.file.lastPathComponent) { try FileManager.default.copyItem(at: received.file, to: $0) })
        }
    }
}

/// Puts a file in a temporary folder of its own, so its name stays as it is
/// and two files of one name never meet.
func temporaryPlace(for name: String, _ write: (URL) throws -> Void) throws -> URL {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let url = folder.appendingPathComponent(name.isEmpty ? "download" : name)
    try write(url)
    return url
}
