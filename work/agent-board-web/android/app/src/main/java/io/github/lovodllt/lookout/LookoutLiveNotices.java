package io.github.lovodllt.lookout;

import android.app.Notification;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import androidx.core.content.ContextCompat;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

public class LookoutLiveNotices extends Service {
    private static final int NOTIFICATION_ID = 7413;
    private static volatile boolean running;
    private ScheduledExecutorService worker;

    static boolean isRunning() { return running; }

    static void sync(Context context) {
        Context app = context.getApplicationContext();
        Intent service = new Intent(app, LookoutLiveNotices.class);
        if (LookoutNoticeMonitor.backgroundOrigin(app).isEmpty()) {
            app.stopService(service);
        } else if (LookoutNoticeMonitor.isForeground() && !running) {
            try { ContextCompat.startForegroundService(app, service); }
            catch (IllegalStateException ignored) {
                // Android can deny the start after the activity has gone to the background.
            }
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (LookoutNoticeMonitor.backgroundOrigin(this).isEmpty()) {
            stopSelf();
            return START_NOT_STICKY;
        }
        Notification notification = LookoutNoticeMonitor.runningNotification(this);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
        } catch (IllegalStateException | SecurityException unavailable) {
            stopSelf();
            return START_NOT_STICKY;
        }
        running = true;
        if (worker == null) {
            worker = Executors.newSingleThreadScheduledExecutor();
            worker.scheduleAtFixedRate(this::poll, 0, 10, TimeUnit.SECONDS);
        }
        return START_NOT_STICKY;
    }

    private void poll() {
        String origin = LookoutNoticeMonitor.backgroundOrigin(this);
        if (origin.isEmpty()) { stopSelf(); return; }
        if (!LookoutNoticeMonitor.isForeground()) LookoutNoticeConnection.refresh(this, origin);
    }

    @Override
    public void onTimeout(int startId, int fgsType) {
        stopSelf();
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }

    @Override
    public void onDestroy() {
        running = false;
        if (worker != null) worker.shutdownNow();
        stopForeground(STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }
}
