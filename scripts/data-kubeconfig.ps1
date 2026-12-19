<#
.SYNOPSIS
  Creates the data login for one namespace of a source or target cluster and writes a kubeconfig for it.
.DESCRIPTION
  Windows/PowerShell version of data-kubeconfig.sh. The service account lets the engine copy that
  namespace's volumes with pv-migrate (see deploy\kubernetes\data-rbac.yaml for exactly what it can
  do). The kubeconfig's context is named "<Context>-data-<Namespace>", which the engine finds by
  that name. The namespace must already exist.
.EXAMPLE
  .\data-kubeconfig.ps1 -Context my-vks-context -Namespace payments -Side target
.EXAMPLE
  .\data-kubeconfig.ps1 -Context my-vks-context -Namespace payments -Side target -AllowPodSecurity
  Also lets the login change this namespace's labels, which a copy needs to relax Pod Security while it runs.
#>
param(
  [Parameter(Mandatory = $true)][string]$Context,
  [Parameter(Mandatory = $true)][string]$Namespace,
  [Parameter(Mandatory = $true)][ValidateSet('source', 'target')][string]$Side,
  [switch]$AllowPodSecurity,
  [string]$Output
)
# 'Continue': under 'Stop', Windows PowerShell 5.1 turns kubectl's stderr into a terminating error before
# the exit code can be checked. Native calls check $LASTEXITCODE; cmdlets use -ErrorAction Stop.
$ErrorActionPreference = 'Continue'
$saNs = 'vks-migration-studio-data'
$name = "vks-migration-studio-data-$Namespace"
$pilot = "$Context-data-$Namespace"
if (-not $Output) { $Output = "$pilot.kubeconfig" }

if (Test-Path -LiteralPath $Output) { throw "$Output already exists; choose another file name." }
if ($Context -notmatch '^[A-Za-z0-9._@:/][A-Za-z0-9._@:/-]*$') { throw "Context name '$Context' has unusual characters; rename it with kubectl config rename-context first." }
if ($Namespace -notmatch '^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$') { throw "'$Namespace' is not a valid namespace name." }
& kubectl --context $Context get namespace $Namespace *> $null
if ($LASTEXITCODE -ne 0) { throw "Namespace $Namespace does not exist on $Context. Create it with the labels, quotas and policies it needs first." }

$rbac = @(
  (Join-Path $PSScriptRoot '..\deploy\kubernetes\data-rbac.yaml'),
  (Join-Path $PSScriptRoot 'data-rbac.yaml')
) | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (-not $rbac) { throw 'data-rbac.yaml not found next to this script or in deploy\kubernetes\.' }
# Lines marked for the other side are left out: a source login cannot create claims, Deployments or Services.
$other = if ($Side -eq 'target') { 'source' } else { 'target' }
$lines = Get-Content -LiteralPath $rbac -ErrorAction Stop | Where-Object { $_ -notmatch "# $other-only\s*$" }
if ($lines | Where-Object { $_ -notmatch '^#' -and $_ -match "# $other-only" }) { throw "Could not prepare the $Side rules from $rbac; nothing was applied." }
$yaml = ($lines -join "`n").Replace('__NAMESPACE__', $Namespace).Replace('__NAME__', $name)
$yaml | & kubectl --context $Context apply -f - | Out-Host
if ($LASTEXITCODE -ne 0) { throw 'kubectl apply failed.' }
if ($AllowPodSecurity) {
  $psa = Join-Path (Split-Path -Parent $rbac) 'data-rbac-pod-security.yaml'
  if (-not (Test-Path -LiteralPath $psa)) { throw 'data-rbac-pod-security.yaml not found next to data-rbac.yaml.' }
  (Get-Content -Raw -LiteralPath $psa).Replace('__NAMESPACE__', $Namespace).Replace('__NAME__', $name) | & kubectl --context $Context apply -f - | Out-Host
  if ($LASTEXITCODE -ne 0) { throw 'kubectl apply failed.' }
}

Write-Host 'Waiting for the token...'
$tokenB64 = ''
for ($i = 0; $i -lt 30 -and -not $tokenB64; $i++) {
  $tokenB64 = (& kubectl --context $Context -n $saNs get secret "$name-token" -o 'jsonpath={.data.token}' 2>$null)
  if (-not $tokenB64) { Start-Sleep -Seconds 1 }
}
if (-not $tokenB64) { throw "The service account token was not issued. Check the cluster's token controller." }
$token = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(($tokenB64 | Out-String).Trim()))
$ca = (& kubectl --context $Context -n $saNs get secret "$name-token" -o 'jsonpath={.data.ca\.crt}' | Out-String).Trim()
$server = (& kubectl config view --minify --context $Context -o 'jsonpath={.clusters[0].cluster.server}' | Out-String).Trim()
if (-not $server) { throw "Could not read the API server address for context $Context." }

$kubeconfig = @"
apiVersion: v1
kind: Config
clusters:
  - name: $pilot
    cluster:
      server: $server
      certificate-authority-data: $ca
users:
  - name: $pilot
    user:
      token: $token
contexts:
  - name: $pilot
    context: { cluster: $pilot, user: $pilot, namespace: $Namespace }
current-context: $pilot
"@

$null = New-Item -ItemType File -Path $Output -ErrorAction Stop
$full = (Resolve-Path -LiteralPath $Output -ErrorAction Stop).Path
if ($IsLinux -or $IsMacOS) {
  & chmod 600 $full
} else {
  $acl = New-Object System.Security.AccessControl.FileSecurity
  $acl.SetAccessRuleProtection($true, $false)
  $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
  $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($me, 'FullControl', 'Allow')))
  Set-Acl -LiteralPath $full -AclObject $acl -ErrorAction Stop
}
[IO.File]::WriteAllText($full, $kubeconfig, (New-Object Text.UTF8Encoding($false)))
Write-Host "Wrote $Output with context $pilot ($Side data login for namespace $Namespace). Keep it private."
Write-Host "Add it to the engine's kubeconfig. The engine finds it by the context name; remove the login when the copies are done."
