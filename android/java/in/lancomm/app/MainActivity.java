package in.lancomm.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ClipData;
import android.content.ContentValues;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.graphics.Insets;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.PowerManager;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.provider.Settings;
import android.view.View;
import android.view.WindowInsets;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.List;

public class MainActivity extends Activity {
  // An https address that exists only inside this app: the microphone needs a secure page.
  static final String HOST = "lancomm.invalid", PAGE = "https://" + HOST + "/index.html";
  static MainActivity live;
  private WebView web;
  private boolean loaded;
  private String room;
  private Runnable afterAsking;
  private int pickId;

  @SuppressLint("SetJavaScriptEnabled")
  @Override protected void onCreate(Bundle state) {
    super.onCreate(state);
    live = this;
    room = getIntent().getStringExtra("room");
    startForegroundService(new Intent(this, LanService.class));
    if ((getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0) WebView.setWebContentsDebuggingEnabled(true);
    web = new WebView(this);
    WebSettings s = web.getSettings();
    s.setJavaScriptEnabled(true);
    s.setDomStorageEnabled(true);
    s.setMediaPlaybackRequiresUserGesture(false);
    s.setAllowFileAccess(false);
    s.setAllowContentAccess(false);
    web.addJavascriptInterface(new Shell(), "Shell");
    web.setWebViewClient(new Pages());
    web.setWebChromeClient(new WebChromeClient() {
      @Override public void onPermissionRequest(PermissionRequest r) {
        List<String> yes = new ArrayList<>();
        for (String what : r.getResources()) {
          if (what.equals(PermissionRequest.RESOURCE_AUDIO_CAPTURE) && granted(Manifest.permission.RECORD_AUDIO)) yes.add(what);
          if (what.equals(PermissionRequest.RESOURCE_VIDEO_CAPTURE) && granted(Manifest.permission.CAMERA)) yes.add(what);
        }
        if (yes.isEmpty()) r.deny(); else r.grant(yes.toArray(new String[0]));
      }
    });
    setContentView(web);
    if (Build.VERSION.SDK_INT >= 30) {
      // Android draws apps under the status bar and the keyboard; keep the page clear of both.
      ((View) web.getParent()).setOnApplyWindowInsetsListener((v, i) -> {
        Insets in = i.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.ime() | WindowInsets.Type.displayCutout());
        v.setPadding(in.left, in.top, in.right, in.bottom);
        return WindowInsets.CONSUMED;
      });
    }
    Core.screen = m -> {
      JSONArray e = m.optJSONArray("event");
      if (e != null) js("shellEvent(" + e + ")");
      String failed = m.optString("failed");
      if (!failed.isEmpty()) js("shellEvent(['toast'," + JSONObject.quote(failed) + "])");
    };
    web.loadUrl(PAGE);
    if (Build.VERSION.SDK_INT >= 33 && !granted(Manifest.permission.POST_NOTIFICATIONS)) requestPermissions(new String[] {Manifest.permission.POST_NOTIFICATIONS}, 1);
    else askBattery();
  }

  private boolean granted(String p) { return checkSelfPermission(p) == PackageManager.PERMISSION_GRANTED; }

