@echo off
setlocal
cd /d "%~dp0"
git add -A
git commit -m "Deploy prep: Dockerfile, docker-compose, ignore fixes" || echo Nothing to commit
git push origin main
if errorlevel 1 (
  echo Push failed. Check Git credentials and remote access.
  pause
  exit /b 1
)
echo Push complete. Render will redeploy if Auto-Deploy is enabled.
pause