package expo.modules.luminabackup

import android.content.Context
import android.net.Uri
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.FileInputStream
import java.io.InputStream
import java.security.MessageDigest
import java.util.concurrent.Callable
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

class LuminaBackupModule : Module() {
  private val hashExecutor = Executors.newFixedThreadPool(3)
  private val cancelled = AtomicBoolean(false)

  override fun definition() = ModuleDefinition {
    Name("LuminaBackup")

    AsyncFunction("cancelHashingAsync") {
      cancelled.set(true)
    }

    AsyncFunction("computeSha256Async") { uriString: String ->
      cancelled.set(false)
      val context = appContext.reactContext
        ?: throw IllegalStateException("React context unavailable")
      hashUriStreaming(context, uriString)
    }

    AsyncFunction("computeSha256BatchAsync") { uriStrings: List<String> ->
      cancelled.set(false)
      val context = appContext.reactContext
        ?: throw IllegalStateException("React context unavailable")
      val results = ConcurrentHashMap<String, String>()
      val tasks = uriStrings.map { uri ->
        Callable {
          if (cancelled.get()) return@Callable
          try {
            hashUriStreaming(context, uri)?.let { digest ->
              results[uri] = digest
            }
          } catch (_: Throwable) {
            // Skip unreadable URIs; JS pipeline handles individual fallback/classification
          }
        }
      }
      val futures = hashExecutor.invokeAll(tasks)
      for (f in futures) {
        f.get()
      }
      results.toMap()
    }

    OnDestroy {
      hashExecutor.shutdownNow()
    }
  }

  private fun hashUriStreaming(context: Context, uriString: String): String? {
    val input: InputStream = if (uriString.startsWith("content://")) {
      context.contentResolver.openInputStream(Uri.parse(uriString))
        ?: throw IllegalStateException("Cannot open content URI: $uriString")
    } else {
      val path = if (uriString.startsWith("file://")) {
        Uri.parse(uriString).path ?: uriString.removePrefix("file://")
      } else {
        uriString
      }
      FileInputStream(File(path))
    }

    input.use { stream ->
      val digest = MessageDigest.getInstance("SHA-256")
      val buffer = ByteArray(65_536)
      while (true) {
        if (cancelled.get()) return null
        val read = stream.read(buffer)
        if (read <= 0) break
        digest.update(buffer, 0, read)
      }
      return digest.digest().joinToString("") { "%02x".format(it) }
    }
  }
}
