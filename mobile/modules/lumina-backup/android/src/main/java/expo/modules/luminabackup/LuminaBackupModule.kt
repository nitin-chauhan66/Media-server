package expo.modules.luminabackup

import android.content.Context
import android.graphics.Bitmap
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.Build
import android.util.Size
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.InputStream
import java.security.MessageDigest
import java.util.concurrent.Callable
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

class LuminaBackupModule : Module() {
  private val hashExecutor = Executors.newFixedThreadPool(3)
  private val thumbExecutor = Executors.newFixedThreadPool(2)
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

    AsyncFunction("getVideoThumbnailAsync") { uriString: String, maxSizePx: Int ->
      val context = appContext.reactContext ?: return@AsyncFunction null
      val safeMaxPx = maxSizePx.coerceIn(128, 720)
      val future = thumbExecutor.submit(Callable<String?> {
        extractVideoThumbnailSafe(context, uriString, safeMaxPx)
      })
      future.get()
    }

    OnDestroy {
      hashExecutor.shutdownNow()
      thumbExecutor.shutdownNow()
    }
  }

  private fun extractVideoThumbnailSafe(
    context: Context,
    uriString: String,
    maxSizePx: Int,
  ): String? {
    return try {
      val cacheDir = File(context.cacheDir, "lumina-video-thumbs")
      if (!cacheDir.exists()) {
        cacheDir.mkdirs()
      }
      val keyDigest = MessageDigest.getInstance("SHA-256")
        .digest("$uriString#$maxSizePx".toByteArray())
        .joinToString("") { "%02x".format(it) }
      val outFile = File(cacheDir, "$keyDigest.jpg")
      if (outFile.exists() && outFile.length() > 0L) {
        return Uri.fromFile(outFile).toString()
      }

      var bitmap: Bitmap? = null
      try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && uriString.startsWith("content://")) {
          bitmap = try {
            context.contentResolver.loadThumbnail(
              Uri.parse(uriString),
              Size(maxSizePx, maxSizePx),
              null,
            )
          } catch (_: Throwable) {
            null
          }
        }

        if (bitmap == null) {
          val retriever = MediaMetadataRetriever()
          try {
            if (uriString.startsWith("content://")) {
              retriever.setDataSource(context, Uri.parse(uriString))
            } else {
              val path = if (uriString.startsWith("file://")) {
                Uri.parse(uriString).path ?: uriString.removePrefix("file://")
              } else {
                uriString
              }
              retriever.setDataSource(path)
            }
            bitmap = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
              retriever.getScaledFrameAtTime(
                -1L,
                MediaMetadataRetriever.OPTION_CLOSEST_SYNC,
                maxSizePx,
                maxSizePx,
              )
            } else {
              retriever.getFrameAtTime(-1L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
            }
          } finally {
            try {
              retriever.release()
            } catch (_: Throwable) {
              // Ignore release failures
            }
          }
        }

        val rawBitmap = bitmap ?: return null
        val scaledBitmap = scaleDownToRgb565(rawBitmap, maxSizePx)
        val tmpFile = File(cacheDir, "$keyDigest.tmp")
        FileOutputStream(tmpFile).use { fos ->
          scaledBitmap.compress(Bitmap.CompressFormat.JPEG, 70, fos)
        }
        if (scaledBitmap !== rawBitmap && !scaledBitmap.isRecycled) {
          scaledBitmap.recycle()
        }
        if (tmpFile.exists() && tmpFile.length() > 0L) {
          if (outFile.exists()) outFile.delete()
          tmpFile.renameTo(outFile)
          Uri.fromFile(outFile).toString()
        } else {
          tmpFile.delete()
          null
        }
      } finally {
        bitmap?.let {
          if (!it.isRecycled) it.recycle()
        }
      }
    } catch (_: Throwable) {
      null
    }
  }

  private fun scaleDownToRgb565(bitmap: Bitmap, maxSizePx: Int): Bitmap {
    val w = bitmap.width
    val h = bitmap.height
    if (w <= 0 || h <= 0) {
      return bitmap
    }
    val ratio = if (w > maxSizePx || h > maxSizePx) {
      minOf(maxSizePx.toFloat() / w.toFloat(), maxSizePx.toFloat() / h.toFloat())
    } else {
      1f
    }
    val targetW = maxOf(1, (w * ratio).toInt())
    val targetH = maxOf(1, (h * ratio).toInt())
    val scaled = if (targetW != w || targetH != h) {
      Bitmap.createScaledBitmap(bitmap, targetW, targetH, true)
    } else {
      bitmap
    }
    if (scaled.config == Bitmap.Config.RGB_565) {
      return scaled
    }
    val rgb565 = scaled.copy(Bitmap.Config.RGB_565, false)
    if (scaled !== bitmap && !scaled.isRecycled) {
      scaled.recycle()
    }
    return rgb565 ?: scaled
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
