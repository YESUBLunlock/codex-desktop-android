package com.ai.codex;

import android.util.Log;
import com.ai.codex.termux.TermuxRuntime;
import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.File;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import org.json.JSONObject;

/**
 * Manages the native Android Termux `codex app-server` child process directly
 * without PRoot, Debian, X11, or Electron.
 */
public final class CodexAppServerBridge implements AutoCloseable {
    public interface MessageListener {
        void onMessage(String jsonLine);
        void onStateChanged(boolean alive, String reason);
    }

    private static final String TAG = "CodexAppServer";
    private static final int MAX_LOG_LINES = 200;
    private static final String INTERNAL_ID_PREFIX = "__android_host_";

    private final TermuxRuntime runtime;
    private final CopyOnWriteArrayList<MessageListener> listeners = new CopyOnWriteArrayList<>();
    private final Deque<String> recentLogs = new ArrayDeque<>(MAX_LOG_LINES);
    private final ExecutorService supervisor = Executors.newSingleThreadExecutor(r -> new Thread(r, "Codex-AppServer-Supervisor"));
    private final ExecutorService ioPool = Executors.newCachedThreadPool(r -> {
        Thread t = new Thread(r, "Codex-AppServer-IO");
        t.setDaemon(true);
        return t;
    });
    private final AtomicBoolean closed = new AtomicBoolean(false);
    private final Object writeLock = new Object();
    private final ConcurrentHashMap<String, CompletableFuture<JSONObject>> internalRequests =
            new ConcurrentHashMap<>();

    private volatile Process process;
    private volatile BufferedWriter stdin;
    private volatile boolean alive;
    private volatile boolean initialized;
    private volatile String serverVersion = "";

    public CodexAppServerBridge(TermuxRuntime runtime) {
        this.runtime = runtime;
    }

    public void addListener(MessageListener listener) {
        listeners.addIfAbsent(listener);
    }

    public void removeListener(MessageListener listener) {
        listeners.remove(listener);
    }

    public boolean isAlive() {
        Process p = process;
        return alive && p != null && p.isAlive();
    }

    public boolean isInitialized() {
        return initialized;
    }

    public String getServerVersion() {
        return serverVersion;
    }

    public List<String> getRecentLogs() {
        synchronized (recentLogs) {
            return new ArrayList<>(recentLogs);
        }
    }

    public void start() {
        supervisor.execute(this::superviseLoop);
    }

    public void restart() {
        Process p = process;
        if (p != null) {
            appendLog("[bridge] Restarting codex app-server...");
            p.destroy();
        }
    }

    private void superviseLoop() {
        long backoffMs = 800;
        while (!closed.get()) {
            try {
                launchOnce();
                backoffMs = 800;
            } catch (Exception e) {
                if (closed.get()) break;
                appendLog("[bridge] app-server error: " + e.getMessage());
                Log.w(TAG, "codex app-server exited with error", e);
                notifyState(false, e.getMessage());
                try {
                    Thread.sleep(backoffMs);
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                    break;
                }
                backoffMs = Math.min(backoffMs * 2, 8000);
            }
        }
    }

    private void launchOnce() throws Exception {
        File codexBin = new File(runtime.prefix, "bin/codex");
        if (!codexBin.canRead()) {
            throw new IOException("codex binary not found at " + codexBin.getPath());
        }
        File cwd = runtime.projects.isDirectory() ? runtime.projects : runtime.home;
        List<String> cmd = new ArrayList<>();
        cmd.add("/system/bin/linker64");
        cmd.add(codexBin.getPath());
        cmd.add("app-server");

        ProcessBuilder pb = new ProcessBuilder(cmd).directory(cwd);
        pb.environment().clear();
        pb.environment().putAll(runtime.environment());
        pb.environment().put("RUST_LOG", "warn");
        pb.environment().put("NO_COLOR", "1");

        appendLog("[bridge] Starting native codex app-server (" + runtime.version + ") in " + cwd.getPath());
        Process p = pb.start();
        this.process = p;
        synchronized (writeLock) {
            this.stdin = new BufferedWriter(new OutputStreamWriter(p.getOutputStream(), StandardCharsets.UTF_8));
        }
        this.alive = true;
        this.initialized = false;

        ioPool.execute(() -> readStderr(p));
        ioPool.execute(() -> readStdout(p));

        // Perform JSON-RPC 2.0 initialize handshake automatically
        try {
            JSONObject initParams = new JSONObject()
                    .put("clientInfo", new JSONObject()
                            .put("name", "codex-android-mobile")
                            .put("title", "Codex Mobile")
                            .put("version", "1.0.0"))
                    .put("capabilities", new JSONObject()
                            .put("experimentalApi", true));
            JSONObject initReq = new JSONObject()
                    .put("jsonrpc", "2.0")
                    .put("id", "__bridge_init__")
                    .put("method", "initialize")
                    .put("params", initParams);
            sendRaw(initReq.toString());
        } catch (Exception e) {
            appendLog("[bridge] Failed to send initialize: " + e.getMessage());
        }

        notifyState(true, "started");
        int code = p.waitFor();
        this.alive = false;
        this.initialized = false;
        synchronized (writeLock) {
            this.stdin = null;
        }
        IOException disconnected = new IOException("Codex app-server disconnected");
        internalRequests.values().forEach(future -> future.completeExceptionally(disconnected));
        appendLog("[bridge] codex app-server exited with code " + code);
        notifyState(false, "exit=" + code);
        if (!closed.get()) {
            Thread.sleep(1000);
        }
    }

