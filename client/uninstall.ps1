# Removes wowget from Windows: this version and the earlier versions, which were a single wowget.exe.
# The addons it installed stay in the game, and the manifest stays unless asked for.
#   irm https://github.com/axelekwall/wowget/releases/latest/download/uninstall.ps1 | iex
# Runs in Windows PowerShell 5.1 and in PowerShell 7.
# Environment:
#   WOWGET_REMOVE_MANIFEST=1   also delete the manifest (wowget.json, and wowget.toml of earlier versions)
#   WOWGET_INSTALL_DIR, WOWGET_STATE_DIR, WOWGET_CACHE_DIR, WOWGET_MANIFEST
#                              are read as wowget reads them, so set them as they were for wowget

function Uninstall-Wowget {
    # The uninstaller talks to the person running it; there is no pipeline to write to under "irm | iex".
    [Diagnostics.CodeAnalysis.SuppressMessageAttribute('PSAvoidUsingWriteHost', '')]
    param()
    $ErrorActionPreference = 'Stop'
    $default = Join-Path $env:LOCALAPPDATA 'wowget'
    $root = if ($env:WOWGET_INSTALL_DIR) { $env:WOWGET_INSTALL_DIR } else { $default }
    $bin = Join-Path $root 'bin'
    # Shared with the helpers below, which run in scopes of their own.
    $outcome = @{ Failed = $false }

    function Remove-WowgetPath([string]$Path) {
        if (-not (Test-Path -LiteralPath $Path)) { return }
        try {
            Remove-Item -LiteralPath $Path -Recurse -Force
            Write-Host "Removed $Path"
        } catch {
            Write-Warning "Could not remove $Path ($($_.Exception.Message)); close every wowget and delete it by hand."
            $outcome.Failed = $true
        }
    }
    # Removes a directory only when it is empty.
    function Remove-WowgetEmptyDir([string]$Path) {
        if ((Test-Path -LiteralPath $Path) -and -not (Get-ChildItem -LiteralPath $Path -Force)) { Remove-WowgetPath $Path }
    }
    # A state or cache directory goes as a whole when it is the default one or is named wowget, so a
    # variable that names a shared directory never empties it.
    function Remove-WowgetDataDir([string]$Path, [string]$DefaultPath) {
        if (-not (Test-Path -LiteralPath $Path)) { return }
        if ($Path -eq $DefaultPath -or (Split-Path -Leaf $Path.TrimEnd('\', '/')) -eq 'wowget') { Remove-WowgetPath $Path }
        else { Write-Host "Left $Path, since it is not named wowget; delete what wowget put there by hand." }
    }

    # The user PATH entry both versions added: <root>\bin now, the binary's directory before.
    $drop = @($bin, (Join-Path $default 'bin'))
    if ($env:WOWGET_INSTALL_DIR -and (Test-Path -LiteralPath (Join-Path $env:WOWGET_INSTALL_DIR 'wowget.exe'))) { $drop += $env:WOWGET_INSTALL_DIR }
    $drop = @($drop | ForEach-Object { $_.TrimEnd('\') })
    # Read and written unexpanded, so other entries such as %USERPROFILE%\... keep their variables.
    $key = Get-Item -LiteralPath 'HKCU:\Environment'
    $userPath = [string]$key.GetValue('Path', '', 'DoNotExpandEnvironmentNames')
    $entries = @($userPath -split ';' | Where-Object { $_ -ne '' })
    $kept = @($entries | Where-Object { $drop -notcontains [Environment]::ExpandEnvironmentVariables($_).TrimEnd('\') })
    if ($kept.Count -ne $entries.Count) {
        Set-ItemProperty -LiteralPath 'HKCU:\Environment' -Name 'Path' -Value ($kept -join ';') -Type ExpandString
        # Setting a variable through .NET tells running programs that the environment changed.
        [Environment]::SetEnvironmentVariable('WOWGET_INSTALLER', '1', 'User')
        [Environment]::SetEnvironmentVariable('WOWGET_INSTALLER', $null, 'User')
        Write-Host "Removed $bin from your user PATH."
    }

    # This version's launcher, app and runtime; the earlier versions' binary and its update leftovers.
    foreach ($dir in @($bin, $root)) {
        if (-not (Test-Path -LiteralPath $dir)) { continue }
        Get-ChildItem -LiteralPath $dir -Force |
            Where-Object { $_.Name -eq 'wowget.cmd' -or $_.Name -eq 'wowget.exe' -or $_.Name -eq 'wowget.exe.old' -or $_.Name -like '.wowget.exe.new-*' } |
            ForEach-Object { Remove-WowgetPath $_.FullName }
    }
    Remove-WowgetEmptyDir $bin
    if (Test-Path -LiteralPath (Join-Path $root 'current')) {
        foreach ($item in 'app', 'runtime', 'current', 'previous') { Remove-WowgetPath (Join-Path $root $item) }
        Get-ChildItem -LiteralPath $root -Force -Filter '.install-*' | ForEach-Object { Remove-WowgetPath $_.FullName }
    }

    # State and cache: markers, the lock and the contribution opt-out now; state.db (directly in
    # %LOCALAPPDATA%\wowget) before.
    $state = if ($env:WOWGET_STATE_DIR) { $env:WOWGET_STATE_DIR } else { Join-Path $default 'state' }
    $cache = if ($env:WOWGET_CACHE_DIR) { $env:WOWGET_CACHE_DIR } else { Join-Path $default 'cache' }
    Remove-WowgetDataDir $state (Join-Path $default 'state')
    Remove-WowgetDataDir $cache (Join-Path $default 'cache')
    foreach ($name in 'state.db', 'state.db-wal', 'state.db-shm') { Remove-WowgetPath (Join-Path $default $name) }
    Remove-WowgetEmptyDir $root
    Remove-WowgetEmptyDir $default

    # The manifest. A manifest kept elsewhere through a symlink loses only the link.
    $configDir = Join-Path $env:APPDATA 'wowget'
    $manifests = if ($env:WOWGET_MANIFEST) { @($env:WOWGET_MANIFEST) } else { @((Join-Path $configDir 'wowget.json'), (Join-Path $configDir 'wowget.toml')) }
    $keptManifests = @()
    foreach ($manifest in $manifests) {
        if (-not (Test-Path -LiteralPath $manifest)) { continue }
        if ($env:WOWGET_REMOVE_MANIFEST -eq '1') { Remove-WowgetPath $manifest } else { $keptManifests += $manifest }
    }
    if (-not $env:WOWGET_MANIFEST) { Remove-WowgetEmptyDir $configDir }
    if ($keptManifests.Count) {
        Write-Host "Kept your manifest: $($keptManifests -join ', '). Delete it, or run the uninstaller again with WOWGET_REMOVE_MANIFEST=1."
    }

    if ($outcome.Failed) { throw 'wowget: some files could not be removed; see the warnings above.' }
    Write-Host 'wowget is uninstalled. The addons it installed stay in the game; remove them with "wowget remove" before uninstalling, or by hand.'
}

Uninstall-Wowget
