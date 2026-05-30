package io.ionic.starter;

import android.app.Activity;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.util.Base64;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;

/**
 * Opens the on-device Files picker (ACTION_OPEN_DOCUMENT + EXTRA_LOCAL_ONLY).
 * Avoids gallery, Terabox, Google Drive, and other cloud pickers.
 */
@CapacitorPlugin(name = "LocalAudioPicker")
public class LocalAudioPickerPlugin extends Plugin {

  @PluginMethod
  public void pickLocalAudio(PluginCall call) {
    // OPEN_DOCUMENT shows Downloads/Music folders (not empty "Recent" sheet).
    Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
    intent.addCategory(Intent.CATEGORY_OPENABLE);
    intent.setType("*/*");
    intent.putExtra(Intent.EXTRA_LOCAL_ONLY, true);
    intent.putExtra(
      Intent.EXTRA_MIME_TYPES,
      new String[] {
        "audio/*",
        "audio/mpeg",
        "audio/mp3",
        "audio/mp4",
        "audio/x-m4a",
        "audio/aac",
        "audio/wav",
        "audio/ogg",
        "audio/webm",
        "video/mp4",
        "application/octet-stream",
      }
    );
    intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
    intent.addFlags(Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
    startActivityForResult(call, intent, "pickLocalAudioResult");
  }

  @ActivityCallback
  private void pickLocalAudioResult(PluginCall call, ActivityResult result) {
    if (call == null) {
      return;
    }
    if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null) {
      call.reject("CANCELLED");
      return;
    }
    Uri uri = result.getData().getData();
    if (uri == null) {
      call.reject("CANCELLED");
      return;
    }
    try {
      String fileName = queryDisplayName(uri);
      String mime = getContext().getContentResolver().getType(uri);
      mime = normalizePlaybackMime(mime, fileName);
      byte[] bytes = readUriBytes(uri);
      if (bytes.length == 0) {
        call.reject("Empty audio file");
        return;
      }
      String b64 = Base64.encodeToString(bytes, Base64.NO_WRAP);
      String dataUrl = "data:" + mime + ";base64," + b64;
      JSObject ret = new JSObject();
      ret.put("dataUrl", dataUrl);
      ret.put("mimeType", mime);
      ret.put("fileName", fileName);
      call.resolve(ret);
    } catch (Exception e) {
      call.reject("Failed to read audio: " + e.getMessage());
    }
  }

  /** MP4/M4A from video converters often report video/mp4 — WebView audio needs audio/*. */
  private String normalizePlaybackMime(String mime, String fileName) {
    String ext = "";
    if (fileName != null) {
      int dot = fileName.lastIndexOf('.');
      if (dot >= 0 && dot < fileName.length() - 1) {
        ext = fileName.substring(dot + 1).toLowerCase();
      }
    }
    if (mime != null && mime.startsWith("audio/")) {
      return mime;
    }
    if ("mp3".equals(ext)) {
      return "audio/mpeg";
    }
    if ("wav".equals(ext)) {
      return "audio/wav";
    }
    if ("ogg".equals(ext)) {
      return "audio/ogg";
    }
    if ("webm".equals(ext)) {
      return "audio/webm";
    }
    if ("aac".equals(ext)) {
      return "audio/aac";
    }
    if ("m4a".equals(ext) || "mp4".equals(ext) || "caf".equals(ext)) {
      return "audio/mp4";
    }
    if (mime != null && !mime.isEmpty()) {
      if (mime.startsWith("video/") || "application/octet-stream".equals(mime)) {
        return "audio/mp4";
      }
      return mime;
    }
    return "audio/mp4";
  }

  private String queryDisplayName(Uri uri) {
    try (Cursor c = getContext().getContentResolver().query(uri, null, null, null, null)) {
      if (c != null && c.moveToFirst()) {
        int idx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME);
        if (idx >= 0) {
          return c.getString(idx);
        }
      }
    } catch (Exception ignored) {
      /* noop */
    }
    return "audio";
  }

  private byte[] readUriBytes(Uri uri) throws Exception {
    try (InputStream in = getContext().getContentResolver().openInputStream(uri);
      ByteArrayOutputStream out = new ByteArrayOutputStream()) {
      if (in == null) {
        throw new Exception("Cannot open file");
      }
      byte[] buf = new byte[8192];
      int n;
      while ((n = in.read(buf)) > 0) {
        out.write(buf, 0, n);
      }
      return out.toByteArray();
    }
  }
}
