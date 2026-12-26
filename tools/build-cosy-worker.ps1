param(
    [string]$OutputDirectory,
    [string]$BuildRoot,
    [ValidatePattern('\A[0-9a-fA-F]{40}\z')][string]$SourceRevision,
    [ValidateNotNullOrEmpty()][string]$SourceRepository,
    [switch]$VerifySourceOnly
)
$ErrorActionPreference = 'Stop'
$workspace = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path

# Never infer a detached build's provenance from the caller's working directory.
if ($SourceRepository) {
    if (-not $SourceRevision) { throw '-SourceRepository requires an explicit -SourceRevision.' }
} elseif (Test-Path -LiteralPath (Join-Path $workspace '.git')) {
    $SourceRepository = $workspace
} else {
    throw 'Detached builds require -SourceRevision and -SourceRepository pointing to the reviewed checkout.'
}
$gitArgs = @('-C', $SourceRepository, '--git-dir=.git', '--no-replace-objects')
$revision = git @gitArgs rev-parse --verify 'HEAD^{commit}'
if ($LASTEXITCODE -ne 0 -or $revision -cnotmatch '\A[0-9a-f]{40}\z') { throw 'Cannot identify Git baseline' }
if ($SourceRevision -and $SourceRevision -ne $revision) { throw 'SourceRevision does not match the source checkout HEAD.' }

$inputs = @('workers/cosy-worker.cpp', 'workers/cosy-declick.h') | ForEach-Object {
    $file = Join-Path $workspace $_
    if ($SourceRevision -or $VerifySourceOnly) {
        # Compare exact bytes against the commit, never the index or a filtered working copy.
        $blob = git @gitArgs rev-parse --verify "${revision}:$_"
        if ($LASTEXITCODE -ne 0) { throw "Missing worker input in source revision: $_" }
        $actual = git @gitArgs hash-object --no-filters -- $file
        if ($LASTEXITCODE -ne 0 -or $actual -cne $blob) { throw "Worker input differs from source revision: $_" }
    }
    (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash.ToLowerInvariant()
}
$sha = [Security.Cryptography.SHA256]::Create()
try {
    $digest = $sha.ComputeHash([Text.Encoding]::ASCII.GetBytes($inputs -join "`n"))
    $sourceId = [BitConverter]::ToString($digest).Replace('-', '').ToLowerInvariant()
} finally { $sha.Dispose() }
Write-Host "Cosy worker baseRevision=$revision sourceSha256=$sourceId"
if ($VerifySourceOnly) { return }

if (-not $BuildRoot) { $BuildRoot = $workspace }
$BuildRoot = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($BuildRoot)
$build = Join-Path $BuildRoot 'build/cosy-native'
$source = Join-Path $BuildRoot 'dependencies/cosyvoice-cpp'
$ggml = Join-Path $workspace 'dependencies/cosy-ggml'
. (Join-Path $PSScriptRoot 'msvc-env.ps1')
Import-MsvcEnvironment -RequiredFiles @(
    Join-Path $workspace 'workers/cosy-worker.cpp'
    Join-Path $workspace 'workers/cosy-declick.h'
    Join-Path $source 'vendor/nlohmann/json.hpp'
    Join-Path $source 'include/cosyvoice.h'
    Join-Path $source 'include/cosyvoice-lowlevel.h'
    foreach ($header in 'ggml.h', 'ggml-cpp.h', 'ggml-alloc.h', 'ggml-backend.h', 'gguf.h') {
        Join-Path $ggml "include/$header"
    }
    foreach ($library in 'cosyvoice.lib', 'ggml.lib', 'ggml-base.lib') {
        Join-Path $build "lib/$library"
    }
)
$bin = if ($OutputDirectory) {
    $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory)
} else { Join-Path $build 'bin' }
[void][IO.Directory]::CreateDirectory($bin)
$defines = @("/DVT_WORKER_SOURCE=$sourceId", "/DVT_WORKER_BASE=$revision")
Push-Location $build
try {
    # MSVC embeds the json.hpp assertion path in the EXE. Keep it relative to the build directory.
    $source = Resolve-Path -LiteralPath $source -Relative
    & cl.exe /nologo /utf-8 /EHsc /O2 /std:c++20 /MD /DGGML_BACKEND_SHARED /DGGML_SHARED @defines /I"$source/vendor" /I"$source/include" /I"$ggml/include" /Fe:"$bin/cosy-worker.exe" /Fo:"$build/cosy-worker.obj" "$workspace/workers/cosy-worker.cpp" /link lib/cosyvoice.lib lib/ggml.lib lib/ggml-base.lib
    if ($LASTEXITCODE -ne 0) { throw 'Cosy worker build failed' }
    Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $bin 'cosy-worker.exe')
} finally { Pop-Location }
