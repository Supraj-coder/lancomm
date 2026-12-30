package in.lancomm.app;

import android.content.Context;
import android.net.LocalServerSocket;
import android.net.LocalSocket;
import android.net.LocalSocketAddress;
import android.os.Build;
import android.os.Environment;
import android.provider.Settings;
import android.util.Log;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

/** The node, running once for the life of this process, and the line to it. */
final class Core {
  interface Reply { void done(JSONObject reply); }
  interface Listener { void message(JSONObject m); }

  static { System.loadLibrary("node"); System.loadLibrary("shim"); }
  private static native int startNode(String[] args);
  /** WANComm only: puts the app on Tailscale. */
  private static native void startWan(String settings);

  /** LANComm or WANComm. */
  static String name(Context c) { return c.getApplicationInfo().loadLabel(c.getPackageManager()).toString(); }

  private static boolean started;
  private static OutputStream out;
  private static final List<String> early = new ArrayList<>();
  private static final Map<Integer, Reply> waiting = new ConcurrentHashMap<>();
  private static final AtomicInteger ids = new AtomicInteger();
  static volatile Listener service, screen;

  static synchronized void start(Context c) {
    if (started) return;
    started = true;
    final Context ctx = c.getApplicationContext();
    new Thread(() -> {
      try { run(ctx); } catch (Exception e) { Log.e("LANComm", "core", e); }
    }, "bridge").start();
  }

  private static void run(Context ctx) throws Exception {
    File files = ctx.getFilesDir();
    File js = new File(files, "core.js");
    try (InputStream in = ctx.getAssets().open("core.js"); OutputStream o = new FileOutputStream(js)) { copy(in, o); }
    File sock = new File(files, "bridge.sock");
    sock.delete();
    LocalSocket bound = new LocalSocket();
    bound.bind(new LocalSocketAddress(sock.getPath(), LocalSocketAddress.Namespace.FILESYSTEM));
    LocalServerSocket server = new LocalServerSocket(bound.getFileDescriptor());
    File downloads = ctx.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
    if (downloads == null) downloads = new File(files, "downloads");
    JSONObject opts = new JSONObject().put("socket", sock.getPath()).put("dir", new File(files, "data").getPath())
        .put("downloads", downloads.getPath()).put("host", Build.MODEL)
        .put("net", Network.now(ctx)).put("control", ctx.getSharedPreferences("app", 0).getString("control", ""))
        .put("port", ctx.getSharedPreferences("app", 0).getInt("port", 0)) // both are only ever set by the tests
        .put("device", Settings.Secure.getString(ctx.getContentResolver(), Settings.Secure.ANDROID_ID));
    Thread node = new Thread(null, () -> {
      int code = startNode(new String[] {"node", js.getPath(), opts.toString()});
      Log.e("LANComm", "node ended with " + code);
    }, "node", 8 << 20);
    node.start();
    LocalSocket s = server.accept();
    synchronized (early) {
      out = s.getOutputStream();
      for (String line : early) out.write(line.getBytes(StandardCharsets.UTF_8));
      early.clear();
    }
    BufferedReader in = new BufferedReader(new InputStreamReader(s.getInputStream(), StandardCharsets.UTF_8));
    for (String line; (line = in.readLine()) != null;) {
      JSONObject m = new JSONObject(line);
      if (m.has("reply")) {
        Reply r = waiting.remove(m.getInt("id"));
        if (r != null) r.done(m.getJSONObject("reply"));
        continue;
      }
      if (m.has("wan")) startWan(m.getJSONObject("wan").toString());
      if (m.has("log")) Log.i("LANComm", m.getString("log"));
      Listener a = service, b = screen;
      if (a != null) a.message(m);
      if (b != null) b.message(m);
    }
  }

  static void call(String name, JSONArray args, Reply reply) {
    int id = ids.incrementAndGet();
    waiting.put(id, reply);
    try {
      String line = new JSONObject().put("id", id).put("name", name).put("args", args) + "\n";
      synchronized (early) {
        if (out == null) early.add(line);
        else out.write(line.getBytes(StandardCharsets.UTF_8));
      }
    } catch (Exception e) {
      waiting.remove(id);
      reply.done(error(e.getMessage()));
    }
  }

  /** Not for the main thread. */
  static String ask(String name, String arg) {
    CountDownLatch done = new CountDownLatch(1);
    String[] value = new String[1];
    call(name, new JSONArray().put(arg), r -> { value[0] = r.isNull("value") ? null : r.optString("value"); done.countDown(); });
    try { done.await(5, TimeUnit.SECONDS); } catch (InterruptedException e) { return null; }
    return value[0];
  }

  static JSONObject error(String text) {
    try { return new JSONObject().put("error", text == null ? "Something went wrong" : text); } catch (Exception e) { return new JSONObject(); }
  }

  static JSONObject value(Object v) {
    try { return new JSONObject().put("value", v == null ? JSONObject.NULL : v); } catch (Exception e) { return new JSONObject(); }
  }

  static void copy(InputStream in, OutputStream o) throws java.io.IOException {
    byte[] b = new byte[65536];
    for (int n; (n = in.read(b)) > 0;) o.write(b, 0, n);
  }
}
