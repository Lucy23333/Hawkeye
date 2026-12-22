#requires -Version 7.2
# Run with pwsh -NoProfile -File scripts/Test-HawkeyeSnapshot.ps1 on Windows.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$tool = Join-Path $PSScriptRoot 'HawkeyeSnapshot.ps1'
$parent = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
$name = 'hawkeye-snapshot-test-' + [guid]::NewGuid().ToString('N')
$root = Join-Path $parent $name
$null = New-Item -ItemType Directory -Path $root
function Assert-Rejected([scriptblock]$Action) {
    try { $null = & $Action } catch { return }
    throw 'Expected operation to fail.'
}
try {
    $images = Join-Path $root 'uploads'
    $null = New-Item -ItemType Directory -Path $images
    $file = Join-Path $root 'sample.hkdp'
    $zip = Join-Path $root 'sample.zip'
    [IO.File]::WriteAllText((Join-Path $root 'hawkeye.sql'), 'SELECT 1;')
    Assert-Rejected { & $tool -Snapshot $file -Source $root }
    [IO.File]::WriteAllText((Join-Path $root 'config.json'), '{}')
    [IO.File]::WriteAllBytes((Join-Path $images 'sample.jpg'), [byte[]](0,1,2,3))
    $packed = & $tool -Source $root -Snapshot $file
    if (!$packed.Verified -or $packed.Files -ne 3 -or $packed.Evidence -ne 1) { throw 'Unexpected file count.' }
    Assert-Rejected { & $tool -Snapshot $file -Source $root }
    $checked = & $tool -Snapshot $file
    if (!$checked.Verified) { throw 'Verification failed.' }
    $null = & $tool -Snapshot $file -ExportZip $zip -WarningAction SilentlyContinue
    Assert-Rejected { & $tool -Snapshot $file -ExportZip $zip -WarningAction SilentlyContinue }
    $archive = [IO.Compression.ZipFile]::OpenRead($zip)
    try {
        if ($archive.GetEntry('uploads/sample.jpg').Length -ne 4 -or $archive.Entries.Count -ne 4) {
            throw 'Export is incomplete.'
        }
    } finally { $archive.Dispose() }
    $bytes = [IO.File]::ReadAllBytes($file)
    $bytes[55] = $bytes[55] -bxor 2
    [IO.File]::WriteAllBytes($file,$bytes)
    Assert-Rejected { & $tool -Snapshot $file }
    Write-Output 'PASS: pack, verify, export, missing input, overwrite and corruption checks'
} finally {
    $resolved = (Resolve-Path -LiteralPath $root).Path
    if ($resolved -ne [IO.Path]::GetFullPath((Join-Path $parent $name)) -or
        ((Get-Item -LiteralPath $root).Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        (Get-ChildItem -LiteralPath $root -Force -Recurse -Attributes ReparsePoint)) {
        throw 'Unexpected temporary path. Cleanup refused.'
    }
    Remove-Item -LiteralPath $resolved -Recurse -Force
}
