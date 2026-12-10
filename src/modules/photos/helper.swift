// Reads the owner's photo library through PhotoKit and classifies images with Vision, on this Mac,
// without opening the Photos app. One JSON object per output line.
//
//   helper auth                      -> {"status": "authorized" | "denied" | ...}
//   helper recent <sinceUnix> <max>  -> {"id", "taken" (unix seconds), "filename", "screenshot", "video"} per asset, oldest first
//   helper export <dir> <id>...      -> {"id", "path"} or {"id", "error"} per asset (JPEG, longest side 2048)
//   helper classify <image>...       -> {"path", "labels": [{"id", "confidence"}], "textChars"} per image
import AppKit
import Foundation
import Photos
import Vision

let encoder = JSONEncoder()
func emit<T: Encodable>(_ value: T) {
    if let data = try? encoder.encode(value), let line = String(data: data, encoding: .utf8) {
        print(line)
        fflush(stdout)
    }
}
func fail(_ message: String) -> Never {
    FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
    exit(2)
}

func authorize() -> PHAuthorizationStatus {
    var status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
    if status == .notDetermined {
        let done = DispatchSemaphore(value: 0)
        PHPhotoLibrary.requestAuthorization(for: .readWrite) { s in status = s; done.signal() }
        done.wait()
    }
    return status
}

func statusName(_ s: PHAuthorizationStatus) -> String {
    switch s {
    case .authorized: return "authorized"
    case .limited: return "limited"
    case .denied: return "denied"
    case .restricted: return "restricted"
    case .notDetermined: return "notDetermined"
    @unknown default: return "unknown"
    }
}

func requireAccess() {
    let s = authorize()
    if s != .authorized && s != .limited { fail("photo library access is \(statusName(s))") }
}

struct Asset: Encodable { let id: String; let taken: Double; let filename: String; let screenshot: Bool; let video: Bool }
struct Exported: Encodable { let id: String; let path: String?; let error: String? }
struct Label: Encodable { let id: String; let confidence: Float }
struct Classified: Encodable { let path: String; let labels: [Label]; let textChars: Int; let error: String? }

let args = Array(CommandLine.arguments.dropFirst())
guard let command = args.first else { fail("usage: helper auth | recent | export | classify") }

switch command {
case "auth":
    struct Status: Encodable { let status: String }
    emit(Status(status: statusName(authorize())))

case "recent":
    guard args.count == 3, let since = Double(args[1]), let max = Int(args[2]) else { fail("usage: helper recent <sinceUnix> <max>") }
    requireAccess()
    let options = PHFetchOptions()
    options.predicate = NSPredicate(format: "creationDate > %@", Date(timeIntervalSince1970: since) as NSDate)
    options.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: true)]
    options.fetchLimit = max
    PHAsset.fetchAssets(with: options).enumerateObjects { asset, _, _ in
        let name = PHAssetResource.assetResources(for: asset).first?.originalFilename ?? ""
        emit(Asset(
            id: asset.localIdentifier,
            taken: asset.creationDate?.timeIntervalSince1970 ?? 0,
            filename: name,
            screenshot: asset.mediaSubtypes.contains(.photoScreenshot),
            video: asset.mediaType != .image
        ))
    }

case "export":
    guard args.count >= 3 else { fail("usage: helper export <dir> <id>...") }
    requireAccess()
    let dir = URL(fileURLWithPath: args[1])
    let ids = Array(args.dropFirst(2))
    let assets = PHAsset.fetchAssets(withLocalIdentifiers: ids, options: nil)
    var found: [String: PHAsset] = [:]
    assets.enumerateObjects { a, _, _ in found[a.localIdentifier] = a }
    let options = PHImageRequestOptions()
    options.isSynchronous = true
    options.isNetworkAccessAllowed = true
    options.deliveryMode = .highQualityFormat
    options.resizeMode = .exact
    for id in ids {
        guard let asset = found[id] else { emit(Exported(id: id, path: nil, error: "not in the library")); continue }
        let scale = min(1.0, 2048.0 / Double(max(asset.pixelWidth, asset.pixelHeight, 1)))
        let size = CGSize(width: Double(asset.pixelWidth) * scale, height: Double(asset.pixelHeight) * scale)
        var image: NSImage?
        var problem: String?
        PHImageManager.default().requestImage(for: asset, targetSize: size, contentMode: .aspectFit, options: options) { img, info in
            image = img
            if let err = info?[PHImageErrorKey] as? Error { problem = "\(err)" }
        }
        guard let img = image, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let jpeg = rep.representation(using: .jpeg, properties: [.compressionFactor: 0.85]) else {
            emit(Exported(id: id, path: nil, error: problem ?? "no image data")); continue
        }
        let safe = id.replacingOccurrences(of: "[^A-Za-z0-9-]", with: "_", options: .regularExpression)
        let out = dir.appendingPathComponent("\(safe).jpeg")
        do { try jpeg.write(to: out); emit(Exported(id: id, path: out.path, error: nil)) }
        catch { emit(Exported(id: id, path: nil, error: "\(error)")) }
    }

case "classify":
    for path in args.dropFirst() {
        let handler = VNImageRequestHandler(url: URL(fileURLWithPath: path), options: [:])
        let classify = VNClassifyImageRequest()
        let text = VNRecognizeTextRequest()
        text.recognitionLevel = .fast
        do {
            try handler.perform([classify, text])
            let labels = (classify.results ?? []).filter { $0.confidence >= 0.1 }.prefix(15)
                .map { Label(id: $0.identifier, confidence: $0.confidence) }
            let chars = (text.results ?? []).compactMap { $0.topCandidates(1).first?.string.count }.reduce(0, +)
            emit(Classified(path: path, labels: Array(labels), textChars: chars, error: nil))
        } catch {
            emit(Classified(path: path, labels: [], textChars: 0, error: "\(error)"))
        }
    }

default:
    fail("unknown command \(command)")
}
