import { execFileSync } from 'node:child_process';
import path from 'node:path';

const securedDirectories = new Set<string>();

/** Apply a Windows DACL limited to the current user, SYSTEM and local Administrators. */
export function securePrivateMathTraceDirectory(directory: string) {
  if (process.platform !== 'win32') return;
  const resolved = path.resolve(directory);
  if (securedDirectories.has(resolved)) return;

  const script = String.raw`
$ErrorActionPreference = 'Stop'
$root = [Environment]::GetEnvironmentVariable('DANIELA_PRIVATE_TRACE_DIR')
$currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$allowed = @(
  $currentSid,
  [System.Security.Principal.SecurityIdentifier]::new('S-1-5-18'),
  [System.Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
)
function Set-PrivateAcl([string]$target, [bool]$isDirectory) {
  $acl = Get-Acl -LiteralPath $target
  $rules = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
  $expected = $rules.Count -eq $allowed.Count
  foreach ($rule in $rules) {
    if ($rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow -or
        $rule.FileSystemRights -ne [System.Security.AccessControl.FileSystemRights]::FullControl -or
        -not ($allowed | Where-Object { $_.Value -eq $rule.IdentityReference.Value })) {
      $expected = $false
    }
  }
  if ($isDirectory -and -not $acl.AreAccessRulesProtected) { $expected = $false }
  if (-not $isDirectory -and -not $acl.AreAccessRulesProtected) {
    $parentAcl = Get-Acl -LiteralPath (Split-Path -Parent $target)
    if (-not $parentAcl.AreAccessRulesProtected) { $expected = $false }
  }
  if ($expected) { return }

  $acl.SetAccessRuleProtection($true, $false)
  foreach ($oldRule in @($acl.Access)) { [void]$acl.RemoveAccessRuleAll($oldRule) }
  foreach ($sid in $allowed) {
    $inheritance = if ($isDirectory) {
      [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
    } else { [System.Security.AccessControl.InheritanceFlags]::None }
    $rule = [System.Security.AccessControl.FileSystemAccessRule]::new(
      $sid,
      [System.Security.AccessControl.FileSystemRights]::FullControl,
      $inheritance,
      [System.Security.AccessControl.PropagationFlags]::None,
      [System.Security.AccessControl.AccessControlType]::Allow
    )
    $acl.AddAccessRule($rule)
  }
  Set-Acl -LiteralPath $target -AclObject $acl
  $verified = Get-Acl -LiteralPath $target
  $rules = @($verified.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
  if ($rules.Count -ne $allowed.Count) { throw 'Unexpected private trace ACL rule count.' }
  foreach ($rule in $rules) {
    if ($rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow -or
        $rule.FileSystemRights -ne [System.Security.AccessControl.FileSystemRights]::FullControl -or
        -not ($allowed | Where-Object { $_.Value -eq $rule.IdentityReference.Value })) {
      throw 'Unexpected private trace ACL entry.'
    }
  }
}
Set-PrivateAcl $root $true
Get-ChildItem -LiteralPath $root -File | Where-Object { $_.Name -match '^math-(traces|trace-reviews)\.\d+\.jsonl$' } | ForEach-Object {
  Set-PrivateAcl $_.FullName $false
}
`;

  try {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const powershellPath = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    execFileSync(powershellPath, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
      env: {
        ...process.env,
        PSModulePath: [path.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','Modules'),
          'C:\\Program Files\\WindowsPowerShell\\Modules'].join(path.delimiter),
        DANIELA_PRIVATE_TRACE_DIR: resolved
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    securedDirectories.add(resolved);
  } catch (error) {
    const detail = error && typeof error === 'object' && 'stderr' in error
      ? String((error as NodeJS.ErrnoException & { stderr?: Buffer }).stderr || '').trim().slice(-1200)
      : '';
    const failure = new Error('MATH_TRACE_WINDOWS_ACL_ENFORCEMENT_FAILED'+(detail?': '+detail:''));
    (failure as Error & { cause?: unknown }).cause = error;
    throw failure;
  }
}
