$ErrorActionPreference='Stop'
$root=Split-Path $PSScriptRoot -Parent
$bundle=Get-Content -LiteralPath (Join-Path $root 'artifacts\desktop-latest.json') -Raw | ConvertFrom-Json
$installer=Get-Content -LiteralPath (Join-Path $root 'artifacts\installer-latest.json') -Raw | ConvertFrom-Json
if($installer.build_id -ne $bundle.build_id){throw 'Installer and package builds differ'}
$realRegistry='HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\{928A2A19-BD7E-4A0E-954E-83D6C6C445BF}_is1'
$registry='HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Venprox-Isolated-QA-928A2A19_is1'
if(Test-Path -LiteralPath $registry){throw 'Existing QA installation detected; preserve its evidence before rerunning.'}
function RegistrationSnapshot { if(Test-Path -LiteralPath $realRegistry){return (Get-ItemProperty -LiteralPath $realRegistry | ConvertTo-Json -Compress)};return 'ABSENT' }
$registrationBefore=RegistrationSnapshot
$temporary=Join-Path ([IO.Path]::GetTempPath()) ('venprox-inno-qa-'+[Guid]::NewGuid().ToString())
$installation=Join-Path $temporary 'Programs\Venprox'
New-Item -ItemType Directory -Path $temporary -Force | Out-Null
$sentinel=Join-Path $temporary 'preserved-data.marker'
Set-Content -LiteralPath $sentinel -Value 'PRESERVE' -Encoding utf8
$realConfig=Join-Path $env:LOCALAPPDATA 'Venprox\config\local.env'
function FileDigest([string]$path) { $stream=[IO.File]::OpenRead($path); $hash=[Security.Cryptography.SHA256]::Create(); try { return [BitConverter]::ToString($hash.ComputeHash($stream)).Replace('-','') } finally { $hash.Dispose();$stream.Dispose() } }
function ConfigDigest { if(Test-Path -LiteralPath $realConfig){return (FileDigest $realConfig)};return 'ABSENT' }
$before=ConfigDigest
try {
 Push-Location $root
 try { & node scripts/test-running-update.mjs prepare $installation; if($LASTEXITCODE -ne 0){throw 'Updater fixture preparation failed'} } finally { Pop-Location }
 foreach($iteration in 1..2){
  if($iteration -eq 2){
   Push-Location $root
   try { & node scripts/test-running-update.mjs reinstall $installation $installer.file (Join-Path $temporary 'install-2.log'); if($LASTEXITCODE -ne 0){throw 'Running updater regression failed'} } finally { Pop-Location }
  }else{
  $process=Start-Process -FilePath $installer.file -ArgumentList @('/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART','/CURRENTUSER','/VenproxIsolatedQA=1','/TASKS=""',('/DIR="'+$installation+'"'),('/LOG="'+(Join-Path $temporary ('install-'+$iteration+'.log'))+'"')) -WindowStyle Hidden -PassThru -Wait
  if($process.ExitCode -ne 0){throw 'Inno installation failed'}
  }
  $manifest=Get-Content -LiteralPath (Join-Path $installation ($bundle.build_id+'\distribution.json')) -Raw | ConvertFrom-Json
  foreach($file in $manifest.files){
   $path=Join-Path $installation ($bundle.build_id+'\'+$file.path)
   if((FileDigest $path) -ne $file.sha256){throw 'Installed file checksum mismatch'}
  }
  Copy-Item -LiteralPath (Join-Path $temporary ('install-'+$iteration+'.log')) -Destination (Join-Path $root ('artifacts\installer-test-install-'+$iteration+'.log'))
  if((ConfigDigest) -ne $before -or (RegistrationSnapshot) -ne $registrationBefore){throw 'Existing configuration or registration changed'}
 }
 $previousPackage=$env:VENPROX_PACKAGE_DIRECTORY
 try {
  $env:VENPROX_PACKAGE_DIRECTORY=Join-Path $installation $bundle.build_id
  Push-Location $root
  try {
   & node scripts/test-first-run.mjs
   if($LASTEXITCODE -ne 0){throw 'Installed application first-use/restart failed'}
   & node scripts/test-offline-experience.mjs
   if($LASTEXITCODE -ne 0){throw 'Installed application offline experience failed'}
  } finally { Pop-Location }
 } finally { if($null -eq $previousPackage){Remove-Item Env:\VENPROX_PACKAGE_DIRECTORY -ErrorAction SilentlyContinue}else{$env:VENPROX_PACKAGE_DIRECTORY=$previousPackage} }
 $uninstall=Join-Path $installation 'unins000.exe'
 $process=Start-Process -FilePath $uninstall -ArgumentList @('/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART') -WindowStyle Hidden -PassThru -Wait
 if($process.ExitCode -ne 0){throw 'Uninstall failed'}
 if((ConfigDigest) -ne $before -or (RegistrationSnapshot) -ne $registrationBefore -or -not (Test-Path -LiteralPath $sentinel)){throw 'Data preservation failed'}
 @{build_id=$bundle.build_id;installer=$installer.file;install=$true;reinstall=$true;stale_owner_archived=$true;running_old_app_closed_normally=$true;installed_hashes_verified=$true;installed_first_use_and_restart=$true;installed_offline_experience=$true;existing_registration_preserved=$true;existing_configuration_preserved=$true;uninstall=$true;external_sentinel_preserved=$true;real_shortcuts_created=$false} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $root 'artifacts\installer-test-proof.json') -Encoding utf8
 Write-Output 'Inno install/reinstall/uninstall passed. Installed hashes and existing configuration preserved.'
} finally {
 $resolved=[IO.Path]::GetFullPath($temporary)
 $tempRoot=[IO.Path]::GetFullPath([IO.Path]::GetTempPath())
 if(-not $resolved.StartsWith($tempRoot,[StringComparison]::OrdinalIgnoreCase) -or (Split-Path $resolved -Leaf) -notlike 'venprox-inno-qa-*'){throw 'Unsafe QA cleanup path'}
 # Preserve evidence if the installer is still registered after a failure.
 if(-not (Test-Path -LiteralPath $registry)){Remove-Item -LiteralPath $resolved -Recurse -Force}
}
