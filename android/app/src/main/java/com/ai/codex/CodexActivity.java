package com.ai.codex;

import android.annotation.SuppressLint;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.DocumentsContract;
import android.view.Window;
import android.webkit.ConsoleMessage;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;
import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.appcompat.app.AlertDialog;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.ai.codex.phone.PhoneSettingsActivity;
import org.json.JSONObject;

/**
 * Native Android WebView host for de-virtualized Codex Mobile.
 * Launches directly into the WebView without an intermediate Termux splash screen.
 */
public final class CodexActivity extends AppCompatActivity implements CodexNativeService.StateListener {
    private static volatile boolean visible;

    public static boolean isVisible() {
        return visible;
    }

    private FrameLayout rootLayout;
    private WebView webView;
    private AlertDialog errorDialog;

    private String loadedUrl = "";
    private boolean pageReady = false;

    private final ActivityResultLauncher<Intent> folderPickerLauncher =
            registerForActivityResult(new ActivityResultContracts.StartActivityForResult(), result -> {
                if (result.getResultCode() == RESULT_OK && result.getData() != null) {
                    Uri treeUri = result.getData().getData();
                    String resolved = resolveTreeUriToPath(treeUri);
                    if (resolved != null && !resolved.isEmpty()) {
                        dispatchJs("window.__codexOnFolderPicked && window.__codexOnFolderPicked(" + JSONObject.quote(resolved) + ");");
                    } else {
                        Toast.makeText(this, "无法解析所选目录路径，请在应用内目录浏览器中选择", Toast.LENGTH_LONG).show();
                    }
                }
            });

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        boolean nightMode = (getResources().getConfiguration().uiMode
                & android.content.res.Configuration.UI_MODE_NIGHT_MASK)
                == android.content.res.Configuration.UI_MODE_NIGHT_YES;
        String initialBg = nightMode ? "#0D0D0F" : "#FFFFFF";
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        rootLayout = new FrameLayout(this);
        applySystemBars(nightMode, initialBg);
        ViewCompat.setOnApplyWindowInsetsListener(rootLayout, (view, insets) -> {
            Insets occupied = insets.getInsets(WindowInsetsCompat.Type.systemBars()
                    | WindowInsetsCompat.Type.displayCutout() | WindowInsetsCompat.Type.ime());
            view.setPadding(occupied.left, occupied.top, occupied.right, occupied.bottom);
            // The native host already fits the WebView; do not apply these insets twice.
            return WindowInsetsCompat.CONSUMED;
        });

