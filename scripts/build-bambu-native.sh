#!/bin/sh

# Build the optional adapter that calls Bambu's networking plug-in at runtime.
# The plug-in itself is not bundled here. Supported hosts: macOS and Linux.
# Usage: build-bambu-native.sh [--universal] [--output PATH]
# --universal makes the macOS helper the npm package ships: Apple silicon and
# Intel, macOS 11 or later, with an ad hoc signature.
set -eu

case "$(uname -s)" in
  Darwin) default_cxx=clang++ source_name=bambu-native-mac.cpp ;;
  Linux) default_cxx=c++ source_name=bambu-native-print.cpp ;;
  *)
    echo "The Bambu native helper supports macOS and Linux only." >&2
    exit 1
    ;;
esac

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
project_root=$(dirname -- "$script_dir")
source_file="$project_root/native/$source_name"
output="$project_root/native/bambu-native-print"
universal=no

while [ "$#" -gt 0 ]; do
  case "$1" in
    --output)
      [ "$#" -ge 2 ] && [ -n "$2" ] || { echo "--output requires a path" >&2; exit 2; }
      output=$2
      shift 2
      ;;
    --universal)
      [ "$source_name" = bambu-native-mac.cpp ] || { echo "--universal requires macOS" >&2; exit 2; }
      universal=yes
      shift
      ;;
    *)
      echo "usage: $0 [--universal] [--output PATH]" >&2
      exit 2
      ;;
  esac
done

cxx_bin=${CXX:-$default_cxx}
if ! command -v "$cxx_bin" >/dev/null 2>&1; then
  echo "C++ compiler not found: $cxx_bin (install clang++ or g++, or set CXX)" >&2
  exit 1
fi

mkdir -p "$(dirname -- "$output")"
# Compile beside the target and rename so a running server never executes a
# partially written helper.
temporary="$output.tmp.$$"
trap 'rm -f "$temporary" "$temporary".*' EXIT
# dash skips EXIT traps on signals; clean up a killed build explicitly.
trap 'rm -f "$temporary" "$temporary".*; exit 1' HUP INT TERM
compile() {
  "$cxx_bin" -std=c++17 -O2 -Wall -Wextra -pthread "$@" "$source_file" -ldl
}
if [ "$universal" = yes ]; then
  # One architecture at a time: given both, clang leaves empty folders in TMPDIR.
  # The plug-in's own minimum is macOS 11.
  for arch in arm64 x86_64; do
    compile -arch "$arch" -mmacosx-version-min=11.0 -o "$temporary.$arch"
  done
  lipo -create "$temporary.arm64" "$temporary.x86_64" -output "$temporary"
  # Without the hardened runtime: its library validation refuses a plug-in
  # signed by another team, and Bambu signs its own.
  codesign --force --sign - --identifier mcp-3d-printer-server.native-print "$temporary"
  codesign --verify --strict --all-architectures "$temporary"
  rm -f "$temporary.arm64" "$temporary.x86_64"
else
  compile -o "$temporary"
fi
chmod 755 "$temporary"
mv -f "$temporary" "$output"
trap - EXIT HUP INT TERM
echo "Built $output"
