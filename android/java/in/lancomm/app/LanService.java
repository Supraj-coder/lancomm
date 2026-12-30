package in.lancomm.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.net.ConnectivityManager;
import android.net.LinkProperties;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.os.Process;
import org.json.JSONArray;
import org.json.JSONObject;

/** Keeps this phone on the office network's list while the screen is off or another app is open. */
public class LanService extends Service {
  static final int ONGOING = 1, RING = 2;
  static LanService live;
  static volatile boolean visible;
  private NotificationManager notes;
  private WifiManager.MulticastLock multicast;
  private WifiManager.WifiLock wifi;
  private PowerManager.WakeLock awake;

  @Override public IBinder onBind(Intent i) { return null; }

  @Override public void onCreate() {
    live = this;
    notes = getSystemService(NotificationManager.class);
    notes.createNotificationChannel(new NotificationChannel("on", "Connected", NotificationManager.IMPORTANCE_LOW));
    notes.createNotificationChannel(new NotificationChannel("messages", "Messages", NotificationManager.IMPORTANCE_HIGH));
    NotificationChannel calls = new NotificationChannel("calls", "Calls", NotificationManager.IMPORTANCE_HIGH);
    calls.setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE),
        new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE).build());
    calls.setVibrationPattern(new long[] {0, 700, 500, 700, 500, 700});
    notes.createNotificationChannel(calls);

    // Without the lock Android drops the multicast packets other computers announce themselves with.
    WifiManager wm = getApplicationContext().getSystemService(WifiManager.class);
    multicast = wm.createMulticastLock("lancomm");
    multicast.setReferenceCounted(false);
    wifi = wm.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "lancomm");
    wifi.setReferenceCounted(false);
    awake = getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "lancomm:link");
    awake.setReferenceCounted(false);
    ConnectivityManager net = getSystemService(ConnectivityManager.class);
    if (getPackageName().contains("wancomm")) {
      // Others can be reached over any connection, so the phone is kept awake while it has one.
      net.registerDefaultNetworkCallback(new ConnectivityManager.NetworkCallback() {
        @Override public void onAvailable(android.net.Network n) { multicast.acquire(); wifi.acquire(); awake.acquire(); told(); }
        @Override public void onLinkPropertiesChanged(android.net.Network n, LinkProperties p) { told(); }
        @Override public void onLost(android.net.Network n) { multicast.release(); wifi.release(); awake.release(); told(); }
      });
    } else {
      // The phone is kept awake only while it is on Wi-Fi, where the office can be reached.
      net.registerNetworkCallback(new NetworkRequest.Builder().addTransportType(NetworkCapabilities.TRANSPORT_WIFI).build(),
        new ConnectivityManager.NetworkCallback() {
          @Override public void onAvailable(android.net.Network n) { multicast.acquire(); wifi.acquire(); awake.acquire(); }
          @Override public void onLost(android.net.Network n) { multicast.release(); wifi.release(); awake.release(); }
        });
    }
    Core.service = this::heard;
    Core.start(this);
  }

  private void told() { Core.call("network", new JSONArray().put(Network.now(this)), r -> { }); }

  @Override public int onStartCommand(Intent i, int flags, int id) {
    if (i != null && "quit".equals(i.getAction())) {
      stopForeground(STOP_FOREGROUND_REMOVE);
      stopSelf();
      if (MainActivity.live != null) MainActivity.live.finishAndRemoveTask();
      // The node cannot be started twice in one process, so quitting ends the process.
      Process.killProcess(Process.myPid());
    }
    foreground(false, false);
    return START_STICKY;
  }

  void foreground(boolean call, boolean camera) {
    PendingIntent quit = PendingIntent.getService(this, 1, new Intent(this, LanService.class).setAction("quit"), PendingIntent.FLAG_IMMUTABLE);
    Notification n = new Notification.Builder(this, "on").setSmallIcon(R.drawable.small).setContentTitle(call ? "In a call" : Core.name(this) + " is on")
        .setContentText(call ? "Tap to go back to the call" : "People can reach you").setContentIntent(open(null)).setOngoing(true)
        .addAction(new Notification.Action.Builder(null, "Quit", quit).build()).build();
    if (Build.VERSION.SDK_INT >= 30) {
      startForeground(ONGOING, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE | (call ? ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE : 0) | (camera ? ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA : 0));
    } else {
      startForeground(ONGOING, n);
    }
  }

  private PendingIntent open(String room) {
    Intent i = new Intent(this, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
    if (room != null) i.putExtra("room", room);
    return PendingIntent.getActivity(this, room == null ? 0 : room.hashCode(), i, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
  }

  private void heard(JSONObject m) {
    try {
      if (m.has("notify") && !visible) {
        JSONObject n = m.getJSONObject("notify");
        notes.notify(n.getString("room"), 3, new Notification.Builder(this, "messages").setSmallIcon(R.drawable.small)
            .setContentTitle(n.getString("title")).setContentText(n.getString("body")).setStyle(new Notification.BigTextStyle().bigText(n.getString("body")))
            .setContentIntent(open(n.getString("room"))).setAutoCancel(true).build());
      } else if (m.has("ring") && !visible) {
        JSONObject r = m.getJSONObject("ring");
        notes.notify(RING, new Notification.Builder(this, "calls").setSmallIcon(R.drawable.small).setContentTitle(r.getString("who") + (r.optBoolean("video") ? " is video calling" : " is calling"))
            .setContentText("Tap to open and answer").setCategory(Notification.CATEGORY_CALL).setContentIntent(open(r.getString("room")))
            .setAutoCancel(true).setTimeoutAfter(35000).build());
      } else if (m.has("ringEnd")) {
        notes.cancel(RING);
      }
    } catch (Exception e) {
      android.util.Log.e("LANComm", "notification", e);
    }
  }

  void seen(String room) {
    notes.cancel(room, 3);
    notes.cancel(RING);
  }
}
