# Run only inside a fresh GitHub-hosted Windows VM. Never use a developer's profile.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:RUNNER_OS -ne 'Windows') {
    throw 'A disposable GitHub-hosted Windows runner is required.'
}
$base = Join-Path $env:RUNNER_TEMP 'recordly-install-check'
$install = Join-Path $base 'app'
$profileRoot = Join-Path $env:APPDATA 'Recordly'
$videos = Join-Path ([Environment]::GetFolderPath('MyVideos')) 'OraxRecordly'
foreach ($folder in @($base, $profileRoot, $videos)) {
    if (Test-Path -LiteralPath $folder) { throw "Existing profile or test folder: $folder" }
}
New-Item -ItemType Directory -Path $base | Out-Null
$old = Join-Path $base 'previous.exe'
$candidate = (Resolve-Path 'packages/OraxRecordly-windows-x64.exe').Path
$exe = Join-Path $install 'OraxRecordly.exe'
$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
Invoke-WebRequest -Uri 'https://github.com/Mohammedorax/OraxRecordly/releases/download/v1.15.0/OraxRecordly-windows-x64.exe' -OutFile $old
if ((Get-FileHash -LiteralPath $old).Hash -ne 'f1d67b7b6c119ad0ca8b53461c38e4a51a13082d977986adafb4bfbe1b2e978f') {
    throw 'Unexpected 1.15.0 installer checksum'
}
function Invoke-RecordlyInstaller([string]$file, [string]$arguments) {
    $installer = Start-Process -FilePath $file -ArgumentList $arguments -WindowStyle Hidden -Wait -PassThru
    if ($installer.ExitCode -ne 0) { throw "Installer exit code $($installer.ExitCode)" }
}
function Install-RecordlyBuild([string]$file, [string]$expected) {
    Invoke-RecordlyInstaller $file "/S /currentuser /D=$install"
    $actual = (Get-Item -LiteralPath $exe).VersionInfo.ProductVersion
    if ($actual -ne $expected -and $actual -ne "$expected.0") { throw "Installed $actual instead of $expected" }
    Write-Output "Installed $actual"
}
Install-RecordlyBuild $old '1.15.0'
$projects = Join-Path $videos 'Projects'
New-Item -ItemType Directory -Path $projects, $profileRoot -Force | Out-Null
$clip = Join-Path $videos 'sample.mp4'
Copy-Item -LiteralPath 'tests/ui/fixtures/filmstrip.mp4' -Destination $clip
$project = Join-Path $projects 'Upgrade.recordly'
@{version=1; projectId='upgrade'; videoPath=$clip; editor=@{padding=12}} | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $project
Copy-Item -LiteralPath $project -Destination "$project.bak"
$settings = Join-Path $profileRoot 'app-settings.json'
'{"recordly.locale":"en","upgradeMarker":"1.15.0"}' | Set-Content -LiteralPath $settings
$files = @($project,"$project.bak",$clip)
$hashes = Get-FileHash -LiteralPath $files
function Assert-RecordlyData {
    foreach ($entry in $hashes) {
        if ((Get-FileHash -LiteralPath $entry.Path).Hash -ne $entry.Hash) {
            throw "File changed: $($entry.Path)"
        }
    }
    if ((Get-Content -LiteralPath $settings -Raw | ConvertFrom-Json).upgradeMarker -ne '1.15.0') { throw 'Settings changed' }
}
Install-RecordlyBuild $candidate $version
Assert-RecordlyData
$env:RECORDLY_SMOKE_EXPORT = '1'
$env:RECORDLY_SMOKE_EXPORT_PROJECT = $project
$env:RECORDLY_SMOKE_EXPORT_OUTPUT = Join-Path $base 'upgrade.mp4'
$env:RECORDLY_SMOKE_EXPORT_QUALITY = 'medium'
$env:RECORDLY_SMOKE_EXPORT_FPS = '24'
$report = "$env:RECORDLY_SMOKE_EXPORT_OUTPUT.report.json"
$application = Start-Process -FilePath $exe -PassThru -WindowStyle Hidden
try {
    $deadline = [DateTime]::UtcNow.AddMinutes(4)
    while (!(Test-Path -LiteralPath $report) -and [DateTime]::UtcNow -lt $deadline -and !$application.HasExited) {
        Start-Sleep -Seconds 1
    }
    $result = Get-Content -LiteralPath $report -Raw | ConvertFrom-Json
    if (!$result.success -or $result.phase -ne 'saved') { throw "Export failed: $($result.error)" }
    $probe = Join-Path $install 'resources/ffprobe/ffprobe.exe'
    $count = & $probe -v error -select_streams v:0 -count_frames -show_entries stream=nb_read_frames -of csv=p=0 $env:RECORDLY_SMOKE_EXPORT_OUTPUT
    if ($LASTEXITCODE -ne 0 -or [int]$count -le 0) { throw 'Export has no decodable frames' }
    Write-Output "Packaged export decoded $count frames"
} finally {
    if (!$application.HasExited) { $application.Kill($true); $application.WaitForExit() }
}
Assert-RecordlyData
Invoke-RecordlyInstaller (Join-Path $install 'Uninstall OraxRecordly.exe') '/S /currentuser'
Assert-RecordlyData
Install-RecordlyBuild $old '1.15.0'
Assert-RecordlyData
Write-Output 'Upgrade, export, uninstall, reinstall and data checks passed.'
