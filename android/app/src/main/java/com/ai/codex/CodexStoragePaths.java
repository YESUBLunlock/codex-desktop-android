package com.ai.codex;

import android.content.Context;
import com.ai.codex.install.GuestIdentity;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;

/** Resolves native Android Codex home (reusing legacy debian home if present). */
public final class CodexStoragePaths {
    private CodexStoragePaths() {}

    public static Path nativeHome(Context context) throws IOException {
        Path files = context.getFilesDir().toPath().toRealPath();
        Path legacyDebian = files.resolve("debian");
        if (Files.isDirectory(legacyDebian)) {
            try {
                Path root = legacyDebian.toRealPath();
                if (root.startsWith(files) && !root.equals(files)) {
                    Path legacyHome = root.resolve(GuestIdentity.load(root).home.substring(1));
                    if (Files.isDirectory(legacyHome.resolve(".codex"))) {
                        return legacyHome;
                    }
                }
            } catch (Exception ignored) {
                // Fall back to clean native home directory.
            }
        }
        Path home = files.resolve("home");
        Files.createDirectories(home);
        return home.toRealPath();
    }

    public static Path guestRoot(Context context) throws IOException {
        Path files = context.getFilesDir().toPath().toRealPath();
        Path root = files.resolve("debian");
        if (Files.isDirectory(root)) {
            Path real = root.toRealPath();
            if (real.startsWith(files) && !real.equals(files)) return real;
        }
        return nativeHome(context);
    }

    public static Path guestHome(Context context) throws IOException {
        return nativeHome(context);
    }

    public static Path codexHome(Context context) throws IOException {
        Path home = nativeHome(context).resolve(".codex");
        if (!Files.isDirectory(home, LinkOption.NOFOLLOW_LINKS)) {
            Files.createDirectories(home);
        }
        return home.toRealPath();
    }
}
