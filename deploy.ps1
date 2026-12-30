# Publish the website image (games + lobby) to the website host.
# Requires rsync, ssh, docker and zstd on PATH.
param(
    [string]$HomelabConfigPath = "$HOME/.homelab/website.json",
    [string]$Platform = 'linux/amd64',
    [string]$KeyPath = "$HOME/.ssh/website-publish"
)
$ErrorActionPreference = 'Stop'

if (-not (Test-Path $HomelabConfigPath)) { throw "no homelab config at '$HomelabConfigPath'" }
$config = Get-Content -Raw -Path $HomelabConfigPath | ConvertFrom-Json
if (-not $config.hostname -or -not $config.'deploy-user') {
    throw "homelab config '$HomelabConfigPath' needs hostname and deploy-user"
}
$Remote = "$($config.'deploy-user')@$($config.hostname)"

foreach ($tool in 'rsync', 'ssh', 'docker', 'zstd') {
    if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) { throw "$tool not found on PATH" }
}
if (-not (Test-Path $KeyPath)) { throw "no ssh key at '$KeyPath'" }

$versionPath = Join-Path $PSScriptRoot 'version.txt'
$version = (Get-Content -Raw -Path $versionPath).Trim()
if ($version -notmatch '^(\d+)\.(\d+)\.(\d+)$') {
    throw "version.txt needs a semantic version like 0.0.1, got '$version'"
}
$newVersion = "$($Matches[1]).$($Matches[2]).$([int]$Matches[3] + 1)"
[System.IO.File]::WriteAllText($versionPath, "$newVersion`n")
Write-Host "version: $version -> $newVersion"

$key = $KeyPath -replace '\\', '/'
$rsyncSsh = "ssh -i `"$key`" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new"
$temp = [System.IO.Path]::GetTempPath()

# ---- DNS sanity check: fails here instead of after a long build ----
$remoteHost = (($Remote -split '@')[-1]) -replace ':\d+$', ''
try {
    $addresses = [System.Net.Dns]::GetHostAddresses($remoteHost) | ForEach-Object { $_.IPAddressToString }
} catch {
    throw "cannot resolve '$remoteHost': $($_.Exception.Message)"
}
Write-Host "ssh target: $Remote -> $($addresses -join ', ')"

function Assert-Ok([string]$what) {
    if ($LASTEXITCODE -ne 0) { throw "$what failed (exit $LASTEXITCODE)" }
}

function Publish-Website([string]$Name, [string]$Context, [int]$Port, [string[]]$Domains, $Runtime) {
    $stage = (Join-Path $temp "website-$Name") -replace '\\', '/'
    if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
    New-Item -ItemType Directory -Path $stage | Out-Null

    $image = "homelab/${Name}:latest"
    $tar = "$stage/$Name.tar"
    $zst = "$stage/$Name.tar.zst"
    $sha = "$zst.sha256"
    $manifestPath = "$stage/website.json"
    $marker = "$stage/$Name.deploy"

    $manifest = @{
        schemaVersion = 1
        name = $Name
        port = $Port
        domains = $Domains
    }
    if ($Runtime) { $manifest.runtime = $Runtime }
    $json = $manifest | ConvertTo-Json -Compress -Depth 10
    $check = $json | ConvertFrom-Json
    if ($check.name -ne $Name -or $check.port -ne $Port -or
        $check.domains -isnot [array] -or $check.domains.Count -ne $Domains.Count) {
        throw "manifest self-check failed for $Name"
    }
    Set-Content -Path $manifestPath -Value $json -NoNewline -Encoding ascii

    $buildArgs = @(
        'buildx', 'build', '--platform', $Platform, '--load',
        '--label', 'com.co3d.service=public',
        '--label', "com.co3d.service.name=$Name",
        '-t', $image, $Context
    )
    docker @buildArgs
    Assert-Ok "docker buildx build ($Name)"

    docker save -o $tar $image
    Assert-Ok "docker save ($Name)"
    zstd -T0 -3 -f -o $zst $tar
    Assert-Ok "zstd ($Name)"
    Remove-Item $tar -Force

    # same bytes sha256sum would write: "<hash>  <name>.tar.zst" + LF
    $hash = (Get-FileHash -Algorithm SHA256 $zst).Hash.ToLower()
    Set-Content -Path $sha -Value "$hash  $(Split-Path $zst -Leaf)`n" -NoNewline -Encoding ascii

    rsync -az --delete --chmod=D755,F644 `
        -e $rsyncSsh `
        $manifestPath $zst $sha "${Remote}:incoming/$Name/"
    Assert-Ok "rsync artifact ($Name)"

    # The host consumes the marker before doing any work. An empty file is
    # enough; the filename is the website name.
    [System.IO.File]::WriteAllText($marker, '')
    & rsync -az -e $rsyncSsh $marker "${Remote}:triggers/"
    if ($LASTEXITCODE -ne 0) { throw "rsync deploy marker ($Name) failed (exit $LASTEXITCODE)" }
    Write-Host "${Name}: marker uploaded; waiting for the host to publish"

    Remove-Item $stage -Recurse -Force
}

$target = @{
    Name = 'website'; Context = $PSScriptRoot; Port = 80
    Domains = @('co3d.eu')
    Runtime = @{ memory = '128m'; pids = 64 }
}

Publish-Website @target
