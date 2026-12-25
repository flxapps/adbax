// SPDX-License-Identifier: Apache-2.0
package es.flx.adbax;

import android.app.UiAutomation;
import android.os.SystemClock;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;

/**
 * Reads the screen once it has arrived.
 *
 * Quiet accessibility events alone do not say that. An activity that is starting
 * sends none for hundreds of milliseconds, its window then exists before it has
 * any content, and a Compose or Flutter screen can change without an event. So a
 * read counts as settled only when all of this holds:
 *
 *   - an action had its reaction, or 300 ms to show one
 *   - no event for 150 ms, or the same tree for 300 ms under a running animation
 *   - the window manager has finished its transitions
 *   - the window with focus belongs to the activity on top
 *   - the window has content
 *   - two reads in a row are the same
 *
 * What never comes true (a game's empty canvas, an overlay of another app) is
 * waited for once, up to the timeout, and then remembered for that window.
 */
final class Screen {
    private static final long REACTION_MS = 300;
    private static final long QUIET_MS = 150;
    private static final long SAME_MS = 300;
    /** Between two reads; the wait for the window manager adds a frame or two. */
    private static final long GAP_MS = 16;
    private static final long EMPTY_MS = 1500;

    static final class Shot {
        String xml;
        String activity;
        int[] display;
        boolean busy;
        String why;
        /** The same as right before the last action, so there is no reaction to it yet. */
        boolean unchanged;
        long seq;
    }

    private final Automation automation;
    private final UiAutomation ui;

    private final Object lock = new Object();
    private long seq;
    private long lastEvent;
    private long inputStart;
    private long inputEnd;

    /** The screen as the last action found it, and the last settled one; for `unchanged`. */
    private String before;
    private String settled;
    private long settledSeq = -1;

    private String seenActivity;
    private int seenWindow = -1;
    private String accepted;

    // Where the time of the current read went, for the log.
    private long quietMs;
    private long transitionMs;
    private long treeMs;

    private Object windowManager;
    private Method syncTransactions;

    Screen(Automation automation) {
        this.automation = automation;
        this.ui = automation.ui;
        ui.setOnAccessibilityEventListener(new UiAutomation.OnAccessibilityEventListener() {
            @Override public void onAccessibilityEvent(AccessibilityEvent event) {
                int type = event.getEventType();
                // Neither says anything about what is on the screen.
                if (type == AccessibilityEvent.TYPE_NOTIFICATION_STATE_CHANGED
                        || type == AccessibilityEvent.TYPE_ANNOUNCEMENT) return;
                synchronized (lock) {
                    seq++;
                    lastEvent = SystemClock.uptimeMillis();
                    lock.notifyAll();
                }
            }
        });
        try {
            windowManager = Class.forName("android.view.WindowManagerGlobal")
                    .getMethod("getWindowManagerService").invoke(null);
            syncTransactions = windowManager.getClass().getMethod("syncInputTransactions", boolean.class);
        } catch (Exception e) {
            // Before Android 12. The other conditions still hold.
            syncTransactions = null;
        }
    }

    void inputStarts() {
        String found = null;
        synchronized (lock) {
            if (settledSeq == seq) found = settled;
        }
        if (found == null) found = glance();
        synchronized (lock) {
            before = found;
            inputStart = SystemClock.uptimeMillis();
        }
    }

    /** The screen as it is this moment, or null where no window answers. */
    private String glance() {
        String activity = Automation.topActivity();
        int[] display = Automation.display();
        automation.clearCache();
        AccessibilityNodeInfo root = ui.getRootInActiveWindow();
        String xml = root == null ? null : Hierarchy.dump(root, display);
        return xml == null ? null : activity + "\n" + xml;
    }

    void inputEnds() {
        synchronized (lock) { inputEnd = SystemClock.uptimeMillis(); }
    }

    /** Milliseconds since the last tap, key or swipe that went through here; -1 without one. */
    long sinceInput() {
        synchronized (lock) { return inputEnd == 0 ? -1 : SystemClock.uptimeMillis() - inputEnd; }
    }

    /**
     * Waits until an event newer than `after` arrives, at most `ms`, then reads
     * without settling. For a caller that looks for something and reads again
     * until it is there. The time limit covers changes that send no event.
     */
    Shot next(long after, long ms, boolean windows) {
        long end = SystemClock.uptimeMillis() + ms;
        synchronized (lock) {
            while (seq <= after) {
                long left = end - SystemClock.uptimeMillis();
                if (left <= 0) break;
                await(left);
            }
        }
        Shot shot = read(windows);
        shot.busy = true;
        return shot;
    }

    Shot settled(long settle, long timeout, boolean windows) {
        long start = SystemClock.uptimeMillis();
        quietMs = transitionMs = treeMs = 0;
        Shot shot = settle(settle, timeout, windows);
        // The status bar and the keyboard move by themselves, so they are left out of it.
        String now = windows ? glance() : shot.activity + "\n" + shot.xml;
        if (now != null) {
            synchronized (lock) {
                shot.unchanged = now.equals(before);
                settled = now;
                settledSeq = shot.seq;
            }
        }
        long took = SystemClock.uptimeMillis() - start;
        if (took > 800) {
            System.err.println("adbax-server: read took " + took + " ms: events " + quietMs + ", transitions "
                    + transitionMs + ", trees " + treeMs + (shot.why != null ? ", " + shot.why : ""));
        }
        return shot;
    }

