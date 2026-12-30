#!/bin/bash
# Builds the Android app on another computer that has the Android SDK, then signs it here.
# With HOST=local everything runs here; nodejs-mobile is fetched when it is missing.
# Usage: build/android.sh [--test]   (--test: a debuggable build for the emulator)
# HOST, SDK, NDK and DIR (its working folder; DIR/deps/njm holds nodejs-mobile 18.20.4) can be set.
set -euo pipefail
cd "$(dirname "$0")/.."
HOST=${HOST:-local} SDK=${SDK:-${ANDROID_HOME:-$HOME/Android/Sdk}} DIR=${DIR:-$PWD/.cache/android}
NDK=${NDK:-$SDK/ndk/26.1.10909125}
BT=${BT:-35.0.0}
there() { if [ "$HOST" = local ]; then bash -c "$1"; else ssh -o BatchMode=yes "$HOST" "$1"; fi; }
export COMM_PRODUCT=${COMM_PRODUCT:-lan}
read -r NAME VERSION ID < <(node -p "const p=require('./src/product');[p.name,p.version,p.appId].join(' ')")
GO=${GO:-} # on HOST: the folder that holds go/, gopath/ and cache/, when Go is not installed there
KEYS=$HOME/.config/lancomm-signing
DEBUG=0 ABIS="arm64-v8a armeabi-v7a" OUT=dist/$NAME-$VERSION-Android.apk
if [ "${1:-}" = --test ]; then DEBUG=1 ABIS=x86_64 OUT=.cache/$NAME-test.apk; fi

rm -rf android/assets; mkdir -p android/assets dist .cache
npx esbuild src/android/main.js --bundle --platform=node --target=node18 --define:process.env.COMM_PRODUCT="\"$COMM_PRODUCT\"" --outfile=android/assets/core.js --log-level=warning
cp -r src/ui android/assets/ui
rm -rf android/wan android/look; mkdir -p android/look
if [ "$COMM_PRODUCT" = wan ]; then
  cp -r wan android/wan; rm -rf android/wan/testnet
  cp build/wan/icon.png android/assets/ui/icon.png
  cp build/wan/res/*.xml android/look/
fi
if [ ! -f "$KEYS/lancomm.jks" ]; then
  [ -z "${CI:-}" ] || { echo "The signing key is missing: set the SIGNING_KEY and SIGNING_PASSWORD secrets." >&2; exit 1; }
  # Phones accept an update only when it is signed with this same key: keep a copy of the folder.
  mkdir -p -m 700 "$KEYS"
  (umask 077; head -c 24 /dev/urandom | base64 | tr -d '/+=\n' > "$KEYS/password")
  keytool -genkeypair -keystore "$KEYS/lancomm.jks" -storepass:file "$KEYS/password" -keypass:file "$KEYS/password" -alias lancomm -keyalg RSA -keysize 3072 -validity 12000 -dname CN=LANComm
fi
JOB=$DIR/job-$DEBUG
NJM=nodejs-mobile-v18.20.4-android.zip
there "mkdir -p $JOB $DIR/deps; cd $DIR/deps; [ -d njm/bin ] || { curl -fsSL --retry 5 --retry-all-errors -O https://github.com/nodejs-mobile/nodejs-mobile/releases/download/v18.20.4/$NJM && echo 'bd7321eaa1a7602fbe0bb87302df2d79d87835cf4363fbdd17c350dbb485c2af  $NJM' | sha256sum -c >&2 && unzip -qo $NJM -d njm; }"
tar cz android | there "rm -rf $JOB/android && tar xz -C $JOB && { [ -z '$GO' ] || export PATH=$GO/go/bin:\$PATH GOPATH=$GO/gopath GOCACHE=$GO/cache; } && bash $JOB/android/build.sh $SDK $NDK $DIR/deps/njm $VERSION $JOB/app.apk $DEBUG $NAME $ID $ABIS && gzip -1 -c $JOB/app.apk" > .cache/unsigned-$DEBUG.apk.gz
gunzip -f .cache/unsigned-$DEBUG.apk.gz
[ -f .cache/apksigner.jar ] || there "cat $SDK/build-tools/$BT/lib/apksigner.jar" > .cache/apksigner.jar
java -jar .cache/apksigner.jar sign --ks "$KEYS/lancomm.jks" --ks-pass "file:$KEYS/password" --out "$OUT" ".cache/unsigned-$DEBUG.apk"
java -jar .cache/apksigner.jar verify "$OUT"
rm -f "$OUT.idsig" ".cache/unsigned-$DEBUG.apk"
ls -la "$OUT"
