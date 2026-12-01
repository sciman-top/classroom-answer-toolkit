#requires -Version 7
param(
    [Parameter(Mandatory = $true)][ValidatePattern('^\d+\.\d+\.\d+$')][string]$Version,
    [ValidatePattern('^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$')][string]$WorkspaceContract = "2",
    [string]$OutputDirectory = "artifacts\deliveries",
    [string]$IsccPath = "",
    [string]$PwshRoot = "",
    [string]$SigningCertificateThumbprint = "",
    [string]$TimestampServer = "http://timestamp.digicert.com",
    [switch]$SkipPublish,
    [switch]$AllowUnsignedCandidate # Compatibility alias; unsigned packages are now the default.
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot "transfer-common.ps1")

$repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot ".."))
$outputParent = Resolve-TransferPath -PathValue $OutputDirectory -BasePath $repoRoot
$outputRoot = Join-Path $outputParent $Version
$stableRoot = Join-Path $outputRoot "installer/stable"
$portableRoot = Join-Path $outputRoot "portable"
$sourceRoot = Join-Path $outputRoot "source"
$publishRoot = Join-Path $repoRoot "artifacts/work/publish/ClassroomToolkit.App"
$smokeReportPath = Join-Path $repoRoot "artifacts/work/publish/verification/ClassroomToolkit.App.smoke-report.json"
$dependencyPath = Join-Path $PSScriptRoot "installer/runtime-dependencies.json"
$innoSourcePath = Join-Path $PSScriptRoot "installer/ClassroomToolkit.iss"
$workRoot = Join-Path ([IO.Path]::GetTempPath()) ("ClassroomToolkit-ordinary-package-{0}" -f [Guid]::NewGuid().ToString("N"))
$stageRoot = Join-Path $workRoot "runtime"
$nodeExtractRoot = Join-Path $workRoot "node"
$currentCommit = ((& git -C $repoRoot rev-parse HEAD 2>$null | Out-String).Trim())

function Resolve-IsccPath {
    param([string]$RequestedPath)

    if (-not [string]::IsNullOrWhiteSpace($RequestedPath)) {
        $resolved = [IO.Path]::GetFullPath($RequestedPath)
        if (-not (Test-Path -LiteralPath $resolved -PathType Leaf)) {
            throw "Inno Setup compiler was not found: $resolved"
        }
        return $resolved
    }

    $command = Get-Command "ISCC.exe" -ErrorAction SilentlyContinue
    if ($command) {
        return $command.Source
    }

    # Join-Path throws ParameterBindingValidationException on a null base, so
    # empty environment variables (32-bit Windows, sanitized CI) must be
    # filtered before building candidates, not after.
    $candidates = @(
        $env:LOCALAPPDATA,
        $env:ProgramFiles,
        ${env:ProgramFiles(x86)}
    ) | Where-Object { -not [string]::IsNullOrEmpty($_) } | ForEach-Object {
        Join-Path $_ "Inno Setup 6/ISCC.exe"
    }
    $match = $candidates | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) } | Select-Object -First 1
    if (-not $match) {
        throw "Inno Setup 6 compiler was not found. Install JRSoftware.InnoSetup or pass -IsccPath."
    }
    return [IO.Path]::GetFullPath($match)
}

