package com.ai.codex.termux;

import android.content.Context;
import android.system.ErrnoException;
import android.system.Os;
import android.system.OsConstants;
import android.system.StructStat;
import android.util.AtomicFile;
import com.ai.codex.InputStreams;
import android.content.res.AssetFileDescriptor;
import android.content.res.AssetManager;
import android.util.Log;
import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.DigestInputStream;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.zip.GZIPInputStream;
import org.apache.commons.compress.archivers.tar.TarArchiveEntry;
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream;
import org.json.JSONArray;
import org.json.JSONObject;

/** APK-owned Termux distribution; Debian remains a separate desktop host. */
public final class TermuxRuntime {
    public static final String SOURCE_ROOT = "/data/data/com.termux/files";
    private final Context context;
    public final String root;
    public final File prefix, home, codexHome, projects;
    public final String version;
    private final JSONObject manifest;
    private final byte[] manifestBytes;

    public static boolean selected(Context context) throws Exception {
        String[] children = context.getAssets().list("termux-runtime");
        return children != null && java.util.Arrays.asList(children).contains("manifest.json");
    }

    public TermuxRuntime(Context context) throws Exception {
        this(context, null);
    }

    public TermuxRuntime(Context context, String guestHome) throws Exception {
        this.context = context.getApplicationContext();
        manifestBytes = readAssetWithApkFallback(this.context, "termux-runtime/manifest.json");
        if (manifestBytes.length > 16 * 1024 * 1024) throw new IllegalStateException("Termux inventory exceeds bound");
        manifest = new JSONObject(new String(manifestBytes, StandardCharsets.UTF_8));
        if (!"codex.termux.runtime.v1".equals(manifest.getString("schema"))
                || !"aarch64".equals(manifest.getString("architecture"))
                || !SOURCE_ROOT.equals(manifest.getString("sourceRoot"))
                || !"equal-length-v1".equals(manifest.getString("prefixRelocation")))
            throw new IllegalStateException("Unsupported embedded Termux runtime");
        version = manifest.getString("codexVersion");
        // Prefer the legacy alias only when Android resolves it to this app's data.
        File data = new File(context.getApplicationInfo().dataDir).getCanonicalFile();
        File alias = new File("/data/data/" + context.getPackageName());
        String parent = alias.getCanonicalFile().equals(data) ? alias.getPath() : data.getPath();
        int remaining = SOURCE_ROOT.length() - parent.length();
        if (remaining < 0) throw new IllegalStateException("Application data path is too long for this Termux build");
        root = remaining == 0 ? parent : remaining == 1 ? parent + "/"
                : parent + "/" + ("env" + "xxxxxxxx").substring(0, remaining - 1);
        prefix = new File(root, "usr");
        if (guestHome == null || guestHome.isEmpty()) {
            home = com.ai.codex.CodexStoragePaths.nativeHome(context).toFile();
        } else {
            if (!guestHome.startsWith("/") || guestHome.contains(".."))
                throw new IllegalStateException("Invalid existing desktop home");
            home = new File(new File(context.getFilesDir(), "debian"), guestHome.substring(1)).getAbsoluteFile();
        }
        if (!home.getCanonicalFile().toPath().startsWith(context.getFilesDir().getCanonicalFile().toPath()))
            throw new IllegalStateException("Existing desktop home is outside application data");
        codexHome = new File(home, ".codex");
        if (!codexHome.isDirectory()) codexHome.mkdirs();
        projects = new File(context.getFilesDir(), "projects").getCanonicalFile();
    }

