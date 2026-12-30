package betterquesting.remote;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.OutputStreamWriter;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.KeyFactory;
import java.security.MessageDigest;
import java.security.PublicKey;
import java.security.Signature;
import java.security.spec.X509EncodedKeySpec;
import java.util.Base64;
import java.util.zip.GZIPOutputStream;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

import net.minecraft.command.ICommandSender;
import net.minecraft.util.ChatComponentText;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

import betterquesting.api.storage.BQ_Settings;
import betterquesting.commands.admin.QuestCommandDefaults;
import betterquesting.core.BetterQuesting;
import betterquesting.storage.DefaultQuestArchive;

public final class RemoteQuestManager {

    private static final int TIMEOUT = 10000;
    private static final long MAX_SNAPSHOT = 128L * 1024L * 1024L;

    private RemoteQuestManager() {}

    public static class HttpResult {

        public final int code;
        public final JsonObject json;
        public final byte[] bytes;

        HttpResult(int code, JsonObject json, byte[] bytes) {
            this.code = code;
            this.json = json;
            this.bytes = bytes;
        }
    }

    private static File dir() {
        return new File(BQ_Settings.defaultDir);
    }

    private static File stateFile() {
        return new File(dir(), "remote_state.json");
    }

    private static File archiveFile() {
        return new File(dir(), DefaultQuestArchive.FILE_NAME);
    }

    private static File backupDir() {
        return new File(dir(), ".remote-backup");
    }

    public static JsonObject loadState() {
        File f = stateFile();
        if (f.isFile()) {
            try {
                JsonElement el = new JsonParser().parse(readText(f));
                if (el != null && el.isJsonObject()) return el.getAsJsonObject();
            } catch (Exception ignored) {}
        }
        return new JsonObject();
    }

    private static void saveState(JsonObject state) throws IOException {
        File d = dir();
        if (!d.isDirectory() && !d.mkdirs()) throw new IOException("cannot create config directory");
        writeText(stateFile(), state.toString());
    }

    public static String getToken() {
        JsonObject s = loadState();
        return s.has("token") && !s.get("token")
            .isJsonNull() ? s.get("token")
                .getAsString() : "";
    }

    public static int getVersion() {
        JsonObject s = loadState();
        return s.has("version") ? s.get("version")
            .getAsInt() : 0;
    }

    private static String baseUrl() {
        String u = BQ_Settings.remoteUrl == null ? "" : BQ_Settings.remoteUrl.trim();
        while (u.endsWith("/")) u = u.substring(0, u.length() - 1);
        return u;
    }

    private static String resolveUrl(String path) {
        if (path.startsWith("http://") || path.startsWith("https://")) return path;
        String base = baseUrl();
        if (path.startsWith("/")) return base + path;
        return base + "/" + path;
    }

    private static String readText(File file) throws IOException {
        try (InputStream in = new FileInputStream(file)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            return new String(out.toByteArray(), StandardCharsets.UTF_8);
        }
    }

    private static void writeText(File file, String text) throws IOException {
        File parent = file.getParentFile();
        if (parent != null && !parent.isDirectory()) parent.mkdirs();
        try (OutputStreamWriter w = new OutputStreamWriter(new FileOutputStream(file), StandardCharsets.UTF_8)) {
            w.write(text);
        }
    }

