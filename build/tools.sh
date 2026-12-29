#!/bin/bash
# Fetches the Mac signing tool that build/build.js uses. The Windows installer needs `apt install nsis`.
set -euo pipefail
cd "$(dirname "$0")/.."
F=apple-codesign-0.29.0-x86_64-unknown-linux-musl.tar.gz
mkdir -p .cache/rcodesign && cd .cache/rcodesign
curl -fsSL --retry 5 --retry-all-errors -O "https://github.com/indygreg/apple-platform-rs/releases/download/apple-codesign%2F0.29.0/$F"
echo "dbe85cedd8ee4217b64e9a0e4c2aef92ab8bcaaa41f20bde99781ff02e600002  $F" | sha256sum -c
tar xzf "$F" --strip-components=1 && mv rcodesign bin && ./bin --version
