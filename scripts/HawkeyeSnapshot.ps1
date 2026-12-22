#requires -Version 7.2
<#
.SYNOPSIS
Protect a small, already-consistent Hawkeye export with Windows DPAPI.
.DESCRIPTION
Pack reads hawkeye.sql, config.json and uploads/ from an offline folder.
Verify checks the complete encrypted snapshot without writing plaintext.
ExportZip creates a portable, unencrypted ZIP. Use a private destination.
The snapshot is bound to the current Windows user profile. No database
is contacted. This tool is for small snapshots only, not video archives.
#>
[CmdletBinding(DefaultParameterSetName='Verify')]
param(
    [Parameter(Mandatory)][string]$Snapshot,
    [Parameter(Mandatory, ParameterSetName='Pack')][string]$Source,
    [Parameter(Mandatory, ParameterSetName='Export')][string]$ExportZip
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if (!$IsWindows) { throw 'Windows DPAPI is required. Export the ZIP on the source Windows machine first.' }
$limit = 128MB
$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser
function Write-NewFile([string]$Path, [byte[]]$Bytes) {
    $output = [IO.File]::Open($Path, 'CreateNew', 'Write', 'None')
    try { $output.Write($Bytes,0,$Bytes.Length); $output.Flush($true) }
    finally { $output.Dispose() }
}
function Get-Digest([byte[]]$Bytes) {
    [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($Bytes))
}
function Add-ZipItem($Zip, [string]$Name, [byte[]]$Bytes) {
    $entry = $Zip.CreateEntry($Name)
    $stream = $entry.Open()
    try { $stream.Write($Bytes,0,$Bytes.Length) } finally { $stream.Dispose() }
}
function Test-Archive([byte[]]$Bytes) {
    $memory = [IO.MemoryStream]::new($Bytes, $false)
    $zip = [IO.Compression.ZipArchive]::new($memory, 'Read')
    try {
        $seen = @{}
        $total = 0L
        foreach ($entry in $zip.Entries) {
            $name = $entry.FullName
            $total += $entry.Length
            if ($total -gt $limit -or $seen.ContainsKey($name) -or
                $name -cnotmatch '^(manifest\.json|hawkeye\.sql|config\.json|uploads/(avatars/)?[^/\\:]+)$' -or
                $name -match '/\.\.?$') { throw 'Invalid archive entry or size.' }
            $seen[$name] = $true
        }
        foreach ($name in 'manifest.json','hawkeye.sql','config.json') {
            $item = $zip.GetEntry($name)
            if (!$item -or !$item.Length) { throw "Missing or empty $name" }
        }
        $reader = [IO.StreamReader]::new($zip.GetEntry('manifest.json').Open())
        try { $manifest = $reader.ReadToEnd() | ConvertFrom-Json -AsHashtable }
        finally { $reader.Dispose() }
        if ($manifest.format -ne 1 -or $manifest.files.Count -ne $zip.Entries.Count - 1) {
            throw 'Unexpected manifest format or entry count.'
        }
        foreach ($entry in $zip.Entries) {
            if ($entry.FullName -ceq 'manifest.json') { continue }
            $stream = $entry.Open()
            try { $hash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($stream)) }
            finally { $stream.Dispose() }
            if ($manifest.files[$entry.FullName] -cne $hash) { throw 'Snapshot digest mismatch.' }
        }
        [pscustomobject]@{
            Verified = $true
            Files = $manifest.files.Count
            Evidence = @($manifest.files.Keys | Where-Object { $_ -cmatch '^uploads/[^/]+$' }).Count
            Avatars = @($manifest.files.Keys | Where-Object { $_ -cmatch '^uploads/avatars/' }).Count
        }
    } finally { $zip.Dispose(); $memory.Dispose() }
}
function Get-SnapshotBytes([string]$Folder) {
    $root = (Get-Item -LiteralPath $Folder -Force).FullName
    $uploads = Join-Path $root 'uploads'
    $inputs = @()
    foreach ($name in 'hawkeye.sql','config.json','uploads') {
        $item = Get-Item -LiteralPath (Join-Path $root $name) -Force
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Links are not allowed.' }
        if ($name -ne 'uploads') { $inputs += $item }
        elseif (!$item.PSIsContainer) { throw 'uploads must be a folder.' }
    }
    foreach ($item in Get-ChildItem -LiteralPath $uploads -Recurse -Force) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Links are not allowed.' }
        if (!$item.PSIsContainer) { $inputs += $item }
    }
    if (($inputs | Measure-Object Length -Sum).Sum -gt $limit - 1MB) { throw 'Use a streaming backup for large archives.' }
    $memory = [IO.MemoryStream]::new()
    try {
        $zip = [IO.Compression.ZipArchive]::new($memory, 'Create', $true)
        try {
            $manifest = @{format=1; files=@{}}
            foreach ($file in $inputs) {
                $name = [IO.Path]::GetRelativePath($root,$file.FullName).Replace('\','/')
                $data = [IO.File]::ReadAllBytes($file.FullName)
                $manifest.files[$name] = Get-Digest $data
                Add-ZipItem $zip $name $data
            }
            $json = ConvertTo-Json $manifest -Depth 3 -Compress
            Add-ZipItem $zip 'manifest.json' ([Text.Encoding]::UTF8.GetBytes($json))
        } finally { $zip.Dispose() }
        return ,$memory.ToArray()
    } finally { $memory.Dispose() }
}
$path = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Snapshot)
if ($PSCmdlet.ParameterSetName -eq 'Pack') {
    $archive = Get-SnapshotBytes $Source
    $null = Test-Archive $archive
    $encrypted = [Security.Cryptography.ProtectedData]::Protect($archive,$null,$scope)
    Write-NewFile $path $encrypted
}
if ((Get-Item -LiteralPath $path).Length -gt $limit + 2MB) { throw 'Snapshot too large.' }
$plain = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($path),$null,$scope)
$result = Test-Archive $plain
if ($PSCmdlet.ParameterSetName -eq 'Export') {
    Write-Warning 'The exported ZIP contains private images, database rows and live configuration. Keep it outside Git.'
    Write-NewFile ($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($ExportZip)) $plain
}
$result