    private Shot settle(long settle, long timeout, boolean windows) {
        long start = SystemClock.uptimeMillis();
        if (settle > 0) SystemClock.sleep(settle);
        long deadline = SystemClock.uptimeMillis() + timeout;
        awaitReaction();

        Shot last = null;
        long sameSince = 0;
        while (true) {
            long readAt = awaitQuiet(deadline);
            Shot shot = read(windows);
            treeMs += SystemClock.uptimeMillis() - readAt;
            String key = shot.activity + "|" + pkg + "|" + window + "|" + empty;
            long now = SystemClock.uptimeMillis();
            if (last == null || !last.xml.equals(shot.xml)) sameSince = readAt;
            else if (quietAt(readAt) || now - sameSince >= SAME_MS) {
                String why = missing(shot);
                if (why == null || key.equals(accepted)
                        || (empty && now - start >= EMPTY_MS && why.startsWith("empty"))) {
                    if (why != null) accepted = key;
                    remember(shot);
                    return shot;
                }
                shot.why = why;
            }
            if (now >= deadline) {
                shot.busy = true;
                if (shot.why == null) shot.why = "changing";
                else accepted = key;
                remember(shot);
                return shot;
            }
            last = shot;
            SystemClock.sleep(GAP_MS);
        }
    }

    // Of the last read.
    private String pkg = "";
    private int window = -1;
    private boolean empty;

    private void remember(Shot shot) {
        seenActivity = shot.activity;
        seenWindow = window;
    }

    /** What still keeps an unchanging screen from being the one to report, or null. */
    private String missing(Shot shot) {
        if (empty) return "empty window";
        if (shot.activity == null || isSystem(pkg)) return null;
        if (!shot.activity.startsWith(pkg + "/")) return "waiting for " + shot.activity;
        if (!shot.activity.equals(seenActivity) && seenActivity != null && window == seenWindow) {
            return "waiting for the window of " + shot.activity;
        }
        return null;
    }

    /** The notification shade and system dialogs have focus without being the activity on top. */
    private static boolean isSystem(String p) {
        return p.equals("com.android.systemui") || p.equals("android");
    }

    private void awaitReaction() {
        synchronized (lock) {
            while (inputEnd > 0 && lastEvent < inputStart) {
                long left = inputEnd + REACTION_MS - SystemClock.uptimeMillis();
                if (left <= 0) return;
                await(left);
            }
        }
    }

    /** Returns the time from which on nothing may happen for the read to count as quiet. */
    private long awaitQuiet(long deadline) {
        long t0 = SystemClock.uptimeMillis();
        long end = Math.min(deadline, t0 + 2 * QUIET_MS);
        synchronized (lock) {
            while (true) {
                long now = SystemClock.uptimeMillis();
                long left = Math.min(Math.max(lastEvent, inputEnd) + QUIET_MS, end) - now;
                if (left <= 0) break;
                await(left);
            }
        }
        long t1 = SystemClock.uptimeMillis();
        quietMs += t1 - t0;
        if (syncTransactions != null) {
            try {
                syncTransactions.invoke(windowManager, true);
            } catch (InvocationTargetException | IllegalAccessException e) {
                System.err.println("adbax-server: syncInputTransactions: " + e.getCause());
                syncTransactions = null;
            }
        }
        long t2 = SystemClock.uptimeMillis();
        transitionMs += t2 - t1;
        return t2;
    }

    private boolean quietAt(long readAt) {
        synchronized (lock) { return lastEvent + QUIET_MS <= readAt; }
    }

    private void await(long ms) {
        try {
            lock.wait(ms);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    private Shot read(boolean windows) {
        Shot shot = new Shot();
        synchronized (lock) { shot.seq = seq; }
        long giveUp = SystemClock.uptimeMillis() + 6000;
        while (true) {
            shot.activity = Automation.topActivity();
            shot.display = Automation.display();
            automation.clearCache();
            AccessibilityNodeInfo root = ui.getRootInActiveWindow();
            if (root != null) {
                pkg = String.valueOf(root.getPackageName());
                window = root.getWindowId();
                shot.xml = windows ? allWindows(shot.display) : Hierarchy.dump(root, shot.display);
                if (shot.xml != null) {
                    empty = !Hierarchy.hasContent(shot.xml);
                    return shot;
                }
            }
            if (!Automation.screenOn()) {
                throw new IllegalStateException("the screen is off. `adbax key wake` turns it on");
            }
            if (SystemClock.uptimeMillis() >= giveUp) {
                throw new IllegalStateException("no window answers"
                        + (shot.activity != null ? "; on top is " + shot.activity : "")
                        + ". The app may hang (`adbax log --grep \"ANR in\"`)");
            }
            SystemClock.sleep(50);
        }
    }

    private String allWindows(int[] display) {
        automation.interactiveWindows(true);
        try {
            return Hierarchy.dumpAll(ui, display);
        } finally {
            automation.interactiveWindows(false);
        }
    }
}