        webView = new WebView(this);
        webView.setBackgroundColor(Color.parseColor(initialBg));
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        settings.setSupportZoom(false);
        settings.setLoadWithOverviewMode(false);
        settings.setUseWideViewPort(true);
        settings.setTextZoom(Math.round(100 * getResources().getConfiguration().fontScale));
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);

        webView.addJavascriptInterface(new AndroidJsBridge(), "CodexAndroid");
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (uri == null) return false;
                if (sameWebOrigin(loadedUrl, uri.toString())) {
                    return false;
                }
                if (request.isForMainFrame() && ("https".equals(uri.getScheme()) || "http".equals(uri.getScheme()))) {
                    openExternalUrlInternal(uri.toString());
                }
                return true;
            }

            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                pageReady = false;
                if (!sameWebOrigin(loadedUrl, url)) {
                    view.stopLoading();
                }
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                pageReady = true;
            }
        });
        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onConsoleMessage(ConsoleMessage consoleMessage) {
                return super.onConsoleMessage(consoleMessage);
            }
        });

        rootLayout.addView(webView, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT));

        setContentView(rootLayout);
        ViewCompat.requestApplyInsets(rootLayout);

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WindowInsetsCompat insets = ViewCompat.getRootWindowInsets(rootLayout);
                if (insets != null && insets.isVisible(WindowInsetsCompat.Type.ime())) {
                    WindowCompat.getInsetsController(getWindow(), rootLayout)
                            .hide(WindowInsetsCompat.Type.ime());
                    return;
                }
                if (pageReady && webView != null) {
                    webView.evaluateJavascript(
                            "(function(){return window.__codexHandleBack ? Boolean(window.__codexHandleBack()) : false;})()",
                            value -> {
                                if (!"true".equals(value)) {
                                    navigateBackOrBackground();
                                }
                            });
                } else {
                    moveTaskToBack(true);
                }
            }
        });

        CodexNativeService.addListener(this);
        CodexNativeService.startService(this);
        handleIncomingIntent(getIntent());
    }

    private void navigateBackOrBackground() {
        if (webView != null && webView.canGoBack()) {
            android.webkit.WebBackForwardList history = webView.copyBackForwardList();
            int previousIndex = history.getCurrentIndex() - 1;
            var previous = previousIndex < 0 ? null : history.getItemAtIndex(previousIndex);
            if (previous != null && sameWebOrigin(loadedUrl, previous.getUrl())) {
                webView.goBack();
                return;
            }
        }
        moveTaskToBack(true);
    }

    private static boolean sameWebOrigin(String first, String second) {
        if (first == null || second == null) return false;
        Uri a = Uri.parse(first);
        Uri b = Uri.parse(second);
        return a.getHost() != null && a.getHost().equals(b.getHost())
                && java.util.Objects.equals(a.getScheme(), b.getScheme()) && a.getPort() == b.getPort();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIncomingIntent(intent);
    }

    private void handleIncomingIntent(Intent intent) {
        if (intent == null) return;
        Uri data = intent.getData();
        if (data != null && "codex".equals(data.getScheme())) {
            dispatchJs("window.__codexOnDeepLink && window.__codexOnDeepLink(" + JSONObject.quote(data.toString()) + ");");
        }
    }

    @Override
    public void onStateChanged(CodexNativeService.State state) {
        runOnUiThread(() -> {
            if (isFinishing() || isDestroyed()) return;
            if ("ready".equals(state.phase) && state.appUrl != null && !state.appUrl.isEmpty()) {
                if (errorDialog != null && errorDialog.isShowing()) {
                    errorDialog.dismiss();
                }
                if (!state.appUrl.equals(loadedUrl)) {
                    loadedUrl = state.appUrl;
                    pageReady = false;
                    webView.loadUrl(loadedUrl);
                }
            } else if ("error".equals(state.phase)) {
                if (errorDialog != null && errorDialog.isShowing()) {
                    errorDialog.dismiss();
                }
                errorDialog = new AlertDialog.Builder(this)
                        .setTitle("Codex 启动失败")
                        .setMessage(state.detail != null ? state.detail : "原生引擎启动异常")
                        .setPositiveButton("重试", (d, w) -> CodexNativeService.startService(this))
                        .setNegativeButton("关闭", null)
                        .show();
            }
        });
    }

    @Override
    protected void onResume() {
        super.onResume();
        visible = true;
        if (webView != null) webView.onResume();
    }

    @Override
    protected void onPause() {
        visible = false;
        if (webView != null) webView.onPause();
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        CodexNativeService.removeListener(this);
        if (errorDialog != null && errorDialog.isShowing()) {
            errorDialog.dismiss();
        }
        if (webView != null) {
            webView.removeJavascriptInterface("CodexAndroid");
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    private void applySystemBars(boolean isDark, String bgHex) {
        try {
            Window window = getWindow();
            if (rootLayout != null) rootLayout.setBackgroundColor(Color.parseColor(bgHex));
            window.setStatusBarColor(Color.TRANSPARENT);
            window.setNavigationBarColor(Color.TRANSPARENT);
            WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, window.getDecorView());
            if (controller != null) {
                controller.setAppearanceLightStatusBars(!isDark);
                controller.setAppearanceLightNavigationBars(!isDark);
            }
        } catch (Exception ignored) {}
    }

    private void openExternalUrlInternal(String url) {
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(intent);
        } catch (Exception e) {
            Toast.makeText(this, "无法打开链接: " + url, Toast.LENGTH_SHORT).show();
        }
    }

    private void dispatchJs(String script) {
        runOnUiThread(() -> {
            if (webView != null && pageReady) {
                webView.evaluateJavascript(script, null);
            }
        });
    }

    private String resolveTreeUriToPath(Uri treeUri) {
        if (treeUri == null) return null;
        try {
            String docId = DocumentsContract.getTreeDocumentId(treeUri);
            if (docId == null) return null;
            String[] split = docId.split(":", 2);
            if (split.length == 2 && "primary".equalsIgnoreCase(split[0])) {
                String base = Environment.getExternalStorageDirectory().getPath();
                return split[1].isEmpty() ? base : base + "/" + split[1];
            }
            if (split.length == 2 && !split[0].isEmpty()) {
                return "/storage/" + split[0] + (split[1].isEmpty() ? "" : "/" + split[1]);
            }
        } catch (Exception ignored) {}
        return null;
    }

    private final class AndroidJsBridge {
        @JavascriptInterface
        public void openExternalUrl(String url) {
            runOnUiThread(() -> openExternalUrlInternal(url));
        }

        @JavascriptInterface
        public void openAndroidTools() {
            runOnUiThread(() -> startActivity(new Intent(CodexActivity.this, AndroidToolsActivity.class)));
        }

        @JavascriptInterface
        public void openPhoneSettings() {
            runOnUiThread(() -> startActivity(new Intent(CodexActivity.this, PhoneSettingsActivity.class)));
        }

        @JavascriptInterface
        public void pickFolder() {
            runOnUiThread(() -> {
                try {
                    Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
                    intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
                    folderPickerLauncher.launch(intent);
                } catch (Exception e) {
                    Toast.makeText(CodexActivity.this, "系统文件选择器不可用", Toast.LENGTH_SHORT).show();
                }
            });
        }

        @JavascriptInterface
        public void copyToClipboard(String text) {
            runOnUiThread(() -> {
                ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                if (cm != null) {
                    cm.setPrimaryClip(ClipData.newPlainText("Codex", text));
                }
            });
        }

        @JavascriptInterface
        public void setThemeColors(boolean isDark, String bgHex) {
            runOnUiThread(() -> {
                applySystemBars(isDark, bgHex);
                if (rootLayout != null) {
                    try { rootLayout.setBackgroundColor(Color.parseColor(bgHex)); } catch (Exception ignored) {}
                }
            });
        }

        @JavascriptInterface
        public void restartBackend() {
            CodexNativeService.restartBackend(CodexActivity.this);
        }

        @JavascriptInterface
        public void stopService() {
            CodexNativeService.stopService(CodexActivity.this);
            runOnUiThread(CodexActivity.this::finish);
        }

        @JavascriptInterface
        public String getRuntimeInfo() {
            CodexNativeService.State s = CodexNativeService.getState();
            try {
                return new JSONObject()
                        .put("phase", s.phase)
                        .put("port", s.port)
                        .put("token", s.token)
                        .put("codexVersion", s.codexVersion)
                        .put("home", s.homePath)
                        .put("projectsDir", s.projectsPath)
                        .put("androidRelease", Build.VERSION.RELEASE)
                        .put("deviceModel", Build.MANUFACTURER + " " + Build.MODEL)
                        .toString();
            } catch (Exception e) {
                return "{}";
            }
        }
    }
}
