package io.github.lovodllt.lookout;

import android.app.job.JobParameters;
import android.app.job.JobService;
import android.os.Handler;
import android.os.Looper;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

public class LookoutNoticeJob extends JobService {
    private JobParameters active;
    private Thread worker;

    @Override
    public boolean onStartJob(JobParameters params) {
        String origin = LookoutNoticeMonitor.backgroundOrigin(this);
        if (origin.isEmpty()) return false;
        active = params;
        worker = new Thread(() -> {
            try {
                JSONObject snapshot = fetch(origin);
                JSONArray tasks = snapshot.optJSONArray("tasks");
                if (tasks != null && !Thread.currentThread().isInterrupted()) {
                    LookoutNoticeMonitor.observe(this, origin, tasks, snapshot.optLong("generatedAt"));
                }
            } catch (IOException | JSONException ignored) {
                // Keep the last observation while the private network is unavailable.
            } finally {
                new Handler(Looper.getMainLooper()).post(() -> {
                    if (active != params) return;
                    active = null;
                    worker = null;
                    jobFinished(params, false);
                });
            }
        }, "lookout-notifications");
        worker.start();
        return true;
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        if (active == params) {
            active = null;
            if (worker != null) worker.interrupt();
            worker = null;
        }
        return false;
    }

    private JSONObject fetch(String origin) throws IOException, JSONException {
        HttpsURLConnection connection = (HttpsURLConnection) new URL(origin + "/api/v2/snapshot").openConnection();
        connection.setInstanceFollowRedirects(false);
        connection.setConnectTimeout(5000);
        connection.setReadTimeout(5000);
        connection.setUseCaches(false);
        try {
            if (connection.getResponseCode() != 200) throw new IOException("Lookout snapshot unavailable");
            try (InputStream input = connection.getInputStream(); ByteArrayOutputStream bytes = new ByteArrayOutputStream()) {
                byte[] chunk = new byte[8192];
                for (int count; (count = input.read(chunk)) != -1;) {
                    if (bytes.size() + count > 2 * 1024 * 1024) throw new IOException("Lookout snapshot too large");
                    bytes.write(chunk, 0, count);
                }
                return new JSONObject(new String(bytes.toByteArray(), StandardCharsets.UTF_8));
            }
        } finally {
            connection.disconnect();
        }
    }
}
