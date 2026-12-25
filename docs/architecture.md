# How adbax works

Two halves: a Node CLI on the host, and a small Java server that runs on the
device. The CLI works without the server, just slower.

```
bin/adbax.js              entry point, turns errors into exit codes
src/cli.js               command table and help
src/args.js              argv into command, positionals and flags
src/adb.js               finding adb, choosing the device, running adb
src/device.js            one device: picks a backend, reads the tree, acts
src/backends/server.js   host half of the on-device server
src/backends/shell.js    the fallback: uiautomator dump and `input`
src/tree.js              XML into nodes, nodes into rows, rows into text
src/select.js            matching a selector against the tree
src/commands/*.js        one file per group of commands
server/src/              the on-device server
server/build.sh          javac + d8 into server/adbax-server.jar
```

Commands only ever talk to a `Device`. Which backend sits behind it is decided
once per call, the first time it is needed.

## Why `uiautomator dump` is slow

`adb shell uiautomator dump` runs `/system/framework/uiautomator.jar` through
`app_process`, so every call:

1. starts a VM (a few hundred ms, more on old releases),
2. registers a new UiAutomation connection with the accessibility manager,
3. calls `waitForIdle(1000, 10000)`. A fresh connection has never seen an
   event, so it counts "idle" from the moment it connected and always waits the
   full second,
4. dumps the active window to a file and exits.

Steps 1 and 3 are almost all of the two seconds, and both exist only because
the process is new.

## The server

`server/src/es/flx/adbax` is about 1,000 lines of Java, compiled against
`android.jar` and dexed with d8. adbax pushes the jar to
`/data/local/tmp/adbax-server.jar` and starts it:

```sh
CLASSPATH=/data/local/tmp/adbax-server.jar nohup app_process / --nice-name=adbax-server \
    es.flx.adbax.Main --socket adbax --token <jar md5> --serial <adb serial> --idle 600
```

It runs as the shell user, the same as `uiautomator`, so it may inject input and
read every window, and it needs no APK and no permission prompt.

- `Automation` creates and connects the UiAutomation through hidden API, by
  reflection. The constructor takes a Looper up to Android 13 and may take a
  Context later, so both are tried. It connects with
  `FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES`, so TalkBack keeps running. The
  same class finds the top activity: `getStackInfo(getFocusedStackId())` up to
  8.1, `getFocusedStackInfo` from 9, on IActivityTaskManager from 10,
  `getFocusedRootTaskInfo` from 12.
- `Hierarchy` writes the tree in the format `uiautomator dump` uses: the same
  attributes in the same order, the same rule of skipping children that are not
  visible to the user, bounds clipped to the display. The host parses both with
  one parser, and the fallback prints the same rows.
- `Input` injects touches and keys through the connection, and types through
  the virtual keyboard's key map, falling back to `ACTION_SET_TEXT` for
  characters the map does not have.
- `Grid` draws the screenshot grid. Its labels are stroked seven-segment digits:
  an `app_process` has no font setup, and drawing text on Android 8 aborts it.
- `Screen` decides when the screen has arrived, see below.
- `Server` listens on the abstract unix socket `@adbax`.

### Protocol

One request per connection. The host writes one line of JSON and the server
answers with one line of JSON, then the payload (XML or image bytes) until it
closes the socket.

```
> {"cmd":"dump","timeout":3000}
< {"ok":true,"busy":false,"activity":"com.android.settings/.SubSettings","seq":212,"width":1080,
   "height":2400,"rotation":0,"tookMs":118,"token":"7fa7...","serial":"emulator-5554"}
< <?xml version='1.0' ...><hierarchy ...>...</hierarchy>
```

An action (`tap`, `swipe`, `key`, `text`, `settext`) is answered with a line
`accepted` just before it is carried out, and with the JSON line after it. If the
connection breaks before `accepted`, the host sends the action again. If it
breaks after, the action may have happened, and the host reports that instead of
tapping twice.

| cmd | |
| --- | --- |
| `ping` | sdk, pid, uptime |
| `dump` | `timeout`, `settle`, `windows`: the settled screen. With `after` (a `seq`) and `wait`: the next change, unsettled |
| `screenshot` | `width`, `format` (`png`/`jpeg`/`webp`), `quality`, `grid`, `full`: a full-size PNG after the image, which is `bytes` long |
| `tap` | `x`, `y` |
| `swipe` | `x1`, `y1`, `x2`, `y2`, `ms`, `hold`: stands still that long before it lifts, so nothing is flung |
| `key` | `code` or `name`, `long` |
| `text` | `text`: key events, or `ACTION_SET_TEXT` for what the key map lacks |
| `settext` | `text`, `append`: always `ACTION_SET_TEXT` |
| `focus` | the node with input focus: editable, text, password |
| `activity` | the top activity |
| `quit` | exit |

