@echo off
setlocal
cd /d "%~dp0"

REM Expected layout in this folder:
REM   app.py  scraper.py  launcher.py  installer.iss  requirements.txt  version_info.txt
REM   static\index.html

if not exist "static\index.html" goto :noindex
if not exist "app.py" goto :noapp

if not exist ".venv\Scripts\python.exe" python -m venv .venv
call .venv\Scripts\activate.bat
python -m pip install --upgrade pip
pip install -r requirements.txt pyinstaller || goto :fail

pyinstaller --noconfirm --clean --onedir --name VideoScraper ^
  --version-file version_info.txt ^
  --add-data "static;static" ^
  --hidden-import lxml.etree --hidden-import lxml._elementpath ^
  --collect-submodules lxml --collect-submodules httpx --collect-submodules httpcore ^
  launcher.py || goto :fail

set "ISCC=%ProgramFiles(x86)%\Inno Setup 6\ISCC.exe"
if not exist "%ISCC%" set "ISCC=%ProgramFiles%\Inno Setup 6\ISCC.exe"
if not exist "%ISCC%" goto :noinno

"%ISCC%" installer.iss || goto :fail
echo.
echo Done. Installer: installer_output\VideoScraper-Setup.exe
exit /b 0

:noindex
echo Put your index.html inside a "static" folder next to this script.
exit /b 1
:noapp
echo Copy app.py and scraper.py into this folder first.
exit /b 1
:noinno
echo App built in dist\VideoScraper. Install Inno Setup 6 (https://jrsoftware.org/isinfo.php) and re-run to create the installer.
exit /b 1
:fail
echo Build failed.
exit /b 1
