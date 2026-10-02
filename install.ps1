# Freebuff-Antseed-plugin installer.
# Copies sync.js into place, runs the first sync with the bundled Bun,
# and prints a summary. Requires the Antseed proxy on 127.0.0.1:8377.

$ErrorActionPreference = "Stop"

$BunCandidates = @(
  "$env:LOCALAPPDATA\Programs\@codebufffreebuff-desktop\resources\bun\bun.exe",
  "$env:ProgramFiles\Freebuff Desktop\resources\bun\bun.exe"
)

$Bun = $BunCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $Bun) {
  Write-Host "ERROR: Freebuff Desktop (bundled bun.exe) not found." -ForegroundColor Red
  exit 1
}
Write-Host "Using bundled Bun: $Bun"

# Sanity-check the proxy before touching anything.
try {
  $null = Invoke-RestMethod "http://127.0.0.1:8377/v1/models" -TimeoutSec 5
} catch {
  Write-Host "ERROR: Antseed proxy not reachable at http://127.0.0.1:8377/v1" -ForegroundColor Red
  Write-Host "Start the Antseed proxy first, then re-run this installer."
  exit 1
}
Write-Host "Antseed proxy is up."

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$dest = Join-Path $here "sync.js"

# Lineup policy: 2 text + 2 image. When the proxy exposes no image model
# reachable over chat completions, the shortfall is added back to text, so
# you get 3 text models instead. Edit these to change the shape.
$TopText  = 2
$TopImage = 2
$Pinned   = "--top-text $TopText --top-image $TopImage"

Write-Host "Probing models for real cost (this sends a few tiny requests)..."
& $Bun $dest --dry-run --only $Pinned
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host ""
Write-Host "Applying sync..."
& $Bun $dest --only $Pinned
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host ""
Write-Host "Done. Reopen Freebuff's model picker - connections appear under" -ForegroundColor Green
Write-Host "'Your providers'. Only models the proxy ACTUALLY serves free are kept" -ForegroundColor Green
Write-Host "(verified by sending a real probe request, not by trusting /v1/models)." -ForegroundColor Green
Write-Host ""
Write-Host "To re-sync later:"
Write-Host "  & `"$Bun`" `"$dest`" --only `"$Pinned`""
