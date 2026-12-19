package com.ai.codex;

import android.content.Context;
import android.util.Base64;
import android.util.Log;
import com.ai.codex.termux.TermuxRuntime;
import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URI;
import java.net.URL;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Localhost HTTP + RFC 6455 WebSocket server modeled on antigravity-android:
 * Serves official Codex webview.asar directly with injected Electron IPC shim
 * and mobile adaptation patches, while keeping /__mobile_fallback/ available.
 */
public final class CodexLocalHttpServer implements AutoCloseable, CodexAppServerBridge.MessageListener {
    private static final String TAG = "CodexLocalServer";
    private static final String WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
    private static final Pattern CSP_META_PATTERN = Pattern.compile(
            "<meta\\s+http-equiv=[\"']Content-Security-Policy[\"'][^>]*>", Pattern.CASE_INSENSITIVE);

    private static final Pattern VIEWPORT_META_PATTERN = Pattern.compile(
            "<meta\\b(?=[^>]*\\sname\\s*=\\s*(?:\"viewport\"|'viewport'|viewport(?=\\s|/?>)))[^>]*>",
            Pattern.CASE_INSENSITIVE);
    private static final String ANDROID_VIEWPORT = "<meta name=\"viewport\" content=\"width=device-width, "
            + "initial-scale=1, minimum-scale=1, maximum-scale=1, user-scalable=no, "
            + "interactive-widget=resizes-content\">";

    private final Context context;
    private final TermuxRuntime runtime;
    private final CodexAppServerBridge bridge;
    private final AsarArchive officialAsar;
    private final ServerSocket serverSocket;
    private final String token;
    private final ExecutorService workers = Executors.newCachedThreadPool(r -> {
        Thread t = new Thread(r, "Codex-LocalHTTP");
        t.setDaemon(true);
        return t;
    });
    private final Set<WsClient> wsClients = ConcurrentHashMap.newKeySet();
    private final AtomicBoolean closed = new AtomicBoolean(false);

    public CodexLocalHttpServer(Context context, TermuxRuntime runtime, CodexAppServerBridge bridge,
                                AsarArchive officialAsar) throws IOException {
        this.context = context.getApplicationContext();
        this.runtime = runtime;
        this.bridge = bridge;
        this.officialAsar = officialAsar;
        byte[] raw = new byte[24];
        new SecureRandom().nextBytes(raw);
        StringBuilder sb = new StringBuilder();
        for (byte b : raw) sb.append(String.format(Locale.ROOT, "%02x", b & 0xff));
        this.token = sb.toString();
        this.serverSocket = new ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"));
        this.bridge.addListener(this);
        workers.execute(this::acceptLoop);
    }

    public int getPort() {
        return serverSocket.getLocalPort();
    }

    public String getToken() {
        return token;
    }

    public String getBaseUrl() {
        return "http://127.0.0.1:" + getPort();
    }

    public String getAppUrl() {
        return getBaseUrl() + "/?token=" + token;
    }

    public boolean hasOfficialWebview() {
        return officialAsar != null;
    }

    private void acceptLoop() {
        while (!closed.get()) {
            try {
                Socket socket = serverSocket.accept();
                socket.setTcpNoDelay(true);
                workers.execute(() -> handleConnection(socket));
            } catch (IOException e) {
                if (!closed.get()) Log.w(TAG, "Accept error", e);
                break;
            }
        }
    }

