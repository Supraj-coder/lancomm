# LANComm and WANComm

Chat, files, voice and video calls between people's own computers and phones. There is no server: every
copy of the app finds the others and connects to them directly.

- **LANComm** connects the people on one office network. Nobody signs in.
- **WANComm** connects the people in one [Tailscale](https://tailscale.com) network, wherever they are. Everyone signs in with
  the email they use for Tailscale. Tailscale itself need not be installed.

They are separate apps made from the same code, and can be installed side by side.

**[Download LANComm](https://github.com/supraj-s/lancomm/releases/latest)**, or WANComm from the [list of releases](https://github.com/supraj-s/lancomm/releases).

**[How to install, sign in, update and remove them](INSTALL.md)**, on Windows, Android, Ubuntu and Mac.

## WANComm

1. Install it and open it, press **Sign in with Tailscale**, and sign in in the browser that opens.
2. Everyone else in the same Tailscale network who does this appears in the list.

- Each installed copy is a device of its own in the Tailscale network, named `wancomm-` and the computer's name. It
  shows in Tailscale's admin console and can be removed there. A laptop and a phone of one person are two entries.
- Networks with their own access rules must let members reach each other on TCP 47800 and on UDP.
- Networks that approve devices by hand must approve each copy. A sign-in runs out when Tailscale's key does (180 days
  unless changed); the app then asks again, and the conversations stay.
- Where two devices cannot reach each other directly, Tailscale relays the encrypted traffic, which is slower.

- Where there is no internet, those who have met go on over the local network: see below.

**Without the internet.** Tailscale alone says who someone is. When two devices connect through it, each notes that the
other's key belongs to a member with that email. Over the local network the same key has to be shown, so a person keeps
their entry, conversations, email and removals whichever way they come, and nobody unknown is answered. A device looks
for others there (UDP and TCP 47900 to 47908) only while it has no connection to Tailscale, but always listens, as the
other one may be without it alone. Someone is no longer let in once Tailscale has said that they left the network, once
this device's own sign-in has run out, or when Tailscale has not been reached for 30 days. Signing out closes it at once.
What is noted belongs to the account it was noted for. A device that has been away from Tailscale cannot know who has left
since. When only the way out to the internet fails, it can take two minutes until Tailscale notices; what is
connected directly meanwhile stays connected. An Android phone with mobile data stays on that when the Wi-Fi has no internet.

How: `wan/` is a small Go program around Tailscale's own library (tsnet), started beside the desktop app and built into
the Android one. `src/core/tailnet.js` talks to it over this device's loopback address with a secret made at each start.
Messages and files use the same links as LANComm, through it. Calls use a relay inside it (TURN on the loopback address) whose
far side is the device's Tailscale address. Emails are the ones Tailscale vouches for, never what the other side
claims. Each account on a device has its own identity and conversations.

## How it works

- **Finding people** (`src/core/discovery.js`): UDP 47800 by multicast, broadcast, and a probe of each
  address in the subnet, because office networks often block one of them. Subnets over 1024 addresses are
  probed only around this computer; Settings can add an address by hand.
- **Connections** (`src/core/node.js`): one TLS 1.3 link per pair, TCP 47800 to 47808. A person is a device:
  their key is worked out from the id the system gives the device (`src/core/device.js`), so a reinstall is still the
  same person. The id is that key's hash and every message is signed, so a name can be copied but a person cannot. The
  system's id itself is never sent. If two devices turn out to hold one identity (a copied disk), one takes a new one.
- **Nobody hosts**: when two copies meet, each sends what the other lacks from the last 30 days (3000 messages a
  conversation). So a message waits on the sender's device, and group or Everyone posts also spread through
  whoever is online. New group members see that history too.
- **Receipts**: a device tells the writer when a message arrives and when it is read, that is, shown in an open, focused
  conversation. Those made while the writer is away are sent when they are next online.
- **Deleting**: every chat has the same Delete button. A group's owner deletes it for every member; for anyone else it means
  leaving, and the group goes from their device; both are signed and passed on
  by whoever is online, so they reach people who were away. A chat is deleted on one device only. Removing a person takes
  each off the other's list and stops direct messages, files and calls both ways, until the one who did it restores
  them in Settings or enters their address under "Someone missing?". Both still meet in Everyone and in groups. A message can be
  taken back by its author everywhere.
- **Versions**: devices whose `PROTOCOL` number differs do not connect, and the app says so. 1.0 used 1; 1.1 uses 2.
- **Files** go straight from a holder to the receiver, resume, and are checked by SHA-256. Up to 25 MB they
  download by themselves; larger ones wait for a click.
- **Calls** (`src/ui/call.js`): WebRTC straight between everyone in the call, UDP 47810 to 47899 on computers, no
  outside server. At most 16 people and 8 cameras, because each device sends to every other one.
- **Music** (`src/ui/music.js`): one person in a room plays the sound of their computer, from Spotify, YouTube Music or any other
  app, and whoever presses Listen hears it, up to 40 at once. WebRTC straight to each listener, 160 kbit/s in stereo. Everything that
  computer plays is sent, not only the music. Where the system cannot leave out this app's own sound (Linux), the music is on hold
  while the one who plays is in a call. Phones can listen but not play. Versions without music do not show it and otherwise work as before.
- **Android** (`android/`, `src/android/main.js`): the same core on nodejs-mobile, the same window in a WebView, and a
  foreground service that keeps the phone reachable on Wi-Fi.

## Limits

- Guest Wi-Fi and access points with client isolation stop devices from reaching each other; no app can cross that.
- Anyone on the network with the app can join Everyone. Do not use it on a network open to strangers.
- History is stored unencrypted on each device, and someone with an account on a computer could work out its key.
- In WANComm, anyone in the same Tailscale network with the app can join Everyone.
- Phones that use 16 KB memory pages run it only in Android's compatibility mode (nodejs-mobile 18.20.4).

## Change it and release it

1. Make a branch, push it and open a pull request. **Check** runs the core tests and three real copies of the app on
   Linux and Windows.
2. Merge it when Check is green.
3. Raise `version` (LANComm) or `wancommVersion` (WANComm) in `package.json`, merge that too, then in the Actions tab run
   **Release** and choose the app. It builds all five installers, installs and runs the Windows, Mac and Ubuntu ones on those systems, and
   publishes them on the Releases page only if all of that passes.
4. `npm run share -- --latest` hands the new release to the office.

Release signs the Android app with the repository secrets `SIGNING_KEY` (the keystore, base64) and `SIGNING_PASSWORD`. Phones accept an
update only when it is signed with that same key, so keep a copy of `~/.config/lancomm-signing` somewhere safe.

## Develop

```bash
npm install && npm start
build/wan.sh                      # WANComm's Tailscale program and the tests' private network; needs Go
npm test                          # the core
node test/e2e.js [packaged app]   # three real copies, with calls
npm run build [-- win|mac|linux]  # first: sudo apt install nsis, and build/tools.sh
build/android.sh [--test]         # needs the Android SDK with NDK 26.1.10909125; HOST=user@computer builds it there
HOST=... DIR=... SDK=... node test/android-e2e.js   # an emulator beside the desktop app
COMM_PRODUCT=wan npm start        # any of these with COMM_PRODUCT=wan is for WANComm
```
