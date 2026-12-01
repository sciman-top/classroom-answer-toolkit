#requires -Version 7
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$InputDocx,

    [Parameter(Mandatory = $true)]
    [string]$OutputPdf
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$resolvedInput = [System.IO.Path]::GetFullPath($InputDocx)
$resolvedOutput = [System.IO.Path]::GetFullPath($OutputPdf)

if (-not (Test-Path -LiteralPath $resolvedInput -PathType Leaf)) {
    throw "Input DOCX not found: $resolvedInput"
}

$outputDir = Split-Path -Parent $resolvedOutput
if (-not [string]::IsNullOrWhiteSpace($outputDir)) {
    New-Item -ItemType Directory -Path $outputDir -Force | Out-Null
}

# Prefer LibreOffice headless when installed; fall back to local Microsoft Word COM on Windows.
$soffice = Get-Command "soffice" -ErrorAction SilentlyContinue
if (-not $soffice -and (Test-Path -LiteralPath "C:\Program Files\LibreOffice\program\soffice.exe" -PathType Leaf)) {
    $soffice = Get-Item -LiteralPath "C:\Program Files\LibreOffice\program\soffice.exe"
}

if ($soffice) {
    $sofficePath = if ($soffice.PSObject.Properties["Source"]) { $soffice.Source } else { $soffice.FullName }
    $tempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("classroom-lo-" + [guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Path $tempDir -Force | Out-Null
    try {
        & $sofficePath --headless --convert-to pdf --outdir $tempDir $resolvedInput | Out-Null
        $expectedPdf = Join-Path $tempDir ([System.IO.Path]::GetFileNameWithoutExtension($resolvedInput) + ".pdf")
        if (-not (Test-Path -LiteralPath $expectedPdf -PathType Leaf)) {
            throw "LibreOffice did not produce expected PDF: $expectedPdf"
        }
        Copy-Item -LiteralPath $expectedPdf -Destination $resolvedOutput -Force
        Write-Output $resolvedOutput
        return
    }
    finally {
        Remove-Item -LiteralPath $tempDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

$word = $null
$doc = $null
try {
    $word = New-Object -ComObject Word.Application
    $word.Visible = $false
    $word.DisplayAlerts = 0
    $doc = $word.Documents.Open($resolvedInput, $false, $true)
    # 17 = wdExportFormatPDF
    $doc.ExportAsFixedFormat($resolvedOutput, 17)
    Write-Output $resolvedOutput
}
finally {
    if ($doc) {
        try { $doc.Close($false) } catch {}
        [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($doc)
    }
    if ($word) {
        try { $word.Quit($false) } catch {}
        [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($word)
    }
    [GC]::Collect()
    [GC]::WaitForPendingFinalizers()
}
