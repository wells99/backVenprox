#ifndef PackageDir
  #error PackageDir required
#endif
#ifndef BuildId
  #error BuildId required
#endif
#ifndef OutputDir
  #error OutputDir required
#endif
#ifndef AppVersion
  #define AppVersion "0.1.0"
#endif

[Setup]
AppId={code:InstallIdentity}
AppName=Venprox
AppVersion={#AppVersion}
AppPublisher=Venprox
DefaultDirName={localappdata}\Programs\Venprox
DefaultGroupName=Venprox
UsePreviousLanguage=no
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
DisableProgramGroupPage=yes
DisableDirPage=yes
OutputDir={#OutputDir}
OutputBaseFilename=Venprox-Setup
Compression=lzma2/fast
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes
RestartApplications=no
UninstallDisplayName=Venprox
UninstallDisplayIcon={app}\{#BuildId}\backend\assets\venprox.ico
SetupLogging=yes
SetupIconFile=..\..\assets\venprox.ico

[Languages]
Name: "brazilianportuguese"; MessagesFile: "compiler:Languages\BrazilianPortuguese.isl"

[Tasks]
Name: "startmenu"; Description: "Criar atalho no menu Iniciar"
Name: "desktopicon"; Description: "Criar atalho na área de trabalho"; Flags: unchecked

[Files]
Source: "{#PackageDir}\*"; DestDir: "{app}\{#BuildId}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{code:ShortcutRoot|startmenu}\Venprox"; Filename: "{app}\{#BuildId}\runtime\electron\Venprox.exe"; IconFilename: "{app}\{#BuildId}\backend\assets\venprox.ico"; AppUserModelID: "Venprox.Desktop"; Tasks: startmenu
Name: "{code:ShortcutRoot|desktop}\Venprox"; Filename: "{app}\{#BuildId}\runtime\electron\Venprox.exe"; IconFilename: "{app}\{#BuildId}\backend\assets\venprox.ico"; AppUserModelID: "Venprox.Desktop"; Tasks: desktopicon

[Run]
Filename: "{app}\{#BuildId}\runtime\electron\Venprox.exe"; Description: "Abrir Venprox e preparar o terminal"; Flags: nowait postinstall skipifsilent

; No [UninstallDelete] or data-cleanup scripts. User data/configuration live
; in LOCALAPPDATA\Venprox, outside the installation and remain after uninstall.

[Code]
function ShortcutRoot(Kind: String): String;
begin
  if ExpandConstant('{param:VenproxIsolatedQA|0}') = '1' then
    Result := ExpandConstant('{app}\qa-shortcuts\') + Kind
  else if Kind = 'desktop' then
    Result := ExpandConstant('{userdesktop}')
  else
    Result := ExpandConstant('{userprograms}');
end;

function InstallIdentity(Param: String): String;
begin
  { Explicit QA mode keeps installation tests separate from the user's app. }
  if ExpandConstant('{param:VenproxIsolatedQA|0}') = '1' then
    Result := 'Venprox-Isolated-QA-928A2A19'
  else
    Result := '{928A2A19-BD7E-4A0E-954E-83D6C6C445BF}';
end;