    private void readStdout(Process p) {
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(p.getInputStream(), StandardCharsets.UTF_8), 65536)) {
            String line;
            while ((line = reader.readLine()) != null) {
                if (line.isEmpty()) continue;
                if (line.contains("\"__bridge_init__\"")) {
                    handleInitResponse(line);
                    continue;
                }
                if (line.contains("\"" + INTERNAL_ID_PREFIX) && consumeInternalResponse(line)) continue;
                for (MessageListener listener : listeners) {
                    try {
                        listener.onMessage(line);
                    } catch (Exception e) {
                        Log.w(TAG, "Listener error", e);
                    }
                }
            }
        } catch (IOException e) {
            if (!closed.get()) {
                appendLog("[bridge] stdout closed: " + e.getMessage());
            }
        }
    }

    private boolean consumeInternalResponse(String line) {
        try {
            JSONObject message = new JSONObject(line);
            String id = message.optString("id");
            if (!id.startsWith(INTERNAL_ID_PREFIX) || message.has("method")) return false;
            CompletableFuture<JSONObject> future = internalRequests.remove(id);
            if (future != null) {
                JSONObject result = message.optJSONObject("result");
                if (result != null) future.complete(result);
                else future.completeExceptionally(new IOException("Local account request failed"));
            }
            // Late responses may contain credentials even after the caller timed out.
            return true;
        } catch (Exception ignored) {
            return false;
        }
    }

    JSONObject requestInternal(String method, JSONObject params) throws Exception {
        if (!isAlive() || !isInitialized()) throw new IOException("Codex app-server unavailable");
        String id = INTERNAL_ID_PREFIX + UUID.randomUUID();
        CompletableFuture<JSONObject> future = new CompletableFuture<>();
        internalRequests.put(id, future);
        try {
            JSONObject request = new JSONObject().put("jsonrpc", "2.0").put("id", id)
                    .put("method", method).put("params", params);
            if (!sendRaw(request.toString())) throw new IOException("Could not reach Codex app-server");
            return future.get(5, TimeUnit.SECONDS);
        } finally {
            internalRequests.remove(id);
        }
    }

    private void handleInitResponse(String line) {
        try {
            JSONObject obj = new JSONObject(line);
            if (obj.has("error")) {
                appendLog("[bridge] initialize rejected: " + obj.optJSONObject("error"));
                notifyState(false, "initialize rejected");
                return;
            }
            JSONObject result = obj.optJSONObject("result");
            if (result == null) {
                appendLog("[bridge] initialize returned no result");
                return;
            }
            String ua = result.optString("userAgent", "");
            if (!ua.isEmpty()) serverVersion = ua;
            JSONObject initializedNotif = new JSONObject()
                    .put("jsonrpc", "2.0")
                    .put("method", "initialized")
                    .put("params", new JSONObject());
            if (!sendRaw(initializedNotif.toString())) {
                notifyState(false, "initialized notification could not be sent");
                return;
            }
            initialized = true;
            appendLog("[bridge] codex app-server initialized" + (serverVersion.isEmpty() ? "" : " (" + serverVersion + ")"));
            notifyState(true, "initialized");
        } catch (Exception e) {
            appendLog("[bridge] Failed to parse init response: " + e.getMessage());
        }
    }

    private void readStderr(Process p) {
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(p.getErrorStream(), StandardCharsets.UTF_8))) {
            String line;
            while ((line = reader.readLine()) != null) {
                appendLog("[stderr] " + line);
            }
        } catch (IOException ignored) {
        }
    }

    public boolean sendRaw(String jsonLine) {
        if (jsonLine == null || jsonLine.isEmpty()) return false;
        String clean = jsonLine.replace('\n', ' ').replace('\r', ' ');
        synchronized (writeLock) {
            BufferedWriter w = this.stdin;
            if (w == null) return false;
            try {
                w.write(clean);
                w.newLine();
                w.flush();
                return true;
            } catch (IOException e) {
                appendLog("[bridge] stdin write failed: " + e.getMessage());
                return false;
            }
        }
    }

    private void notifyState(boolean isAlive, String reason) {
        for (MessageListener listener : listeners) {
            try {
                listener.onStateChanged(isAlive, reason);
            } catch (Exception ignored) {
            }
        }
    }

    private void appendLog(String line) {
        synchronized (recentLogs) {
            if (recentLogs.size() >= MAX_LOG_LINES) {
                recentLogs.removeFirst();
            }
            recentLogs.addLast(line);
        }
    }

    @Override
    public void close() {
        if (!closed.compareAndSet(false, true)) return;
        Process p = this.process;
        if (p != null) {
            p.destroy();
            try {
                if (!p.waitFor(3, TimeUnit.SECONDS)) {
                    p.destroyForcibly();
                }
            } catch (InterruptedException e) {
                p.destroyForcibly();
                Thread.currentThread().interrupt();
            }
        }
        supervisor.shutdownNow();
        ioPool.shutdownNow();
    }
}
