# The only network call site. Tests set $script:WowgetHttpFake to a script block that receives the
# request (Method, Uri, Headers, Body) and returns @{ StatusCode; Headers; Body }, or throws to simulate
# a connection failure; nothing then reaches the network. The fake's body still passes the byte limit.

$script:WowgetHttpFake = $null
$script:WowgetHttpClient = $null

# Byte limits on response bodies, counted while reading. API responses are JSON of a few KB; the
# archive limit covers addon zips and the PowerShell runtime archives self-update downloads.
$script:MaxApiResponseBytes = 16MB
$script:MaxDownloadBytes = 256MB
# Seconds to connect and receive the response headers, without data while reading the body, and for
# the whole request, body included.
$script:HttpConnectSeconds = 30
$script:HttpStallSeconds = 120
$script:HttpApiDeadlineSeconds = 300
$script:HttpDownloadDeadlineSeconds = 1800

function Get-WowgetUserAgent {
    $os = switch (Get-WowgetPlatform) { 'Windows' { 'windows' } 'MacOS' { 'macos' } default { 'linux' } }
    $arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()
    return "wowget/$script:WowgetVersion ($os-$arch)"
}

function ConvertTo-WowgetBytes {
    param($Body)
    if ($null -eq $Body) { return , [byte[]]@() }
    if ($Body -is [byte[]]) { return , $Body }
    return , [System.Text.Encoding]::UTF8.GetBytes([string]$Body)
}

# A byte count for messages: "16 MiB", "512 KiB", "100 bytes".
function Format-WowgetByteSize {
    param([Parameter(Mandatory)][long]$Bytes)
    if ($Bytes -ge 1MB -and $Bytes % 1MB -eq 0) { return "$($Bytes / 1MB) MiB" }
    if ($Bytes -ge 1KB -and $Bytes % 1KB -eq 0) { return "$($Bytes / 1KB) KiB" }
    return "$Bytes bytes"
}

function Get-WowgetHttpClient {
    if ($null -eq $script:WowgetHttpClient) {
        $handler = [System.Net.Http.SocketsHttpHandler]::new()
        $handler.AllowAutoRedirect = $false
        $handler.AutomaticDecompression = [System.Net.DecompressionMethods]::All
        $handler.ConnectTimeout = [System.TimeSpan]::FromSeconds($script:HttpConnectSeconds)
        $client = [System.Net.Http.HttpClient]::new($handler)
        # Each request gets its own deadline through a cancellation token.
        $client.Timeout = [System.Threading.Timeout]::InfiniteTimeSpan
        $script:WowgetHttpClient = $client
    }
    return $script:WowgetHttpClient
}

# The result of $Task. Waits in short slices, so Ctrl+C can stop the command in between.
function Wait-WowgetTask {
    param([Parameter(Mandatory)][System.Threading.Tasks.Task]$Task)
    while (-not $Task.Wait(200)) { }
    return $Task.Result
}

# Copies $Source to $Destination and returns the byte count. Throws a "network" error as soon as more
# than $MaxBytes have been read, whatever length the response declared. $Stall, a cancellation source
# behind $Token, is rearmed before each read.
function Copy-WowgetLimitedStream {
    param(
        [Parameter(Mandatory)][System.IO.Stream]$Source,
        [Parameter(Mandatory)][System.IO.Stream]$Destination,
        [Parameter(Mandatory)][long]$MaxBytes,
        [Parameter(Mandatory)][string]$What,
        [System.Threading.CancellationToken]$Token = [System.Threading.CancellationToken]::None,
        [System.Threading.CancellationTokenSource]$Stall = $null
    )
    $buffer = [byte[]]::new(81920)
    $total = 0L
    while ($true) {
        if ($Stall) { $Stall.CancelAfter([System.TimeSpan]::FromSeconds($script:HttpStallSeconds)) }
        $read = Wait-WowgetTask ($Source.ReadAsync($buffer, 0, $buffer.Length, $Token))
        if ($read -le 0) { return $total }
        $total += $read
        if ($total -gt $MaxBytes) { throw (New-WowgetError 'network' "$What failed: the response is larger than the limit of $(Format-WowgetByteSize $MaxBytes).") }
        $Destination.Write($buffer, 0, $read)
    }
}

function Assert-WowgetDeclaredLength {
    param($Length, [long]$MaxBytes, [string]$What)
    if ($null -ne $Length -and [long]$Length -gt $MaxBytes) {
        throw (New-WowgetError 'network' "$What failed: the response is $(Format-WowgetByteSize ([long]$Length)), more than the limit of $(Format-WowgetByteSize $MaxBytes).")
    }
}