    private void handleConnection(Socket socket) {
        try {
            BufferedInputStream in = new BufferedInputStream(socket.getInputStream(), 16384);
            BufferedOutputStream out = new BufferedOutputStream(socket.getOutputStream(), 16384);

            String requestLine = readLine(in);
            if (requestLine == null || requestLine.isEmpty()) {
                socket.close();
                return;
            }
            String[] parts = requestLine.split(" ");
            if (parts.length < 2) {
                sendText(out, 400, "text/plain", "Bad Request");
                socket.close();
                return;
            }
            String method = parts[0];
            String fullTarget = parts[1];
            String path = fullTarget;
            Map<String, String> query = new HashMap<>();
            int qIdx = fullTarget.indexOf('?');
            if (qIdx >= 0) {
                path = fullTarget.substring(0, qIdx);
                parseQuery(fullTarget.substring(qIdx + 1), query);
            }

            Map<String, String> headers = new HashMap<>();
            String headerLine;
            while ((headerLine = readLine(in)) != null && !headerLine.isEmpty()) {
                int colon = headerLine.indexOf(':');
                if (colon > 0) {
                    headers.put(headerLine.substring(0, colon).trim().toLowerCase(Locale.ROOT),
                            headerLine.substring(colon + 1).trim());
                }
            }

            if ("/ws".equals(path) && "websocket".equalsIgnoreCase(headers.get("upgrade"))) {
                if (!isAuthorized(headers, query) || !isSameOrigin(headers)) {
                    sendText(out, 403, "text/plain", "Forbidden");
                    socket.close();
                    return;
                }
                handleWebSocket(socket, in, out, headers);
                return;
            }

            int contentLength = 0;
            String clHeader = headers.get("content-length");
            if (clHeader != null) {
                try { contentLength = Math.min(Integer.parseInt(clHeader), 4 * 1024 * 1024); } catch (NumberFormatException ignored) {}
            }
            byte[] body = new byte[contentLength];
            if (contentLength > 0) {
                readExact(in, body, 0, contentLength);
            }

            if (path.startsWith("/api/")) {
                if (!isAuthorized(headers, query) || !isSameOrigin(headers)) {
                    sendJson(out, 403, new JSONObject().put("error", "unauthorized"));
                    socket.close();
                    return;
                }
                handleApi(method, path, query, body, out);
                socket.close();
                return;
            }

            // The index embeds the bearer token. Never serve it to another local app.
            if (("/".equals(path) || "/index.html".equals(path)
                    || "/detached-window.html".equals(path)) && !isAuthorized(headers, query)) {
                sendText(out, 403, "text/plain", "Forbidden");
                socket.close();
                return;
            }

            if (path.startsWith("/__codex_patches/")) {
                serveAsset("codex-patches/" + path.substring("/__codex_patches/".length()), out);
                socket.close();
                return;
            }

            if (path.startsWith("/__mobile_fallback")) {
                String sub = path.substring("/__mobile_fallback".length());
                if (sub.isEmpty() || "/".equals(sub)) sub = "/index.html";
                serveAsset("codex-mobile/" + sub.substring(1), out);
                socket.close();
                return;
            }

            if (officialAsar != null) {
                serveOfficialAsar(path, out);
            } else {
                serveAsset("codex-mobile/" + ("/".equals(path) ? "index.html" : path.substring(1)), out);
            }
            socket.close();
        } catch (Exception e) {
            try { socket.close(); } catch (IOException ignored) {}
        }
    }

    private void serveOfficialAsar(String path, OutputStream out) throws IOException {
        String rel = ("/".equals(path) || path.isEmpty()) ? "index.html" : path.substring(1);
        AsarArchive.Entry entry = officialAsar.lookup(rel);
        if (entry == null) {
            // Also support assets/codex-mobile fallback resources if requested directly
            sendText(out, 404, "text/plain", "Not Found: " + rel);
            return;
        }
        byte[] data = officialAsar.readBytes(entry);
        if ("index.html".equals(rel) || "detached-window.html".equals(rel)) {
            String html = new String(data, StandardCharsets.UTF_8);
            html = CSP_META_PATTERN.matcher(html).replaceAll("");
            html = VIEWPORT_META_PATTERN.matcher(html).replaceAll("");
            String headInject = "\n" + ANDROID_VIEWPORT + "\n<script>"
                    + "window.__CODEX_TOKEN__=" + JSONObject.quote(token) + ";"
                    + "window.__CODEX_PORT__=" + getPort() + ";"
                    + "window.__CODEX_VERSION__=" + JSONObject.quote(runtime.version) + ";"
                    + "window.__CODEX_HOME__=" + JSONObject.quote(runtime.home.getPath()) + ";"
                    + "window.__CODEX_PROJECTS__=" + JSONObject.quote(runtime.projects.getPath()) + ";"
                    + "</script>\n"
                    + "<script src=\"/__codex_patches/capnweb-host.js\"></script>\n"
                    + "<script src=\"/__codex_patches/electron-shim.js\"></script>\n"
                    + "<link rel=\"stylesheet\" href=\"/__codex_patches/mobile-layout.css\" />\n";
            String bodyInject = "\n<script defer src=\"/__codex_patches/mobile-adapt.js\"></script>\n";
            int headIdx = html.indexOf("<head>");
            if (headIdx >= 0) {
                html = html.substring(0, headIdx + 6) + headInject + html.substring(headIdx + 6);
            } else {
                html = headInject + html;
            }
            int bodyEnd = html.lastIndexOf("</body>");
            if (bodyEnd >= 0) {
                html = html.substring(0, bodyEnd) + bodyInject + html.substring(bodyEnd);
            } else {
                html = html + bodyInject;
            }
            sendBytes(out, 200, "text/html; charset=utf-8", html.getBytes(StandardCharsets.UTF_8));
            return;
        }
        sendBytes(out, 200, guessContentType(rel), data);
    }

