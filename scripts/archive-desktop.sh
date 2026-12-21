#!/usr/bin/env bash
set -euo pipefail

platform=$1
arch=$2
if [[ "$(node -p 'process.platform + "-" + process.arch')" != "$platform-$arch" ]]; then
  echo "Expected a native $platform-$arch runner." >&2
  exit 1
fi
version=$(node -p "require('./package.json').version")
if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  node --input-type=module -e '
    import {isNightly} from "./scripts/nightly.mjs";
    if (!isNightly(process.argv[1], process.env.GITHUB_SHA)) throw new Error("Invalid nightly version");
  ' "$version"
fi
prefix="delivery/repo-lib-$version"
folder="Repo Lib-$platform-$arch"
target="desktop-out/releases/$folder"
# A clean directory prevents stale files from entering the artifact.
mkdir delivery

case "$platform" in
  linux)
    if [[ "$arch" == x64 ]]; then
      pnpm run pack:verify --output "$prefix-cli.tgz"
    fi
    test -x "$target/Repo Lib"
    archive="$prefix-linux-$arch.tar.gz"
    tar -czf "$archive" -C desktop-out/releases "$folder"
    tar -tzf "$archive" "$folder/Repo Lib"
    bash scripts/installers/linux.sh "$target" "$version" "$arch"
    ;;
  win32)
    test -s "$target/Repo Lib.exe"
    archive="$prefix-windows-$arch.zip"
    (cd desktop-out/releases && 7z a -tzip "../../$archive" "$folder")
    7z t "$archive"
    iscc=$(command -v ISCC.exe || echo '/c/Program Files (x86)/Inno Setup 6/ISCC.exe')
    "$iscc" -Q "-DAppVersion=$version" "-DAppArch=$arch" scripts/installers/windows.iss
    installer="$prefix-windows-$arch.exe"
    test -s "$installer"
    # Setup registers a per-user uninstaller and Start menu entry. Exercise
    # these only on a disposable runner, never on a developer's desktop.
    if [[ "${RUNNER_ENVIRONMENT:-}" == github-hosted ]]; then
      scratch=$(mktemp -d)
      trap 'rm -rf -- "$scratch"' EXIT
      silent=(/VERYSILENT /SUPPRESSMSGBOXES /NORESTART)
      shortcut="$(cygpath -u "$APPDATA")/Microsoft/Windows/Start Menu/Programs/Repo Lib.lnk"
      MSYS2_ARG_CONV_EXCL='*' "$installer" "${silent[@]}" "/DIR=$(cygpath -w "$scratch/app")"
      test -s "$shortcut"
      diff -qr --exclude='unins000.*' "$target" "$scratch/app"
      MSYS2_ARG_CONV_EXCL='*' "$scratch/app/unins000.exe" "${silent[@]}"
      test ! -e "$scratch/app/Repo Lib.exe"
      test ! -e "$shortcut"
    fi
    ;;
  darwin)
    archive="$prefix-macos-$arch.zip"
    ditto -c -k --sequesterRsrc --keepParent "$target/Repo Lib.app" "$archive"
    scratch=$(mktemp -d)
    cleanup() {
      if [[ -n "$pid" ]]; then
        kill "$pid" 2>/dev/null || true
        wait "$pid" 2>/dev/null || true
      fi
      rm -rf -- "$scratch"
    }
    pid=''
    trap cleanup EXIT
    ditto -x -k "$archive" "$scratch/bundle"
    installer="$prefix-macos-$arch.pkg"
    pkgbuild --root "$scratch/bundle" --component-plist scripts/installers/macos.plist \
      --identifier dev.repo-lib.desktop --version "$version" --install-location /Applications "$installer"
    pkgutil --expand-full "$installer" "$scratch/expanded"
    app="$scratch/expanded/Payload/Repo Lib.app"
    diff -qr "$target/Repo Lib.app/Contents/Resources/app" "$app/Contents/Resources/app"
    codesign --verify --deep --strict --verbose=2 "$app"
    binary="$app/Contents/MacOS/Repo Lib"
    lipo "$binary" -verify_arch "${arch/x64/x86_64}"
    # Launch the installer payload against an empty profile and wait for its renderer.
    REPO_LIB_CONFIG="$scratch/config.json" "$binary" --user-data-dir="$scratch/profile" &
    pid=$!
    for ((i=0; i<60; i++)); do
      kill -0 "$pid"
      if pgrep -P "$pid" -f 'type=renderer' >/dev/null; then break; fi
      sleep 1
    done
    pgrep -P "$pid" -f 'type=renderer' >/dev/null
    ;;
  *)
    echo "Unknown platform: $platform" >&2
    exit 1
    ;;
esac

(
  cd delivery
  if [[ "$platform" == darwin ]]; then
    shasum -a 256 -b repo-lib-* > SHA256SUMS
    shasum -a 256 -c SHA256SUMS
  else
    sha256sum -b -- repo-lib-* > SHA256SUMS
    sha256sum -c SHA256SUMS
  fi
)
node scripts/verify-update.mjs "$archive" "$version"
