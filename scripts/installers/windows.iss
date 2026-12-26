[Setup]
AppId=dev.repo-lib.desktop
AppName=Repo Lib
AppVersion={#AppVersion}
AppPublisher=AlexisSliwak
AppPublisherURL=https://github.com/AlexisSliwak/repo-lib
PrivilegesRequired=lowest
DefaultDirName={autopf}\Repo Lib
DisableProgramGroupPage=yes
UninstallDisplayIcon={app}\Repo Lib.exe
SetupIconFile=..\..\desktop\assets\icon.ico
OutputDir=..\..\delivery
OutputBaseFilename=repo-lib-{#AppVersion}-windows-{#AppArch}
Compression=lzma2/fast
SolidCompression=yes
WizardStyle=modern
#if AppArch == "arm64"
ArchitecturesAllowed=arm64
ArchitecturesInstallIn64BitMode=arm64
#else
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
#endif

[Files]
Source: "..\..\desktop-out\releases\Repo Lib-win32-{#AppArch}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\Repo Lib"; Filename: "{app}\Repo Lib.exe"

[Run]
Filename: "{app}\Repo Lib.exe"; Description: "Launch Repo Lib"; Flags: nowait postinstall skipifsilent

[Code]
procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  AppPath: String;
  ResultCode: Integer;
begin
  { Retain data silently for unattended or elevated removals. Never run a
    per-user executable with an elevated token. }
  if (CurUninstallStep <> usUninstall) or UninstallSilent or IsAdmin then
    Exit;
  AppPath := ExpandConstant('{app}\Repo Lib.exe');
  if FileExists(AppPath) then
    Exec(AppPath, '--review-uninstall', ExpandConstant('{app}'), SW_SHOWNORMAL,
      ewWaitUntilTerminated, ResultCode);
end;
