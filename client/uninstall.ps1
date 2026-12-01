# Removes wowget from Windows: this version and the earlier versions, which were a single wowget.exe.
# The addons it installed stay in the game, and the manifest stays unless asked for.
#   irm https://github.com/axelekwall/wowget/releases/latest/download/uninstall.ps1 | iex
# Runs in Windows PowerShell 5.1 and in PowerShell 7.
# Environment:
#   WOWGET_REMOVE_MANIFEST=1   also delete the manifest (wowget.json, and wowget.toml of earlier versions)
#   WOWGET_INSTALL_DIR, WOWGET_STATE_DIR, WOWGET_CACHE_DIR, WOWGET_MANIFEST
#                              are read as wowget reads them. Without WOWGET_INSTALL_DIR the install
#                              root is found through the wowget.cmd on the user PATH.

function Uninstall-Wowget {
    # The uninstaller talks to the person running it; there is no pipeline to write to under "irm | iex".
    [Diagnostics.CodeAnalysis.SuppressMessageAttribute('PSAvoidUsingWriteHost', '')]
    param()
    $ErrorActionPreference = 'Stop'
    $default = Join-Path $env:LOCALAPPDATA 'wowget'
    # Shared with the helpers below, which run in scopes of their own.
    $outcome = @{ Failed = $false }

    function Remove-WowgetPath([string]$Path) {
        if (-not (Test-Path -LiteralPath $Path)) { return $true }
        try {
            Remove-Item -LiteralPath $Path -Recurse -Force
            Write-Host "Removed $Path"
            return $true
        } catch {
            Write-Warning "Could not remove $Path ($($_.Exception.Message)); close every wowget and run the uninstaller again."
            $outcome.Failed = $true
            return $false
        }
    }
    function Remove-WowgetEmptyDir([string]$Path) {
        if ((Test-Path -LiteralPath $Path -PathType Container) -and -not (Get-ChildItem -LiteralPath $Path -Force)) { [void](Remove-WowgetPath $Path) }
    }
    # An install root of this version: its "current" file names an app and a runtime version.
    function Test-WowgetRoot([string]$Path) {
        $current = Join-Path $Path 'current'
        if (-not (Test-Path -LiteralPath $current -PathType Leaf)) { return $false }
        return @(([IO.File]::ReadAllText($current)).Trim() -split '\s+').Count -eq 2
    }

    # A leading ~ expanded, as wowget expands the WOWGET_STATE_DIR, WOWGET_CACHE_DIR and WOWGET_MANIFEST
    # it is given.
    $expandHome = {
        param([string]$Path)
        if (-not $Path) { return $null }
        if ($Path -eq '~') { return $env:USERPROFILE }
        if ($Path.StartsWith('~/') -or $Path.StartsWith('~\')) { return Join-Path $env:USERPROFILE $Path.Substring(2) }
        return $Path
    }
    $stateDir = & $expandHome $env:WOWGET_STATE_DIR
    $cacheDir = & $expandHome $env:WOWGET_CACHE_DIR
    $manifestPath = & $expandHome $env:WOWGET_MANIFEST

    # Read and written unexpanded, so entries such as %USERPROFILE%\... keep their variables.
    $key = Get-Item -LiteralPath 'HKCU:\Environment'
    $userPath = [string]$key.GetValue('Path', '', 'DoNotExpandEnvironmentNames')
    $entries = @($userPath -split ';' | Where-Object { $_ -ne '' })

    # The install root: WOWGET_INSTALL_DIR, else the root whose bin\wowget.cmd is on the user PATH,
    # else the default. Earlier versions' WOWGET_INSTALL_DIR named the binary's directory instead.
    $root = $env:WOWGET_INSTALL_DIR
    if (-not $root) {
        foreach ($entry in $entries) {
            $dir = [Environment]::ExpandEnvironmentVariables($entry).TrimEnd('\')
            if ((Test-Path -LiteralPath (Join-Path $dir 'wowget.cmd') -PathType Leaf) -and (Test-WowgetRoot (Split-Path -Parent $dir))) { $root = Split-Path -Parent $dir; break }
        }
    }
    if (-not $root) { $root = $default }
    $isRoot = Test-WowgetRoot $root
    $owned = $isRoot -or $root.TrimEnd('\') -eq $default
    $bin = Join-Path $root 'bin'

    # The user PATH entry both versions added: <root>\bin, and %LOCALAPPDATA%\wowget\bin.
    $drop = @((Join-Path $default 'bin'))
    if ($owned) { $drop += $bin }
    $kept = @($entries | Where-Object { $drop -notcontains [Environment]::ExpandEnvironmentVariables($_).TrimEnd('\') })
    if ($kept.Count -ne $entries.Count) {
        Set-ItemProperty -LiteralPath 'HKCU:\Environment' -Name 'Path' -Value ($kept -join ';') -Type ExpandString
        # Setting a variable through .NET tells running programs that the environment changed.
        [Environment]::SetEnvironmentVariable('WOWGET_INSTALLER', '1', 'User')
        [Environment]::SetEnvironmentVariable('WOWGET_INSTALLER', $null, 'User')
        $gone = @($entries | Where-Object { $kept -notcontains $_ })
        Write-Host "Removed $($gone -join ', ') from your user PATH."
    }

    # This version's launcher; the earlier versions' binary and its update leftovers, which also sat
    # directly in a WOWGET_INSTALL_DIR of theirs.
    foreach ($dir in @($bin, $root)) {
        if (-not (Test-Path -LiteralPath $dir -PathType Container)) { continue }
        Get-ChildItem -LiteralPath $dir -Force |
            Where-Object { ($owned -and $_.Name -eq 'wowget.cmd') -or $_.Name -eq 'wowget.exe' -or $_.Name -eq 'wowget.exe.old' -or $_.Name -like '.wowget.exe.new-*' } |
            ForEach-Object { [void](Remove-WowgetPath $_.FullName) }
    }
    if ($env:WOWGET_INSTALL_DIR -and -not $owned -and ($entries | Where-Object { [Environment]::ExpandEnvironmentVariables($_).TrimEnd('\') -eq $root.TrimEnd('\') })) {
        Write-Host "Left $root on your user PATH; remove it there if only wowget used it."
    }
    if ($isRoot) {
        $done = $true
        foreach ($item in 'app', 'runtime', 'previous') { if (-not (Remove-WowgetPath (Join-Path $root $item))) { $done = $false } }
        foreach ($tmp in @(Get-ChildItem -LiteralPath $root -Force | Where-Object { $_.Name -like '.install-*' -or $_.Name -like '.update-*' })) {
            if (-not (Remove-WowgetPath $tmp.FullName)) { $done = $false }
        }
        # Last, and only when everything else went, so that the next run still recognises the install root.
        if ($done) { [void](Remove-WowgetPath (Join-Path $root 'current')) }
    }
    if ($owned) { Remove-WowgetEmptyDir $bin }

    # State and cache. A default directory is wowget's alone and goes as a whole, unless the manifest
    # lives in it. A directory named by a variable may be shared, so only the files wowget writes there
    # go. The earlier versions kept state.db directly in %LOCALAPPDATA%\wowget.
    $manifestOverride = if ($manifestPath) { [IO.Path]::GetFullPath($manifestPath) } else { $null }
    $holdsManifest = { param($dir) $manifestOverride -and $manifestOverride.StartsWith($dir.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase) }
    if ($stateDir) {
        foreach ($name in 'state.db', 'state.db-wal', 'state.db-shm', 'contributions.json', 'wowget.lock', 'journal.json', 'migration.json') { [void](Remove-WowgetPath (Join-Path $stateDir $name)) }
        Remove-WowgetEmptyDir $stateDir
    } elseif (-not (& $holdsManifest (Join-Path $default 'state'))) {
        [void](Remove-WowgetPath (Join-Path $default 'state'))
    }
    if ($cacheDir) {
        if (Test-Path -LiteralPath $cacheDir) { Write-Host "Left the download cache in $cacheDir (WOWGET_CACHE_DIR); delete it by hand." }
    } elseif (-not (& $holdsManifest (Join-Path $default 'cache'))) {
        [void](Remove-WowgetPath (Join-Path $default 'cache'))
    }
    foreach ($name in 'state.db', 'state.db-wal', 'state.db-shm') { [void](Remove-WowgetPath (Join-Path $default $name)) }
    if ($owned) { Remove-WowgetEmptyDir $root }
    Remove-WowgetEmptyDir $default

    # The manifest. A manifest kept elsewhere through a symlink loses only the link.
    $configDir = Join-Path $env:APPDATA 'wowget'
    $manifests = if ($manifestPath) { @($manifestPath) } else { @((Join-Path $configDir 'wowget.json'), (Join-Path $configDir 'wowget.toml')) }
    $keptManifests = @()
    foreach ($manifest in $manifests) {
        if (-not (Test-Path -LiteralPath $manifest)) { continue }
        if ($env:WOWGET_REMOVE_MANIFEST -eq '1') { [void](Remove-WowgetPath $manifest) } else { $keptManifests += $manifest }
    }
    if (-not $manifestPath) { Remove-WowgetEmptyDir $configDir }
    if ($keptManifests.Count) {
        Write-Host "Kept your manifest: $($keptManifests -join ', '). Delete it, or run the uninstaller again with WOWGET_REMOVE_MANIFEST=1."
    }

    if ($outcome.Failed) { throw 'wowget: some files could not be removed; see the warnings above, close every wowget and run the uninstaller again.' }
    Write-Host 'wowget is uninstalled. The addons it installed stay in the game; remove them with "wowget remove" before uninstalling, or by hand.'
}

Uninstall-Wowget
