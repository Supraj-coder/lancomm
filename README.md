# LANComm

Chat, files and voice calls between the computers and phones on one office network. There is no
server: every copy of the app finds the others and connects to them directly.

**[Download the latest version](https://github.com/Supraj-coder/lancomm/releases/latest)**: choose the `.apk` for Android, `.exe` for
Windows, `.deb` for Ubuntu or the `.zip` for your Mac.

## Give it to the office

```bash
npm run share -- --latest   # fetches the last release, then prints an address to open on any device here
```

This computer's firewall must let others reach that address. Installing the Ubuntu package opens it.

| System | File | First run |
| --- | --- | --- |
| Windows 10/11 | `dist/LANComm-*-Windows.exe` | More info, then Run anyway (the app is not signed by a paid certificate) |
| Android 8+ | `dist/LANComm-*-Android.apk` | Allow installing from the browser; allow notifications, microphone and background use |
| Ubuntu/Debian | `dist/LANComm-*-Ubuntu.deb` | `sudo apt install ./LANComm-*-Ubuntu.deb` |
| Mac | `dist/LANComm-*-Mac-*.zip` | System Settings, Privacy & Security, Open Anyway; allow local network access |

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
  outside server. At most 16 people, because each device sends to every other one.
- **Android** (`android/`, `src/android/main.js`): the same core on nodejs-mobile, the same window in a WebView, and a
  foreground service that keeps the phone reachable on Wi-Fi.

## Limits

- Guest Wi-Fi and access points with client isolation stop devices from reaching each other; no app can cross that.
- Anyone on the network with the app can join Everyone. Do not use it on a network open to strangers.
- History is stored unencrypted on each device, and someone with an account on a computer could work out its key.
- Phones that use 16 KB memory pages run it only in Android's compatibility mode (nodejs-mobile 18.20.4).

## Change it and release it

1. Make a branch, push it and open a pull request. **Check** runs the core tests and three real copies of the app on
   Linux and Windows.
2. Merge it when Check is green.
3. Raise `version` in `package.json` (`npm version minor --no-git-tag-version`), merge that too, then in the Actions tab run
   **Release**. It builds all five installers, installs and runs the Windows, Mac and Ubuntu ones on those systems, and
   publishes them on the Releases page only if all of that passes.
4. `npm run share -- --latest` hands the new release to the office.

Release signs the Android app with the repository secrets `SIGNING_KEY` (the keystore, base64) and `SIGNING_PASSWORD`. Phones accept an
update only when it is signed with that same key, so keep a copy of `~/.config/lancomm-signing` somewhere safe.

## Develop

```bash
npm install && npm start
npm test                          # the core
node test/e2e.js [packaged app]   # three real copies, with calls
npm run build [-- win|mac|linux]  # first: sudo apt install nsis, and build/tools.sh
build/android.sh [--test]         # needs the Android SDK with NDK 26.1.10909125; HOST=user@computer builds it there
HOST=... DIR=... SDK=... node test/android-e2e.js   # an emulator beside the desktop app
```