    private static HttpResult request(String method, String url, String token, JsonObject body, boolean binary)
        throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setRequestMethod(method);
        conn.setConnectTimeout(TIMEOUT);
        conn.setReadTimeout(TIMEOUT);
        conn.setRequestProperty("User-Agent", "IQQuesting-Mod");
        conn.setRequestProperty("Accept", binary ? "application/zip,application/octet-stream" : "application/json");
        if (token != null && !token.isEmpty()) conn.setRequestProperty("Authorization", "Bearer " + token);
        if (body != null) {
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            byte[] data = body.toString()
                .getBytes(StandardCharsets.UTF_8);
            conn.setFixedLengthStreamingMode(data.length);
            try (OutputStream out = conn.getOutputStream()) {
                out.write(data);
            }
        }
        int code = conn.getResponseCode();
        InputStream raw = code >= 200 && code < 300 ? conn.getInputStream() : conn.getErrorStream();
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        if (raw != null) {
            try (InputStream in = raw) {
                byte[] buf = new byte[8192];
                int n;
                while ((n = in.read(buf)) != -1) {
                    out.write(buf, 0, n);
                    if (out.size() > MAX_SNAPSHOT + 1024 * 1024) throw new IOException("response too large");
                }
            }
        }
        byte[] bytes = out.toByteArray();
        JsonObject json = null;
        if (!binary || (code >= 400)) {
            try {
                JsonElement el = new JsonParser().parse(new String(bytes, StandardCharsets.UTF_8));
                if (el != null && el.isJsonObject()) json = el.getAsJsonObject();
            } catch (Exception ignored) {}
        }
        return new HttpResult(code, json, bytes);
    }

    private static String errorMessage(HttpResult r) {
        if (r.json != null && r.json.has("error")) {
            String msg = r.json.get("error")
                .getAsString();
            if (r.json.has("conflicts") && r.json.get("conflicts")
                .isJsonArray()) {
                StringBuilder sb = new StringBuilder(msg).append(": ");
                for (int i = 0; i < r.json.getAsJsonArray("conflicts")
                    .size(); i++) {
                    if (i > 0) sb.append(", ");
                    sb.append(
                        r.json.getAsJsonArray("conflicts")
                            .get(i)
                            .getAsString());
                }
                return sb.toString();
            }
            return msg;
        }
        return "HTTP " + r.code;
    }

    private static String sha256Hex(byte[] data) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        byte[] hash = md.digest(data);
        StringBuilder sb = new StringBuilder();
        for (byte b : hash) sb.append(String.format("%02x", b));
        return sb.toString();
    }

    private static JsonObject fetchManifest(String channel) throws IOException {
        HttpResult r = request("GET", resolveUrl("/quests/channels/" + channel), null, null, false);
        if (r.code != 200 || r.json == null) throw new IOException("manifest fetch failed: " + errorMessage(r));
        return r.json;
    }

    private static String manifestPayload(JsonObject m) {
        return String.valueOf(
            m.get("schema")
                .getAsInt())
            + "|"
            + m.get("release_id")
                .getAsString()
            + "|"
            + m.get("channel")
                .getAsString()
            + "|"
            + m.get("quest_version")
                .getAsLong()
            + "|"
            + m.get("snapshot_sha256")
                .getAsString()
            + "|"
            + m.get("snapshot_size")
                .getAsLong()
            + "|"
            + m.get("quest_doc_sha256")
                .getAsString()
            + "|"
            + m.get("created_at")
                .getAsLong()
            + "|"
            + m.get("min_mod_version")
                .getAsString();
    }

    private static void verifyManifest(JsonObject m) throws Exception {
        String keyB64 = BQ_Settings.remotePublicKey == null ? "" : BQ_Settings.remotePublicKey.trim();
        if (keyB64.isEmpty()) throw new IOException("remote public key not configured");
        String sigB64 = m.get("signature")
            .getAsString();
        byte[] keyBytes = Base64.getDecoder()
            .decode(keyB64);
        PublicKey key = KeyFactory.getInstance("RSA")
            .generatePublic(new X509EncodedKeySpec(keyBytes));
        Signature sig = Signature.getInstance("SHA256withRSA");
        sig.initVerify(key);
        sig.update(manifestPayload(m).getBytes(StandardCharsets.UTF_8));
        if (!sig.verify(
            Base64.getDecoder()
                .decode(sigB64)))
            throw new IOException("manifest signature invalid");
    }

    private static byte[] gzip(byte[] raw) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        try (GZIPOutputStream gz = new GZIPOutputStream(out)) {
            gz.write(raw);
        }
        return out.toByteArray();
    }

    private static void deleteTree(File f) {
        if (f == null || !f.exists()) return;
        if (f.isDirectory()) {
            File[] kids = f.listFiles();
            if (kids != null) for (File k : kids) deleteTree(k);
        }
        f.delete();
    }

    private static void copyTree(File from, File to) throws IOException {
        if (!from.exists()) return;
        if (from.isDirectory()) {
            if (!to.isDirectory() && !to.mkdirs()) throw new IOException("cannot create " + to);
            File[] kids = from.listFiles();
            if (kids != null) for (File k : kids) copyTree(k, new File(to, k.getName()));
        } else {
            File parent = to.getParentFile();
            if (parent != null && !parent.isDirectory()) parent.mkdirs();
            Files.copy(from.toPath(), to.toPath(), StandardCopyOption.REPLACE_EXISTING);
        }
    }

    private static void backupCurrent() throws IOException {
        File b = backupDir();
        deleteTree(b);
        if (!b.mkdirs()) throw new IOException("cannot create backup dir");
        File a = archiveFile();
        if (a.isFile()) copyTree(a, new File(b, a.getName()));
        File res = new File(dir(), "resources");
        if (res.isDirectory()) copyTree(res, new File(b, "resources"));
        File st = stateFile();
        if (st.isFile()) copyTree(st, new File(b, "state.json"));
    }

    private static void extractSnapshot(byte[] zipBytes, File staging) throws IOException {
        deleteTree(staging);
        if (!staging.mkdirs()) throw new IOException("cannot create staging dir");
        long total = 0;
        try (ZipInputStream zin = new ZipInputStream(new ByteArrayInputStream(zipBytes))) {
            ZipEntry entry;
            while ((entry = zin.getNextEntry()) != null) {
                String name = entry.getName()
                    .replace('\\', '/');
                if (entry.isDirectory()) continue;
                if (name.startsWith("/") || name.contains("..") || name.contains(":"))
                    throw new IOException("unsafe path in snapshot");
                boolean allowed = name.equals(DefaultQuestArchive.FILE_NAME) || name.startsWith("resources/");
                if (!allowed) throw new IOException("unexpected file in snapshot: " + name);
                File out = new File(staging, name);
                File parent = out.getParentFile();
                if (parent != null && !parent.isDirectory() && !parent.mkdirs())
                    throw new IOException("cannot create dir");
                try (FileOutputStream fos = new FileOutputStream(out)) {
                    byte[] buf = new byte[8192];
                    int n;
                    while ((n = zin.read(buf)) != -1) {
                        total += n;
                        if (total > MAX_SNAPSHOT) throw new IOException("snapshot too large");
                        fos.write(buf, 0, n);
                    }
                }
            }
        }
    }

    private static void applySnapshot(JsonObject manifest, String channel) throws Exception {
        verifyManifest(manifest);
        long qv = manifest.get("quest_version")
            .getAsLong();
        String sha = manifest.get("snapshot_sha256")
            .getAsString();
        long size = manifest.get("snapshot_size")
            .getAsLong();
        String docSha = manifest.get("quest_doc_sha256")
            .getAsString();
        JsonObject state = loadState();
        if (state.has("version") && state.get("version")
            .getAsLong() >= qv
            && state.has("snapshot_sha256")
            && sha.equals(
                state.get("snapshot_sha256")
                    .getAsString())) {
            return;
        }
        String url = resolveUrl(
            manifest.get("snapshot_url")
                .getAsString());
        HttpResult r = request("GET", url, null, null, true);
        if (r.code != 200) throw new IOException("snapshot download failed: " + errorMessage(r));
        if (r.bytes.length != size) throw new IOException("snapshot size mismatch");
        if (!sha.equals(sha256Hex(r.bytes))) throw new IOException("snapshot hash mismatch");
        File staging = new File(dir(), ".remote-staging");
        extractSnapshot(r.bytes, staging);
        File stagedArchive = new File(staging, DefaultQuestArchive.FILE_NAME);
        if (!stagedArchive.isFile()) throw new IOException("snapshot missing quest archive");
        byte[] docBytes;
        try (InputStream in = new FileInputStream(stagedArchive)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
            docBytes = out.toByteArray();
        }
        if (!docSha.equals(sha256Hex(docBytes))) throw new IOException("quest archive hash mismatch");
        backupCurrent();
        Files.move(stagedArchive.toPath(), archiveFile().toPath(), StandardCopyOption.REPLACE_EXISTING);
        File stagedRes = new File(staging, "resources");
        if (stagedRes.isDirectory()) {
            File dst = new File(dir(), "resources");
            if (dst.isDirectory()) deleteTree(dst);
            copyTree(stagedRes, dst);
        }
        deleteTree(staging);
        state = loadState();
        state.addProperty("version", qv);
        state.addProperty(
            "release_id",
            manifest.get("release_id")
                .getAsString());
        state.addProperty("channel", channel);
        state.addProperty("snapshot_sha256", sha);
        state.addProperty("quest_doc_sha256", docSha);
        saveState(state);
    }

    public static String autoUpdate() {
        if (baseUrl().isEmpty() || !BQ_Settings.remoteAutoUpdate) return null;
        try {
            String channel = BQ_Settings.remoteChannel == null || BQ_Settings.remoteChannel.isEmpty() ? "stable"
                : BQ_Settings.remoteChannel;
            JsonObject m = fetchManifest(channel);
            verifyManifest(m);
            long qv = m.get("quest_version")
                .getAsLong();
            if (qv <= getVersion()) return "Remote quests up to date (version " + getVersion() + ")";
            applySnapshot(m, channel);
            BetterQuesting.logger.info("Updated remote quest database to version {}", qv);
            return "Updated remote quest database to version " + qv;
        } catch (Exception e) {
            BetterQuesting.logger.warn("Remote quest update skipped: {}", e.toString());
            return null;
        }
    }

    public static boolean check(ICommandSender sender) {
        try {
            String channel = BQ_Settings.remoteChannel == null || BQ_Settings.remoteChannel.isEmpty() ? "stable"
                : BQ_Settings.remoteChannel;
            JsonObject m = fetchManifest(channel);
            verifyManifest(m);
            long qv = m.get("quest_version")
                .getAsLong();
            send(
                sender,
                "Remote " + channel
                    + ": latest="
                    + qv
                    + " local="
                    + getVersion()
                    + " release="
                    + m.get("release_id")
                        .getAsString());
            return true;
        } catch (Exception e) {
            send(sender, "Remote check failed: " + e.getMessage());
            return false;
        }
    }

    public static boolean apply(ICommandSender sender) {
        try {
            String channel = BQ_Settings.remoteChannel == null || BQ_Settings.remoteChannel.isEmpty() ? "stable"
                : BQ_Settings.remoteChannel;
            JsonObject m = fetchManifest(channel);
            verifyManifest(m);
            long qv = m.get("quest_version")
                .getAsLong();
            if (qv <= getVersion()) {
                send(sender, "Remote quests already up to date (version " + getVersion() + ")");
                return true;
            }
            applySnapshot(m, channel);
            if (sender != null) QuestCommandDefaults.loadDefaults(sender, false);
            send(sender, "Applied remote quest database version " + qv);
            return true;
        } catch (Exception e) {
            send(sender, "Remote apply failed: " + e.getMessage());
            return false;
        }
    }

    public static boolean pull(ICommandSender sender) {
        try {
            String token = getToken();
            if (token.isEmpty()) {
                send(sender, "Not paired. Run /bq_admin quests pair <code>");
                return false;
            }
            HttpResult r = request("GET", resolveUrl("/api/v1/quests/pull"), token, null, false);
            if (r.code != 200 || r.json == null) {
                send(sender, "Pull failed: " + errorMessage(r));
                return false;
            }
            int version = r.json.get("version")
                .getAsInt();
            JsonObject doc = r.json.getAsJsonObject("doc");
            writeArchive(doc);
            JsonObject state = loadState();
            state.addProperty("version", version);
            saveState(state);
            if (sender != null) QuestCommandDefaults.loadDocument(sender, doc, false);
            send(sender, "Pulled quest database version " + version);
            return true;
        } catch (Exception e) {
            send(sender, "Pull failed: " + e.getMessage());
            return false;
        }
    }

    public static boolean push(ICommandSender sender, String message, String channel) {
        try {
            String token = getToken();
            if (token.isEmpty()) {
                send(sender, "Not paired. Run /bq_admin quests pair <code>");
                return false;
            }
            JsonObject doc = QuestCommandDefaults.snapshotJson();
            JsonObject state = loadState();
            int base = state.has("version") ? state.get("version")
                .getAsInt() : 0;
            JsonObject body = new JsonObject();
            body.addProperty("base_version", base);
            body.addProperty("message", message);
            body.add("doc", doc);
            if (channel != null && !channel.isEmpty()) body.addProperty("channel", channel);
            HttpResult r = request("POST", resolveUrl("/api/v1/quests/push"), token, body, false);
            if (r.code != 200 || r.json == null) {
                if (r.code == 409 && r.json != null
                    && "conflict".equals(
                        r.json.has("error") ? r.json.get("error")
                            .getAsString() : "")) {
                    send(
                        sender,
                        "Push conflict: " + errorMessage(r) + ". Run /bq_admin quests pull and re-apply your changes.");
                } else {
                    send(sender, "Push failed: " + errorMessage(r));
                }
                return false;
            }
            int version = r.json.get("version")
                .getAsInt();
            JsonObject merged = r.json.getAsJsonObject("doc");
            writeArchive(merged);
            state = loadState();
            state.addProperty("version", version);
            if (r.json.has("release_id")) state.addProperty(
                "release_id",
                r.json.get("release_id")
                    .getAsString());
            if (r.json.has("channel")) state.addProperty(
                "channel",
                r.json.get("channel")
                    .getAsString());
            saveState(state);
            if (sender != null) QuestCommandDefaults.loadDocument(sender, merged, false);
            send(
                sender,
                "Pushed quest database version " + version
                    + " ("
                    + r.json.get("channel")
                        .getAsString()
                    + ", "
                    + r.json.get("release_id")
                        .getAsString()
                    + ")");
            return true;
        } catch (Exception e) {
            send(sender, "Push failed: " + e.getMessage());
            return false;
        }
    }

    public static boolean pair(ICommandSender sender, String code, String name) {
        try {
            JsonObject body = new JsonObject();
            body.addProperty("code", code);
            body.addProperty("name", name == null || name.isEmpty() ? "IQQuesting Dev" : name);
            HttpResult r = request("POST", resolveUrl("/api/auth/pair"), null, body, false);
            if (r.code != 200 || r.json == null) {
                send(sender, "Pair failed: " + errorMessage(r));
                return false;
            }
            JsonObject state = loadState();
            state.addProperty(
                "token",
                r.json.get("token")
                    .getAsString());
            state.addProperty(
                "device_id",
                r.json.get("device_id")
                    .getAsString());
            state.addProperty(
                "role",
                r.json.get("role")
                    .getAsString());
            saveState(state);
            send(
                sender,
                "Paired as " + r.json.get("role")
                    .getAsString());
            return true;
        } catch (Exception e) {
            send(sender, "Pair failed: " + e.getMessage());
            return false;
        }
    }

    public static boolean login(ICommandSender sender, String token) {
        try {
            JsonObject state = loadState();
            state.addProperty("token", token);
            saveState(state);
            send(sender, "Saved device token");
            return true;
        } catch (Exception e) {
            send(sender, "Login failed: " + e.getMessage());
            return false;
        }
    }

    public static boolean rollback(ICommandSender sender) {
        try {
            File b = backupDir();
            File ba = new File(b, DefaultQuestArchive.FILE_NAME);
            if (!ba.isFile()) {
                send(sender, "No previous remote snapshot available");
                return false;
            }
            copyTree(ba, archiveFile());
            File bres = new File(b, "resources");
            if (bres.isDirectory()) {
                File res = new File(dir(), "resources");
                if (res.isDirectory()) deleteTree(res);
                copyTree(bres, res);
            }
            File bstate = new File(b, "state.json");
            if (bstate.isFile()) copyTree(bstate, stateFile());
            if (sender != null) QuestCommandDefaults.loadDefaults(sender, false);
            send(sender, "Rolled back remote quest snapshot");
            return true;
        } catch (Exception e) {
            send(sender, "Rollback failed: " + e.getMessage());
            return false;
        }
    }

    public static void sendStatus(ICommandSender sender) {
        JsonObject state = loadState();
        String url = baseUrl().isEmpty() ? "(not configured)" : baseUrl();
        send(sender, "Remote URL: " + url);
        send(sender, "Channel: " + BQ_Settings.remoteChannel + " | auto=" + BQ_Settings.remoteAutoUpdate);
        send(
            sender,
            "Local version: " + getVersion()
                + " | release="
                + (state.has("release_id") ? state.get("release_id")
                    .getAsString() : "-"));
        send(sender, "Paired: " + (!getToken().isEmpty() ? "yes" : "no"));
    }

    private static void writeArchive(JsonObject doc) throws IOException {
        File a = archiveFile();
        File parent = a.getParentFile();
        if (parent != null && !parent.isDirectory()) parent.mkdirs();
        byte[] gz = gzip(
            doc.toString()
                .getBytes(StandardCharsets.UTF_8));
        Path tmp = Files.createTempFile(parent.toPath(), a.getName(), ".tmp");
        Files.write(tmp, gz);
        try {
            Files.move(tmp, a.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
        } catch (Exception e) {
            Files.move(tmp, a.toPath(), StandardCopyOption.REPLACE_EXISTING);
        }
    }

    private static void send(ICommandSender sender, String msg) {
        if (sender != null) sender.addChatMessage(new ChatComponentText("[Quests] " + msg));
        else BetterQuesting.logger.info(msg);
    }
}
