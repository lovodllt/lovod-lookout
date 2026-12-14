package io.github.lovodllt.lookout;

import android.os.Bundle;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(LookoutNotificationPlugin.class);
        registerPlugin(LookoutImagePlugin.class);
        super.onCreate(savedInstanceState);
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (bridge == null || bridge.getWebView() == null) {
                    moveTaskToBack(true);
                    return;
                }
                bridge.getWebView().evaluateJavascript(
                    "window.dispatchEvent(new Event('lookout-back', {cancelable:true}))",
                    unhandled -> {
                        if ("true".equals(unhandled) && !isFinishing()) moveTaskToBack(true);
                    });
            }
        });
    }

    @Override
    public void onStart() {
        super.onStart();
        LookoutNoticeMonitor.setForeground(this, true);
    }

    @Override
    public void onStop() {
        LookoutNoticeMonitor.setForeground(this, false);
        super.onStop();
    }
}
