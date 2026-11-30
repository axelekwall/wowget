#Requires -Version 7.6
# Builds a release of the PowerShell client into $OutDir:
#   wowget-<version>.zip         the module, wowget.ps1, runtime.json, registry.json, the release public
#                                key, the launchers, LICENSE and THIRD-PARTY-NOTICES.txt
#   wowget-<version>.zip.sha256  "<sha256>  wowget-<version>.zip"
#   wowget-<version>.zip.sig     ECDSA P-256 signature (DER) of the zip's SHA-256
#   install.ps1, install.sh      the installers with the release public key filled in
#   uninstall.ps1, uninstall.sh  the uninstallers, as they are
#
# The signing key is a PKCS#8 PEM file (-SigningKeyPath) or the PEM text in WOWGET_SIGNING_KEY. It
# must belong to the public key in release-public-key.txt (or -PublicKeyPath), the one place that key
# is defined. registry.json is -RegistryJson, a /v1/registry document; the release workflow fetches
# it from the service.
#
# -ReleaseRepo is the GitHub repository ("owner/name") the release is published in, which self-update,
# the installers and the registry suggestion link use; -ServiceUrl is the client's default service.
# Both default to upstream's; the release workflow passes its own repository and service.
param(
    [Parameter(Mandatory)][string]$Version,
    [string]$OutDir = ([System.IO.Path]::Combine($PSScriptRoot, '..', 'dist', 'client')),
    [string]$SigningKeyPath,
    [string]$PublicKeyPath = ([System.IO.Path]::Combine($PSScriptRoot, 'release-public-key.txt')),
    [Parameter(Mandatory)][string]$RegistryJson,
    [string]$ReleaseRepo = 'axelekwall/wowget',
    [string]$ServiceUrl = 'https://wowget.axelekwall.se'
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3.0
$Version = $Version.TrimStart('v')
if ($Version -notmatch '^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$') { throw "Version `"$Version`" is not a release version such as 1.2.0." }
# Both end up in PowerShell and sh string literals and in replacement patterns, so only plain names pass.
if ($ReleaseRepo -notmatch '^[A-Za-z0-9-]+/[A-Za-z0-9._-]+\z') { throw "ReleaseRepo `"$ReleaseRepo`" is not a GitHub repository such as owner/wowget." }
$ServiceUrl = $ServiceUrl.TrimEnd('/')
if ($ServiceUrl -notmatch '^https://[A-Za-z0-9.-]+(:\d+)?\z') { throw "ServiceUrl `"$ServiceUrl`" is not an https origin such as https://wowget.example.com." }

$module = Import-Module ([System.IO.Path]::Combine($PSScriptRoot, 'Wowget', 'Wowget.psd1')) -Force -PassThru
$utf8 = [System.Text.UTF8Encoding]::new($false)

# The module files' lines that name the version, the release repository and the service, with the
# release's values.
$stamps = @{
    'Wowget.psm1'    = @("(?m)^\`$script:WowgetVersion = '[^']*'", "`$script:WowgetVersion = '$Version'")
    'SelfUpdate.ps1' = @("(?m)^\`$script:ReleaseRepo = '[^']*'", "`$script:ReleaseRepo = '$ReleaseRepo'")
    'Search.ps1'     = @("(?m)^\`$script:SuggestIssueUrl = '[^']*'", "`$script:SuggestIssueUrl = 'https://github.com/$ReleaseRepo/issues/new'")
    'Paths.ps1'      = @("(?m)^\`$script:DefaultApiUrl = '[^']*'", "`$script:DefaultApiUrl = '$ServiceUrl'")
}

# Keys: the public key must be a P-256 key, and the signing key its private half.
$publicKey = ([System.IO.File]::ReadAllText($PublicKeyPath)).Trim()
$pem = if ($SigningKeyPath) { [System.IO.File]::ReadAllText($SigningKeyPath) } else { $env:WOWGET_SIGNING_KEY }
if (-not $pem) { throw 'No signing key: pass -SigningKeyPath or set WOWGET_SIGNING_KEY.' }
$signer = [System.Security.Cryptography.ECDsa]::Create()
$verifier = [System.Security.Cryptography.ECDsa]::Create()
try {
    $signer.ImportFromPem($pem)
    try {
        $read = 0
        $verifier.ImportSubjectPublicKeyInfo([System.Convert]::FromBase64String($publicKey), [ref]$read)
    } catch {
        throw "$PublicKeyPath does not hold a base64 SubjectPublicKeyInfo public key; put the release public key there."
    }
    # install.ps1 imports the key as a NIST P-256 key blob.
    if ($verifier.ExportParameters($false).Curve.Oid.Value -ne '1.2.840.10045.3.1.7') { throw "$PublicKeyPath is not a NIST P-256 key." }
    $probe = [System.Security.Cryptography.SHA256]::HashData([byte[]](1, 2, 3))
    $format = [System.Security.Cryptography.DSASignatureFormat]::Rfc3279DerSequence
    if (-not $verifier.VerifyHash($probe, $signer.SignHash($probe, $format), $format)) {
        throw "The signing key does not belong to the public key in $PublicKeyPath; clients would refuse this release."
    }

    $files = [ordered]@{}
    $source = [System.IO.Path]::Combine($PSScriptRoot, 'Wowget')
    foreach ($path in ([System.IO.Directory]::GetFiles($source) | Sort-Object)) {
        $name = [System.IO.Path]::GetFileName($path)
        $text = [System.IO.File]::ReadAllText($path)
        if ($stamps.ContainsKey($name)) {
            $pattern, $replacement = $stamps[$name]
            # The value may already be the one in the source, so a missing line is found by matching.
            if ($text -notmatch $pattern) { throw "$name has no line matching $pattern to stamp." }
            $text = $text -replace $pattern, $replacement
        }
        $files["Wowget/$name"] = $text
    }
    $files['wowget.ps1'] = [System.IO.File]::ReadAllText([System.IO.Path]::Combine($PSScriptRoot, 'wowget.ps1'))
    $files['runtime.json'] = [System.IO.File]::ReadAllText([System.IO.Path]::Combine($PSScriptRoot, 'runtime.json'))
    $files['release-public-key.txt'] = "$publicKey`n"
    # cmd.exe expects CRLF line endings in batch files.
    $files['launchers/wowget.cmd'] = ([System.IO.File]::ReadAllText([System.IO.Path]::Combine($PSScriptRoot, 'launchers', 'wowget.cmd')) -replace "`r?`n", "`r`n")
    $files['launchers/wowget.sh'] = [System.IO.File]::ReadAllText([System.IO.Path]::Combine($PSScriptRoot, 'launchers', 'wowget.sh'))
    $files['LICENSE'] = [System.IO.File]::ReadAllText([System.IO.Path]::Combine($PSScriptRoot, '..', 'LICENSE'))
    $files['THIRD-PARTY-NOTICES.txt'] = "wowget's release zip contains no third-party code. The installers download PowerShell`n" +
    "from Microsoft's release (https://github.com/PowerShell/PowerShell), which is MIT licensed and carries`n" +
    "its own notices in its archive.`n"

    $registry = & $module {
        param($Path)
        $text = Read-WowgetText $Path
        [void](ConvertFrom-WowgetRegistryDoc (ConvertFrom-WowgetJson $text))
        return $text
    } $RegistryJson
    $files['registry.json'] = $registry

    [void][System.IO.Directory]::CreateDirectory($OutDir)
    $zipName = "wowget-$Version.zip"
    $zipPath = [System.IO.Path]::Combine($OutDir, $zipName)
    if ([System.IO.File]::Exists($zipPath)) { [System.IO.File]::Delete($zipPath) }
    $stream = [System.IO.File]::Create($zipPath)
    try {
        $zip = [System.IO.Compression.ZipArchive]::new($stream, [System.IO.Compression.ZipArchiveMode]::Create)
        try {
            foreach ($name in $files.Keys) {
                $entry = $zip.CreateEntry($name, [System.IO.Compression.CompressionLevel]::Optimal)
                $bytes = $utf8.GetBytes($files[$name])
                $out = $entry.Open()
                try { $out.Write($bytes, 0, $bytes.Length) } finally { $out.Dispose() }
            }
        } finally { $zip.Dispose() }
    } finally { $stream.Dispose() }

    $read = [System.IO.File]::OpenRead($zipPath)
    try { $hash = [System.Security.Cryptography.SHA256]::HashData($read) } finally { $read.Dispose() }
    $hex = [System.Convert]::ToHexString($hash).ToLowerInvariant()
    [System.IO.File]::WriteAllText("$zipPath.sha256", "$hex  $zipName`n", $utf8)
    [System.IO.File]::WriteAllBytes("$zipPath.sig", $signer.SignHash($hash, $format))

    $placeholders = [ordered]@{ '@WOWGET_RELEASE_PUBLIC_KEY@' = $publicKey; '@WOWGET_RELEASE_REPO@' = $ReleaseRepo; '@WOWGET_API_URL@' = $ServiceUrl }
    foreach ($installer in 'install.ps1', 'install.sh') {
        $text = [System.IO.File]::ReadAllText([System.IO.Path]::Combine($PSScriptRoot, $installer))
        foreach ($placeholder in $placeholders.Keys) {
            if (-not $text.Contains($placeholder)) { throw "$installer has no $placeholder to fill in." }
            $text = $text.Replace($placeholder, $placeholders[$placeholder])
        }
        [System.IO.File]::WriteAllText([System.IO.Path]::Combine($OutDir, $installer), $text, $utf8)
    }
    foreach ($uninstaller in 'uninstall.ps1', 'uninstall.sh') {
        [System.IO.File]::Copy([System.IO.Path]::Combine($PSScriptRoot, $uninstaller), [System.IO.Path]::Combine($OutDir, $uninstaller), $true)
    }
    Write-Output "Built $zipPath ($hex)"
} finally {
    $signer.Dispose()
    $verifier.Dispose()
}
