$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$desktopRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$manifest = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'mariadb-runtime.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$cache = Join-Path $desktopRoot 'dist-downloads'
$zip = Join-Path $cache $manifest.file
$target = Join-Path $desktopRoot 'bin\win32'

if (Test-Path -LiteralPath (Join-Path $target 'bin\mariadbd.exe')) {
  throw 'MariaDB distribution already exists. Inspect or move it before preparing a replacement.'
}
New-Item -ItemType Directory -Path $cache -Force | Out-Null
if (-not (Test-Path -LiteralPath $zip)) {
  Invoke-WebRequest -UseBasicParsing -Uri ($manifest.url + '?download=' + [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()) -OutFile $zip -TimeoutSec 300
}
$actual = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash
if ($actual -ine $manifest.sha256) { throw 'MariaDB ZIP checksum mismatch. Move the cached ZIP before retrying; unverified content will not be extracted.' }

$extracted = Join-Path $cache ('extract-' + [guid]::NewGuid().ToString())
Expand-Archive -LiteralPath $zip -DestinationPath $extracted
$distribution = Get-ChildItem -LiteralPath $extracted -Directory | Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName 'bin\mariadbd.exe') } | Select-Object -First 1
if (-not $distribution) { throw 'Complete Windows MariaDB distribution not found in ZIP.' }
if (Test-Path -LiteralPath $target) {
  $existing = @(Get-ChildItem -LiteralPath $target -Force)
  if ($existing.Count -ne 1 -or $existing[0].Name -ne 'mariadbd.exe' -or $existing[0].Length -ne 24) {
    throw 'Destination contains other files. Refusing to overwrite the existing distribution.'
  }
  Move-Item -LiteralPath $target -Destination (Join-Path $cache ('old-placeholder-' + [guid]::NewGuid().ToString()))
}
New-Item -ItemType Directory -Path (Split-Path -Parent $target) -Force | Out-Null
Move-Item -LiteralPath $distribution.FullName -Destination $target
Write-Output ('MariaDB ' + $manifest.version + ' Windows x64 prepared; SHA256 verified.')
