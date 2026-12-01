# Zip extraction with System.IO.Compression and addon-folder normalisation (SPEC-MVP.md, "Zip handling").

# Path segments of a zip entry name; throws on absolute paths and "..".
function Get-WowgetZipEntrySegments {
    param([Parameter(Mandatory)][AllowEmptyString()][string]$Name)
    $normalised = $Name.Replace('\', '/')
    if ($normalised.StartsWith('/') -or $normalised -match '^[A-Za-z]:') {
        throw (New-WowgetError 'zip' "Refusing zip entry with an absolute path: $Name")
    }
    $segments = @($normalised.Split('/') | Where-Object { $_ -ne '' -and $_ -ne '.' })
    # A segment with a colon ("D:") would be rooted on Windows and make Path.Combine drop the destination.
    if ($segments -contains '..' -or @($segments | Where-Object { $_.Contains(':') }).Count) {
        throw (New-WowgetError 'zip' "Refusing zip entry that escapes the target directory: $Name")
    }
    return $segments
}

# Limits on what an archive may unpack to, checked on the declared sizes before anything is read and
# on the bytes actually read. Addon zips come from third parties.
$script:MaxZipEntries = 50000
$script:MaxZipUnpackedBytes = 1GB

function Open-WowgetZip {
    param([Parameter(Mandatory)][string]$Path)
    try {
        return [System.IO.Compression.ZipFile]::OpenRead($Path)
    } catch {
        throw (New-WowgetError 'zip' "Could not read zip: $(Get-WowgetErrorMessage $_)")
    }
}

function New-WowgetZipSizeError {
    param([string]$Detail)
    return New-WowgetError 'zip' "Refusing zip: it unpacks to $Detail than the limit of $(Format-WowgetByteSize $script:MaxZipUnpackedBytes)."
}

# The entry count the end-of-central-directory record of $Path declares, or $null without one. Read
# before opening the archive, since ZipArchive builds an object for every entry up front.
function Get-WowgetZipDeclaredEntryCount {
    param([Parameter(Mandatory)][string]$Path)
    $stream = [System.IO.File]::OpenRead($Path)
    try {
        # The record is 22 bytes plus a comment of at most 65535.
        $tail = [int][System.Math]::Min($stream.Length, 65557)
        $bytes = [byte[]]::new($tail)
        [void]$stream.Seek(-$tail, [System.IO.SeekOrigin]::End)
        $stream.ReadExactly($bytes, 0, $tail)
        for ($i = $tail - 22; $i -ge 0; $i--) {
            if ([System.BitConverter]::ToUInt32($bytes, $i) -ne 0x06054b50) { continue }
            $count = [long][System.BitConverter]::ToUInt16($bytes, $i + 10)
            if ($count -eq 0xFFFF -and $i -ge 20 -and [System.BitConverter]::ToUInt32($bytes, $i - 20) -eq 0x07064b50) {
                $zip64 = [System.BitConverter]::ToInt64($bytes, $i - 12)
                if ($zip64 -ge 0 -and $zip64 + 56 -le $stream.Length) {
                    $record = [byte[]]::new(56)
                    [void]$stream.Seek($zip64, [System.IO.SeekOrigin]::Begin)
                    $stream.ReadExactly($record, 0, 56)
                    if ([System.BitConverter]::ToUInt32($record, 0) -eq 0x06064b50) { $count = [System.BitConverter]::ToInt64($record, 32) }
                }
            }
            return $count
        }
        return $null
    } finally {
        $stream.Dispose()
    }
}

function New-WowgetZipCountError {
    param([long]$Count)
    return New-WowgetError 'zip' "Refusing zip: it has $Count entries, more than the limit of $script:MaxZipEntries."
}

# Throws a "zip" error when the zip at $Path declares more entries than the limit.
function Assert-WowgetZipEntryCount {
    param([Parameter(Mandatory)][string]$Path)
    $count = Get-WowgetZipDeclaredEntryCount $Path
    if ($null -ne $count -and $count -gt $script:MaxZipEntries) { throw (New-WowgetZipCountError $count) }
}

# Throws a "zip" error when the archive has more entries, or declares more unpacked bytes, than the limits.
function Assert-WowgetZipLimits {
    param([Parameter(Mandatory)][System.IO.Compression.ZipArchive]$Archive)
    $entries = $Archive.Entries
    if ($entries.Count -gt $script:MaxZipEntries) {
        throw (New-WowgetZipCountError $entries.Count)
    }
    $total = 0L
    foreach ($entry in $entries) { $total += $entry.Length }
    if ($total -gt $script:MaxZipUnpackedBytes) { throw (New-WowgetZipSizeError "$(Format-WowgetByteSize $total), more") }
}

# Copies the data of $Entry to $Destination, adding the bytes read to $Total. Throws a "zip" error as
# soon as $Total passes the unpacked-size limit, whatever size the entry declared.
function Copy-WowgetZipEntry {
    param(
        [Parameter(Mandatory)][System.IO.Compression.ZipArchiveEntry]$Entry,
        [Parameter(Mandatory)][System.IO.Stream]$Destination,
        [Parameter(Mandatory)][ref]$Total
    )
    $buffer = [byte[]]::new(81920)
    $source = $Entry.Open()
    try {
        while (($read = $source.Read($buffer, 0, $buffer.Length)) -gt 0) {
            $Total.Value += $read
            if ($Total.Value -gt $script:MaxZipUnpackedBytes) { throw (New-WowgetZipSizeError 'more') }
            $Destination.Write($buffer, 0, $read)
        }
    } finally {
        $source.Dispose()
    }
}

# Whether $Path is a zip whose entries can all be read. An archive over the limits is a "zip" error.
function Test-WowgetZip {
    param([Parameter(Mandatory)][string]$Path)
    try {
        Assert-WowgetZipEntryCount $Path
        $archive = [System.IO.Compression.ZipFile]::OpenRead($Path)
    } catch {
        if (Get-WowgetErrorCode $_) { throw }
        return $false
    }
    try {
        Assert-WowgetZipLimits $archive
        $total = 0L
        foreach ($entry in $archive.Entries) { Copy-WowgetZipEntry $entry ([System.IO.Stream]::Null) ([ref]$total) }
        return $true
    } catch {
        if (Get-WowgetErrorCode $_) { throw }
        return $false
    } finally {
        $archive.Dispose()
    }
}

# Extracts $Path into $Dest. All entries and the limits are checked before anything is written; a file
# that fails while being written is deleted, the rest of $Dest is left to the caller.
function Expand-WowgetZip {
    param([Parameter(Mandatory)][string]$Path, [Parameter(Mandatory)][string]$Dest)
    try {
        Assert-WowgetZipEntryCount $Path
    } catch {
        if (Get-WowgetErrorCode $_) { throw }
        throw (New-WowgetError 'zip' "Could not read zip: $(Get-WowgetErrorMessage $_)")
    }
    $archive = Open-WowgetZip $Path
    try {
        try {
            Assert-WowgetZipLimits $archive
        } catch {
            if (Get-WowgetErrorCode $_) { throw }
            throw (New-WowgetError 'zip' "Could not read zip: $(Get-WowgetErrorMessage $_)")
        }
        $plan = foreach ($entry in $archive.Entries) {
            $name = $entry.FullName
            [pscustomobject]@{
                Entry    = $entry
                Segments = @(Get-WowgetZipEntrySegments $name)
                IsDir    = $name.EndsWith('/') -or $name.EndsWith('\')
            }
        }
        $root = [System.IO.Path]::GetFullPath($Dest).TrimEnd('\', '/') + [System.IO.Path]::DirectorySeparatorChar
        $total = 0L
        foreach ($item in @($plan)) {
            if ($item.Segments.Count -eq 0) { continue }
            $target = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine([string[]](@($Dest) + $item.Segments)))
            if (-not $target.StartsWith($root, [System.StringComparison]::Ordinal)) {
                throw (New-WowgetError 'zip' "Refusing zip entry that escapes the target directory: $($item.Entry.FullName)")
            }
            if ($item.IsDir) {
                [void][System.IO.Directory]::CreateDirectory($target)
                continue
            }
            [void][System.IO.Directory]::CreateDirectory([System.IO.Path]::GetDirectoryName($target))
            $file = $null
            try {
                $file = [System.IO.File]::Create($target)
                Copy-WowgetZipEntry $item.Entry $file ([ref]$total)
            } catch {
                if ($file) {
                    $file.Dispose()
                    $file = $null
                    [void](Remove-WowgetBestEffort $target)
                }
                if ((Get-WowgetErrorCode $_) -or (Test-WowgetLockedException $_)) { throw }
                throw (New-WowgetError 'zip' "Could not read zip: $(Get-WowgetErrorMessage $_)")
            } finally {
                if ($file) { $file.Dispose() }
            }
            # Kept from the archive as ExtractToFile did; an out-of-range date is not worth failing over.
            try { [System.IO.File]::SetLastWriteTime($target, $item.Entry.LastWriteTime.DateTime) } catch { Write-Debug "Kept the extraction time of ${target}: $_" }
        }
    } finally {
        $archive.Dispose()
    }
}

function Test-WowgetAddonFolder {
    param([Parameter(Mandatory)][string]$Dir)
    return @(Get-WowgetAddonTocs $Dir).Count -gt 0
}

function Get-WowgetSubdirectories {
    param([Parameter(Mandatory)][string]$Dir)
    $names = foreach ($d in [System.IO.Directory]::GetDirectories($Dir)) {
        $n = [System.IO.Path]::GetFileName($d)
        if ($n -ne '__MACOSX' -and -not $n.StartsWith('.')) { $n }
    }
    $sorted = [string[]]@($names)
    [Array]::Sort($sorted, [System.StringComparer]::Ordinal)
    return $sorted
}

# Addon folders under an extracted zip: those at the top level, or, when the top level is a single
# directory that is not an addon folder, those one level below it.
function Find-WowgetAddonFolders {
    param([Parameter(Mandatory)][string]$Root)
    $collect = {
        param($dir)
        $found = foreach ($name in @(Get-WowgetSubdirectories $dir)) {
            $path = [System.IO.Path]::Combine($dir, $name)
            if (Test-WowgetAddonFolder $path) { [pscustomobject]@{ Name = $name; Path = $path } }
        }
        @($found)
    }
    $folders = @(& $collect $Root)
    if ($folders.Count -eq 0) {
        $top = @(Get-WowgetSubdirectories $Root)
        if ($top.Count -eq 1) { $folders = @(& $collect ([System.IO.Path]::Combine($Root, $top[0]))) }
    }
    if ($folders.Count -eq 0) {
        throw (New-WowgetError 'zip' 'The zip contains no addon folder (a directory with a matching .toc file).')
    }
    return $folders
}

function Expand-WowgetAddons {
    param([Parameter(Mandatory)][string]$Path, [Parameter(Mandatory)][string]$Dest)
    Expand-WowgetZip $Path $Dest
    return Find-WowgetAddonFolders $Dest
}
