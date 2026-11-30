#requires -Version 7
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$InputPptx,

    [Parameter(Mandatory = $true)]
    [string]$OutputPdf
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$resolvedInput = [System.IO.Path]::GetFullPath($InputPptx)
$resolvedOutput = [System.IO.Path]::GetFullPath($OutputPdf)

if (-not (Test-Path -LiteralPath $resolvedInput -PathType Leaf)) {
    throw "Input PPTX not found: $resolvedInput"
}

$outDir = Split-Path -Parent $resolvedOutput
if (-not [string]::IsNullOrWhiteSpace($outDir)) {
    New-Item -ItemType Directory -Path $outDir -Force | Out-Null
}

$ppt = $null
$pres = $null
try {
    $ppt = New-Object -ComObject PowerPoint.Application
    # WithWindow = 0 (msoFalse), ReadOnly = -1 (msoTrue)
    $pres = $ppt.Presentations.Open($resolvedInput, -1, 0, 0)
    # 32 = ppSaveAsPDF
    $pres.SaveAs($resolvedOutput, 32)
    Write-Output "PowerPoint COM verified: $($pres.Slides.Count) slides -> $resolvedOutput"
}
finally {
    if ($pres) {
        try { $pres.Close() } catch {}
        [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($pres)
    }
    if ($ppt) {
        try { $ppt.Quit() } catch {}
        [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($ppt)
    }
    [GC]::Collect()
    [GC]::WaitForPendingFinalizers()
}