    private void serveAsset(String assetPath, OutputStream out) throws IOException {
        if (assetPath.contains("..") || assetPath.contains("\\")) {
            sendText(out, 400, "text/plain", "Invalid path");
            return;
        }
        try (InputStream is = context.getAssets().open(assetPath)) {
            byte[] data = InputStreams.readAllBytes(is);
            sendBytes(out, 200, guessContentType(assetPath), data);
        } catch (IOException notFound) {
            sendText(out, 404, "text/plain", "Not Found: " + assetPath);
        }
    }

    private boolean isAuthorized(Map<String, String> headers, Map<String, String> query) {
        String provided = headers.get("x-codex-token");
        if (provided == null) provided = query.get("token");
        return token.equals(provided);
    }

    private boolean isSameOrigin(Map<String, String> headers) {
        String origin = headers.get("origin");
        return origin == null || getBaseUrl().equals(origin);
    }

    private void handleApi(String method, String path, Map<String, String> query, byte[] body, OutputStream out) throws Exception {
        switch (path) {
            case "/api/status": {
                JSONObject res = new JSONObject()
                        .put("ok", true)
                        .put("officialWebview", officialAsar != null)
                        .put("codexVersion", runtime.version)
                        .put("serverVersion", bridge.getServerVersion())
                        .put("appServerAlive", bridge.isAlive())
                        .put("appServerInitialized", bridge.isInitialized())
                        .put("home", runtime.home.getPath())
                        .put("codexHome", runtime.codexHome.getPath())
                        .put("projectsDir", runtime.projects.getPath())
                        .put("runtimeMode", officialAsar != null ? "official-webview-native" : "native-mobile");
                sendJson(out, 200, res);
                return;
            }
            case "/api/proxy-fetch": {
                if (!"POST".equals(method)) {
                    sendJson(out, 405, new JSONObject().put("error", "method_not_allowed"));
                    return;
                }
                handleProxyFetch(new JSONObject(new String(body, StandardCharsets.UTF_8)), out);
                return;
            }
            case "/api/logs": {
                JSONArray arr = new JSONArray();
                for (String line : bridge.getRecentLogs()) arr.put(line);
                sendJson(out, 200, new JSONObject().put("logs", arr));
                return;
            }
            case "/api/restart": {
                if ("POST".equals(method)) {
                    bridge.restart();
                    sendJson(out, 200, new JSONObject().put("ok", true));
                } else {
                    sendJson(out, 405, new JSONObject().put("error", "method_not_allowed"));
                }
                return;
            }
            case "/api/config": {
                File cfg = new File(runtime.codexHome, "config.toml");
                if ("GET".equals(method)) {
                    String content = cfg.isFile() ? Files.readString(cfg.toPath(), StandardCharsets.UTF_8) : "";
                    sendJson(out, 200, new JSONObject().put("path", cfg.getPath()).put("content", content));
                } else if ("POST".equals(method)) {
                    JSONObject req = new JSONObject(new String(body, StandardCharsets.UTF_8));
                    String content = req.optString("content", "");
                    if (!runtime.codexHome.isDirectory()) runtime.codexHome.mkdirs();
                    Files.writeString(cfg.toPath(), content, StandardCharsets.UTF_8);
                    sendJson(out, 200, new JSONObject().put("ok", true).put("path", cfg.getPath()));
                } else {
                    sendJson(out, 405, new JSONObject().put("error", "method_not_allowed"));
                }
                return;
            }
            case "/api/terminal/exec": {
                if (!"POST".equals(method)) {
                    sendJson(out, 405, new JSONObject().put("error", "method_not_allowed"));
                    return;
                }
                JSONObject req = new JSONObject(new String(body, StandardCharsets.UTF_8));
                String commandText = req.optString("command", "").trim();
                String cwdPath = req.optString("cwd", runtime.projects.getPath());
                if (commandText.isEmpty()) {
                    sendJson(out, 400, new JSONObject().put("error", "empty_command"));
                    return;
                }
                File cwd = resolveSafeDir(cwdPath);
                ExecResult result = runTermuxCommand(cwd, Arrays.asList(
                        "/system/bin/linker64",
                        new File(runtime.prefix, "bin/bash").getPath(),
                        "-lc",
                        commandText
                ), 30);
                sendJson(out, 200, new JSONObject()
                        .put("exitCode", result.exitCode)
                        .put("stdout", result.stdout)
                        .put("stderr", result.stderr)
                        .put("timedOut", result.timedOut)
                        .put("cwd", cwd.getPath()));
                return;
            }
            case "/api/git/status": {
                File cwd = resolveSafeDir(query.get("cwd"));
                ExecResult branchRes = runTermuxCommand(cwd, Arrays.asList(
                        "/system/bin/linker64", new File(runtime.prefix, "bin/git").getPath(),
                        "rev-parse", "--abbrev-ref", "HEAD"), 8);
                ExecResult statusRes = runTermuxCommand(cwd, Arrays.asList(
                        "/system/bin/linker64", new File(runtime.prefix, "bin/git").getPath(),
                        "status", "--porcelain=v1"), 10);
                sendJson(out, 200, new JSONObject()
                        .put("isGitRepo", statusRes.exitCode == 0)
                        .put("branch", branchRes.exitCode == 0 ? branchRes.stdout.trim() : "")
                        .put("status", statusRes.stdout)
                        .put("cwd", cwd.getPath()));
                return;
            }
            case "/api/git/diff": {
                File cwd = resolveSafeDir(query.get("cwd"));
                String fileArg = query.get("file");
                List<String> cmd = new ArrayList<>(Arrays.asList(
                        "/system/bin/linker64", new File(runtime.prefix, "bin/git").getPath(),
                        "diff", "--no-color"));
                if (fileArg != null && !fileArg.isEmpty() && !fileArg.contains("..")) {
                    cmd.add("--");
                    cmd.add(fileArg);
                }
                ExecResult diffRes = runTermuxCommand(cwd, cmd, 12);
                sendJson(out, 200, new JSONObject()
                        .put("exitCode", diffRes.exitCode)
                        .put("diff", diffRes.stdout)
                        .put("cwd", cwd.getPath()));
                return;
            }
            case "/api/fs/list": {
                String pathParam = query.get("path");
                File dir = pathParam == null || pathParam.isEmpty()
                        ? resolveSafeDir(null) : new File(pathParam);
                File[] children = dir.isAbsolute() ? dir.listFiles() : null;
                if (children == null) {
                    sendJson(out, 404, new JSONObject().put("error", "directory_unavailable"));
                    return;
                }
                JSONArray items = new JSONArray();
                Arrays.sort(children, Comparator.comparing((File f) -> !f.isDirectory())
                        .thenComparing(f -> f.getName().toLowerCase(Locale.ROOT)));
                int limit = Math.min(children.length, 200);
                for (int i = 0; i < limit; i++) {
                    File f = children[i];
                    boolean directory = f.isDirectory();
                    boolean file = f.isFile();
                    items.put(new JSONObject()
                            .put("name", f.getName())
                            .put("path", f.getPath())
                            .put("isDir", directory)
                            .put("isSymlink", Files.isSymbolicLink(f.toPath()))
                            .put("type", directory ? "directory" : file ? "file" : "other")
                            .put("size", file ? f.length() : 0));
                }
                sendJson(out, 200, new JSONObject()
                        .put("path", dir.getPath())
                        .put("parent", dir.getParent() != null ? dir.getParent() : dir.getPath())
                        .put("items", items));
                return;
            }
            default:
                sendJson(out, 404, new JSONObject().put("error", "not_found"));
        }
    }

