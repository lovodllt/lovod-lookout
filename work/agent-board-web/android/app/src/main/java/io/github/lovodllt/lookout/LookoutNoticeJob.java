package io.github.lovodllt.lookout;

import android.app.job.JobParameters;
import android.app.job.JobService;
import android.os.Handler;
import android.os.Looper;

public class LookoutNoticeJob extends JobService {
    private JobParameters active;
    private Thread worker;

    @Override
    public boolean onStartJob(JobParameters params) {
        String origin = LookoutNoticeMonitor.backgroundOrigin(this);
        if (origin.isEmpty() || LookoutLiveNotices.isRunning() || LookoutNoticeMonitor.isForeground()) return false;
        active = params;
        worker = new Thread(() -> {
            try {
                LookoutNoticeConnection.refresh(this, origin);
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

}
