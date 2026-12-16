#requires -Version 7
param(
    [ValidateSet("Core", "Full")]
    [string]$Mode = "Core",
    [string]$SubjectPack = "junior-physics-answer"
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

. (Join-Path $PSScriptRoot "subject-pack-tooling.ps1")

$repoRoot = Resolve-Path (Join-Path $PSScriptRoot "..")
Set-Location $repoRoot

# The gate itself must fail closed on toolchain drift: npm only warns on the
# engines field, so a machine pinned to an older Node major would otherwise run
# every step silently out of contract after a plain git pull.
function Assert-NodeRuntime {
    $requiredNodeVersion = (Get-Content -LiteralPath (Join-Path $repoRoot ".node-version") -Raw).Trim()
    if ($requiredNodeVersion -notmatch '^\d+') {
        throw "The repo .node-version must start with a Node.js major version, got '$requiredNodeVersion'."
    }
    $requiredNodeMajor = $Matches[0]

    if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
        throw "Node.js is missing but the gate pins major $requiredNodeMajor; run scripts/setup-development.ps1 to install the pinned toolchain."
    }

    $nodeVersion = (& node --version | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) {
        throw "node --version failed; the local Node.js runtime is broken."
    }
    if ($nodeVersion -notmatch "^v$requiredNodeMajor\.") {
        throw ("Node.js {0}.x is required by .node-version but found {1}; run scripts/setup-development.ps1 to install the pinned toolchain." -f $requiredNodeMajor, $nodeVersion)
    }

    Write-Host ("Node runtime: {0} (required major {1})" -f $nodeVersion, $requiredNodeMajor)
}

Assert-NodeRuntime

$totalStopwatch = [Diagnostics.Stopwatch]::StartNew()
$executedSteps = [Collections.Generic.List[string]]::new()

function Invoke-GateStep {
    param(
        [Parameter(Mandatory = $true)][string]$Name,
        [Parameter(Mandatory = $true)][scriptblock]$Block,
        [Parameter(Mandatory = $true)][string]$FailureMessage
    )

    $stepStopwatch = [Diagnostics.Stopwatch]::StartNew()
    Write-Host ("[{0}] {1}" -f $Mode, $Name)
    # Every current block runs a native command, which refreshes $LASTEXITCODE;
    # a pure-PowerShell block would inherit the previous step's verdict, so
    # reset it before the block to keep the check step-local.
    $global:LASTEXITCODE = 0
    & $Block
    if ($LASTEXITCODE -ne 0) {
        throw $FailureMessage
    }
    $stepStopwatch.Stop()
    $executedSteps.Add(("{0} ({1:N2}s)" -f $Name, $stepStopwatch.Elapsed.TotalSeconds))
}

Write-Host ("Toolchain gate mode={0}; requestedSubjectPack={1}" -f $Mode, $SubjectPack)

Invoke-GateStep "assets" {
    # Direct node call, same rationale as the snapshot steps below: an npm
    # --prefix cold start costs 1-2s per gate run and the tool resolves its
    # repo root from its own location, so the npm layer buys nothing.
    & node (Join-Path $repoRoot "tools/rule-compiler/validate-assets.mjs")
} "Asset validation failed."

$subjectPacks = @(Get-SubjectPackMetadata -RepositoryRoot $repoRoot)
if ($subjectPacks.Count -eq 0) {
    throw "No subject pack manifests were found under prompts/."
}

# Validate an explicitly requested pack regardless of mode: in Full the
# selection is ignored on purpose, but a typo must fail loudly, not run all.
if (-not [string]::IsNullOrWhiteSpace($SubjectPack)) {
    $known = @($subjectPacks | Where-Object { $_.AssetId -eq $SubjectPack })
    if ($known.Count -eq 0) {
        throw ("Unknown subject pack: {0}" -f $SubjectPack)
    }
}

$selectedSubjectPacks = if ($Mode -eq "Full") {
    $subjectPacks
} else {
    @($subjectPacks | Where-Object { $_.AssetId -eq $SubjectPack })
}
if ($selectedSubjectPacks.Count -eq 0) {
    throw ("Unknown subject pack: {0}" -f $SubjectPack)
}

foreach ($selectedSubjectPack in $selectedSubjectPacks) {
    foreach ($profile in $selectedSubjectPack.Profiles) {
        $outputPath = Get-SubjectPackSnapshotOutputPath -SubjectPack $selectedSubjectPack -Profile $profile
        $relativeOutputPath = Get-RelativePath -BasePath $repoRoot -TargetPath $outputPath
        Invoke-GateStep ("snapshot:{0}/{1}" -f $selectedSubjectPack.AssetId, $profile) {
            # Direct node call: per-pack npm --prefix cold starts cost 1-2s each
            # and the snapshot writer resolves --out against the repo root, not
            # the process CWD, so the npm layer buys nothing here.
            & node (Join-Path $repoRoot "tools/rule-compiler/compile-snapshot.mjs") --subject-pack $selectedSubjectPack.AssetId --profile $profile --out $relativeOutputPath
        } ("Snapshot compilation failed for {0}/{1}." -f $selectedSubjectPack.AssetId, $profile)
    }
}

if ($Mode -eq "Full") {
    Invoke-GateStep "cross-subject" {
        & node (Join-Path $repoRoot "tools/rule-compiler/validate-cross-subject.mjs")
    } "Cross-subject validation failed."
    Invoke-GateStep "delivery-contract" {
        & node --test (Join-Path $repoRoot "tools/latex-renderer/validate-delivery-manifest.test.mjs") (Join-Path $repoRoot "tools/latex-renderer/delivery-portability.test.mjs")
    } "Delivery manifest contract tests failed."

    foreach ($selectedSubjectPack in $selectedSubjectPacks) {
        if (-not (Test-Path -LiteralPath $selectedSubjectPack.EvalDatasetPath)) {
            throw ("Eval dataset not found for {0}: {1}" -f $selectedSubjectPack.AssetId, $selectedSubjectPack.EvalDatasetPath)
        }
        Invoke-GateStep ("answer-eval:{0}" -f $selectedSubjectPack.AssetId) {
            & node (Join-Path $repoRoot "tools/latex-renderer/eval-answer-fixtures.mjs") --subject-pack $selectedSubjectPack.AssetId
        } ("Answer eval failed for {0}." -f $selectedSubjectPack.AssetId)
    }
}

$totalStopwatch.Stop()
Write-Host "Toolchain gate summary:"
Write-Host ("- mode: {0}" -f $Mode)
Write-Host ("- subject pack: {0}" -f $(if ($Mode -eq "Full") { "all" } else { $SubjectPack }))
Write-Host ("- executed: {0}" -f ($executedSteps -join "; "))
Write-Host ("- elapsed: {0:N2}s" -f $totalStopwatch.Elapsed.TotalSeconds)
Write-Host "Answer generation and layout toolchain check complete."
