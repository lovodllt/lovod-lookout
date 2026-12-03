package io.github.lovodllt.lookout;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.job.JobInfo;
import android.app.job.JobScheduler;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import java.net.URI;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

final class LookoutNoticeMonitor {
    private static final int JOB_ID = 7412;
    private static final String QUESTION_CHANNEL = "lookout-questions";
    private static final String COMPLETED_CHANNEL = "lookout-completed";

    private LookoutNoticeMonitor() {}

    private static SharedPreferences settings(Context context) {
        return context.getSharedPreferences("lookout-notifications", Context.MODE_PRIVATE);
    }

    static String validateOrigin(String value) {
        URI uri = URI.create(value);
        if (!"https".equals(uri.getScheme()) || uri.getHost() == null || uri.getUserInfo() != null
            || uri.getRawQuery() != null || uri.getRawFragment() != null
            || !(uri.getPath().isEmpty() || uri.getPath().equals("/"))) {
            throw new IllegalArgumentException("无效的看板提醒地址。");
        }
        return "https://" + uri.getRawAuthority();
    }

    static synchronized void configure(Context context, String origin, boolean enabled, boolean question, boolean completed) {
        SharedPreferences current = settings(context);
        SharedPreferences.Editor update = current.edit().putString("origin", origin).putBoolean("enabled", enabled)
            .putBoolean("question", question).putBoolean("completed", completed);
        if (!origin.equals(current.getString("origin", "")) || enabled != current.getBoolean("enabled", false)) {
            update.remove("snapshot");
        }
        update.apply();

        JobScheduler scheduler = context.getSystemService(JobScheduler.class);
        if (!enabled || (!question && !completed)) {
            scheduler.cancel(JOB_ID);
        } else if (scheduler.getPendingJob(JOB_ID) == null) {
            JobInfo job = new JobInfo.Builder(JOB_ID, new ComponentName(context, LookoutNoticeJob.class))
                .setPeriodic(15 * 60 * 1000L).build();
            if (scheduler.schedule(job) != JobScheduler.RESULT_SUCCESS) {
                throw new IllegalStateException("安卓暂时无法注册后台提醒。");
            }
        }
    }

    static String backgroundOrigin(Context context) {
        SharedPreferences settings = settings(context);
        return settings.getBoolean("enabled", false) && NotificationManagerCompat.from(context).areNotificationsEnabled()
            ? settings.getString("origin", "") : "";
    }

    static void channels(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        manager.createNotificationChannel(new NotificationChannel(QUESTION_CHANNEL, "提问提醒", NotificationManager.IMPORTANCE_HIGH));
        manager.createNotificationChannel(new NotificationChannel(COMPLETED_CHANNEL, "完成提醒", NotificationManager.IMPORTANCE_HIGH));
    }

    private static JSONObject fields(JSONObject parent, String key) {
        JSONObject value = parent.optJSONObject(key);
        return value == null ? new JSONObject() : value;
    }

    static synchronized void observe(Context context, String origin, JSONArray tasks, long observedAt) throws JSONException {
        if (origin.isEmpty() || !origin.equals(backgroundOrigin(context)) || observedAt <= 0) return;
        SharedPreferences settings = settings(context);
        JSONObject previous = new JSONObject(settings.getString("snapshot", "{}"));
        if (observedAt <= previous.optLong("observedAt")) return;
        JSONObject previousTasks = fields(previous, "tasks");
        JSONObject previousDevices = fields(previous, "devices");
        JSONObject currentTasks = new JSONObject();
        JSONObject currentDevices = new JSONObject();
        for (int i = 0; i < tasks.length(); i++) {
            JSONObject task = tasks.optJSONObject(i);
            if (task == null) continue;
            String id = task.optString("id");
            if (id.isEmpty()) continue;
            String title = task.optString("title", "lovod-lookout");
            String device = task.optString("deviceId", "local");
            long lastSeen = previousDevices.optLong(device);
            JSONObject before = fields(previousTasks, id);
            if (!task.optBoolean("deviceOnline", true)) {
                if (previousTasks.has(id)) currentTasks.put(id, before);
                if (lastSeen > 0 && !currentDevices.has(device)) currentDevices.put(device, lastSeen);
                continue;
            }
            currentDevices.put(device, observedAt);

            String question = task.optString("questionKey", "");
            if (question.isEmpty() && "question".equals(fields(task, "waiting").optString("reason"))) {
                question = task.optString("statusSince", "waiting");
            }
            String priorQuestion = before.optString("question");
            long completed = "done".equals(task.optString("turnOutcome")) ? fields(task, "turn").optLong("endedAt") : 0;
            long priorCompleted = before.optLong("completed");
            if (lastSeen > 0 && !question.isEmpty() && !question.equals(priorQuestion) && settings.getBoolean("question", true)) {
                show(context, id, title, "question");
            }
            if (lastSeen > 0 && completed > (priorCompleted > 0 ? priorCompleted : lastSeen) && settings.getBoolean("completed", true)) {
                show(context, id, title, "completed");
            }
            currentTasks.put(id, new JSONObject().put("question", question.isEmpty() && !"waiting".equals(priorQuestion) ? priorQuestion : question)
                .put("completed", Math.max(completed, priorCompleted)));
        }
        settings.edit().putString("snapshot", new JSONObject().put("observedAt", observedAt)
            .put("tasks", currentTasks).put("devices", currentDevices).toString()).apply();
    }

    private static void show(Context context, String taskId, String title, String kind) {
        channels(context);
        boolean question = "question".equals(kind);
        title = title.replaceAll("[\r\n]+", " ").trim();
        if (title.length() > 140) title = title.substring(0, 140);
        Intent intent = new Intent(context, MainActivity.class).setAction(Intent.ACTION_MAIN);
        PendingIntent open = PendingIntent.getActivity(context, 0, intent, PendingIntent.FLAG_IMMUTABLE);
        NotificationCompat.Builder notification = new NotificationCompat.Builder(context, question ? QUESTION_CHANNEL : COMPLETED_CHANNEL)
            .setSmallIcon(R.drawable.lookout_notification)
            .setContentTitle(question ? "会话等你回答" : "会话已完成")
            .setContentText(title)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setDefaults(NotificationCompat.DEFAULT_ALL)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setContentIntent(open)
            .setAutoCancel(true);
        try {
            NotificationManagerCompat.from(context).notify(kind + ":" + taskId, 1, notification.build());
        } catch (SecurityException ignored) {
            // Android can revoke permission between observation and notification.
        }
    }
}
