package com.ai.codex;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.util.Log;
import com.ai.codex.termux.TermuxRuntime;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * De-virtualized native Android foreground service running TermuxRuntime,
 * native `codex app-server`, and the local WebView HTTP/WebSocket bridge.
 */
public final class CodexNativeService extends Service {
    public static final String ACTION_START = "com.ai.codex.action.NATIVE_START";
    public static final String ACTION_STOP = "com.ai.codex.action.NATIVE_STOP";
    public static final String ACTION_RESTART = "com.ai.codex.action.NATIVE_RESTART";

    private static final String TAG = "CodexNativeService";
    private static final String CHANNEL_ID = "codex_native_runtime";
    private static final int NOTIFICATION_ID = 4101;

    public static final class State {
        public final String phase; // idle, extracting, launching, ready, error, stopping
        public final String detail;
        public final String appUrl;
        public final int port;
        public final String token;
        public final String codexVersion;
        public final String homePath;
        public final String projectsPath;

        State(String phase, String detail, String appUrl, int port, String token,
              String codexVersion, String homePath, String projectsPath) {
            this.phase = phase;
            this.detail = detail;
            this.appUrl = appUrl;
            this.port = port;
            this.token = token;
            this.codexVersion = codexVersion;
            this.homePath = homePath;
            this.projectsPath = projectsPath;
        }
    }

    public interface StateListener {
        void onStateChanged(State state);
    }

    private static volatile State currentState = new State("idle", "", "", 0, "", "", "", "");
    private static final CopyOnWriteArrayList<StateListener> listeners = new CopyOnWriteArrayList<>();
    private static volatile CodexNativeService instance;

    private final ExecutorService lifecycle = Executors.newSingleThreadExecutor(r -> new Thread(r, "Codex-Native-Lifecycle"));
    private TermuxRuntime runtime;
    private CodexAppServerBridge bridge;
    private CodexLocalHttpServer httpServer;

    public static State getState() {
        return currentState;
    }

    public static void addListener(StateListener listener) {
        listeners.addIfAbsent(listener);
        listener.onStateChanged(currentState);
    }

    public static void removeListener(StateListener listener) {
        listeners.remove(listener);
    }

