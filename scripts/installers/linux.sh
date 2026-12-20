#!/usr/bin/env bash
set -euo pipefail
umask 022

target=$1
version=$2
arch=$3
prefix="delivery/repo-lib-$version-linux-$arch"
case "$arch" in
  x64) deb_arch=amd64; rpm_arch=x86_64 ;;
  arm64) deb_arch=arm64; rpm_arch=aarch64 ;;
  *) exit 1 ;;
esac
# Both package managers sort a nightly before the same stable version.
package_version=${version/-nightly-/~nightly.}
package_version=${package_version/-g/.g}
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
stage="$scratch/package"
app="$stage/opt/repo-lib"
launcher=usr/share/applications/repo-lib.desktop
install -Dm644 scripts/installers/repo-lib.desktop "$stage/$launcher"
desktop-file-validate "$stage/$launcher"
mkdir -p "$stage/opt"
special=$(find "$target" ! -type f ! -type d -print -quit)
if [[ -n "$special" ]]; then
  echo "Unexpected link or special file in Linux package." >&2
  exit 1
fi
cp -a "$target" "$app"
# Packager's output directory can be private to the build user. Only change
# the copy for the system packages. Keep the updater archive unprivileged.
chmod -R u=rwX,go=rX "$app"
# Check the sandbox fallback against the pinned runtime before granting it
# setuid in the root-owned installation on hosts that restrict user namespaces.
runtime=$(node -p 'require("node:path").dirname(require("electron"))')
cmp "$runtime/chrome-sandbox" "$app/chrome-sandbox"
chmod 4755 "$app/chrome-sandbox"

rpmbuild -bb --define "_topdir $scratch/rpm" --define "app_root $stage" \
  --define "app_version $package_version" scripts/installers/repo-lib.spec
mv "$scratch/rpm/RPMS/$rpm_arch/repo-lib-desktop-$package_version-1.$rpm_arch.rpm" "$prefix.rpm"
test "$(rpm -qp --queryformat '%{NAME} %{VERSION} %{ARCH}' "$prefix.rpm")" = "repo-lib-desktop $package_version $rpm_arch"
mkdir "$scratch/from-rpm"
rpm2cpio "$prefix.rpm" | (cd "$scratch/from-rpm" && cpio --quiet -idm --no-absolute-filenames)

mkdir "$stage/DEBIAN"
cat > "$stage/DEBIAN/control" <<CONTROL
Package: repo-lib-desktop
Version: $package_version
Architecture: $deb_arch
Section: utils
Priority: optional
Maintainer: AlexisSliwak <AlexisSliwak@users.noreply.github.com>
Homepage: https://github.com/AlexisSliwak/repo-lib
Depends: git, libgtk-3-0, libnss3, libasound2t64 | libasound2, libgbm1, libcups2, libxkbcommon0
Description: Manage private files alongside Git projects
 Repo Lib stores and restores private, untracked files beside Git checkouts.
CONTROL
dpkg-deb --root-owner-group -Zxz -z3 --build "$stage" "$prefix.deb"
test "$(dpkg-deb -f "$prefix.deb" Package)" = repo-lib-desktop
test "$(dpkg-deb -f "$prefix.deb" Version)" = "$package_version"
test "$(dpkg-deb -f "$prefix.deb" Architecture)" = "$deb_arch"
dpkg-deb -x "$prefix.deb" "$scratch/from-deb"

for installed in "$scratch/from-deb" "$scratch/from-rpm"; do
  test "$(stat -c %a "$installed/opt/repo-lib")" = 755
  test "$(stat -c %a "$installed/opt/repo-lib/Repo Lib")" = 755
  test "$(stat -c %a "$installed/opt/repo-lib/chrome-sandbox")" = 4755
  test "$(find "$installed" -perm /6000 -printf '%P\n')" = opt/repo-lib/chrome-sandbox
  test -s "$installed/opt/repo-lib/resources/app/desktop/assets/icon.png"
  diff -qr --no-dereference "$target" "$installed/opt/repo-lib"
  cmp "$stage/$launcher" "$installed/$launcher"
done
