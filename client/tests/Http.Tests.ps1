BeforeDiscovery {
    Import-Module ([System.IO.Path]::Combine($PSScriptRoot, '..', 'Wowget', 'Wowget.psd1'))
}

InModuleScope Wowget {
    BeforeAll { . ([System.IO.Path]::Combine($PSScriptRoot, 'TestHelpers.ps1')) }

    Describe 'response byte limits' {
        BeforeEach {
            $dirs = New-WgTestDirs
            $out = [System.IO.Path]::Combine($dirs.Root, 'a.zip.part-x')
            Set-WgFakeHttp
        }
        AfterEach {
            Clear-WgFakeHttp
            Remove-WgTestDirs $dirs
        }

        It 'refuses an API response over the limit without a Content-Length' {
            $script:WgRoutes['https://api.test/big'] = @{ StatusCode = 200; Body = [byte[]]::new(2000) }
            Get-WgErrorText { Invoke-WowgetHttp -Uri 'https://api.test/big' -MaxBytes 1000 } | Should -Match 'larger than the limit of 1000 bytes'
            Get-WgErrorCode { Invoke-WowgetHttp -Uri 'https://api.test/big' -MaxBytes 1000 } | Should -Be 'network'
        }

        It 'counts the bytes read, not the declared Content-Length' {
            $script:WgRoutes['https://api.test/big'] = @{ StatusCode = 200; Headers = @{ 'Content-Length' = '10' }; Body = [byte[]]::new(2000) }
            Get-WgErrorCode { Invoke-WowgetHttp -Uri 'https://api.test/big' -MaxBytes 1000 } | Should -Be 'network'
        }

        It 'refuses a declared Content-Length over the limit before reading' {
            $script:WgRoutes['https://api.test/big'] = @{ StatusCode = 200; Headers = @{ 'Content-Length' = '5000' }; Body = 'small' }
            Get-WgErrorText { Invoke-WowgetHttp -Uri 'https://api.test/big' -MaxBytes 1000 } | Should -Match 'is 5000 bytes, more than the limit'
        }

        It 'returns a body at the limit' {
            $script:WgRoutes['https://api.test/ok'] = @{ StatusCode = 200; Body = [byte[]]::new(1000) }
            (Invoke-WowgetHttp -Uri 'https://api.test/ok' -MaxBytes 1000).Bytes.Length | Should -Be 1000
        }

        It 'deletes a download that goes over the limit' {
            $script:WgRoutes['https://dl.test/a.zip'] = @{ StatusCode = 200; Body = [byte[]]::new(300KB) }
            Get-WgErrorCode { Invoke-WowgetDownload -Url 'https://dl.test/a.zip' -OutFile $out -MaxBytes 100KB } | Should -Be 'network'
            [System.IO.File]::Exists($out) | Should -BeFalse
        }

        It 'downloads a body under the default limit' {
            $body = New-WgAddonZipBytes @{ A = $null }
            $script:WgRoutes['https://dl.test/a.zip'] = @{ StatusCode = 200; Body = $body }
            $result = Invoke-WowgetDownload -Url 'https://dl.test/a.zip' -OutFile $out
            $result.Response.StatusCode | Should -Be 200
            [System.IO.File]::ReadAllBytes($out).Length | Should -Be $body.Length
        }
    }
}
