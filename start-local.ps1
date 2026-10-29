param([string]$Port = 8080)

Push-Location C:\Users\Administrator\Desktop\porn-scraper-main

Write-Host "Installing Python dependencies..."
pip install -r requirements.txt

Write-Host "Starting Flask backend on port $Port..."
Write-Host "Local site:  http://127.0.0.1:$Port" -ForegroundColor Cyan
Write-Host "Press CTRL+C to quit" -ForegroundColor Gray
echo.

python app.py

Pop-Location
