# Preserve the tested Electron binaries and avoid publishing provides for private libraries.
%global __os_install_post %{nil}
%global _build_id_links none
Name: repo-lib-desktop
Version: %{app_version}
Release: 1
Summary: Manage private files alongside Git projects
License: MIT
URL: https://github.com/AlexisSliwak/repo-lib
AutoReqProv: no
Requires: git, gtk3, nss, alsa-lib, mesa-libgbm, cups-libs, libxkbcommon

%description
Repo Lib stores and restores private, untracked files beside Git checkouts.

%install
mkdir -p "%{buildroot}"
cp -a "%{app_root}/opt" "%{app_root}/usr" "%{buildroot}/"

%files
%defattr(-,root,root,-)
/opt/repo-lib
/usr/share/applications/repo-lib.desktop
