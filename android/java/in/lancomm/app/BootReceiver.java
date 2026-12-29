package in.lancomm.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

public class BootReceiver extends BroadcastReceiver {
  @Override public void onReceive(Context c, Intent i) {
    if (c.getSharedPreferences("app", 0).getBoolean("autostart", false)) c.startForegroundService(new Intent(c, LanService.class));
  }
}
