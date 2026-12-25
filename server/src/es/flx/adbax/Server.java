// SPDX-License-Identifier: Apache-2.0
package es.flx.adbax;

import android.graphics.Bitmap;
import android.net.LocalServerSocket;
import android.net.LocalSocket;
import android.os.Build;
import android.os.Process;
import android.os.SystemClock;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;

/**
 * One request per connection on an abstract unix socket, which the host reaches
 * through `adb forward tcp:N localabstract:<name>`.
 *
 * Request:  one line of JSON, {"cmd": "dump", ...}.
 * Response: one line of JSON with "ok", "token" and "serial", then the payload
 *           (XML or image bytes) until the socket closes. The host checks both
 *           echoes: token for the build, serial for the device behind a port.
 *
 * An action first answers "accepted" on a line of its own, right before it is
 * carried out. A host that loses the connection then knows whether it may send
 * the action again.
 *
 * Requests run one at a time, UiAutomation is not meant to be driven
 * concurrently. Only a ping is answered at any time, so that a server waiting
 * for a slow app does not look like a dead one.
 */
final class Server {
    /** android.os.Process.SHELL_UID, which is only public from API 29. */
    private static final int SHELL_UID = 2000;

    private final String socketName;
    private final String token;
    private final String serial;
    private final long idleMs;
    private final long startedAt = SystemClock.uptimeMillis();
    private volatile long lastRequest = SystemClock.uptimeMillis();
    private Automation automation;
    private Screen screen;
    private final Object turn = new Object();

    Server(String socketName, String token, String serial, long idleMs) {
        this.socketName = socketName;
        this.token = token;
        this.serial = serial;
        this.idleMs = idleMs;
    }

    void run() throws Exception {
        // Bind first: a second server for the same device fails here, before
        // it can take the UiAutomation connection from the first.
        LocalServerSocket listener = new LocalServerSocket(socketName);
        automation = Automation.connect();
        screen = new Screen(automation);
        System.err.println("adbax-server: listening on @" + socketName + ", sdk " + Build.VERSION.SDK_INT
                + ", pid " + Process.myPid());
        startIdleWatch();
        while (true) {
            LocalSocket client = listener.accept();
            if (!fromAdb(client)) {
                try { client.close(); } catch (IOException ignored) { }
                continue;
            }
            serve(client);
        }
    }

    private void serve(final LocalSocket client) {
        Thread t = new Thread(new Runnable() {
            @Override public void run() {
                boolean quit = false;
                try {
                    // A client that connects and never sends its line must not stay.
                    client.setSoTimeout(10_000);
                    quit = handle(client);
                } catch (Throwable e) {
                    System.err.println("adbax-server: request failed: " + e);
                } finally {
                    try { client.close(); } catch (IOException ignored) { }
                }
                if (quit) System.exit(0);
            }
        }, "adbax-request");
        t.setDaemon(true);
        t.start();
    }

    /**
     * An abstract socket has no file permissions, so anything on the device that
     * finds the name could connect, and this process injects input as the shell
     * user. A forwarded connection comes from adbd, which runs as shell, or as
     * root after `adb root`; every other uid is an app and is turned away.
     */
    private static boolean fromAdb(LocalSocket client) {
        int uid;
        try {
            uid = client.getPeerCredentials().getUid();
        } catch (IOException e) {
            return false;
        }
        if (uid == 0 || uid == SHELL_UID) return true;
        System.err.println("adbax-server: refused a connection from uid " + uid);
        return false;
    }

    /** Exits after idleMs without a request, so the connection is not held forever. */
    private void startIdleWatch() {
        if (idleMs <= 0) return;
        Thread t = new Thread(new Runnable() {
            @Override public void run() {
                while (true) {
                    SystemClock.sleep(5_000);
                    if (SystemClock.uptimeMillis() - lastRequest > idleMs) {
                        System.err.println("adbax-server: idle for " + idleMs / 1000 + "s, exiting");
                        System.exit(0);
                    }
                }
            }
        }, "adbax-idle");
        t.setDaemon(true);
        t.start();
    }

