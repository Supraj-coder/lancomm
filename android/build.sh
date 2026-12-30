#!/bin/bash
# Builds the unsigned APK with the Android SDK's own tools. Run by build/android.sh.
# Usage: build.sh <SDK> <NDK> <nodejs-mobile folder> <version> <out.apk> <debug: 0|1> <name> <package> <abi>...
# When there is a wan/ folder beside this script, its library goes in too; that needs Go.
set -euo pipefail
SDK=$1 NDK=$2 NJM=$3 VERSION=$4 OUT=$5 DEBUG=$6 NAME=$7 ID=$8; shift 8
cd "$(dirname "$0")"
BT=$SDK/build-tools/35.0.0 JAR=$SDK/platforms/android-36/android.jar
CC=$NDK/toolchains/llvm/prebuilt/linux-x86_64/bin
W=$(mktemp -d "$PWD/out.XXXX"); trap 'rm -rf "$W"' EXIT
mkdir -p "$W"/{gen,classes,apk/lib}
IFS=. read -r a b c <<<"$VERSION"
sed "s/@APP@/$NAME/; s/@ID@/$ID/" AndroidManifest.xml > "$W/AndroidManifest.xml"
cp -r res "$W/res"
if [ -f look/front.xml ]; then cp look/*.xml "$W/res/drawable/"; sed -i 's/#1D5FD1/#0B3B8C/' "$W/res/values/values.xml"; fi
"$BT/aapt2" compile --dir "$W/res" -o "$W/res.zip"
"$BT/aapt2" link -o "$W/base.apk" -I "$JAR" --manifest "$W/AndroidManifest.xml" --rename-manifest-package "$ID" --java "$W/gen" -A assets --min-sdk-version 26 --target-sdk-version 36 \
  --version-code $((a * 10000 + b * 100 + c)) --version-name "$VERSION" $([ "$DEBUG" = 1 ] && echo --debug-mode) "$W/res.zip"
javac -nowarn -source 11 -target 11 -cp "$JAR" -d "$W/classes" $(find java "$W/gen" -name '*.java') 2>&1 | grep -v -E 'warning|^Note' || true
"$BT/d8" --release --min-api 26 --lib "$JAR" --output "$W/apk" $(find "$W/classes" -name '*.class')
for abi in "$@"; do
  case $abi in arm64-v8a) t=aarch64-linux-android26;; armeabi-v7a) t=armv7a-linux-androideabi26;; x86_64) t=x86_64-linux-android26;; esac
  mkdir -p "$W/apk/lib/$abi"
  cp "$NJM/bin/$abi/libnode.so" "$W/apk/lib/$abi/"
  "$CC/$t-clang++" -shared -fPIC -O2 -Wl,-z,max-page-size=16384 -o "$W/apk/lib/$abi/libshim.so" jni/shim.cpp -L"$NJM/bin/$abi" -lnode -ldl
  "$CC/llvm-readelf" -d "$W/apk/lib/$abi/"*.so | grep -q libc++_shared && cp "$CC/../sysroot/usr/lib/$(case $abi in arm64-v8a) echo aarch64-linux-android;; armeabi-v7a) echo arm-linux-androideabi;; x86_64) echo x86_64-linux-android;; esac)/libc++_shared.so" "$W/apk/lib/$abi/"
  if [ -d wan ]; then
    (cd wan && CGO_ENABLED=1 GOOS=android GOARCH=$(case $abi in arm64-v8a) echo arm64;; armeabi-v7a) echo arm;; x86_64) echo amd64;; esac) GOARM=7 CC="$CC/$t-clang" \
      go build -trimpath -buildmode=c-shared -ldflags='-s -w -checklinkname=0 -extldflags=-Wl,-z,max-page-size=16384,-soname,libwan.so' -o "$W/apk/lib/$abi/libwan.so" ./lib)
    rm -f "$W/apk/lib/$abi/libwan.h"
  fi
  "$CC/llvm-strip" "$W/apk/lib/$abi/"*.so
done
(cd "$W/apk" && zip -qr ../base.apk classes.dex lib)
mkdir -p "$(dirname "$OUT")"
"$BT/zipalign" -f 4 "$W/base.apk" "$OUT"