    public static void startService(Context context) {
        Intent intent = new Intent(context, CodexNativeService.class).setAction(ACTION_START);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            context.startForegroundService(intent);
        } else {
            context.startService(intent);
        }
    }

    public static void restartBackend(Context context) {
        Intent intent = new Intent(context, CodexNativeService.class).setAction(ACTION_RESTART);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            context.startForegroundService(intent);
        } else {
            context.startService(intent);
        }
    }

    public static void stopService(Context context) {
        context.startService(new Intent(context, CodexNativeService.class).setAction(ACTION_STOP));
    }

    private static void publish(State state) {
        currentState = state;
        for (StateListener l : listeners) {
            try { l.onStateChanged(state); } catch (Exception ignored) {}
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        ensureNotificationChannel();
        startForegroundSafe("正在启动 Codex 原生引擎...");
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : ACTION_START;
        if (ACTION_STOP.equals(action)) {
            lifecycle.execute(() -> {
                shutdownResources();
                publish(new State("idle", "已停止", "", 0, "", "", "", ""));
                stopForeground(STOP_FOREGROUND_REMOVE);
                stopSelf();
            });
            return START_NOT_STICKY;
        }
        if (ACTION_RESTART.equals(action)) {
            lifecycle.execute(() -> {
                if (bridge != null) {
                    bridge.restart();
                } else {
                    bootNativeRuntime();
                }
            });
            return START_STICKY;
        }
        lifecycle.execute(this::bootNativeRuntime);
        return START_STICKY;
    }

    private void bootNativeRuntime() {
        if (httpServer != null && bridge != null) {
            publish(new State("ready", "原生引擎已就绪", httpServer.getAppUrl(),
                    httpServer.getPort(), httpServer.getToken(),
                    runtime.version, runtime.home.getPath(), runtime.projects.getPath()));
            return;
        }
        try {
            publish(new State("extracting", "正在初始化原生 Termux 运行环境 (无需虚拟机)...", "", 0, "", "", "", ""));
            updateNotification("正在准备 Codex 原生运行环境...");

            if (!TermuxRuntime.selected(this)) {
                throw new IllegalStateException("APK 缺少内置 Termux 运行时 (assets/termux-runtime/manifest.json)");
            }
            TermuxRuntime tr = new TermuxRuntime(this);
            tr.install();
            this.runtime = tr;

            // Start Android tools / phone control bridge alongside native runtime
            try {
                CodexAndroidBridge.start(this);
            } catch (Exception e) {
                Log.w(TAG, "Optional Android bridge init warning", e);
            }

            publish(new State("launching", "正在启动本地 codex app-server (" + tr.version + ")...", "", 0, "",
                    tr.version, tr.home.getPath(), tr.projects.getPath()));
            updateNotification("正在启动 codex app-server...");

            CodexAppServerBridge appBridge = new CodexAppServerBridge(tr);
            appBridge.start();
            this.bridge = appBridge;

            publish(new State("launching", "正在加载官方 Codex 前端资源 (webview.asar)...", "", 0, "",
                    tr.version, tr.home.getPath(), tr.projects.getPath()));
            AsarArchive officialAsar = null;
            try {
                File asarFile = AsarArchive.ensureExtractedFromAssets(this);
                if (asarFile != null) {
                    officialAsar = new AsarArchive(asarFile);
                }
            } catch (Exception e) {
                Log.w(TAG, "Official webview.asar unavailable, falling back to lightweight mobile UI", e);
            }

            CodexLocalHttpServer server = new CodexLocalHttpServer(this, tr, appBridge, officialAsar);
            this.httpServer = server;

            // Do not present an uninitialized app-server as a ready desktop host.
            long deadline = System.currentTimeMillis() + 15000;
            while (!appBridge.isInitialized() && System.currentTimeMillis() < deadline) {
                try { Thread.sleep(100); } catch (InterruptedException ie) { Thread.currentThread().interrupt(); break; }
            }

            if (!appBridge.isInitialized()) {
                throw new IllegalStateException("codex app-server 未在 15 秒内完成初始化；请检查后端日志");
            }

            updateNotification("Codex 原生运行中 (" + tr.version + ")");
            publish(new State("ready", "就绪", server.getAppUrl(),
                    server.getPort(), server.getToken(),
                    tr.version, tr.home.getPath(), tr.projects.getPath()));
        } catch (Exception e) {
            shutdownResources();
            Log.e(TAG, "Failed to boot native Codex runtime", e);
            try {
                Files.writeString(new File(getFilesDir(), "last-startup-error.txt").toPath(),
                        String.valueOf(e), StandardCharsets.UTF_8);
            } catch (Exception ignored) {}
            updateNotification("Codex 启动失败");
            publish(new State("error", formatStartupError(e),
                    "", 0, "", "", "", ""));
        }
    }


    private static String formatStartupError(Throwable e) {
        String loc = "";
        for (StackTraceElement el : e.getStackTrace()) {
            if (el.getClassName().startsWith("com.ai.codex.")) {
                loc = " (" + el.getFileName() + ":" + el.getLineNumber() + ")";
                break;
            }
        }
        String msg = e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName();
        String out = e.getClass().getSimpleName() + loc + ": " + msg;
        if (e instanceof java.util.zip.ZipException) {
            out += "\n\n提示：若重试仍失败，请确认 APK 下载完整后重新安装。";
        }
        return out;
    }

    private void shutdownResources() {
        CodexLocalHttpServer s = this.httpServer;
        this.httpServer = null;
        if (s != null) s.close();

        CodexAppServerBridge b = this.bridge;
        this.bridge = null;
        if (b != null) b.close();
    }

    private void ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null && nm.getNotificationChannel(CHANNEL_ID) == null) {
                NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "Codex 原生服务", NotificationManager.IMPORTANCE_LOW);
                ch.setDescription("本地原生 codex app-server 后台运行状态");
                ch.setShowBadge(false);
                nm.createNotificationChannel(ch);
            }
        }
    }

    private Notification buildNotification(String text) {
        PendingIntent openIntent = PendingIntent.getActivity(this, 1,
                new Intent(this, CodexActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        PendingIntent stopIntent = PendingIntent.getService(this, 2,
                new Intent(this, CodexNativeService.class).setAction(ACTION_STOP),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);
        return builder
                .setContentTitle("Codex")
                .setContentText(text)
                .setSmallIcon(R.drawable.codex_notification_icon)
                .setOngoing(true)
                .setContentIntent(openIntent)
                .addAction(new Notification.Action.Builder(null, "停止", stopIntent).build())
                .build();
    }

    private void startForegroundSafe(String text) {
        Notification notification = buildNotification(text);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }
    }

    private void updateNotification(String text) {
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm != null) {
            nm.notify(NOTIFICATION_ID, buildNotification(text));
        }
    }

    @Override
    public void onDestroy() {
        instance = null;
        shutdownResources();
        lifecycle.shutdownNow();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
