#!/bin/bash
# Builds the unsigned APK with the Android SDK's own tools. Run by build/android.sh.
# Usage: build.sh <SDK> <NDK> <nodejs-mobile folder> <version> <out.apk> <debug: 0|1> <abi>...
set -euo pipefail
SDK=$1 NDK=$2 NJM=$3 VERSION=$4 OUT=$5 DEBUG=$6; shift 6
cd "$(dirname "$0")"
BT=$SDK/build-tools/35.0.0 JAR=$SDK/platforms/android-36/android.jar
CC=$NDK/toolchains/llvm/prebuilt/linux-x86_64/bin
W=$(mktemp -d "$PWD/out.XXXX"); trap 'rm -rf "$W"' EXIT
mkdir -p "$W"/{gen,classes,apk/lib}
IFS=. read -r a b c <<<"$VERSION"
"$BT/aapt2" compile --dir res -o "$W/res.zip"
"$BT/aapt2" link -o "$W/base.apk" -I "$JAR" --manifest AndroidManifest.xml --java "$W/gen" -A assets --min-sdk-version 26 --target-sdk-version 36 \
  --version-code $((a * 10000 + b * 100 + c)) --version-name "$VERSION" $([ "$DEBUG" = 1 ] && echo --debug-mode) "$W/res.zip"
javac -nowarn -source 11 -target 11 -cp "$JAR" -d "$W/classes" $(find java "$W/gen" -name '*.java') 2>&1 | grep -v -E 'warning|^Note' || true
"$BT/d8" --release --min-api 26 --lib "$JAR" --output "$W/apk" $(find "$W/classes" -name '*.class')
for abi in "$@"; do
  case $abi in arm64-v8a) t=aarch64-linux-android26;; armeabi-v7a) t=armv7a-linux-androideabi26;; x86_64) t=x86_64-linux-android26;; esac
  mkdir -p "$W/apk/lib/$abi"
  cp "$NJM/bin/$abi/libnode.so" "$W/apk/lib/$abi/"
  "$CC/$t-clang++" -shared -fPIC -O2 -Wl,-z,max-page-size=16384 -o "$W/apk/lib/$abi/libshim.so" jni/shim.cpp -L"$NJM/bin/$abi" -lnode
  "$CC/llvm-readelf" -d "$W/apk/lib/$abi/"*.so | grep -q libc++_shared && cp "$CC/../sysroot/usr/lib/$(case $abi in arm64-v8a) echo aarch64-linux-android;; armeabi-v7a) echo arm-linux-androideabi;; x86_64) echo x86_64-linux-android;; esac)/libc++_shared.so" "$W/apk/lib/$abi/"
  "$CC/llvm-strip" "$W/apk/lib/$abi/"*.so
done
(cd "$W/apk" && zip -qr ../base.apk classes.dex lib)
mkdir -p "$(dirname "$OUT")"
"$BT/zipalign" -f 4 "$W/base.apk" "$OUT"