    private boolean handle(LocalSocket client) throws IOException {
        JSONObject req;
        try {
            req = new JSONObject(readLine(client.getInputStream()));
        } catch (JSONException e) {
            reply(client.getOutputStream(), error("bad request: " + e.getMessage()), null);
            return false;
        }
        OutputStream out = client.getOutputStream();
        if ("ping".equals(req.optString("cmd"))) {
            reply(out, ping(), null);
            return false;
        }
        synchronized (turn) {
            lastRequest = SystemClock.uptimeMillis();
            try {
                return carryOut(req, out);
            } finally {
                lastRequest = SystemClock.uptimeMillis();
            }
        }
    }

    private JSONObject ping() {
        JSONObject head = new JSONObject();
        try {
            head.put("ok", true);
            head.put("sdk", Build.VERSION.SDK_INT);
            head.put("pid", Process.myPid());
            head.put("uptimeMs", SystemClock.uptimeMillis() - startedAt);
            // The size as currently rotated; `wm size` only knows the physical one.
            int[] display = Automation.display();
            if (display != null) {
                head.put("width", display[0]);
                head.put("height", display[1]);
                head.put("rotation", display[2]);
            }
        } catch (JSONException ignored) { }
        return head;
    }

    private static boolean acts(String cmd) {
        switch (cmd) {
            case "tap": case "swipe": case "key": case "text": case "settext": return true;
            default: return false;
        }
    }

    private boolean carryOut(JSONObject req, OutputStream out) throws IOException {
        JSONObject head = new JSONObject();
        byte[] body = null;
        String cmd = req.optString("cmd");
        boolean acts = acts(cmd);
        if (acts) {
            out.write("accepted\n".getBytes(StandardCharsets.UTF_8));
            out.flush();
            screen.inputStarts();
        }
        try {
            head.put("ok", true);
            switch (cmd) {
                case "activity":
                    head.put("activity", Automation.topActivity());
                    break;
                case "dump":
                    body = dump(req, head);
                    break;
                case "screenshot":
                    body = screenshot(req, head);
                    break;
                case "tap":
                    Input.tap(automation.ui, req.getInt("x"), req.getInt("y"));
                    break;
                case "swipe":
                    Input.swipe(automation.ui, req.getInt("x1"), req.getInt("y1"), req.getInt("x2"),
                            req.getInt("y2"), req.optLong("ms", 300), req.optLong("hold", 0));
                    break;
                case "key": {
                    // A number, or a name KeyEvent knows ("KEYCODE_ENTER", "ENTER").
                    String name = req.optString("name", "");
                    int code = name.isEmpty() ? req.getInt("code") : android.view.KeyEvent.keyCodeFromString(
                            name.startsWith("KEYCODE_") ? name : "KEYCODE_" + name);
                    if (code == android.view.KeyEvent.KEYCODE_UNKNOWN) {
                        head = error("unknown key: " + name);
                        break;
                    }
                    Input.key(automation.ui, code, req.optBoolean("long"));
                    break;
                }
                case "text": {
                    automation.clearCache();
                    String via = Input.type(automation.ui, req.getString("text"));
                    if (via == null) head = error("no editable field has input focus");
                    else head.put("via", via);
                    break;
                }
                case "focus": {
                    automation.clearCache();
                    android.view.accessibility.AccessibilityNodeInfo f = Input.focused(automation.ui);
                    head.put("focused", f != null);
                    if (f != null) {
                        head.put("editable", f.isEditable());
                        head.put("password", f.isPassword());
                        head.put("class", String.valueOf(f.getClassName()));
                        boolean hint = Build.VERSION.SDK_INT >= 26 && f.isShowingHintText();
                        head.put("text", hint || f.getText() == null ? "" : f.getText().toString());
                    }
                    break;
                }
                case "settext": {
                    automation.clearCache();
                    CharSequence now = Input.setText(automation.ui, req.getString("text"), req.optBoolean("append"));
                    if (now == null) head = error("no editable field has input focus");
                    else head.put("text", now.toString());
                    break;
                }
                case "quit":
                    reply(out, head, null);
                    return true;
                default:
                    head = error("unknown command: " + cmd);
            }
        } catch (Exception e) {
            head = error(e instanceof IllegalStateException ? e.getMessage() : cmd + ": " + e);
        } finally {
            if (acts) screen.inputEnds();
        }
        reply(out, head, body);
        return false;
    }

