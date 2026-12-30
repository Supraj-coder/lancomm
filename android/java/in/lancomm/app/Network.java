package in.lancomm.app;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.LinkProperties;
import org.json.JSONArray;
import org.json.JSONObject;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.util.Collections;

/** What this phone is connected to. Android does not let the part that needs it look for itself. */
final class Network {
  static JSONObject now(Context c) {
    JSONObject out = new JSONObject();
    try {
      JSONArray all = new JSONArray();
      for (NetworkInterface i : Collections.list(NetworkInterface.getNetworkInterfaces())) {
        if (!i.isUp()) continue;
        JSONArray addrs = new JSONArray();
        for (InterfaceAddress a : i.getInterfaceAddresses()) {
          String ip = a.getAddress().getHostAddress();
          int zone = ip.indexOf('%');
          addrs.put((zone < 0 ? ip : ip.substring(0, zone)) + "/" + a.getNetworkPrefixLength());
        }
        all.put(new JSONObject().put("name", i.getName()).put("index", i.getIndex()).put("mtu", i.getMTU()).put("addrs", addrs));
      }
      ConnectivityManager m = c.getSystemService(ConnectivityManager.class);
      LinkProperties p = m.getLinkProperties(m.getActiveNetwork());
      out.put("ifaces", all).put("default", p == null || p.getInterfaceName() == null ? "" : p.getInterfaceName());
    } catch (Exception e) {
      android.util.Log.w("LANComm", "network", e);
    }
    return out;
  }
}