# Reads the body into $OutFile, or into a byte array that is returned. A partly written $OutFile is
# deleted when reading fails.
function Read-WowgetBody {
    param(
        [Parameter(Mandatory)][System.IO.Stream]$Source,
        $OutFile,
        [long]$MaxBytes,
        [string]$What,
        [System.Threading.CancellationToken]$Token = [System.Threading.CancellationToken]::None,
        [System.Threading.CancellationTokenSource]$Stall = $null
    )
    $copy = @{ Source = $Source; MaxBytes = $MaxBytes; What = $What; Token = $Token; Stall = $Stall }
    if (-not $OutFile) {
        $memory = [System.IO.MemoryStream]::new()
        [void](Copy-WowgetLimitedStream @copy -Destination $memory)
        return , $memory.ToArray()
    }
    $file = [System.IO.File]::Create($OutFile)
    $ok = $false
    try {
        [void](Copy-WowgetLimitedStream @copy -Destination $file)
        $ok = $true
    } finally {
        $file.Dispose()
        if (-not $ok) { [void](Remove-WowgetBestEffort $OutFile) }
    }
    return $null
}

# Sends one request without following redirects. Returns StatusCode, Headers (a case-insensitive
# hashtable of strings) and Bytes (the body; $null when it went to $OutFile). A failure to connect or
# read, a body over $MaxBytes and a request past its deadline are "network" errors; any HTTP status is
# returned to the caller. $MaxBytes and the deadline default to the API limits, or to the download
# limits with $OutFile.
function Invoke-WowgetHttp {
    param(
        [string]$Method = 'GET',
        [Parameter(Mandatory)][string]$Uri,
        [hashtable]$Headers = @{},
        $Body = $null,
        $OutFile = $null,
        [long]$MaxBytes = 0
    )
    if ($MaxBytes -le 0) { $MaxBytes = if ($OutFile) { $script:MaxDownloadBytes } else { $script:MaxApiResponseBytes } }
    $sendHeaders = @{}
    foreach ($k in $Headers.Keys) { $sendHeaders[$k] = $Headers[$k] }
    $what = "$Method $Uri"
    $failure = { param($message) New-WowgetError 'network' "$what failed: $message" }

    if ($null -ne $script:WowgetHttpFake) {
        $request = [pscustomobject]@{ Method = $Method; Uri = $Uri; Headers = $sendHeaders; Body = $Body }
        try {
            $response = & $script:WowgetHttpFake $request
        } catch {
            throw (& $failure (Get-WowgetErrorMessage $_))
        }
        $responseHeaders = @{}
        $fake = [hashtable]$response
        if ($fake['Headers']) { foreach ($k in $fake['Headers'].Keys) { $responseHeaders[$k] = [string]$fake['Headers'][$k] } }
        Assert-WowgetDeclaredLength $responseHeaders['Content-Length'] $MaxBytes $what
        $source = $fake['Body']
        if ($source -isnot [System.IO.Stream]) { $source = [System.IO.MemoryStream]::new((ConvertTo-WowgetBytes $source)) }
        try {
            $bytes = Read-WowgetBody -Source $source -OutFile $OutFile -MaxBytes $MaxBytes -What $what
        } finally {
            $source.Dispose()
        }
        return [pscustomobject]@{ StatusCode = [int]$fake['StatusCode']; Headers = $responseHeaders; Bytes = $bytes }
    }

    $deadlineSeconds = if ($OutFile) { $script:HttpDownloadDeadlineSeconds } else { $script:HttpApiDeadlineSeconds }
    $deadline = [System.Threading.CancellationTokenSource]::new([System.TimeSpan]::FromSeconds($deadlineSeconds))
    $stall = [System.Threading.CancellationTokenSource]::new([System.TimeSpan]::FromSeconds($script:HttpConnectSeconds))
    $linked = [System.Threading.CancellationTokenSource]::CreateLinkedTokenSource($deadline.Token, $stall.Token)
    $request = $null
    $response = $null
    $stream = $null
    $reading = $false
    try {
        $request = [System.Net.Http.HttpRequestMessage]::new([System.Net.Http.HttpMethod]::new($Method), $Uri)
        [void]$request.Headers.TryAddWithoutValidation('User-Agent', (Get-WowgetUserAgent))
        foreach ($k in $sendHeaders.Keys) { [void]$request.Headers.TryAddWithoutValidation($k, [string]$sendHeaders[$k]) }
        if ($null -ne $Body) {
            $request.Content = [System.Net.Http.StringContent]::new([string]$Body, [System.Text.UTF8Encoding]::new($false), 'application/json')
        }
        $send = (Get-WowgetHttpClient).SendAsync($request, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead, $linked.Token)
        $response = Wait-WowgetTask $send
        $responseHeaders = @{}
        foreach ($h in @($response.Headers) + @($response.Content.Headers)) { $responseHeaders[$h.Key] = (@($h.Value) -join ', ') }
        Assert-WowgetDeclaredLength $response.Content.Headers.ContentLength $MaxBytes $what
        $reading = $true
        $stream = Wait-WowgetTask ($response.Content.ReadAsStreamAsync($linked.Token))
        $bytes = Read-WowgetBody -Source $stream -OutFile $OutFile -MaxBytes $MaxBytes -What $what -Token $linked.Token -Stall $stall
        return [pscustomobject]@{ StatusCode = [int]$response.StatusCode; Headers = $responseHeaders; Bytes = $bytes }
    } catch {
        if (Get-WowgetErrorCode $_) { throw }
        $message = if ($deadline.IsCancellationRequested) {
            "no complete response within $deadlineSeconds seconds."
        } elseif ($stall.IsCancellationRequested -and $reading) {
            "no data for $script:HttpStallSeconds seconds."
        } elseif ($stall.IsCancellationRequested) {
            "no response within $script:HttpConnectSeconds seconds."
        } else {
            $ex = Get-WowgetException $_
            while ($ex -is [System.AggregateException] -and $ex.InnerException) { $ex = $ex.InnerException }
            $ex.Message
        }
        throw (& $failure $message)
    } finally {
        # Stops a request that is still running, as after Ctrl+C.
        $linked.Cancel()
        if ($stream) { $stream.Dispose() }
        if ($response) { $response.Dispose() }
        if ($request) { $request.Dispose() }
        $linked.Dispose()
        $stall.Dispose()
        $deadline.Dispose()
    }
}

