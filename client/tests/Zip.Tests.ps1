BeforeDiscovery {
    Import-Module ([System.IO.Path]::Combine($PSScriptRoot, '..', 'Wowget', 'Wowget.psd1'))
}

InModuleScope Wowget {
    BeforeAll { . ([System.IO.Path]::Combine($PSScriptRoot, 'TestHelpers.ps1')) }

    Describe 'zip extraction' {
        BeforeEach {
            $dirs = New-WgTestDirs
            $dest = New-WgDir $dirs @('out')
            $zip = [System.IO.Path]::Combine($dirs.Root, 'a.zip')
        }
        AfterEach { Remove-WgTestDirs $dirs }

        It 'finds two addon folders in a flat zip' {
            [void](New-WgZip $zip ([ordered]@{ 'A/A.toc' = '## Interface: 11507'; 'B/B.toc' = '## Interface: 11507'; 'B/x.lua' = 'x'; 'readme.txt' = 'hi' }))
            $folders = @(Expand-WowgetAddons $zip $dest)
            $folders.Name | Should -Be @('A', 'B')
            [System.IO.File]::ReadAllText([System.IO.Path]::Combine($dest, 'B', 'x.lua')) | Should -Be 'x'
        }

        It 'descends into a single wrapping directory' {
            [void](New-WgZip $zip ([ordered]@{ 'wrap/A/A.toc' = '## Interface: 11507'; 'wrap/B/B_Vanilla.toc' = '' }))
            (@(Expand-WowgetAddons $zip $dest)).Name | Should -Be @('A', 'B')
        }

        It 'recognises folders whose name ends in a flavor word' {
            [void](New-WgZip $zip ([ordered]@{ 'BigWigs_Classic/BigWigs_Classic.toc' = '' }))
            (@(Expand-WowgetAddons $zip $dest)).Name | Should -Be @('BigWigs_Classic')
        }

        It 'fails for a zip without a matching TOC' {
            [void](New-WgZip $zip ([ordered]@{ 'A/Other.toc' = '' }))
            Get-WgErrorCode { Expand-WowgetAddons $zip $dest } | Should -Be 'zip'
        }

        It 'rejects path traversal before anything is written' {
            [void](New-WgZip $zip ([ordered]@{ 'A/A.toc' = ''; '../evil.txt' = 'x' }))
            Get-WgErrorCode { Expand-WowgetZip $zip $dest } | Should -Be 'zip'
            @([System.IO.Directory]::GetFileSystemEntries($dest)).Count | Should -Be 0
            [System.IO.File]::Exists([System.IO.Path]::Combine($dirs.Root, 'evil.txt')) | Should -BeFalse
        }

        It 'rejects a drive-letter segment inside an entry name' {
            [void](New-WgZip $zip ([ordered]@{ 'A/A.toc' = ''; 'A/D:/evil.txt' = 'x' }))
            Get-WgErrorCode { Expand-WowgetZip $zip $dest } | Should -Be 'zip'
            @([System.IO.Directory]::GetFileSystemEntries($dest)).Count | Should -Be 0
        }

        It 'reports garbage bytes as a zip error' {
            [System.IO.File]::WriteAllText($zip, 'not a zip')
            Test-WowgetZip $zip | Should -BeFalse
            Get-WgErrorCode { Expand-WowgetZip $zip $dest } | Should -Be 'zip'
        }
    }

    Describe 'zip limits' {
        BeforeEach {
            $dirs = New-WgTestDirs
            $dest = New-WgDir $dirs @('out')
            $zip = [System.IO.Path]::Combine($dirs.Root, 'a.zip')
            $saved = @($script:MaxZipEntries, $script:MaxZipUnpackedBytes)
        }
        AfterEach {
            $script:MaxZipEntries, $script:MaxZipUnpackedBytes = $saved
            Remove-WgTestDirs $dirs
        }

        It 'refuses more entries than the limit before writing anything' {
            [void](New-WgZip $zip ([ordered]@{ 'A/A.toc' = ''; 'A/a.lua' = 'a'; 'A/b.lua' = 'b' }))
            $script:MaxZipEntries = 2
            Get-WgErrorText { Expand-WowgetZip $zip $dest } | Should -Match '3 entries, more than the limit of 2'
            { Test-WowgetZip $zip } | Should -Throw '*limit of 2*'
            @([System.IO.Directory]::GetFileSystemEntries($dest)).Count | Should -Be 0
        }

        It 'refuses a small zip that unpacks past the limit before writing anything' {
            [void](New-WgZip $zip ([ordered]@{ 'A/A.toc' = ''; 'A/big.lua' = ('x' * 5000) }))
            ([System.IO.FileInfo]::new($zip)).Length | Should -BeLessThan 1000
            $script:MaxZipUnpackedBytes = 1KB
            Get-WgErrorText { Expand-WowgetZip $zip $dest } | Should -Match 'unpacks to 5000 bytes, more than the limit of 1 KiB'
            Get-WgErrorCode { Test-WowgetZip $zip } | Should -Be 'zip'
            @([System.IO.Directory]::GetFileSystemEntries($dest)).Count | Should -Be 0
        }

        It 'reads no more than an entry declares when the zip understates its sizes' {
            [void](New-WgZip $zip ([ordered]@{ 'A/A.toc' = ''; 'A/big.lua' = ('x' * 5000) }))
            Set-WgZipDeclaredSize $zip 'A/big.lua' 10
            $script:MaxZipUnpackedBytes = 1KB
            Expand-WowgetZip $zip $dest
            ([System.IO.FileInfo]::new([System.IO.Path]::Combine($dest, 'A', 'big.lua'))).Length | Should -Be 10
        }

        It 'stops copying once the bytes read pass the unpacked-size limit' {
            [void](New-WgZip $zip ([ordered]@{ 'A/big.lua' = ('x' * 5000) }))
            $script:MaxZipUnpackedBytes = 1KB
            $archive = [System.IO.Compression.ZipFile]::OpenRead($zip)
            try {
                $total = 0L
                Get-WgErrorCode { Copy-WowgetZipEntry $archive.Entries[0] ([System.IO.Stream]::Null) ([ref]$total) } | Should -Be 'zip'
            } finally {
                $archive.Dispose()
            }
        }

        It 'extracts an ordinary addon zip under the default limits' {
            [void](New-WgZip $zip ([ordered]@{ 'A/A.toc' = '## Interface: 11507'; 'A/code.lua' = ('x' * 100000) }))
            Test-WowgetZip $zip | Should -BeTrue
            (@(Expand-WowgetAddons $zip $dest)).Name | Should -Be @('A')
            ([System.IO.FileInfo]::new([System.IO.Path]::Combine($dest, 'A', 'code.lua'))).Length | Should -Be 100000
        }
    }
}
