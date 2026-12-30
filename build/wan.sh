#!/bin/bash
# Builds WANComm's Tailscale program: build/wan.sh linux-x64 win32-x64 darwin-arm64 darwin-x64 testnet
# Without arguments: for this computer, and the private network the tests use.
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
[ ! -d .cache/go/go ] || export PATH=$root/.cache/go/go/bin:$PATH GOPATH=$root/.cache/go/gopath
export CGO_ENABLED=0
exe=$(node -p "process.platform==='win32'?'.exe':''")
[ $# -gt 0 ] || set -- "$(node -p 'process.platform+"-"+process.arch')" testnet
cd wan
for t in "$@"; do
  if [ "$t" = testnet ]; then go build -trimpath -ldflags='-s -w' -o "../.cache/wan/testnet$exe" ./testnet; continue; fi
  os=${t%-*} arch=${t#*-} flags='-s -w' out=wancomm-link
  if [ "$os" = win32 ]; then os=windows out=wancomm-link.exe flags="$flags -H windowsgui"; fi
  GOOS=$os GOARCH=${arch/x64/amd64} go build -trimpath -ldflags="$flags" -o "../.cache/wan/$t/$out" .
done