function Get-WowgetResponseText {
    param([Parameter(Mandatory)]$Response)
    if ($null -eq $Response.Bytes) { return '' }
    return [System.Text.Encoding]::UTF8.GetString($Response.Bytes)
}

# GETs $Url into $OutFile, following up to 5 redirects by hand. With $AllowedHosts every hop must be
# https on one of those hosts ("source" error otherwise); without, any http or https URL is followed.
# Returns the final response (its body is in $OutFile) and the URL it came from. $MaxBytes defaults to
# the archive limit.
function Invoke-WowgetDownload {
    param(
        [Parameter(Mandatory)][string]$Url,
        [Parameter(Mandatory)][string]$OutFile,
        [string[]]$AllowedHosts = $null,
        [hashtable]$Headers = @{},
        [long]$MaxBytes = 0
    )
    $current = [System.Uri]$Url
    for ($hop = 0; $hop -le 5; $hop++) {
        Assert-WowgetDownloadUrl $current $AllowedHosts
        $response = Invoke-WowgetHttp -Uri $current.AbsoluteUri -Headers $Headers -OutFile $OutFile -MaxBytes $MaxBytes
        $code = $response.StatusCode
        if ($code -ge 300 -and $code -lt 400 -and $code -ne 304) {
            $location = $response.Headers['Location']
            if (-not $location) { throw (New-WowgetError 'network' "GET $($current.AbsoluteUri) failed: HTTP $code without a Location header.") }
            $current = [System.Uri]::new($current, $location)
            continue
        }
        return [pscustomobject]@{ Response = $response; Url = $current.AbsoluteUri }
    }
    throw (New-WowgetError 'network' "GET $Url failed: more than 5 redirects.")
}

function Assert-WowgetDownloadUrl {
    param([Parameter(Mandatory)][System.Uri]$Uri, [string[]]$AllowedHosts)
    if ($null -eq $AllowedHosts) {
        if ($Uri.Scheme -ne 'https' -and $Uri.Scheme -ne 'http') {
            throw (New-WowgetError 'source' "Refusing to download $($Uri.AbsoluteUri): only http and https URLs are followed.")
        }
        return
    }
    if ($Uri.Scheme -ne 'https' -or $AllowedHosts -notcontains $Uri.Host) {
        throw (New-WowgetError 'source' "Refusing to download from $($Uri.Scheme)://$($Uri.Host): not an allowed download host.")
    }
}