    public synchronized void install() throws Exception {
        File receipt = new File(context.getFilesDir(), "termux-runtime-installed.json");
        String hash = hex(MessageDigest.getInstance("SHA-256").digest(manifestBytes));
        boolean cliOnly = false;
        if (receipt.isFile()) {
            JSONObject previous = new JSONObject(Files.readString(receipt.toPath()));
            cliOnly = root.equals(previous.optString("root")) && TermuxCliUpdate.supports(previous.optString("manifestSha256"),hash);
            if (hash.equals(previous.optString("manifestSha256")) && root.equals(previous.optString("root"))) {
                prepareDirectories();
                requirePrograms();
                com.ai.codex.LegacyShellProfile.migrate(home.toPath());
                return;
            }
        }
        privateDirectory(new File(root));
        privateDirectory(projects);
        Map<String, JSONObject> inventory = new HashMap<>();
        JSONArray files = manifest.getJSONArray("files");
        for (int i = 0; i < files.length(); i++) {
            JSONObject row = files.getJSONObject(i);
            String path = row.getString("path");
            checkedDestination(path);
            if (inventory.put(path, row) != null) throw new IllegalStateException("Duplicate Termux inventory path");
        }
        Set<String> seen = new HashSet<>();
        ArrayList<JSONObject> links = new ArrayList<>();
        MessageDigest archiveHash = MessageDigest.getInstance("SHA-256");
        String expectedSha = manifest.getString("archiveSha256");
        long expectedBytes = manifest.optLong("archiveBytes", -1L);
        File staged = new File(context.getCacheDir(), ".termux-runtime-stage.tgz");
        try {
            String stagedSha = stageAndVerifyRuntimeArchive(context, staged, expectedBytes, expectedSha);
            if (!stagedSha.equals(expectedSha)) {
                throw new IOException("APK runtime.tgz 校验失败 (expected " + expectedSha.substring(0, 12)
                        + "..., got " + stagedSha.substring(0, 12) + "..., size=" + staged.length()
                        + "/" + expectedBytes + ")，请确认 APK 下载完整");
            }
            try (InputStream localFile = new FileInputStream(staged)) {
                extractRuntimeStream(localFile, inventory, seen, links, archiveHash, cliOnly);
            }
        } finally {
            Files.deleteIfExists(staged.toPath());
        }
        if (!seen.equals(inventory.keySet()) || !hex(archiveHash.digest()).equals(manifest.getString("archiveSha256")))
            throw new IllegalStateException("Embedded Termux archive is incomplete");
        for (JSONObject row : links) {
            File destination = checkedDestination(row.getString("path"));
            ensureParents(destination);
            String target = row.getString("target").replace(SOURCE_ROOT, root);
            File resolved = target.startsWith("/") ? new File(target) : new File(destination.getParentFile(), target);
            if (!resolved.toPath().normalize().startsWith(new File(root).toPath().normalize())
                    && !target.startsWith("/system/")) throw new IllegalStateException("Termux symlink leaves its runtime");
            File temporary = new File(destination.getParentFile(), ".termux-" + UUID.randomUUID());
            try {
                Os.symlink(target, temporary.getPath());
                Os.rename(temporary.getPath(), destination.getPath());
            } finally { Files.deleteIfExists(temporary.toPath()); }
        }
        prepareDirectories();
        requirePrograms();
        com.ai.codex.LegacyShellProfile.migrate(home.toPath());
        JSONObject installed = new JSONObject().put("schema", "codex.termux.installation.v1")
                .put("root", root).put("manifestSha256", hash).put("codexVersion", version)
                .put("backend", "termux").put("installedAt", System.currentTimeMillis());
        AtomicFile atomic = new AtomicFile(receipt);
        FileOutputStream output = atomic.startWrite();
        try {
            output.write((installed.toString(2) + "\n").getBytes(StandardCharsets.UTF_8));
            atomic.finishWrite(output);
        } catch (Exception error) { atomic.failWrite(output); throw error; }
    }


    private static byte[] readAssetWithApkFallback(Context context, String assetPath) throws IOException {
        try (InputStream input = context.getAssets().open(assetPath)) {
            return InputStreams.readAllBytes(input);
        } catch (IOException primaryError) {
            Log.w("TermuxRuntime", "AssetManager read failed for " + assetPath + ", retrying via APK ZipFile", primaryError);
            try (ZipFile apkZip = new ZipFile(context.getApplicationInfo().sourceDir)) {
                ZipEntry entry = apkZip.getEntry("assets/" + assetPath);
                if (entry == null) throw primaryError;
                try (InputStream in = apkZip.getInputStream(entry)) {
                    return InputStreams.readAllBytes(in);
                }
            }
        }
    }

    private static String stageAndVerifyRuntimeArchive(Context context, File staged,
                                                       long expectedBytes, String expectedSha) throws Exception {
        String lastSha = "";
        try {
            try (InputStream in = openRuntimeArchiveAsset(context)) {
                lastSha = copyWithSha256(in, staged);
            }
            if (lastSha.equals(expectedSha) && (expectedBytes < 0 || staged.length() == expectedBytes)) {
                return lastSha;
            }
            Log.w("TermuxRuntime", "AssetManager runtime.tgz checksum mismatch (" + lastSha + "), retrying via ZipFile");
        } catch (IOException e) {
            Log.w("TermuxRuntime", "AssetManager runtime.tgz copy failed, retrying via ZipFile", e);
        }
        try (ZipFile apkZip = new ZipFile(context.getApplicationInfo().sourceDir)) {
            ZipEntry entry = apkZip.getEntry("assets/termux-runtime/runtime.tgz");
            if (entry == null) throw new IOException("APK missing assets/termux-runtime/runtime.tgz");
            try (InputStream in = apkZip.getInputStream(entry)) {
                lastSha = copyWithSha256(in, staged);
            }
        }
        return lastSha;
    }

