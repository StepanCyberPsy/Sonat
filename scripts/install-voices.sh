#!/bin/bash
set -euo pipefail
target="$1"
arch="$2"
stage="$3"
mkdir -p "$target"
case "$arch" in
  arm64) integrity='s4NckU2HXB+cdWVELMnSGcTEzPUXB4lHGipESIuCWnUdsLWE68YmGuxczykgaWqci5uHFp2Szd19YRcjsSAv4Q==' ;;
  x64) integrity='5xy7EAeHETMxumpvH9XVNCu6ObK9SuSdqgYUoU73Ov3POAh7VM0axUGjPrfenRrdfkoomcs2jaTg48NvHama1Q==' ;;
  *) exit 1 ;;
esac
download() {
  curl --fail --silent --show-error --location --retry 3 --proto '=https' --proto-redir '=https' "$1" -o "$2"
}
package="sherpa-onnx-darwin-$arch"
download "https://registry.npmjs.org/$package/-/$package-2.0.4.tgz" "$stage/runtime.tgz"
test "$(openssl dgst -sha512 -binary "$stage/runtime.tgz" | openssl base64 -A)" = "$integrity"
tar -xzf "$stage/runtime.tgz" -C "$target" --strip-components 1 package/sherpa-onnx.node package/libonnxruntime.dylib package/libsherpa-onnx-c-api.dylib package/package.json
for library in "$target"/*.dylib "$target"/*.node; do
  /usr/bin/codesign --force --sign - "$library"
done
base=https://github.com/k2-fsa/sherpa-onnx/releases/download
segment=sherpa-onnx-pyannote-segmentation-3-0
download "$base/speaker-segmentation-models/$segment.tar.bz2" "$stage/seg.tar.bz2"
download "$base/speaker-recongition-models/3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx" "$target/voice.onnx"
echo "24615ee884c897d9d2ba09bb4d30da6bb1b15e685065962db5b02e76e4996488  $stage/seg.tar.bz2" | shasum -a 256 -c -
echo "f1ee61be04000b50392a63442e5dd9feaea7e81dddd494d3647cf1c3d88a1498  $target/voice.onnx" | shasum -a 256 -c -
tar -xjf "$stage/seg.tar.bz2" -C "$target" --strip-components 1 "$segment/model.onnx" "$segment/LICENSE"
