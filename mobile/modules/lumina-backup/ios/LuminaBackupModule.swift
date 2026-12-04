import CryptoKit
import ExpoModulesCore
import Foundation

public class LuminaBackupModule: Module {
  private let hashQueue = DispatchQueue(
    label: "com.luminaphotos.hash",
    qos: .utility,
    attributes: .concurrent
  )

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
  }

  private func hashFileStreaming(uriString: String) throws -> String {
    let url: URL
    if let parsed = URL(string: uriString), parsed.isFileURL {
      url = parsed
    } else if uriString.hasPrefix("/") {
      url = URL(fileURLWithPath: uriString)
    } else {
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
