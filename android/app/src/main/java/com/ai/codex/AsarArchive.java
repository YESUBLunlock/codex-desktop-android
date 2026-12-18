package com.ai.codex;

import android.content.Context;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.BufferedInputStream;
import java.io.InputStream;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import java.io.RandomAccessFile;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import org.json.JSONObject;

/**
 * Thread-safe zero-extraction reader for Electron ASAR archives (official Codex webview.asar).
 */
public final class AsarArchive {
    public static final class Entry {
        public final long offset;
        public final int size;
        Entry(long offset, int size) {
            this.offset = offset;
            this.size = size;
        }
    }

    private final File file;
    private final JSONObject headerNode;
    private final JSONObject rootFiles;
    private final long dataOffset;

    public static File ensureExtractedFromAssets(Context context) throws IOException {
        String[] list = context.getAssets().list("codex-webview");
        if (list == null || !java.util.Arrays.asList(list).contains("webview.asar")) {
            return null;
        }
        File target = new File(context.getFilesDir(), "codex-webview.asar");
        File marker = new File(context.getFilesDir(), "codex-webview.version");
        String versionKey = computeAssetVersionKey(context);

        if (target.isFile() && target.length() > 1024 && marker.isFile()) {
            String prev = java.nio.file.Files.readString(marker.toPath(), StandardCharsets.UTF_8).trim();
            if (versionKey.equals(prev)) {
                return target;
            }
        }
        File tmp = new File(context.getFilesDir(), ".codex-webview.asar.tmp");
        try {
            try (InputStream in = new BufferedInputStream(context.getAssets().open("codex-webview/webview.asar"), 131072);
                 FileOutputStream out = new FileOutputStream(tmp)) {
                byte[] buf = new byte[131072];
                int n;
                while ((n = in.read(buf)) != -1) {
                    out.write(buf, 0, n);
                }
                out.getFD().sync();
            }
        } catch (IOException primaryError) {
            if (tmp.exists()) tmp.delete();
            try (ZipFile apkZip = new ZipFile(context.getApplicationInfo().sourceDir)) {
                ZipEntry entry = apkZip.getEntry("assets/codex-webview/webview.asar");
                if (entry == null) throw primaryError;
                try (InputStream in = new BufferedInputStream(apkZip.getInputStream(entry), 131072);
                     FileOutputStream out = new FileOutputStream(tmp)) {
                    byte[] buf = new byte[131072];
                    int n;
                    while ((n = in.read(buf)) != -1) {
                        out.write(buf, 0, n);
                    }
                    out.getFD().sync();
                }
            }
        }
        if (!tmp.renameTo(target)) {
            if (target.exists()) target.delete();
            if (!tmp.renameTo(target)) {
                throw new IOException("Failed to stage official webview.asar");
            }
        }
        java.nio.file.Files.writeString(marker.toPath(), versionKey, StandardCharsets.UTF_8);
        return target;
    }

    private static String computeAssetVersionKey(Context context) {
        String appVersion = "0";
        try {
            appVersion = String.valueOf(context.getPackageManager()
                    .getPackageInfo(context.getPackageName(), 0).getLongVersionCode());
        } catch (Exception ignored) {}
        try (InputStream in = context.getAssets().open("codex-webview/manifest.json")) {
            byte[] raw = in.readAllBytes();
            JSONObject manifest = new JSONObject(new String(raw, StandardCharsets.UTF_8));
            String sha = manifest.optString("sha256", "");
            if (!sha.isEmpty()) {
                return appVersion + ":" + sha;
            }
        } catch (Exception ignored) {}
        return appVersion;
    }

    public AsarArchive(File asarFile) throws Exception {
        this.file = asarFile;
        try (RandomAccessFile raf = new RandomAccessFile(asarFile, "r")) {
            byte[] preamble = new byte[16];
            raf.readFully(preamble);
            ByteBuffer bb = ByteBuffer.wrap(preamble).order(ByteOrder.LITTLE_ENDIAN);
            bb.getInt(); // pickle size 1
            int headerSize = bb.getInt();
            bb.getInt(); // pickle size 2
            int stringLen = bb.getInt();
            if (stringLen <= 0 || stringLen > 64 * 1024 * 1024) {
                throw new IOException("Invalid ASAR header length: " + stringLen);
            }
            byte[] headerBytes = new byte[stringLen];
            raf.readFully(headerBytes);
            this.headerNode = new JSONObject(new String(headerBytes, StandardCharsets.UTF_8));
            this.rootFiles = headerNode.getJSONObject("files");
            this.dataOffset = 8L + (headerSize & 0xffffffffL);
        }
    }

    public Entry lookup(String relativePath) {
        if (relativePath == null) return null;
        String clean = relativePath;
        while (clean.startsWith("/")) clean = clean.substring(1);
        if (clean.isEmpty()) clean = "index.html";
        // Try under webview/<path> first, then root <path>
        Entry hit = lookupUnder(rootFiles.optJSONObject("webview"), clean);
        if (hit != null) return hit;
        return lookupUnder(headerNode, clean);
    }

    private Entry lookupUnder(JSONObject startNode, String relativePath) {
        if (startNode == null) return null;
        JSONObject current = startNode;
        String[] parts = relativePath.split("/");
        for (int i = 0; i < parts.length; i++) {
            String part = parts[i];
            if (part.isEmpty() || ".".equals(part)) continue;
            if ("..".equals(part)) return null;
            JSONObject files = current.optJSONObject("files");
            if (files == null) return null;
            JSONObject next = files.optJSONObject(part);
            if (next == null) return null;
            if (i == parts.length - 1) {
                if (next.has("files")) return null;
                long offset = Long.parseLong(next.optString("offset", "0"));
                int size = next.optInt("size", 0);
                return new Entry(offset, size);
            }
            current = next;
        }
        return null;
    }

    public byte[] readBytes(Entry entry) throws IOException {
        if (entry == null || entry.size < 0) return null;
        byte[] data = new byte[entry.size];
        try (RandomAccessFile raf = new RandomAccessFile(file, "r")) {
            raf.seek(dataOffset + entry.offset);
            raf.readFully(data);
        }
        return data;
    }
}
