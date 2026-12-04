import AVFoundation
import CryptoKit
import ExpoModulesCore
import Foundation
import UIKit

public class LuminaBackupModule: Module {
  private let hashQueue = DispatchQueue(
    label: "com.luminaphotos.hash",
    qos: .utility,
    attributes: .concurrent
  )
  private let thumbSemaphore = DispatchSemaphore(value: 2)

  private let cancelLock = NSLock()
  private var isCancelled = false

  private func setCancelled(_ value: Bool) {
    cancelLock.lock()
    isCancelled = value
    cancelLock.unlock()
  }

  private func getCancelled() -> Bool {
    cancelLock.lock()
    let valNow = isCancelled
    cancelLock.unlock()
    return valNow
  }

  public func definition() -> ModuleDefinition {
    Name("LuminaBackup")

    AsyncFunction("cancelHashingAsync") {
      self.setCancelled(true)
    }

    AsyncFunction("computeSha256Async") { (uriString: String) -> String in
      self.setCancelled(false)
      return try self.hashFileStreaming(uriString: uriString)
    }

    AsyncFunction("computeSha256BatchAsync") { (uriStrings: [String]) -> [String: String] in
      self.setCancelled(false)
      let group = DispatchGroup()
      let semaphore = DispatchSemaphore(value: 3)
      let lock = NSLock()
      var results: [String: String] = [:]

      for uri in uriStrings {
        group.enter()
        self.hashQueue.async {
          semaphore.wait()
          defer {
            semaphore.signal()
            group.leave()
          }
          if self.getCancelled() { return }
          if let digest = try? self.hashFileStreaming(uriString: uri) {
            lock.lock()
            results[uri] = digest
            lock.unlock()
          }
        }
      }

      group.wait()
      return results
    }

    AsyncFunction("getVideoThumbnailAsync") { (uriString: String, maxSizePx: Int) -> String? in
      let safeMaxPx = max(128, min(maxSizePx, 720))
      return self.extractVideoThumbnailSafe(uriString: uriString, maxSizePx: safeMaxPx)
    }
  }

  private func extractVideoThumbnailSafe(uriString: String, maxSizePx: Int) -> String? {
    self.thumbSemaphore.wait()
    defer { self.thumbSemaphore.signal() }

    return autoreleasepool {
      guard let url = self.resolveLocalFileUrl(uriString: uriString) else {
        return nil
      }
      guard let cachesDir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first else {
        return nil
      }
      let thumbDir = cachesDir.appendingPathComponent("lumina-video-thumbs", isDirectory: true)
      try? FileManager.default.createDirectory(at: thumbDir, withIntermediateDirectories: true)

      let keyData = Data("\(uriString)#\(maxSizePx)".utf8)
      let keyHex = SHA256.hash(data: keyData).map { String(format: "%02x", $0) }.joined()
      let outUrl = thumbDir.appendingPathComponent("\(keyHex).jpg")
      if FileManager.default.fileExists(atPath: outUrl.path) {
        return outUrl.absoluteString
      }

      let asset = AVURLAsset(url: url)
      let generator = AVAssetImageGenerator(asset: asset)
      generator.appliesPreferredTrackTransform = true
      generator.maximumSize = CGSize(width: maxSizePx, height: maxSizePx)
      generator.requestedTimeToleranceBefore = .positiveInfinity
      generator.requestedTimeToleranceAfter = .positiveInfinity

      do {
        let cgImage = try generator.copyCGImage(at: .zero, actualTime: nil)
        let uiImage = UIImage(cgImage: cgImage)
        guard let jpegData = uiImage.jpegData(compressionQuality: 0.7) else {
          return nil
        }
        try jpegData.write(to: outUrl, options: .atomic)
        return outUrl.absoluteString
      } catch {
        return nil
      }
    }
  }

  private func resolveLocalFileUrl(uriString: String) -> URL? {
    if let parsed = URL(string: uriString), parsed.isFileURL {
      return parsed
    }
    if uriString.hasPrefix("/") {
      return URL(fileURLWithPath: uriString)
    }
    return nil
  }

  private func hashFileStreaming(uriString: String) throws -> String {
    guard let url = self.resolveLocalFileUrl(uriString: uriString) else {
      throw NSError(
        domain: "LuminaBackup",
        code: 1,
        userInfo: [NSLocalizedDescriptionKey: "Invalid file URI: \(uriString)"]
      )
    }
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }

    var hasher = SHA256()
    while true {
      if self.getCancelled() {
        throw NSError(
          domain: "LuminaBackup",
          code: 2,
          userInfo: [NSLocalizedDescriptionKey: "Hashing cancelled"]
        )
      }
      let shouldContinue = try autoreleasepool {
        let chunk = try handle.read(upToCount: 65_536)
        guard let data = chunk, !data.isEmpty else { return false }
        hasher.update(data: data)
        return true
      }
      if !shouldContinue { break }
    }
    let digest = hasher.finalize()
    return digest.map { String(format: "%02x", $0) }.joined()
  }
}
