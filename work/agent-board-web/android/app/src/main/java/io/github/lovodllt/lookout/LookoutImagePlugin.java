package io.github.lovodllt.lookout;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.IOException;
import java.io.OutputStream;

@CapacitorPlugin(name = "LookoutImages")
public class LookoutImagePlugin extends Plugin {
    private static final int LIMIT = 8 * 1024 * 1024;

    @PluginMethod
    public void save(PluginCall call) {
        String type = call.getString("type", "");
        String encoded = call.getString("data", "");
        if (!type.matches("image/(png|jpeg|jpg|gif|webp)") || encoded.isEmpty() || encoded.length() > ((LIMIT + 2) / 3) * 4) {
            call.reject("图片格式或大小不受支持。");
            return;
        }
        String ext = type.equals("image/jpeg") ? "jpg" : type.substring(6);
        String name = "Lookout-" + System.currentTimeMillis() + "." + ext;
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            // The document picker grants access to a single user-chosen file on older phones.
            Intent picker = new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                .setType(type).putExtra(Intent.EXTRA_TITLE, name);
            startActivityForResult(call, picker, "chosenFile");
            return;
        }
        ContentResolver resolver = getContext().getContentResolver();
        ContentValues fields = new ContentValues();
        fields.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
        fields.put(MediaStore.MediaColumns.MIME_TYPE, type);
        fields.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/Lookout");
        fields.put(MediaStore.MediaColumns.IS_PENDING, 1);
        Uri target = null;
        try {
            target = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, fields);
            if (target == null) throw new IOException("No download location");
            write(target, encoded);
            fields.clear();
            fields.put(MediaStore.MediaColumns.IS_PENDING, 0);
            if (resolver.update(target, fields, null, null) != 1) throw new IOException("Download not published");
            JSObject result = new JSObject();
            result.put("location", "已下载到 Download/Lookout");
            call.resolve(result);
        } catch (IOException | RuntimeException failure) {
            if (target != null) {
                try { resolver.delete(target, null, null); } catch (RuntimeException ignored) {}
            }
            call.reject("下载失败，请检查手机存储空间后重试。");
        }
    }

    @ActivityCallback
    private void chosenFile(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Uri uri = result.getData() == null ? null : result.getData().getData();
        if (result.getResultCode() != Activity.RESULT_OK || uri == null) {
            call.resolve();
            return;
        }
        getBridge().execute(() -> {
            try {
                write(uri, call.getString("data", ""));
                JSObject response = new JSObject();
                response.put("location", "图片已保存");
                call.resolve(response);
            } catch (IOException | RuntimeException failure) {
                call.reject("保存失败，请选择其他位置。");
            }
        });
    }

    private void write(Uri uri, String encoded) throws IOException {
        byte[] data = Base64.decode(encoded, Base64.NO_WRAP);
        if (data.length == 0 || data.length > LIMIT) throw new IOException("Invalid image size");
        try (OutputStream output = getContext().getContentResolver().openOutputStream(uri, "w")) {
            if (output == null) throw new IOException("Cannot create file");
            output.write(data);
        }
    }
}
