# dsh-cu-lens resident OCR server (Windows.Media.Ocr / WinRT), PowerShell 5.1.
# Fast path: decode the image directly with BitmapDecoder (no System.Drawing PNG round-trip),
# build response JSON with StringBuilder (no per-word PSObject / ConvertTo-Json),
# cache OcrEngine instances per language.
# Protocol (line-JSON over stdin/stdout, UTF-8 no BOM):
#   {"id":1,"op":"hello"} -> {"id":1,"ok":true,"engine_lang":...,"langs":[...],"max_dimension":N,"pid":N}
#   {"id":2,"op":"ocr","path":"...","lang":"zh-Hans-CN"} -> {"id":2,"ok":true,"lines":[...],...}
#   {"id":3,"op":"shutdown"} -> {"id":3,"ok":true} then exits.
# ASCII-only source on purpose (Windows PowerShell 5.1 reads BOM-less .ps1 with ANSI).

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)

function Write-JsonLine([string]$json) {
    [Console]::Out.WriteLine($json)
    [Console]::Out.Flush()
}

function Get-UtcStamp {
    return [DateTime]::UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ")
}

Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime]

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and
    $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]
if ($null -eq $asTaskGeneric) {
    [Console]::Error.WriteLine("cu-lens-ocr: AsTask(IAsyncOperation<T>) not found")
    exit 2
}

function Await($WinRtTask, $ResultType) {
    $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
    $netTask = $asTask.Invoke($null, @($WinRtTask))
    $netTask.Wait(-1) | Out-Null
    $netTask.Result
}

$maxDim = [Windows.Media.Ocr.OcrEngine]::MaxImageDimension

