$ErrorActionPreference = 'Stop'

$vendor = Join-Path $PSScriptRoot 'web/vendor'
$model = Join-Path $vendor 'hand_landmarker.task'
$expected = 'FBC2A30080C3C557093B5DDFC334698132EB341044CCEE322CCF8BCF3607CDE1'
$url = 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task'

python -m pip install -r (Join-Path $PSScriptRoot 'requirements.txt')
if ($LASTEXITCODE -ne 0) { throw 'Failed to install Python dependencies.' }

npm.cmd ci --prefix $vendor --no-audit --no-fund --ignore-scripts
if ($LASTEXITCODE -ne 0) { throw 'Failed to install MediaPipe Tasks Vision.' }

if (Test-Path -LiteralPath $model) {
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $model).Hash -ne $expected) {
        throw "Unexpected model checksum. Move the existing file aside and run setup again: $model"
    }
} else {
    $download = $model + '.download'
    Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $download
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $download).Hash -ne $expected) {
        throw 'Downloaded model checksum does not match.'
    }
    Move-Item -LiteralPath $download -Destination $model
}

Write-Host 'Setup complete. Run start.cmd.'