function Invoke-ApprovedNodeDownload {
    param(
        [Parameter(Mandatory = $true)][uri]$UriValue,
        [Parameter(Mandatory = $true)][string]$TargetPath,
        [Parameter(Mandatory = $true)][long]$ExactBytes
    )
    $handler = [Net.Http.HttpClientHandler]::new()
    $handler.AllowAutoRedirect = $false
    $client = [Net.Http.HttpClient]::new($handler)
    $deadline = [Threading.CancellationTokenSource]::new([TimeSpan]::FromSeconds(300))
    $created = $false
    try {
        $current = $UriValue
        for ($hop = 0; $hop -le 5; $hop++) {
            if ($current.Scheme -ne "https" -or $current.Host.ToLowerInvariant() -ne "nodejs.org") {
                throw "Node runtime download redirect escaped nodejs.org: $current"
            }
            $response = $client.GetAsync($current, [Net.Http.HttpCompletionOption]::ResponseHeadersRead, $deadline.Token).GetAwaiter().GetResult()
            if ($response.StatusCode -in @([Net.HttpStatusCode]::MovedPermanently, [Net.HttpStatusCode]::Found, [Net.HttpStatusCode]::SeeOther, [Net.HttpStatusCode]::TemporaryRedirect, [Net.HttpStatusCode]::PermanentRedirect)) {
                if ($hop -ge 5 -or $null -eq $response.Headers.Location) { throw "Too many or invalid Node runtime redirects." }
                $current = if ($response.Headers.Location.IsAbsoluteUri) { $response.Headers.Location } else { [uri]::new($current, $response.Headers.Location) }
                continue
            }
            [void]$response.EnsureSuccessStatusCode()
            if ($null -ne $response.Content.Headers.ContentLength -and $response.Content.Headers.ContentLength -ne $ExactBytes) { throw "Node runtime Content-Length mismatch." }
            $source = $response.Content.ReadAsStreamAsync($deadline.Token).GetAwaiter().GetResult()
            $destination = [IO.File]::Open($TargetPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
            $created = $true
            $buffer = [byte[]]::new(131072)
            [long]$total = 0
            while (($read = $source.ReadAsync($buffer, 0, $buffer.Length, $deadline.Token).GetAwaiter().GetResult()) -gt 0) {
                $total += $read
                if ($total -gt $ExactBytes) { throw "Node runtime exceeds expected size." }
                $destination.Write($buffer, 0, $read)
            }
            $destination.Dispose()
            if ($total -ne $ExactBytes) { throw "Node runtime byte length mismatch. expected=$ExactBytes actual=$total" }
            return
        }
        throw "Node runtime redirect limit exceeded."
    }
    catch {
        if ($created) { Remove-Item -LiteralPath $TargetPath -Force -ErrorAction SilentlyContinue }
        throw
    }
    finally {
        $deadline.Dispose(); $client.Dispose(); $handler.Dispose()
    }
}

function Write-RuntimeManifest {
    param(
        [Parameter(Mandatory = $true)][ValidateSet("installer", "portable")][string]$DistributionMode,
        $Certificate
    )

    $manifest = [ordered]@{
        schemaVersion = "1.0"
        kind = "classroom-toolkit-runtime"
        version = $Version
        sourceCommit = $currentCommit
        workspaceContract = $WorkspaceContract
        distributionMode = $DistributionMode
        publisherThumbprint = if ($Certificate) { $Certificate.Thumbprint } else { $null }
        runtime = [ordered]@{
            nodeVersion = [string]$dependencies.node.version
            nodeArchiveSha256 = [string]$dependencies.node.sha256
            powershellVersion = $pwshVersion
            powershellExeSha256 = $pwshExeHash
            browser = "installed Microsoft Edge or Google Chrome"
        }
        capabilities = @(
            "launch without Git, PowerShell, .NET SDK or system Node.js",
            "validate and render answer Markdown",
            "write PDF, review images, snapshot and delivery manifest"
        )
    }
    Write-JsonFileAtomic -PathValue (Join-Path $stageRoot "runtime-manifest.json") -Value $manifest
}

function Get-CodeSigningCertificate {
    if ([string]::IsNullOrWhiteSpace($SigningCertificateThumbprint)) {
        return $null
    }

    $thumbprint = $SigningCertificateThumbprint.Replace(" ", "").ToUpperInvariant()
    $certificate = @(Get-ChildItem Cert:\CurrentUser\My, Cert:\LocalMachine\My -CodeSigningCert -ErrorAction SilentlyContinue |
        Where-Object { $_.Thumbprint -eq $thumbprint -and $_.HasPrivateKey }) | Select-Object -First 1
    if (-not $certificate) {
        throw "Code-signing certificate with private key was not found: $thumbprint"
    }
    if ($certificate.NotAfter -le [DateTime]::UtcNow) {
        throw "Code-signing certificate is expired: $thumbprint"
    }
    return $certificate
}

function Sign-And-Verify {
    param(
        [Parameter(Mandatory = $true)][string]$PathValue,
        $Certificate
    )

    if ($Certificate) {
        $signature = Set-AuthenticodeSignature -LiteralPath $PathValue -Certificate $Certificate -HashAlgorithm SHA256 -TimestampServer $TimestampServer
        if ($signature.Status -ne [Management.Automation.SignatureStatus]::Valid) {
            throw "Authenticode signing failed for ${PathValue}: $($signature.Status) $($signature.StatusMessage)"
        }
    }

    $verified = Get-AuthenticodeSignature -LiteralPath $PathValue
    if ($verified.Status -ne [Management.Automation.SignatureStatus]::NotSigned -and
        $verified.Status -ne [Management.Automation.SignatureStatus]::Valid) {
        throw "Authenticode signature inspection failed for ${PathValue}: $($verified.Status) $($verified.StatusMessage)"
    }
    return $verified
}

if (-not (Test-Path -LiteralPath $dependencyPath -PathType Leaf)) {
    throw "Runtime dependency manifest was not found: $dependencyPath"
}
$dependencies = Get-Content -LiteralPath $dependencyPath -Raw -Encoding utf8 | ConvertFrom-Json
if ([string]$dependencies.schemaVersion -ne "1.0") {
    throw "Unsupported runtime dependency manifest."
}

$projectPath = Join-Path $repoRoot "src/ClassroomToolkit.App/ClassroomToolkit.App.csproj"
[xml]$project = Get-Content -LiteralPath $projectPath -Raw -Encoding utf8
$versionNode = $project.SelectSingleNode("/Project/PropertyGroup/Version")
if (-not $versionNode) {
    throw "Project file is missing a Version property: $projectPath"
}
$projectVersion = [string]$versionNode.InnerText
if ($projectVersion -ne $Version) {
    throw "Release version $Version does not match the source project version $projectVersion."
}
if ([string]::IsNullOrWhiteSpace($currentCommit)) {
    throw "Unable to resolve the current source commit."
}
$certificate = Get-CodeSigningCertificate
if (-not [string]::IsNullOrWhiteSpace((& git -C $repoRoot status --porcelain --untracked-files=all | Out-String).Trim())) {
    throw "Ordinary-user packaging requires a clean working tree."
}

$resolvedIsccPath = Resolve-IsccPath -RequestedPath $IsccPath

[IO.Directory]::CreateDirectory($stageRoot) | Out-Null
[IO.Directory]::CreateDirectory($stableRoot) | Out-Null
[IO.Directory]::CreateDirectory($portableRoot) | Out-Null
[IO.Directory]::CreateDirectory($sourceRoot) | Out-Null

try {
    if (-not $SkipPublish) {
        # A .ps1 invoked with & never sets $LASTEXITCODE; publish-app fails via
        # throw, which Stop preference propagates.
        & (Join-Path $repoRoot "scripts/publish-app.ps1") -RuntimeIdentifier "win-x64" -Version $Version -SelfContained
    }
    if (-not (Test-Path -LiteralPath $publishRoot -PathType Container)) {
        throw "Published application directory was not found: $publishRoot"
    }
    if (-not (Test-Path -LiteralPath $smokeReportPath -PathType Leaf)) {
        throw "Published application smoke report was not found: $smokeReportPath"
    }
    Assert-PublishReceipt -PublishDirectory $publishRoot -ReportPath $smokeReportPath -ExpectedCommit $currentCommit

    Copy-Item -Path (Join-Path $publishRoot "*") -Destination $stageRoot -Recurse -Force
    # Self-contained redistribution ships the .NET/desktop runtime, so the
    # runtime license files must travel with it — THIRD_PARTY_NOTICES.md in the
    # same package promises exactly that (review 2026-10).
    Copy-PublishNotices -DestinationDirectory $stageRoot -IncludeRuntimeLicenses
    # The WPF live-workflow entrypoint executes the same repository PowerShell
    # main chain. Only its explicit closure is staged; copying the whole dev
    # script directory would ship packaging helpers and ignored files.
    $stageScriptsRoot = Join-Path $stageRoot "scripts"
    [IO.Directory]::CreateDirectory($stageScriptsRoot) | Out-Null
    foreach ($scriptFile in @(
            "run-live-answer-workflow.ps1",
            "subject-pack-tooling.ps1",
            "transfer-common.ps1"
        )) {
        Copy-Item -LiteralPath (Join-Path $repoRoot "scripts/$scriptFile") -Destination (Join-Path $stageScriptsRoot $scriptFile) -Force
    }
    Copy-Item -LiteralPath (Join-Path $repoRoot "prompts") -Destination (Join-Path $stageRoot "prompts") -Recurse -Force
    # The teacher's only setup step is filling their own key into this seeded
    # template (the app health card points at it). The installer copies it with
    # onlyifdoesntexist so an upgrade or repair never overwrites a configured
    # .env; see installer/ClassroomToolkit.iss.
    Copy-Item -LiteralPath (Join-Path $repoRoot ".env.example") -Destination (Join-Path $stageRoot ".env") -Force
    if (Test-Path -LiteralPath (Join-Path $repoRoot ".snapshot-cache") -PathType Container) {
        Copy-Item -LiteralPath (Join-Path $repoRoot ".snapshot-cache") -Destination (Join-Path $stageRoot ".snapshot-cache") -Recurse -Force
    }
    foreach ($evalResult in Get-ChildItem -LiteralPath (Join-Path $repoRoot "eval") -File -Filter "latest.json" -Recurse) {
        $relativeEvalPath = [IO.Path]::GetRelativePath($repoRoot, $evalResult.FullName)
        $targetEvalPath = Join-Path $stageRoot $relativeEvalPath
        [IO.Directory]::CreateDirectory((Split-Path -Parent $targetEvalPath)) | Out-Null
        Copy-Item -LiteralPath $evalResult.FullName -Destination $targetEvalPath -Force
    }
    [IO.Directory]::CreateDirectory((Join-Path $stageRoot "tools")) | Out-Null
    foreach ($toolName in @("ai-gateway", "latex-renderer", "rule-compiler", "spec-assembler")) {
        Copy-Item -LiteralPath (Join-Path $repoRoot "tools/$toolName") -Destination (Join-Path $stageRoot "tools/$toolName") -Recurse -Force
    }
    foreach ($sharedFile in @("atomic-write.mjs", "safe-remove.mjs", "shared.mjs")) {
        Copy-Item -LiteralPath (Join-Path $repoRoot "tools/$sharedFile") -Destination (Join-Path $stageRoot "tools/$sharedFile") -Force
    }
    Get-ChildItem -LiteralPath (Join-Path $stageRoot "tools") -Directory -Filter "node_modules" -Recurse -ErrorAction SilentlyContinue |
        Remove-Item -Recurse -Force
    Get-ChildItem -LiteralPath (Join-Path $stageRoot "tools") -File -Filter "*.test.mjs" -Recurse |
        Remove-Item -Force

    foreach ($toolName in @("ai-gateway", "latex-renderer")) {
        Invoke-CheckedNative -FileName "npm" -Arguments @("--prefix", (Join-Path $stageRoot "tools/$toolName"), "ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund") -WorkingDirectory $stageRoot -FailureMessage "Unable to restore packaged $toolName dependencies."
    }

    $nodeArchivePath = Join-Path $workRoot "node-runtime.zip"
    $nodeArchiveUri = [uri]([string]$dependencies.node.archiveUrl)
    # The pinned hash lives in this repository, so a redirect off the official
    # distribution host would let a substituted archive fail only by accident.
    if ($nodeArchiveUri.Scheme -ne "https" -or $nodeArchiveUri.Host.ToLowerInvariant() -ne "nodejs.org") {
        throw "Node runtime archive must come from the official HTTPS host nodejs.org: $nodeArchiveUri"
    }
    Invoke-ApprovedNodeDownload -UriValue $nodeArchiveUri -TargetPath $nodeArchivePath -ExactBytes ([int64]$dependencies.node.expectedBytes)
    $nodeHash = Get-FileSha256 -PathValue $nodeArchivePath
    if ($nodeHash -ne ([string]$dependencies.node.sha256).ToLowerInvariant()) {
        throw "Node runtime archive SHA-256 mismatch. Expected $($dependencies.node.sha256), got $nodeHash."
    }
    # The WPF live-workflow entrypoint and its release scripts execute pwsh.
    # Bundle PowerShell 7 plus Modules; ordinary teacher PCs may not have it.
    # The Store (MSIX) edition lives under WindowsApps, where package ACLs
    # block copying its files into the bundle, so resolve a classic MSI
    # install (or an explicit -PwshRoot, e.g. an extracted portable zip) and
    # reject the alias with an actionable error.
    $pwshSource = $null
    if (-not [string]::IsNullOrWhiteSpace($PwshRoot)) {
        $candidate = Join-Path ([IO.Path]::GetFullPath($PwshRoot)) "pwsh.exe"
        if (-not (Test-Path -LiteralPath $candidate -PathType Leaf)) {
            throw "-PwshRoot does not contain pwsh.exe: $PwshRoot"
        }
        $pwshSource = $candidate
    }
    if (-not $pwshSource) {
        foreach ($classicRoot in @(
                $env:ProgramFiles,
                ${env:ProgramFiles(x86)}
            ) | Where-Object { -not [string]::IsNullOrEmpty($_) }) {
            $candidate = Join-Path $classicRoot "PowerShell/7/pwsh.exe"
            if (Test-Path -LiteralPath $candidate -PathType Leaf) {
                $pwshSource = $candidate
                break
            }
        }
    }
    if (-not $pwshSource) {
        # Under Set-StrictMode an empty pipeline still yields $null; accessing
        # .Source on it throws before the actionable error below can be raised.
        $resolvedPwsh = Get-Command pwsh -CommandType Application -ErrorAction SilentlyContinue |
            Select-Object -First 1 -ExpandProperty Source -ErrorAction SilentlyContinue
        if ($resolvedPwsh -and $resolvedPwsh -notlike "*\WindowsApps\*") {
            $pwshSource = $resolvedPwsh
        }
    }
    if (-not $pwshSource) {
        throw "Bundling PowerShell requires a classic (MSI) PowerShell 7 install or -PwshRoot; the Microsoft Store edition under WindowsApps cannot be copied. Install with 'winget install --id Microsoft.PowerShell --exact' or pass -PwshRoot pointing at an extracted PowerShell win-x64 zip."
    }
    $pwshSourceRoot = Split-Path -Parent $pwshSource
    $bundledPwshRoot = Join-Path $stageRoot "runtime/pwsh"
    [IO.Directory]::CreateDirectory($bundledPwshRoot) | Out-Null
    Get-ChildItem -LiteralPath $pwshSourceRoot -File |
        Copy-Item -Destination $bundledPwshRoot -Force
    foreach ($rootDirectory in @("Modules", "en-US")) {
        $sourceDirectory = Join-Path $pwshSourceRoot $rootDirectory
        if (Test-Path -LiteralPath $sourceDirectory -PathType Container) {
            Copy-Item -LiteralPath $sourceDirectory -Destination $bundledPwshRoot -Recurse -Force
        }
    }
    # Record the bundled binary's own version: the running pwsh may be a
    # different edition with a different version than the MSI copy. Some
    # distributions append a suffix to ProductVersion ("7.6.9 SHA: ...");
    # keep the leading numeric version only.
    $bundledPwshExe = Join-Path $bundledPwshRoot "pwsh.exe"
    $pwshVersion = (((Get-Item -LiteralPath $bundledPwshExe).VersionInfo.ProductVersion) -split '\s')[0]
    if ([string]::IsNullOrWhiteSpace($pwshVersion)) {
        $pwshVersion = (((Get-Item -LiteralPath $bundledPwshExe).VersionInfo.FileVersion) -split '\s')[0]
    }
    if ($pwshVersion -notmatch '^[7-9]\.') {
        throw "Bundled PowerShell is not version 7+: $pwshVersion"
    }
    $pwshExeHash = Get-FileSha256 -PathValue $bundledPwshExe
    Expand-Archive -LiteralPath $nodeArchivePath -DestinationPath $nodeExtractRoot -Force
    $nodeDistributionRoot = Get-ChildItem -LiteralPath $nodeExtractRoot -Directory | Select-Object -First 1
    if (-not $nodeDistributionRoot) {
        throw "Node runtime archive did not contain a distribution directory."
    }
    $bundledNodeRoot = Join-Path $stageRoot "runtime/node"
    [IO.Directory]::CreateDirectory($bundledNodeRoot) | Out-Null
    foreach ($nodeFile in @("node.exe", "LICENSE")) {
        $sourcePath = Join-Path $nodeDistributionRoot.FullName $nodeFile
        if (-not (Test-Path -LiteralPath $sourcePath -PathType Leaf)) {
            throw "Node runtime file was not found in the verified archive: $nodeFile"
        }
        Copy-Item -LiteralPath $sourcePath -Destination (Join-Path $bundledNodeRoot $nodeFile) -Force
    }

    [IO.Directory]::CreateDirectory((Join-Path $stageRoot ".snapshot-cache")) | Out-Null
    # The subject-pack registry is the single source of pack/profile truth;
    # hardcoding the list here would ship new packs without a bundled snapshot.
    # Every registry entry is packaged (matching the previous explicit list,
    # which deliberately included the experimental math pack). stdout is
    # captured alone so node warnings can never corrupt the JSON.
    $registryOutput = @(& (Join-Path $bundledNodeRoot "node.exe") (Join-Path $stageRoot "tools/rule-compiler/list-subject-packs.mjs"))
    if ($LASTEXITCODE -ne 0) {
        throw "Unable to list subject packs for packaged snapshots."
    }
    $packagedPacks = @(@(($registryOutput -join "") | ConvertFrom-Json))
    if ($packagedPacks.Count -eq 0) {
        throw "The subject-pack registry returned no subject packs."
    }
    foreach ($subjectPack in $packagedPacks) {
        & (Join-Path $bundledNodeRoot "node.exe") (Join-Path $stageRoot "tools/rule-compiler/compile-snapshot.mjs") --subject-pack $subjectPack.assetId --profile $subjectPack.defaultProfile
        if ($LASTEXITCODE -ne 0) {
            throw "Unable to compile packaged snapshot for $($subjectPack.assetId)."
        }
    }

    $appSignature = Sign-And-Verify -PathValue (Join-Path $stageRoot "ClassroomToolkit.App.exe") -Certificate $certificate

    Write-RuntimeManifest -DistributionMode "installer" -Certificate $certificate
    $bundleSmoke = & (Join-Path $stageRoot "ClassroomToolkit.App.exe") --smoke --repository-root $stageRoot 2>&1 | Out-String
    if ($LASTEXITCODE -ne 0 -or $bundleSmoke -notmatch "workspaceHealthy=True") {
        throw "Packaged runtime smoke failed: $bundleSmoke"
    }

    $setupBaseName = "ClassroomToolkit-$Version-setup"
    Invoke-CheckedNative -FileName $resolvedIsccPath -Arguments @(
        "/DStageRoot=$stageRoot",
        "/DOutputDir=$stableRoot",
        "/DAppVersion=$Version",
        "/DOutputBaseFilename=$setupBaseName",
        $innoSourcePath) -WorkingDirectory $repoRoot -FailureMessage "Inno Setup compilation failed."
    $setupPath = Join-Path $stableRoot "$setupBaseName.exe"
    if (-not (Test-Path -LiteralPath $setupPath -PathType Leaf)) {
        throw "Installer output was not created: $setupPath"
    }
    $setupSignature = Sign-And-Verify -PathValue $setupPath -Certificate $certificate

    Write-RuntimeManifest -DistributionMode "portable" -Certificate $certificate
    $portablePath = Join-Path $portableRoot "ClassroomToolkit-$Version-portable-win-x64.zip"
    if (Test-Path -LiteralPath $portablePath) {
        Remove-Item -LiteralPath $portablePath -Force
    }
    Compress-Archive -Path (Join-Path $stageRoot "*") -DestinationPath $portablePath -CompressionLevel Optimal

    $sourcePath = Join-Path $sourceRoot "ClassroomToolkit-$Version-source.zip"
    Invoke-CheckedNative -FileName "git" -Arguments @("-C", $repoRoot, "archive", "--format=zip", "--output=$sourcePath", "HEAD") -WorkingDirectory $repoRoot -FailureMessage "Unable to create the source archive."

    $installManifest = [ordered]@{
        schemaVersion = "1.0"
        kind = "classroom-toolkit-install-manifest"
        version = $Version
        sourceCommit = $currentCommit
        workspaceContract = $WorkspaceContract
        generatedAt = [DateTimeOffset]::UtcNow.ToString("O")
        publisherSignature = [ordered]@{
            status = [string]$setupSignature.Status
            signerSubject = if ($setupSignature.SignerCertificate) { $setupSignature.SignerCertificate.Subject } else { $null }
            signerThumbprint = if ($setupSignature.SignerCertificate) { $setupSignature.SignerCertificate.Thumbprint } else { $null }
        }
        assets = @(
            [ordered]@{ kind = "installer"; name = [IO.Path]::GetFileName($setupPath); sha256 = Get-FileSha256 -PathValue $setupPath; bytes = (Get-Item -LiteralPath $setupPath).Length },
            [ordered]@{ kind = "portable"; name = [IO.Path]::GetFileName($portablePath); sha256 = Get-FileSha256 -PathValue $portablePath; bytes = (Get-Item -LiteralPath $portablePath).Length },
            [ordered]@{ kind = "source"; name = [IO.Path]::GetFileName($sourcePath); sha256 = Get-FileSha256 -PathValue $sourcePath; bytes = (Get-Item -LiteralPath $sourcePath).Length }
        )
        runtime = [ordered]@{
            nodeVersion = [string]$dependencies.node.version
            nodeArchiveSha256 = [string]$dependencies.node.sha256
            appSignatureStatus = [string]$appSignature.Status
        }
    }
    Write-JsonFileAtomic -PathValue (Join-Path $stableRoot "install-manifest.json") -Value $installManifest

    $releaseBaseUrl = "https://github.com/sciman-top/classroom-answer-toolkit/releases/download/v$Version"
    $updateManifest = [ordered]@{
        schemaVersion = "2.0"
        kind = "classroom-toolkit-update-manifest"
        channel = "stable"
        audience = "ordinary-users"
        version = $Version
        workspaceContract = $WorkspaceContract
        sourceCommit = $currentCommit
        releaseUrl = "https://github.com/sciman-top/classroom-answer-toolkit/releases/tag/v$Version"
        releaseNotes = "Classroom Answer Toolkit $Version"
        publisherThumbprint = if ($setupSignature.SignerCertificate) { $setupSignature.SignerCertificate.Thumbprint } else { $null }
        assets = @($installManifest.assets | ForEach-Object {
            [ordered]@{
                kind = $_.kind
                name = $_.name
                url = "$releaseBaseUrl/$($_.name)"
                sha256 = $_.sha256
                bytes = $_.bytes
            }
        })
    }
    Write-JsonFileAtomic -PathValue (Join-Path $stableRoot "update-manifest.json") -Value $updateManifest

    Write-Host "Ordinary-user installer: $setupPath"
    Write-Host "Portable package: $portablePath"
    Write-Host "Source package: $sourcePath"
    Write-Host "Installer signature: $($setupSignature.Status)"
}
finally {
    if (Test-Path -LiteralPath $workRoot) {
        Remove-Item -LiteralPath $workRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
}
