[Setup]
AppName=Video Scraper
AppVersion=1.0.0
AppPublisher=Video Scraper
DefaultDirName={autopf}\VideoScraper
DefaultGroupName=Video Scraper
OutputDir=installer_output
OutputBaseFilename=VideoScraper-Setup
Compression=zip
; Plain zip (not solid LZMA2) avoids the packed/obfuscated-binary look that
; some AV heuristics flag on unsigned installers. Slightly larger file, safer profile.
SolidCompression=no
PrivilegesRequired=admin
ArchitecturesInstallIn64BitMode=x64compatible
UninstallDisplayName=Video Scraper
WizardStyle=modern

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; Flags: unchecked
Name: "firewall"; Description: "Allow other devices on my home/private network to connect (adds a Windows Firewall rule)"

[Files]
Source: "dist\VideoScraper\*"; DestDir: "{app}"; Flags: recursesubdirs ignoreversion

[Icons]
Name: "{group}\Video Scraper"; Filename: "{app}\VideoScraper.exe"
Name: "{group}\Uninstall Video Scraper"; Filename: "{uninstallexe}"
Name: "{autodesktop}\Video Scraper"; Filename: "{app}\VideoScraper.exe"; Tasks: desktopicon

[Run]
Filename: "{sys}\netsh.exe"; Parameters: "advfirewall firewall add rule name=""Video Scraper"" dir=in action=allow program=""{app}\VideoScraper.exe"" enable=yes profile=private"; Flags: runhidden; Tasks: firewall
Filename: "{app}\VideoScraper.exe"; Description: "Launch Video Scraper"; Flags: nowait postinstall skipifsilent

[UninstallRun]
Filename: "{sys}\netsh.exe"; Parameters: "advfirewall firewall delete rule name=""Video Scraper"""; Flags: runhidden; RunOnceId: "DelFirewallRule"