    private void handleProxyFetch(JSONObject req, OutputStream out) throws Exception {
        String targetUrl = req.optString("url", "");
        String reqMethod = req.optString("method", "GET");
        boolean accountRequest = isAccountApiRequest(targetUrl, reqMethod);
        if (!accountRequest && !targetUrl.startsWith("https://") && !targetUrl.startsWith("http://")) {
            sendJson(out, 400, new JSONObject().put("error", "invalid_url"));
            return;
        }
        HttpURLConnection conn = null;
        try {
            JSONObject routing = null;
            String authToken = null;
            if (accountRequest) {
                JSONObject account = bridge.requestInternal("account/read", new JSONObject().put("refreshToken", false));
                routing = account.optJSONObject("workspaceRouting");
                JSONObject auth = bridge.requestInternal("getAuthStatus",
                        new JSONObject().put("includeToken", true).put("refreshToken", false));
                String method = auth.optString("authMethod");
                authToken = auth.isNull("authToken") ? "" : auth.optString("authToken");
                if (!("chatgpt".equals(method) || "chatgptAuthTokens".equals(method)) || authToken.isEmpty()
                        || routing == null || routing.optString("chatgptAccountId").isEmpty()) {
                    sendJson(out, 200, new JSONObject().put("status", 401).put("error", "ChatGPT sign-in required"));
                    return;
                }
                String origin = routing.optString("backendOrigin");
                if (!"https://chatgpt.com".equals(origin) && !"https://gov.chatgpt.com".equals(origin)) {
                    sendJson(out, 200, new JSONObject().put("status", 502).put("error", "Unsupported account backend"));
                    return;
                }
                targetUrl = origin + "/backend-api" + targetUrl;
            }
            conn = (HttpURLConnection) new URL(targetUrl).openConnection();
            conn.setRequestMethod(reqMethod);
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(45000);
            if (accountRequest) {
                conn.setInstanceFollowRedirects(false);
                conn.setRequestProperty("Authorization", "Bearer " + authToken);
                conn.setRequestProperty("ChatGPT-Account-ID", routing.getString("chatgptAccountId"));
                conn.setRequestProperty("Accept", "application/json");
            }
            JSONObject hdrs = req.optJSONObject("headers");
            if (hdrs != null) {
                for (Iterator<String> it = hdrs.keys(); it.hasNext(); ) {
                    String k = it.next();
                    String v = hdrs.optString(k, null);
                    boolean accountHeader = "content-type".equalsIgnoreCase(k)
                            || "accept-language".equalsIgnoreCase(k) || "accept".equalsIgnoreCase(k)
                            || k.toLowerCase(Locale.ROOT).startsWith("x-codex-statsig-");
                    if (v != null && !"host".equalsIgnoreCase(k) && !"content-length".equalsIgnoreCase(k)
                            && (!accountRequest || accountHeader)) {
                        conn.setRequestProperty(k, v);
                    }
                }
            }
            String reqBody = req.optString("body", null);
            if (reqBody != null && !reqBody.isEmpty() && !"GET".equalsIgnoreCase(reqMethod) && !"HEAD".equalsIgnoreCase(reqMethod)) {
                conn.setDoOutput(true);
                try (OutputStream os = conn.getOutputStream()) {
                    os.write(reqBody.getBytes(StandardCharsets.UTF_8));
                }
            }
            int status = conn.getResponseCode();
            if (accountRequest && status >= 300 && status < 400) {
                sendJson(out, 200, new JSONObject().put("status", 502).put("error", "Unexpected account API redirect"));
                return;
            }
            InputStream stream = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
            String bodyText = "";
            if (stream != null) {
                ByteArrayOutputStream buf = new ByteArrayOutputStream();
                try (InputStream responseBody = stream) {
                    drainBounded(responseBody, buf, 2 * 1024 * 1024);
                }
                bodyText = buf.toString(StandardCharsets.UTF_8.name());
            }
            JSONObject respHeaders = new JSONObject();
            for (Map.Entry<String, List<String>> e : conn.getHeaderFields().entrySet()) {
                if (e.getKey() != null && e.getValue() != null && !e.getValue().isEmpty()
                        && (!accountRequest || !"set-cookie".equalsIgnoreCase(e.getKey()))) {
                    respHeaders.put(e.getKey().toLowerCase(Locale.ROOT), String.join(", ", e.getValue()));
                }
            }
            sendJson(out, 200, new JSONObject()
                    .put("ok", status >= 200 && status < 300)
                    .put("status", status)
                    .put("headers", respHeaders)
                    .put("body", bodyText));
        } catch (Exception e) {
            sendJson(out, 200, new JSONObject()
                    .put("ok", false)
                    .put("status", 0)
                    .put("error", accountRequest ? "Could not reach the ChatGPT account service" : String.valueOf(e.getMessage())));
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static boolean isAccountApiRequest(String url, String method) {
        if (!url.startsWith("/") || url.startsWith("//")) return false;
        try {
            URI uri = URI.create(url);
            if (uri.getRawAuthority() != null || uri.getRawFragment() != null) return false;
            String path = uri.getRawPath();
            if ("POST".equals(method)) {
                return "/wham/statsig/bootstrap".equals(path)
                        || "/wham/onboarding/desktop/complete".equals(path);
            }
            if (!"GET".equals(method)) return false;
            return switch (path) {
                case "/wham/onboarding/context", "/wham/accounts/check", "/accounts/check/v4-2023-04-27",
                        "/accounts/check/v5", "/me", "/settings/user", "/wham/usage" -> true;
                default -> path.matches("/accounts/[a-zA-Z0-9_-]+/settings");
            };
        } catch (IllegalArgumentException e) {
            return false;
        }
    }

    private File resolveSafeDir(String requested) {
        if (requested != null && !requested.isEmpty()) {
            File f = new File(requested);
            if (f.isDirectory()) return f;
        }
        return runtime.projects.isDirectory() ? runtime.projects : runtime.home;
    }

    private static final class ExecResult {
        final int exitCode;
        final String stdout;
        final String stderr;
        final boolean timedOut;
        ExecResult(int exitCode, String stdout, String stderr, boolean timedOut) {
            this.exitCode = exitCode;
            this.stdout = stdout;
            this.stderr = stderr;
            this.timedOut = timedOut;
        }
    }

    private ExecResult runTermuxCommand(File cwd, List<String> cmd, int timeoutSec) {
        Process p = null;
        try {
            ProcessBuilder pb = new ProcessBuilder(cmd).directory(cwd);
            pb.environment().clear();
            pb.environment().putAll(runtime.environment());
            pb.environment().put("NO_COLOR", "1");
            pb.environment().put("TERM", "dumb");
            p = pb.start();
            Process active = p;
            ByteArrayOutputStream outBuf = new ByteArrayOutputStream();
            ByteArrayOutputStream errBuf = new ByteArrayOutputStream();
            Thread tOut = new Thread(() -> drainBounded(active.getInputStream(), outBuf, 256 * 1024));
            Thread tErr = new Thread(() -> drainBounded(active.getErrorStream(), errBuf, 128 * 1024));
            tOut.start();
            tErr.start();
            boolean finished = p.waitFor(timeoutSec, TimeUnit.SECONDS);
            if (!finished) {
                p.destroyForcibly();
                p.waitFor(2, TimeUnit.SECONDS);
            }
            tOut.join(2000);
            tErr.join(2000);
            return new ExecResult(finished ? p.exitValue() : -1,
                    outBuf.toString(StandardCharsets.UTF_8.name()),
                    errBuf.toString(StandardCharsets.UTF_8.name()),
                    !finished);
        } catch (Exception e) {
            if (p != null) p.destroyForcibly();
            return new ExecResult(-1, "", String.valueOf(e.getMessage()), false);
        }
    }

    private static void drainBounded(InputStream in, ByteArrayOutputStream out, int maxBytes) {
        byte[] buf = new byte[4096];
        int total = 0;
        try (in) {
            int n;
            while ((n = in.read(buf)) != -1) {
                int toWrite = Math.min(n, maxBytes - total);
                if (toWrite > 0) {
                    out.write(buf, 0, toWrite);
                    total += toWrite;
                }
            }
        } catch (IOException ignored) {}
    }

    private static String guessContentType(String name) {
        String lower = name.toLowerCase(Locale.ROOT);
        if (lower.endsWith(".html")) return "text/html; charset=utf-8";
        if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "application/javascript; charset=utf-8";
        if (lower.endsWith(".css")) return "text/css; charset=utf-8";
        if (lower.endsWith(".json")) return "application/json; charset=utf-8";
        if (lower.endsWith(".svg")) return "image/svg+xml";
        if (lower.endsWith(".png")) return "image/png";
        if (lower.endsWith(".webp")) return "image/webp";
        if (lower.endsWith(".woff2")) return "font/woff2";
        if (lower.endsWith(".woff")) return "font/woff";
        if (lower.endsWith(".wasm")) return "application/wasm";
        return "application/octet-stream";
    }

    // ---- RFC 6455 WebSocket Implementation ----

    private void handleWebSocket(Socket socket, InputStream in, OutputStream out, Map<String, String> headers) throws Exception {
        String key = headers.get("sec-websocket-key");
        if (key == null) {
            sendText(out, 400, "text/plain", "Missing Sec-WebSocket-Key");
            socket.close();
            return;
        }
        MessageDigest sha1 = MessageDigest.getInstance("SHA-1");
        byte[] acceptBytes = sha1.digest((key + WS_GUID).getBytes(StandardCharsets.US_ASCII));
        String accept = Base64.encodeToString(acceptBytes, Base64.NO_WRAP);

        String response = "HTTP/1.1 101 Switching Protocols\r\n"
                + "Upgrade: websocket\r\n"
                + "Connection: Upgrade\r\n"
                + "Sec-WebSocket-Accept: " + accept + "\r\n\r\n";
        out.write(response.getBytes(StandardCharsets.US_ASCII));
        out.flush();

        WsClient client = new WsClient(socket, out);
        wsClients.add(client);
        try {
            client.sendText(new JSONObject()
                    .put("type", "bridge_status")
                    .put("alive", bridge.isAlive())
                    .put("initialized", bridge.isInitialized())
                    .put("codexVersion", runtime.version)
                    .put("home", runtime.home.getPath())
                    .put("projectsDir", runtime.projects.getPath())
                    .toString());

            ByteArrayOutputStream fragmentBuf = new ByteArrayOutputStream();
            while (!closed.get() && !socket.isClosed()) {
                int b0 = in.read();
                if (b0 == -1) break;
                int b1 = in.read();
                if (b1 == -1) break;

                boolean fin = (b0 & 0x80) != 0;
                int opcode = b0 & 0x0f;
                boolean masked = (b1 & 0x80) != 0;
                long payloadLen = b1 & 0x7f;
                if (payloadLen == 126) {
                    int hi = in.read(), lo = in.read();
                    if (hi == -1 || lo == -1) break;
                    payloadLen = ((hi & 0xff) << 8) | (lo & 0xff);
                } else if (payloadLen == 127) {
                    byte[] ext = new byte[8];
                    readExact(in, ext, 0, 8);
                    payloadLen = 0;
                    for (int i = 0; i < 8; i++) payloadLen = (payloadLen << 8) | (ext[i] & 0xffL);
                }
                if (payloadLen > 8L * 1024 * 1024) break;
                byte[] maskKey = new byte[4];
                if (masked) readExact(in, maskKey, 0, 4);
                byte[] payload = new byte[(int) payloadLen];
                if (payloadLen > 0) readExact(in, payload, 0, (int) payloadLen);
                if (masked) {
                    for (int i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
                }

                if (opcode == 0x8) {
                    client.sendFrame(0x8, new byte[0]);
                    break;
                } else if (opcode == 0x9) {
                    client.sendFrame(0xA, payload);
                } else if (opcode == 0xA) {
                    // ignore pong
                } else if (opcode == 0x1 || opcode == 0x0) {
                    fragmentBuf.write(payload);
                    if (fin) {
                        String text = fragmentBuf.toString(StandardCharsets.UTF_8.name());
                        fragmentBuf.reset();
                        if (!bridge.isAlive() || !bridge.isInitialized() || !bridge.sendRaw(text)) {
                            client.sendText(new JSONObject().put("type", "bridge_status")
                                    .put("alive", false).put("initialized", false)
                                    .put("reason", "app-server unavailable").toString());
                        }
                    }
                }
            }
        } catch (IOException ignored) {
        } finally {
            wsClients.remove(client);
            client.closeQuietly();
        }
    }

    @Override
    public void onMessage(String jsonLine) {
        for (WsClient client : wsClients) {
            if (!client.sendText(jsonLine)) {
                wsClients.remove(client);
                client.closeQuietly();
            }
        }
    }

    @Override
    public void onStateChanged(boolean alive, String reason) {
        try {
            String msg = new JSONObject()
                    .put("type", "bridge_status")
                    .put("alive", alive)
                    .put("initialized", bridge.isInitialized())
                    .put("reason", reason == null ? "" : reason)
                    .put("codexVersion", runtime.version)
                    .toString();
            for (WsClient client : wsClients) {
                client.sendText(msg);
            }
        } catch (Exception ignored) {}
    }

    private static final class WsClient {
        private final Socket socket;
        private final OutputStream out;
        private final Object sendLock = new Object();

        WsClient(Socket socket, OutputStream out) {
            this.socket = socket;
            this.out = out;
        }

        boolean sendText(String text) {
            return sendFrame(0x1, text.getBytes(StandardCharsets.UTF_8));
        }

        boolean sendFrame(int opcode, byte[] payload) {
            synchronized (sendLock) {
                try {
                    out.write(0x80 | (opcode & 0x0f));
                    int len = payload.length;
                    if (len < 126) {
                        out.write(len);
                    } else if (len <= 0xffff) {
                        out.write(126);
                        out.write((len >>> 8) & 0xff);
                        out.write(len & 0xff);
                    } else {
                        out.write(127);
                        for (int i = 7; i >= 0; i--) {
                            out.write((int) (((long) len >>> (8 * i)) & 0xff));
                        }
                    }
                    out.write(payload);
                    out.flush();
                    return true;
                } catch (IOException e) {
                    return false;
                }
            }
        }

        void closeQuietly() {
            try { socket.close(); } catch (IOException ignored) {}
        }
    }

    private static String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        int b;
        while ((b = in.read()) != -1) {
            if (b == '\n') break;
            if (b != '\r') buf.write(b);
            if (buf.size() > 16384) throw new IOException("Header line too long");
        }
        if (b == -1 && buf.size() == 0) return null;
        return buf.toString(StandardCharsets.UTF_8.name());
    }

    private static void readExact(InputStream in, byte[] dst, int off, int len) throws IOException {
        int read = 0;
        while (read < len) {
            int n = in.read(dst, off + read, len - read);
            if (n == -1) throw new EOFException();
            read += n;
        }
    }

    private static void parseQuery(String qs, Map<String, String> out) {
        for (String pair : qs.split("&")) {
            if (pair.isEmpty()) continue;
            int eq = pair.indexOf('=');
            try {
                if (eq > 0) {
                    out.put(URLDecoder.decode(pair.substring(0, eq), "UTF-8"),
                            URLDecoder.decode(pair.substring(eq + 1), "UTF-8"));
                } else {
                    out.put(URLDecoder.decode(pair, "UTF-8"), "");
                }
            } catch (Exception ignored) {}
        }
    }

    private static void sendJson(OutputStream out, int code, JSONObject obj) throws IOException {
        sendBytes(out, code, "application/json; charset=utf-8", obj.toString().getBytes(StandardCharsets.UTF_8));
    }

    private static void sendText(OutputStream out, int code, String contentType, String text) throws IOException {
        sendBytes(out, code, contentType, text.getBytes(StandardCharsets.UTF_8));
    }

    private static void sendBytes(OutputStream out, int code, String contentType, byte[] data) throws IOException {
        String status = code == 200 ? "OK" : code == 400 ? "Bad Request" : code == 403 ? "Forbidden" : code == 404 ? "Not Found" : "Error";
        String header = "HTTP/1.1 " + code + " " + status + "\r\n"
                + "Content-Type: " + contentType + "\r\n"
                + "Content-Length: " + data.length + "\r\n"
                + "Cache-Control: no-store\r\n"
                + "Referrer-Policy: no-referrer\r\n"
                + "Connection: close\r\n\r\n";
        out.write(header.getBytes(StandardCharsets.US_ASCII));
        out.write(data);
        out.flush();
    }

    @Override
    public void close() {
        if (!closed.compareAndSet(false, true)) return;
        bridge.removeListener(this);
        for (WsClient c : wsClients) c.closeQuietly();
        wsClients.clear();
        try { serverSocket.close(); } catch (IOException ignored) {}
        workers.shutdownNow();
    }
}
