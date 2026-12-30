# Install LANComm or WANComm

## Which one

| | LANComm | WANComm |
| --- | --- | --- |
| Works between | people on the same office network | people anywhere, over the internet; without it, people on the same network who have met before |
| Signing in | none | your Tailscale email |
| Download | **[LANComm](https://github.com/supraj-s/lancomm/releases/latest)** | **[WANComm](https://github.com/supraj-s/lancomm/releases)**: the newest entry named WANComm |

Both can be installed on the same device. People in LANComm do not see people in WANComm.

On the download page, open **Assets** and choose the file for your device:

| Device | File ends in |
| --- | --- |
| Windows 10 or 11 | `Windows.exe` |
| Android 8 or later | `Android.apk` |
| Ubuntu or Debian | `Ubuntu.deb` |
| Mac with an M1 chip or later | `Mac-Apple-silicon.zip` |
| Mac with an Intel chip | `Mac-Intel.zip` |

The steps below say LANComm; they are the same for WANComm.

## Windows

1. Open the `.exe`.
2. If Windows says it protected your PC, choose **More info**, then **Run anyway**. It says so because the app is not
   signed with a paid certificate.
3. When Windows asks for permission, choose **Yes**. This lets the installer open the firewall for the app.
4. Open the app from the Start menu.

## Android

1. Open the `.apk`. If asked, allow your browser to install apps.
2. Open the app and allow notifications, the microphone and running in the background, so messages and calls reach
   you. The camera is asked for at the first video call.

## Ubuntu and Debian

In a terminal, in the folder you saved the file to:

```bash
sudo apt install ./LANComm-*-Ubuntu.deb    # or ./WANComm-*-Ubuntu.deb
```

Then open the app from the apps menu. "Unsupported file" means the file is not in that folder.

## Mac

1. Unzip the file, move the app to **Applications** and open it.
2. macOS refuses the first time. Go to **System Settings, Privacy & Security** and choose **Open Anyway**.
3. Allow the microphone, and the local network if asked. At the first video call, allow the camera.

## First start: LANComm

Enter your name. Everyone on the same network who has the app open appears in the list. If someone does not, open
Settings and enter their address under **Someone missing?**.

## First start: WANComm

1. Press **Sign in with Tailscale** and sign in, in the browser that opens, with the email you use for Tailscale. The
   Tailscale app itself is not needed.
2. Return to the app. Everyone in the same Tailscale network who has signed in to WANComm appears in the list.

Whoever manages the Tailscale network should know:

- Everyone must be a member of **the same** Tailscale network. Someone with only an account of their own can sign in but
  sees nobody, so invite them from Tailscale's admin console first.
- Each installed copy is one more device in the network, named `wancomm-` and the device's name.
- If the network approves devices by hand, approve each copy.
- If it has its own access rules, let members reach each other on TCP 47800 and on UDP.
- A sign-in runs out after 180 days unless that is changed. The app then asks again, and the conversations stay.

### When the internet is down

WANComm goes on by itself between devices on the same network, with the same people and conversations. The app says that
Tailscale cannot be reached, and shows who is **Online on this network**. This works between people who have been online
in WANComm at the same time at least once since version 1.1, both with 1.1 or later. Signing in, and meeting someone for
the first time, need the internet.

## Check that it works

1. Open the app on two devices. Each shows the other in its list.
2. Send a message. Then paste a file: it waits above the message box until you press Enter or **Send**.
3. Make a voice call and a video call.

## Play music to the others

1. On a computer, open **Everyone** or a group and press the note at the top, then **Start**. On a Mac, allow it to record audio.
2. Start a song in Spotify, YouTube Music or any other app. Everything that computer plays is heard, until you press **Stop**.
3. The others press **Listen**. Phones can listen too, but not play.

It is heard a moment later than on the computer that plays, so in one room use headphones, or one loudspeaker for all.
Everyone needs a version that has it.

## Update

Download the new file and install it over the old one in the same way. Names and conversations stay. On a Mac, quit the
app first and replace the one in Applications. Afterwards, open the app again if it is not running.

LANComm needs 1.2.0 or later for files to wait for Send, and for notifications to show on Windows.

## Remove

| System | How |
| --- | --- |
| Windows | Settings, Apps, choose the app, Uninstall |
| Android | hold the app's icon, Uninstall |
| Ubuntu or Debian | `sudo apt remove lancomm` or `sudo apt remove wancomm` |
| Mac | quit the app and move it from Applications to the Bin |

For WANComm, also remove the device in Tailscale's admin console.

## When something is wrong

| What you see | What to do |
| --- | --- |
| LANComm: nobody in the list | Check that both devices are on the same network, and not on guest Wi-Fi, which keeps devices apart. Then try **Someone missing?** in Settings |
| WANComm: signed in, but nobody in the list | Check that the others are in the same Tailscale network and have signed in to WANComm |
| No notifications on Windows | Install the newest version with its installer, and check Windows Settings, System, Notifications |
| No notifications or calls on Android | Allow notifications and background use for the app in Android's settings |
| Nobody hears or sees you | Allow the microphone and camera for the app in the system's settings |
| WANComm calls or files are slow | The two devices could not connect directly, so Tailscale is relaying them |

## Hand it to a whole office

From a copy of this repository, with Node.js and a signed-in GitHub CLI (`gh`):

```bash
npm install
npm run share -- --latest   # fetches the last LANComm release and prints an address
```

Anyone on the same network can open that address and download the file for their device. This computer's firewall must
let others in; installing LANComm's Ubuntu package takes care of that.
