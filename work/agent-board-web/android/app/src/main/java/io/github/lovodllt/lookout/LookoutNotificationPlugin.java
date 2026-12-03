package io.github.lovodllt.lookout;

import android.Manifest;
import android.os.Build;
import androidx.core.app.NotificationManagerCompat;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import org.json.JSONException;

@CapacitorPlugin(name = "LookoutNotifications", permissions = {
    @Permission(alias = "notifications", strings = { Manifest.permission.POST_NOTIFICATIONS })
})
public class LookoutNotificationPlugin extends Plugin {
    @Override
    public void load() {
        LookoutNoticeMonitor.channels(getContext());
    }

    private boolean granted() {
        return (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || getPermissionState("notifications") == PermissionState.GRANTED)
            && NotificationManagerCompat.from(getContext()).areNotificationsEnabled();
    }

    @PluginMethod
    public void status(PluginCall call) {
        JSObject result = new JSObject();
        result.put("granted", granted());
        call.resolve(result);
    }

    @PluginMethod
    public void request(PluginCall call) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && getPermissionState("notifications") != PermissionState.GRANTED) {
            requestPermissionForAlias("notifications", call, "notificationPermissionResult");
        } else {
            status(call);
        }
    }

    @PermissionCallback
    private void notificationPermissionResult(PluginCall call) {
        status(call);
    }

    @PluginMethod
    public void configure(PluginCall call) {
        try {
            String origin = LookoutNoticeMonitor.validateOrigin(call.getString("origin", ""));
            LookoutNoticeMonitor.configure(getContext(), origin, call.getBoolean("enabled", false),
                call.getBoolean("question", true), call.getBoolean("completed", true));
            call.resolve();
        } catch (IllegalArgumentException | IllegalStateException error) {
            call.reject(error.getMessage(), error);
        }
    }

    @PluginMethod
    public void observe(PluginCall call) {
        JSArray tasks = call.getArray("tasks");
        try {
            if (tasks != null && granted()) LookoutNoticeMonitor.observe(getContext(), call.getString("origin", ""),
                tasks, call.getLong("generatedAt", 0L));
            call.resolve();
        } catch (JSONException error) {
            call.reject("无法处理会话提醒。", error);
        }
    }
}