    private static String copyWithSha256(InputStream rawIn, File target) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        byte[] buf = new byte[131072];
        try (BufferedInputStream in = new BufferedInputStream(rawIn, 131072);
             FileOutputStream out = new FileOutputStream(target)) {
            int n;
            while ((n = in.read(buf)) != -1) {
                md.update(buf, 0, n);
                out.write(buf, 0, n);
            }
            out.getFD().sync();
        }
        return hex(md.digest());
    }

    private static InputStream openRuntimeArchiveAsset(Context context) throws IOException {
        try {
            AssetFileDescriptor afd = context.getAssets().openFd("termux-runtime/runtime.tgz");
            return afd.createInputStream();
        } catch (IOException ignored) {
            return context.getAssets().open("termux-runtime/runtime.tgz", AssetManager.ACCESS_STREAMING);
        }
    }

    private void extractRuntimeStream(InputStream rawAsset, Map<String, JSONObject> inventory,
                                      Set<String> seen, ArrayList<JSONObject> links,
                                      MessageDigest archiveHash, boolean cliOnly) throws Exception {
        try (BufferedInputStream buffered = new BufferedInputStream(rawAsset, 65536);
             DigestInputStream checked = new DigestInputStream(buffered, archiveHash);
             GZIPInputStream gzip = new GZIPInputStream(checked, 65536);
             TarArchiveInputStream tar = new TarArchiveInputStream(gzip)) {
            TarArchiveEntry entry;
            while ((entry = tar.getNextEntry()) != null) {
                JSONObject row = inventory.get(entry.getName());
                if (row == null || !seen.add(entry.getName())) throw new IllegalStateException("Unexpected Termux archive entry");
                if (cliOnly && !TermuxCliUpdate.changed(entry.getName())) continue;
                if (entry.isSymbolicLink() && "symlink".equals(row.getString("type"))
                        && entry.getLinkName().equals(row.getString("target"))) {
                    links.add(row);
                } else if (entry.isFile() && "file".equals(row.getString("type"))
                        && entry.getSize() == row.getLong("bytes") && entry.getSize() <= 512L * 1024 * 1024) {
                    File destination = checkedDestination(entry.getName());
                    ensureParents(destination);
                    File temporary = new File(destination.getParentFile(), ".termux-" + UUID.randomUUID());
                    MessageDigest sourceHash = MessageDigest.getInstance("SHA-256");
                    try {
                        try (FileOutputStream output = new FileOutputStream(temporary)) {
                            long copied = PrefixRelocator.copy(tar, output, SOURCE_ROOT, root, sourceHash);
                            if (copied != entry.getSize() || !hex(sourceHash.digest()).equals(row.getString("sha256")))
                                throw new IllegalStateException("Termux package file checksum differs: " + entry.getName());
                            Os.fchmod(output.getFD(), row.getInt("mode") == 0755 ? 0755 : 0644);
                            output.getFD().sync();
                        }
                        if(cliOnly && TermuxCliUpdate.STATUS.equals(entry.getName())){
                            if(!Files.isRegularFile(destination.toPath(),java.nio.file.LinkOption.NOFOLLOW_LINKS)
                                    || Files.size(destination.toPath())>32L*1024*1024)throw new IOException("Existing Termux dpkg database is unavailable");
                            String status=TermuxCliUpdate.mergeStatus(Files.readString(destination.toPath()),Files.readString(temporary.toPath()));
                            try(FileOutputStream out=new FileOutputStream(temporary)){out.write(status.getBytes(StandardCharsets.UTF_8));out.getFD().sync();}
                        }
                        Os.rename(temporary.getPath(), destination.getPath());
                    } finally { Files.deleteIfExists(temporary.toPath()); }
                } else throw new IllegalStateException("Termux entry type or size differs");
            }
            // Consume gzip trailer and every compressed byte before checking the archive.
            byte[] drain = new byte[65536];
            while (gzip.read(drain) != -1) { }
            while (checked.read(drain) != -1) { }
        }
    }

    public Map<String, String> environment() {
        HashMap<String, String> env = new HashMap<>();
        env.put("HOME", home.getPath());
        env.put("CODEX_HOME", codexHome.getPath());
        env.put("PREFIX", prefix.getPath());
        env.put("TERMUX__PREFIX", prefix.getPath());
        env.put("TERMUX__ROOTFS", root);
        env.put("TERMUX_APP__PACKAGE_NAME", context.getPackageName());
        env.put("TERMUX_APP__DATA_DIR", context.getApplicationInfo().dataDir);
        env.put("TERMUX_APP__CACHE_DIR", context.getCacheDir().getPath());
        env.put("TERMUX_APP__LEGACY_DATA_DIR", "/data/data/" + context.getPackageName());
        env.put("PATH", prefix + "/bin:/system/bin:/system/xbin");
        env.put("SHELL", prefix + "/bin/bash");
        env.put("TMPDIR", root + "/tmp");
        env.put("LANG", "C.UTF-8");
        env.put("TZ", java.util.TimeZone.getDefault().getID());
        env.put("LD_LIBRARY_PATH", prefix + "/lib");
        String preload = context.getApplicationInfo().nativeLibraryDir + "/libcodex-termux.so:"
                + prefix + "/lib/libtermux-exec-linker-ld-preload.so";
        env.put("LD_PRELOAD", preload);
        env.put("CODEX_TERMUX_PREFIX", prefix.getPath());
        env.put("CODEX_TERMUX_PRELOAD", preload);
        env.put("TERMUX_EXEC__SYSTEM_LINKER_EXEC__MODE", "force");
        env.put("TERMUX_EXEC__PROC_SELF_EXE", prefix + "/bin/codex");
        env.put("CODEX_CLI_PATH", prefix + "/bin/codex");
        env.put("CODEX_MCP_NODE_PATH", prefix + "/bin/node");
        env.put("CODEX_BROWSER_USE_NODE_PATH", prefix + "/bin/node");
        if (android.os.Environment.isExternalStorageManager()) {
            try { SharedGitEnvironment.addProjectTree(env, com.ai.codex.SharedProjectStorage.root().getPath()); }
            catch (Exception invalid) { throw new IllegalStateException("Shared Git project root is unavailable", invalid); }
        }
        return env;
    }

    public String desktopPath(String value) {
        if (value.startsWith("/tmp/")) return new File(context.getCacheDir(), "x11/" + value.substring(5)).getPath();
        if (value.startsWith("/usr/") || value.startsWith("/home/"))
            return new File(new File(context.getFilesDir(), "debian"), value.substring(1)).getPath();
        return value;
    }
    File terminalHelper() { return new File(context.getFilesDir(), "codex-tools/terminal.py"); }

    private void requirePrograms() throws Exception {
        for (String name : new String[]{"codex", "codex-code-mode-host", "bash", "python3", "node", "git", "rg"})
            if (!new File(prefix, "bin/" + name).canRead()) throw new IllegalStateException("Embedded Termux program is missing: " + name);
    }

    private void prepareDirectories() throws Exception {
        privateDirectory(projects);
        for (String name : new String[]{"tmp", "usr/etc/apt/preferences.d", "usr/var/cache/apt/archives/partial",
                "usr/var/lib/apt/lists/partial", "usr/var/lib/dpkg/updates", "usr/var/log/apt"}) {
            File directory = checkedDestination(name);
            ensureParents(directory);
            privateDirectory(directory);
        }
    }

    private File checkedDestination(String relative) {
        if (relative.isEmpty() || relative.startsWith("/") || relative.contains("\\") || relative.indexOf('\0') >= 0
                || java.util.Arrays.stream(relative.split("/", -1)).anyMatch(p -> p.isEmpty() || p.equals(".") || p.equals("..")))
            throw new IllegalStateException("Unsafe Termux package path");
        return new File(root, relative);
    }

    private void ensureParents(File destination) throws Exception {
        File parent = destination.getParentFile(), base = new File(root);
        ArrayList<File> missing = new ArrayList<>();
        while (!parent.equals(base)) {
            missing.add(parent);
            parent = parent.getParentFile();
            if (parent == null) throw new IllegalStateException("Termux file escapes runtime");
        }
        for (int i = missing.size() - 1; i >= 0; i--) privateDirectory(missing.get(i));
    }

    private static void privateDirectory(File directory) throws Exception {
        try { Os.mkdir(directory.getPath(), 0700); }
        catch (ErrnoException exists) { if (exists.errno != OsConstants.EEXIST) throw exists; }
        StructStat state = Os.lstat(directory.getPath());
        if (!OsConstants.S_ISDIR(state.st_mode) || state.st_uid != android.os.Process.myUid())
            throw new IllegalStateException("Termux directory is not app-owned");
    }

    private static String hex(byte[] bytes) {
        char[] alphabet = "0123456789abcdef".toCharArray(), value = new char[bytes.length * 2];
        for (int i = 0; i < bytes.length; i++) {
            value[i * 2] = alphabet[(bytes[i] & 255) >>> 4];
            value[i * 2 + 1] = alphabet[bytes[i] & 15];
        }
        return new String(value);
    }
}