  /** Asked once: without it Android cuts the network some time after the screen goes off. */
  private void askBattery() {
    if (getSystemService(PowerManager.class).isIgnoringBatteryOptimizations(getPackageName()) || getSharedPreferences("app", 0).getBoolean("asked", false)) return;
    getSharedPreferences("app", 0).edit().putBoolean("asked", true).apply();
    try { startActivity(new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + getPackageName()))); } catch (Exception e) { /* not on this phone */ }
  }

  @Override public void onRequestPermissionsResult(int code, String[] p, int[] r) {
    if (code == 1) askBattery();
    if (code == 2 && afterAsking != null) { Runnable then = afterAsking; afterAsking = null; then.run(); }
  }

  private void js(String code) { runOnUiThread(() -> { if (web != null) web.evaluateJavascript(code, null); }); }
  private void reply(int id, JSONObject r) { js("shellReply(" + id + "," + r + ")"); }

  @Override protected void onNewIntent(Intent i) {
    super.onNewIntent(i);
    room = i.getStringExtra("room");
    goToRoom();
  }
  private void goToRoom() {
    if (!loaded || room == null) return;
    js("shellEvent(['goto'," + JSONObject.quote(room) + "])");
    room = null;
  }
  @Override protected void onResume() {
    super.onResume();
    LanService.visible = true;
    js("window.away = false; window.shellEvent && shellEvent(['focus'])");
  }
  // From the moment the app is being left: what arrives while it slides away needs its notice too.
  @Override protected void onPause() { LanService.visible = false; js("window.away = true"); super.onPause(); }
  @Override protected void onDestroy() {
    Core.screen = null;
    LanService.visible = false;
    if (live == this) live = null;
    setCall(false, false, false);
    web.destroy();
    web = null;
    super.onDestroy();
  }
  @SuppressLint("GestureBackNavigation")
  @Override public void onBackPressed() {
    web.evaluateJavascript("window.goBack ? goBack() : false", v -> { if (!"true".equals(v)) moveTaskToBack(true); });
  }

  private void setCall(boolean on, boolean camera, boolean watching) {
    // Nobody touches the screen while they look at each other.
    if (camera || watching) getWindow().addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
    else getWindow().clearFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
    AudioManager a = getSystemService(AudioManager.class);
    a.setMode(on ? AudioManager.MODE_IN_COMMUNICATION : AudioManager.MODE_NORMAL);
    if (!on) loud(false);
    if (LanService.live != null) {
      try { LanService.live.foreground(on && granted(Manifest.permission.RECORD_AUDIO), camera && granted(Manifest.permission.CAMERA)); } catch (Exception e) { android.util.Log.w("LANComm", "service type", e); }
    }
  }

  private boolean headset() {
    for (AudioDeviceInfo d : getSystemService(AudioManager.class).getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
      int t = d.getType();
      if (t == AudioDeviceInfo.TYPE_WIRED_HEADSET || t == AudioDeviceInfo.TYPE_WIRED_HEADPHONES || t == AudioDeviceInfo.TYPE_USB_HEADSET
          || t == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || t == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP || t == 26 /* TYPE_BLE_HEADSET */) return true;
    }
    return false;
  }

  private void loud(boolean on) {
    AudioManager a = getSystemService(AudioManager.class);
    if (Build.VERSION.SDK_INT < 31) { a.setSpeakerphoneOn(on); return; }
    if (!on) { a.clearCommunicationDevice(); return; }
    for (AudioDeviceInfo d : a.getAvailableCommunicationDevices()) if (d.getType() == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) a.setCommunicationDevice(d);
  }

  /** What the page may ask of the phone; anything else goes to the node. */
  private final class Shell {
    @JavascriptInterface public void call(int id, String name, String json) {
      try {
        JSONArray args = new JSONArray(json);
        switch (name) {
          case "quit": startService(new Intent(MainActivity.this, LanService.class).setAction("quit")); return;
          case "attention": case "badge": reply(id, Core.value(null)); return;
          case "inCall": runOnUiThread(() -> { setCall(args.optBoolean(0), args.optBoolean(1), args.optBoolean(2)); reply(id, Core.value(null)); }); return;
          case "loud": runOnUiThread(() -> {
            boolean leave = args.optBoolean(1) && headset(); // asked for by the app itself, not the person
            if (!leave) loud(args.optBoolean(0));
            reply(id, Core.value(!leave));
          }); return;
          case "microphone": case "camera":
            runOnUiThread(() -> {
              String what = name.equals("camera") ? Manifest.permission.CAMERA : Manifest.permission.RECORD_AUDIO;
              if (granted(what)) { reply(id, Core.value(true)); return; }
              if (afterAsking != null) { reply(id, Core.value(false)); return; }
              afterAsking = () -> reply(id, Core.value(granted(what)));
              requestPermissions(new String[] {what}, 2);
            });
            return;
          case "signIn":
            Core.call(name, args, r -> {
              String url = r.optString("value");
              if (url.startsWith("http")) {
                try { startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url))); } catch (Exception e) { reply(id, Core.error("No browser was found to sign in with.")); return; }
              }
              reply(id, r);
            });
            return;
          case "setAutostart":
            getSharedPreferences("app", 0).edit().putBoolean("autostart", args.getBoolean(0)).apply();
            reply(id, Core.value(null));
            return;
          case "settings":
            Core.call(name, args, r -> {
              try {
                r.getJSONObject("value").put("autostart", getSharedPreferences("app", 0).getBoolean("autostart", false))
                    .put("version", getPackageManager().getPackageInfo(getPackageName(), 0).versionName);
              } catch (Exception e) { /* the node's own error is passed on */ }
              reply(id, r);
            });
            return;
          case "pickFiles":
            runOnUiThread(() -> {
              pickId = id;
              startActivityForResult(new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*").putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true), 3);
            });
            return;
          case "unpick": { // picked, but then not sent
            File f = new File(args.getString(0)).getCanonicalFile();
            if (f.getParent().startsWith(new File(getFilesDir(), "data/files/sent-").getCanonicalPath()) && f.delete()) f.getParentFile().delete();
            reply(id, Core.value(null));
            return;
          }
          case "open": case "reveal": new Thread(() -> reply(id, file(args.optString(0), name.equals("open")))).start(); return;
          case "markRead": if (LanService.live != null) LanService.live.seen(args.getString(0)); break;
          default:
        }
        Core.call(name, args, r -> reply(id, r));
      } catch (Exception e) {
        reply(id, Core.error(e.getMessage()));
      }
    }
  }

  private JSONObject file(String id, boolean open) {
    String path = Core.ask("filePath", id), name = Core.ask("fileName", id);
    if (path == null || name == null || !new File(path).exists()) return Core.error("This file is no longer on this phone.");
    try {
      if (open) {
        startActivity(Intent.createChooser(new Intent(Intent.ACTION_VIEW).setDataAndType(FileProvider.uri(MainActivity.this, id, name), FileProvider.type(name))
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION), null));
      } else if (Build.VERSION.SDK_INT >= 29) {
        ContentValues v = new ContentValues();
        v.put(MediaStore.Downloads.DISPLAY_NAME, name);
        v.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/" + Core.name(this));
        Uri to = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
        try (InputStream in = new FileInputStream(path); OutputStream o = getContentResolver().openOutputStream(to)) { Core.copy(in, o); }
        js("shellEvent(['toast','Saved in Downloads, in the " + Core.name(this) + " folder.'])");
      } else {
        startActivity(Intent.createChooser(new Intent(Intent.ACTION_SEND).setType(FileProvider.type(name)).putExtra(Intent.EXTRA_STREAM, FileProvider.uri(MainActivity.this, id, name))
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION), null));
      }
      return Core.value(null);
    } catch (Exception e) {
      return Core.error(e.getMessage());
    }
  }

  @Override protected void onActivityResult(int code, int result, Intent data) {
    if (code != 3) return;
    int id = pickId;
    List<Uri> uris = new ArrayList<>();
    if (result == RESULT_OK && data != null) {
      ClipData many = data.getClipData();
      if (many != null) for (int i = 0; i < many.getItemCount(); i++) uris.add(many.getItemAt(i).getUri());
      else if (data.getData() != null) uris.add(data.getData());
    }
    // A picked file is only lent to us, so it is copied: others may fetch it much later.
    new Thread(() -> {
      try {
        JSONArray paths = new JSONArray();
        for (Uri u : uris) {
          String name = "file";
          try (Cursor c = getContentResolver().query(u, new String[] {OpenableColumns.DISPLAY_NAME}, null, null, null)) { if (c != null && c.moveToFirst() && c.getString(0) != null) name = c.getString(0); }
          File dir = new File(getFilesDir(), "data/files/sent-" + System.nanoTime());
          if (!dir.mkdirs()) throw new IOException("This file could not be copied.");
          File f = new File(dir, name.replaceAll("[/\\x00]", "_"));
          try (InputStream in = getContentResolver().openInputStream(u); OutputStream o = new FileOutputStream(f)) { Core.copy(in, o); }
          paths.put(new JSONObject().put("path", f.getPath()).put("name", f.getName()).put("size", f.length()));
        }
        reply(id, Core.value(paths));
      } catch (Exception e) {
        reply(id, Core.error(e.getMessage()));
      }
    }).start();
  }

  private final class Pages extends WebViewClient {
    @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
      if (PAGE.equals(r.getUrl().toString())) return false; // the page may start itself over
      String scheme = r.getUrl().getScheme();
      if (("http".equals(scheme) || "https".equals(scheme)) && !HOST.equals(r.getUrl().getHost())) {
        try { startActivity(new Intent(Intent.ACTION_VIEW, r.getUrl())); } catch (Exception e) { /* no browser */ }
      }
      return true;
    }
    @Override public void onPageFinished(WebView v, String url) {
      loaded = true;
      // The page's own start-up opens the first room; then go where the notification pointed.
      v.postDelayed(MainActivity.this::goToRoom, 600);
    }
    @Override public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest r) {
      Uri u = r.getUrl();
      if (!HOST.equals(u.getHost())) return null;
      try {
        List<String> p = u.getPathSegments();
        if (p.size() == 2 && p.get(0).equals("file")) {
          String path = Core.ask("filePath", p.get(1));
          String type = path == null ? "" : FileProvider.type(path);
          if (type.matches("image/(png|jpeg|gif|webp)")) return new WebResourceResponse(type, null, new FileInputStream(path));
        } else if (p.size() == 1) {
          String name = p.get(0);
          String type = name.endsWith(".html") ? "text/html" : name.endsWith(".js") ? "text/javascript" : name.endsWith(".css") ? "text/css" : "image/png";
          return new WebResourceResponse(type, type.startsWith("text/") ? "utf-8" : null, getAssets().open("ui/" + name));
        }
      } catch (IOException e) { /* not found, below */ }
      return new WebResourceResponse("text/plain", "utf-8", 404, "Not found", null, new ByteArrayInputStream(new byte[0]));
    }
  }
}