Requests are served one at a time, except `ping`: a server waiting for a slow app
must not look dead. A client that connects and sends nothing is
dropped after 10 s.

### When a screen has settled

Quiet accessibility events do not say it. An activity that is starting sends
none for hundreds of milliseconds, its window exists before it has content, and
an app can move things without an event. A read that only waits for quiet returns
the previous screen or an empty one, and does so most often on a loaded machine.
So `Screen` reports a screen only when

- an action had a reaction, or 300 ms to show one,
- there was no event for 150 ms, or the tree stayed the same for 300 ms under an
  animation that keeps sending them,
- the window manager is done with its transitions (`syncInputTransactions`,
  Android 12 and later),
- the focused window belongs to the activity on top, and is a new one when the
  activity is (system UI is exempt: the shade and system dialogs have focus
  without being an activity),
- the window has a label or something to act on,
- and two reads in a row are the same.

This applies to every read, so an action needs no pause after it. On a screen at
rest it costs one more read. What never comes true, a game's empty canvas or
another app's overlay, is waited for once and then remembered for that window.
At the timeout (2 s, 3 s after `--ui`) the screen is reported as it is, with
`busy` and the reason in `why`.

None of this can tell that an app is still working on an answer. A tap that waits
for a database leaves the old screen standing, and that is settled. So the server
keeps the tree each action found, and a read that shows the same one again has
`unchanged` in its head. `ui` prints that, `--ui` waits up to 2 s for another
screen first, and `batch` stops there.

`wait` and a tap on a label that is not there yet do not poll. They ask for the
next change after the last read's `seq`, which the server answers at the next
event, or after half a second for changes without one. The host does the
matching, so there is one matcher. A hit in such a read only counts once the
settled screen has it too.

### The node cache

The framework caches accessibility nodes per connection and invalidates them
from accessibility events. A long-lived connection depends on every toolkit
sending the right events, and they do not: a Compose text field kept reporting
the text of three edits ago. So the server clears the cache before every dump
and before every look at the focused field. `UiAutomation.clearCache()` exists
from Android 14; before that it is `AccessibilityInteractionClient.clearCache(id)`,
which is what `setServiceInfo()` calls first. One tree of 60 nodes takes about
20 ms. Fetching the nodes in bulk (`getChild` with a prefetch strategy, API 33)
is no faster and throws inside the framework on Android 15.

### Lifecycle and versioning

- **Start.** On the first command that needs it. The host pushes the jar when
  the MD5 on the device differs, kills any older server (only one UiAutomation
  client may exist), starts the new one and polls `ping` until it answers. A lock
  file in the cache keeps two host processes from starting it at the same time.
- **Version.** The jar's MD5 is passed as `--token` and echoed in every reply. A
  server answering with another token is an older build, so the host sends it
  `quit` and starts the current one.
- **Port.** `adb forward tcp:0 localabstract:adbax` picks a free port, which is
  cached in `~/.cache/adbax/port-<serial>` to save an `adb forward --list` per
  call. The server echoes its `--serial`, so a cached port that adb has since
  given to another device is noticed rather than used.
- **Exit.** After `--idle` seconds without a request (600 by default), on
  `quit`, or when killed. The UiAutomation registration dies with the process.
  The server never calls `UiAutomation.disconnect()`: that puts the rotation back
  to what it was when the server connected.
- **Failure.** A server that does not start is recorded in
  `~/.cache/adbax/server-<serial>.json` for a minute (a day below API 24). Until
  then adbax uses the shell backend and says so on every call. A server that dies
  is started again by the request that notices; if that fails, the same call goes
  on through the shell. If another UiAutomation client holds the connection, adbax
  waits a few seconds for it, enough for a `uiautomator dump`.

### What the app under test notices

The same as during a `uiautomator dump`, only for longer:
`AccessibilityManager.isEnabled()` is true. Touch exploration stays off, the list
of enabled services and `Settings.Secure.enabled_accessibility_services` stay as
they are, and so do the recommended timeouts. Running services keep running.

### Interactive windows

`getWindows()` only works with `FLAG_RETRIEVE_INTERACTIVE_WINDOWS` set. With that
flag on, the framework also reports views scrolled underneath other views as
invisible, so a dump stops matching what `uiautomator dump` prints for the same
screen (on the Android 17 Settings home, 81 nodes against 88). The server
therefore turns the flag on only for the duration of a `--windows` dump.

## Building

`server/build.sh` compiles with `javac -source 8 -target 8` against the newest
`android.jar` in the SDK and dexes with d8 at `--min-api 24`. The android.jar
stubs have no `LambdaMetafactory`, so the server uses anonymous classes instead
of lambdas. The jar is about 17 KB and checked in, so neither a clone nor the
npm package needs an Android SDK.