    /**
     * The settled screen, or with `after` the next change since that event
     * number, unsettled. A screen that never settles is dumped at the timeout
     * and flagged busy, where `uiautomator dump` gives up with "could not get
     * idle state".
     */
    private byte[] dump(JSONObject req, JSONObject head) throws Exception {
        long t0 = SystemClock.uptimeMillis();
        boolean windows = req.optBoolean("windows");
        head.put("sinceInputMs", screen.sinceInput());
        Screen.Shot shot = req.has("after")
                ? screen.next(req.getLong("after"), req.optLong("wait", 500), windows)
                : screen.settled(req.optLong("settle", 0), req.optLong("timeout", 3000), windows);
        head.put("busy", shot.busy);
        if (shot.busy && shot.why != null) head.put("why", shot.why);
        if (shot.unchanged) head.put("unchanged", true);
        head.put("activity", shot.activity);
        head.put("seq", shot.seq);
        head.put("tookMs", SystemClock.uptimeMillis() - t0);
        if (shot.display != null) {
            head.put("width", shot.display[0]);
            head.put("height", shot.display[1]);
            head.put("rotation", shot.display[2]);
        }
        return shot.xml.getBytes(StandardCharsets.UTF_8);
    }

    private byte[] screenshot(JSONObject req, JSONObject head) throws Exception {
        Bitmap shot = automation.ui.takeScreenshot();
        if (shot == null) throw new IllegalStateException("takeScreenshot returned nothing");
        head.put("screenWidth", shot.getWidth());
        head.put("screenHeight", shot.getHeight());
        int width = req.optInt("width", 0);
        boolean smaller = width > 0 && width < shot.getWidth();
        byte[] full = null;
        if (smaller || req.optInt("grid", 0) > 0) {
            if (req.optBoolean("full")) full = encode(shot, "png", 100);
        }
        if (smaller) {
            int height = Math.round(shot.getHeight() * (float) width / shot.getWidth());
            Bitmap scaled = Bitmap.createScaledBitmap(shot, width, height, true);
            shot.recycle();
            shot = scaled;
        }
        int grid = req.optInt("grid", 0);
        if (grid > 0) shot = Grid.draw(shot, grid);
        String format = req.optString("format", "png");
        byte[] image = encode(shot, format, req.optInt("quality", 85));
        head.put("width", shot.getWidth());
        head.put("height", shot.getHeight());
        head.put("format", format);
        head.put("bytes", image.length);
        shot.recycle();
        if (full == null) return image;
        byte[] both = java.util.Arrays.copyOf(image, image.length + full.length);
        System.arraycopy(full, 0, both, image.length, full.length);
        return both;
    }

    private static byte[] encode(Bitmap shot, String format, int quality) {
        ByteArrayOutputStream bytes = new ByteArrayOutputStream(512 * 1024);
        Bitmap.CompressFormat f = "jpeg".equals(format) ? Bitmap.CompressFormat.JPEG
                : "webp".equals(format) ? Bitmap.CompressFormat.WEBP : Bitmap.CompressFormat.PNG;
        shot.compress(f, quality, bytes);
        return bytes.toByteArray();
    }

    private JSONObject error(String message) {
        JSONObject o = new JSONObject();
        try {
            o.put("ok", false);
            o.put("error", message);
        } catch (JSONException ignored) { }
        return o;
    }

    private void reply(OutputStream out, JSONObject head, byte[] body) throws IOException {
        try {
            head.put("token", token);
            head.put("serial", serial);
        } catch (JSONException ignored) { }
        out.write((head.toString() + "\n").getBytes(StandardCharsets.UTF_8));
        if (body != null) out.write(body);
        out.flush();
    }

    private static String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream line = new ByteArrayOutputStream(256);
        int b;
        while ((b = in.read()) != -1 && b != '\n') {
            line.write(b);
            if (line.size() > 1 << 20) throw new IOException("request line too long");
        }
        return new String(line.toByteArray(), StandardCharsets.UTF_8);
    }
}
