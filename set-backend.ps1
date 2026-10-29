param(
  [string]$Url
)

if (-not $Url) {
  $Url = Read-Host "Paste your tunnel URL (e.g. https://xxxx.trycloudflare.com)"
}
$Url = $Url.Trim().TrimEnd('/')

Push-Location C:\Users\Administrator\Desktop\porn-scraper-main

Write-Host "Setting BACKEND_URL secret..."
$Url | wrangler secret put BACKEND_URL

Write-Host "Deploying Worker..."
wrangler deploy

Pop-Location
