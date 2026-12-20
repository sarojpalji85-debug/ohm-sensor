[CmdletBinding()]
param(
    [string]$Port = "COM3",
    [string]$Fqbn = "esp32:esp32:esp32",
    [string]$ArduinoRoot = "C:\ArduinoLibs"
)

$ErrorActionPreference = "Stop"

$ConfigPath = Join-Path $ArduinoRoot "arduino-cli-ohm.yaml"
$SketchDirectory = Join-Path $ArduinoRoot "oled_voice_test"
$SketchPath = Join-Path $SketchDirectory "oled_voice_test.ino"
$SourceSketch = Join-Path $PSScriptRoot "..\firmware\ohm_esp32_console\ohm_esp32_console.ino"

if (-not (Get-Command "arduino-cli" -ErrorAction SilentlyContinue)) {
    throw "arduino-cli is not installed or is not available on PATH."
}
if (-not (Test-Path -LiteralPath $SourceSketch)) {
    throw "Firmware sketch not found: $SourceSketch"
}

New-Item -ItemType Directory -Force -Path $ArduinoRoot, (Join-Path $ArduinoRoot "libraries"), $SketchDirectory | Out-Null
@"
directories:
  user: '$ArduinoRoot'
"@ | Set-Content -LiteralPath $ConfigPath -Encoding ASCII
Copy-Item -LiteralPath $SourceSketch -Destination $SketchPath -Force

$CoreList = (& arduino-cli --config-file $ConfigPath core list 2>&1 | Out-String)
if ($LASTEXITCODE -ne 0) {
    throw "Could not read installed Arduino cores: $CoreList"
}
if ($CoreList -notmatch [regex]::Escape("esp32:esp32")) {
    throw "ESP32 core esp32:esp32 is not installed. Install the Espressif ESP32 core, then run this script again."
}

$Libraries = @(
    "U8g2",
    "SparkFun MAX3010x Pulse and Proximity Sensor Library",
    "OneWire",
    "DallasTemperature"
)
$InstalledLibraries = (& arduino-cli --config-file $ConfigPath lib list 2>&1 | Out-String)
if ($LASTEXITCODE -ne 0) {
    throw "Could not read installed Arduino libraries: $InstalledLibraries"
}
foreach ($Library in $Libraries) {
    if ($InstalledLibraries -notmatch [regex]::Escape($Library)) {
        Write-Host "Installing library: $Library"
        & arduino-cli --config-file $ConfigPath lib install $Library
        if ($LASTEXITCODE -ne 0) {
            throw "Failed to install Arduino library: $Library"
        }
    }
}

Write-Host "Compiling $SketchPath for $Fqbn..."
& arduino-cli --config-file $ConfigPath compile --fqbn $Fqbn --clean $SketchDirectory
if ($LASTEXITCODE -ne 0) {
    throw "Firmware compilation failed; nothing was uploaded."
}

Write-Host "Uploading to $Port. Ensure the browser console and all serial monitors are disconnected."
& arduino-cli --config-file $ConfigPath upload --port $Port --fqbn $Fqbn --upload-field "upload.speed=115200" $SketchDirectory
if ($LASTEXITCODE -ne 0) {
    throw "Firmware upload failed. Close any process holding $Port and retry; no other processes were stopped."
}

Write-Host "Firmware uploaded. Open the Vercel console in desktop Chrome or Edge and connect to $Port."