$langTags = @()
try {
    foreach ($langObj in [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages) {
        $langTags += [string]$langObj.LanguageTag
    }
} catch {
    [Console]::Error.WriteLine("cu-lens-ocr: enumerate languages failed: " + $_.Exception.Message)
}

$engineCache = @{}
$defaultLang = ""
try {
    $probeEngine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
    if ($null -ne $probeEngine) {
        $defaultLang = [string]$probeEngine.RecognizerLanguage.LanguageTag
        $engineCache["__default__"] = $probeEngine
    }
} catch {
    [Console]::Error.WriteLine("cu-lens-ocr: default engine failed: " + $_.Exception.Message)
}

function Get-OcrEngine([string]$requested) {
    if ([string]::IsNullOrWhiteSpace($requested)) {
        $cached = $engineCache["__default__"]
        if ($null -ne $cached) { return $cached }
        $eng = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
        if ($null -eq $eng) { throw "no OCR engine for user profile languages" }
        $engineCache["__default__"] = $eng
        return $eng
    }
    $key = $requested.Trim()
    $cached = $engineCache[$key]
    if ($null -ne $cached) { return $cached }
    $language = New-Object Windows.Globalization.Language $key
    $eng = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($language)
    if ($null -eq $eng) { throw ("no OCR engine installed for language: " + $key) }
    $engineCache[$key] = $eng
    return $eng
}

function Escape-Json([string]$text) {
    if ($null -eq $text) { return "" }
    return $text.Replace('\', '\\').Replace('"', '\"').Replace("`r", '\r').Replace("`n", '\n').Replace("`t", '\t')
}

function Invoke-OcrRequest([object]$req) {
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $path = ""
    if ($null -ne $req.path) { $path = [string]$req.path }
    if ([string]::IsNullOrWhiteSpace($path)) { throw "path is required" }
    if (-not [System.IO.File]::Exists($path)) { throw ("file not found: " + $path) }

    $requested = ""
    if ($null -ne $req.lang) { $requested = ([string]$req.lang).Trim() }

    $fs = $null
    $ras = $null
    $softwareBitmap = $null
    $decoder = $null
    try {
        $origW = 0
        $origH = 0
        $scale = 1.0
        $fs = [System.IO.File]::OpenRead($path)
        $ras = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($fs)
        $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($ras)) ([Windows.Graphics.Imaging.BitmapDecoder])
        $origW = [int]$decoder.PixelWidth
        $origH = [int]$decoder.PixelHeight
        if ($origW -lt 1 -or $origH -lt 1) { throw "empty image" }

        if ($origW -gt $maxDim -or $origH -gt $maxDim) {
            $scale = [Math]::Min([double]$maxDim / [double]$origW, [double]$maxDim / [double]$origH)
            $nw = [int][Math]::Floor($origW * $scale)
            $nh = [int][Math]::Floor($origH * $scale)
            if ($nw -lt 1) { $nw = 1 }
            if ($nh -lt 1) { $nh = 1 }
            $transform = New-Object Windows.Graphics.Imaging.BitmapTransform
            $transform.ScaledWidth = [uint32]$nw
            $transform.ScaledHeight = [uint32]$nh
            $softwareBitmap = Await ($decoder.GetSoftwareBitmapAsync(
                [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8,
                [Windows.Graphics.Imaging.BitmapAlphaMode]::Premultiplied,
                $transform,
                [Windows.Graphics.Imaging.ExifOrientationMode]::IgnoreExifOrientation,
                [Windows.Graphics.Imaging.ColorManagementMode]::DoNotColorManage
            )) ([Windows.Graphics.Imaging.SoftwareBitmap])
        } else {
            $softwareBitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
        }

        $engine = Get-OcrEngine $requested
        $engineLang = [string]$engine.RecognizerLanguage.LanguageTag

        $ocrWatch = [System.Diagnostics.Stopwatch]::StartNew()
        $result = Await ($engine.RecognizeAsync($softwareBitmap)) ([Windows.Media.Ocr.OcrResult])
        $ocrWatch.Stop()
        $ocrMs = [int]$ocrWatch.ElapsedMilliseconds

        $inv = 1.0 / $scale
        $sb = [System.Text.StringBuilder]::new(32768)
        [void]$sb.Append('{"id":').Append($req.id).Append(',"ok":true,"lines":[')
        $firstLine = $true
        $lineCount = 0
        foreach ($line in $result.Lines) {
            $wsb = [System.Text.StringBuilder]::new(512)
            $firstWord = $true
            $minX = 1e18
            $minY = 1e18
            $maxX = -1e18
            $maxY = -1e18
            foreach ($word in $line.Words) {
                $r = $word.BoundingRect
                $wx = [Math]::Round($r.X * $inv, 1)
                $wy = [Math]::Round($r.Y * $inv, 1)
                $ww = [Math]::Round($r.Width * $inv, 1)
                $wh = [Math]::Round($r.Height * $inv, 1)
                if ($wx -lt $minX) { $minX = $wx }
                if ($wy -lt $minY) { $minY = $wy }
                if (($wx + $ww) -gt $maxX) { $maxX = $wx + $ww }
                if (($wy + $wh) -gt $maxY) { $maxY = $wy + $wh }
                if (-not $firstWord) { [void]$wsb.Append(',') }
                $firstWord = $false
                [void]$wsb.Append('{"text":"').Append((Escape-Json ([string]$word.Text))).Append('","x":').Append($wx).Append(',"y":').Append($wy).Append(',"w":').Append($ww).Append(',"h":').Append($wh).Append('}')
            }
            if ($firstWord) { continue }
            if (-not $firstLine) { [void]$sb.Append(',') }
            $firstLine = $false
            $lineCount += 1
            [void]$sb.Append('{"text":"').Append((Escape-Json ([string]$line.Text))).Append('","x":').Append([Math]::Round($minX, 1)).Append(',"y":').Append([Math]::Round($minY, 1)).Append(',"w":').Append([Math]::Round($maxX - $minX, 1)).Append(',"h":').Append([Math]::Round($maxY - $minY, 1)).Append(',"words":[').Append($wsb.ToString()).Append(']}')
        }
        [void]$sb.Append('],"line_count":').Append($lineCount)
        [void]$sb.Append(',"engine_lang":"').Append((Escape-Json $engineLang)).Append('"')
        [void]$sb.Append(',"requested_lang":"').Append((Escape-Json $requested)).Append('"')
        [void]$sb.Append(',"scale":').Append([Math]::Round($scale, 6))
        [void]$sb.Append(',"width":').Append($origW)
        [void]$sb.Append(',"height":').Append($origH)
        [void]$sb.Append(',"ocr_ms":').Append($ocrMs)
        [void]$sb.Append(',"ms":').Append([int]$sw.ElapsedMilliseconds)
        [void]$sb.Append(',"finished":"').Append((Get-UtcStamp)).Append('"}')
        return $sb.ToString()
    } finally {
        if ($null -ne $softwareBitmap) { try { $softwareBitmap.Dispose() } catch {} }
        if ($null -ne $ras) { try { $ras.Dispose() } catch {} }
        if ($null -ne $fs) { try { $fs.Dispose() } catch {} }
    }
}

[Console]::Error.WriteLine("cu-lens-ocr: ready (max_dimension=" + $maxDim + ", langs=" + ($langTags -join ",") + ")")

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    if ([string]::IsNullOrWhiteSpace($line)) { continue }

    $req = $null
    $id = $null
    try {
        $req = $line | ConvertFrom-Json
        if ($null -ne $req.id) { $id = $req.id }
        $op = "ocr"
        if ($null -ne $req.op) {
            $opText = ([string]$req.op).Trim().ToLowerInvariant()
            if ($opText -ne "") { $op = $opText }
        }
        if ($op -eq "shutdown") {
            Write-JsonLine ('{"id":' + $id + ',"ok":true}')
            return
        }
        if ($op -eq "hello") {
            $engineLang = $defaultLang
            if ($engineLang -eq "") {
                $probe = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
                if ($null -ne $probe) { $engineLang = [string]$probe.RecognizerLanguage.LanguageTag }
            }
            $langsJson = ($langTags | ForEach-Object { '"' + (Escape-Json $_) + '"' }) -join ','
            Write-JsonLine ('{"id":' + $id + ',"ok":true,"engine_lang":"' + (Escape-Json $engineLang) + '","langs":[' + $langsJson + '],"max_dimension":' + $maxDim + ',"pid":' + $PID + '}')
            continue
        }
        if ($op -eq "ocr") {
            Write-JsonLine (Invoke-OcrRequest $req)
            continue
        }
        throw ("unknown op: " + $op)
    } catch {
        $message = $_.Exception.Message
        if ([string]::IsNullOrWhiteSpace($message)) { $message = "unknown error" }
        Write-JsonLine ('{"id":' + $id + ',"ok":false,"error":"' + (Escape-Json $message) + '","finished":"' + (Get-UtcStamp) + '"}')
    }
}
