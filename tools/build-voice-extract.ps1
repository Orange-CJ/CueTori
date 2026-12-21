param(
  [Parameter(Mandatory)][string]$Root,
  [string]$CMake = 'cmake.exe',
  [string]$Ninja = 'ninja.exe'
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/msvc-env.ps1"
$Root = (Resolve-Path -LiteralPath $Root).Path
$Ort = "$Root/onnxruntime-win-x64-1.24.4"
$CMake = (Get-Command $CMake).Source
$Ninja = (Get-Command $Ninja).Source
Import-MsvcEnvironment -RequiredFiles @($CMake, $Ninja, "$Ort/include/onnxruntime_c_api.h", "$Root/cosy/vendor/pcre2/CMakeLists.txt", "$Root/ggml/CMakeLists.txt")
$Source = New-Item -ItemType Directory -Force -Path "$Root/extractor"
Copy-Item "$PSScriptRoot/../workers/voice-extract/*" $Source.FullName -Force
Invoke-MsvcNinjaBuild {
  & $CMake -G Ninja -S $Source.FullName -B "$Root/out" "-DCMAKE_MAKE_PROGRAM=$Ninja" -DCMAKE_BUILD_TYPE=Release `
    "-DCOSY_ROOT=$Root/cosy" "-DGGML_SOURCE_DIR=$Root/ggml" "-DORT_PREBUILT_DIR=$Ort" `
    -DBUILD_SHARED_LIBS=OFF -DGGML_NATIVE=OFF -DGGML_CUDA=OFF -DGGML_OPENMP=OFF `
    -DCOSYVOICE_NO_ICU=ON -DCOSYVOICE_CLI_NO_PLAYBACK=ON -DCOSYVOICE_SERVER_NO_WEBUI=ON
  if ($LASTEXITCODE) { throw 'Extractor configure failed' }
  & $CMake --build "$Root/out" --target cuetori-extract -j 6
  if ($LASTEXITCODE) { throw 'Extractor build failed' }
}
Copy-Item "$Ort/lib/onnxruntime.dll" "$Root/out/" -Force
