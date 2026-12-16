param([string]$PreviousInstaller='C:/Musicas/pdv-Venprox/entregas/historico-sem-data-comercial-2026-12-15/Venprox-Setup.exe',[string]$Evidence='artifacts/installer-interruption')
$ErrorActionPreference='Stop'
$root=Split-Path $PSScriptRoot -Parent
$bundle=Get-Content -LiteralPath (Join-Path $root 'artifacts/desktop-latest.json') -Raw | ConvertFrom-Json
$installer=Get-Content -LiteralPath (Join-Path $root 'artifacts/installer-latest.json') -Raw | ConvertFrom-Json
if($installer.build_id -ne $bundle.build_id){throw 'Package and installer differ'}
$qaRegistry='HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Venprox-Isolated-QA-928A2A19_is1'
$realRegistry='HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\{928A2A19-BD7E-4A0E-954E-83D6C6C445BF}_is1'
if(Test-Path -LiteralPath $qaRegistry){throw 'An earlier isolated installation is still registered; preserve its evidence first'}
function RegistryProof {if(Test-Path -LiteralPath $realRegistry){return Get-ItemProperty -LiteralPath $realRegistry | ConvertTo-Json -Compress};return 'ABSENT'}
function Digest([string]$path){return (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash}
$realConfig=Join-Path $env:LOCALAPPDATA 'Venprox/config/local.env'
$configBefore=if(Test-Path -LiteralPath $realConfig){Digest $realConfig}else{'ABSENT'}
$registryBefore=RegistryProof
$temporary=Join-Path $env:TEMP ('venprox-inno-qa-interrupt-'+[guid]::NewGuid().ToString())
$installation=Join-Path $temporary 'Programs/Venprox'
$evidenceRoot=if([IO.Path]::IsPathRooted($Evidence)){$Evidence}else{[IO.Path]::GetFullPath((Join-Path $root $Evidence))}
New-Item -ItemType Directory -Path $temporary,$evidenceRoot -Force | Out-Null
function Install([string]$file,[string]$log){
 $process=Start-Process -FilePath $file -ArgumentList @('/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART','/NOFORCECLOSEAPPLICATIONS','/CURRENTUSER','/VenproxIsolatedQA=1','/TASKS=""',('/DIR="'+$installation+'"'),('/LOG="'+$log+'"')) -WindowStyle Hidden -PassThru
 return $process
}
function DataProof {
 $env:VENPROX_INTERRUPTION_QA_DIRECTORY=$installation
 try {
  $proof=& node --input-type=module -e "import Database from 'better-sqlite3';import{join}from'node:path';import{createHash}from'node:crypto';const path=join(process.env.VENPROX_INTERRUPTION_QA_DIRECTORY,'qa-data/data/terminal.db');const db=new Database(path,{readonly:true,fileMustExist:true});try{if(db.pragma('integrity_check',{simple:true})!=='ok'||db.pragma('foreign_key_check').length)throw Error('CORRUPT_QA_DB');const tables=['sales','sale_items','sale_payments','cash_sessions','cash_movements','operation_outbox','device_sequences','instance_identity'];console.log(JSON.stringify(Object.fromEntries(tables.map(table=>[table,createHash('sha256').update(JSON.stringify(db.prepare('SELECT * FROM '+table+' ORDER BY rowid').all())).digest('hex')]))));}finally{db.close();}"
  if($LASTEXITCODE -ne 0){throw 'QA database integrity failed'}
  return $proof
 } finally {Remove-Item Env:\VENPROX_INTERRUPTION_QA_DIRECTORY -ErrorAction SilentlyContinue}
}
Push-Location $root
try {
 & node scripts/test-running-update.mjs prepare $installation
 if($LASTEXITCODE -ne 0){throw 'Fixture creation failed'}
 $first=Install $PreviousInstaller (Join-Path $evidenceRoot 'previous-install.log');$first.WaitForExit();if($first.ExitCode -ne 0){throw 'Previous installer failed'}
 $factsBefore=DataProof
 $configuration=Join-Path $installation 'qa-data/config/local.env';$qaConfigBefore=Digest $configuration
 Copy-Item -LiteralPath (Join-Path $installation 'qa-data') -Destination (Join-Path $temporary 'safety-copy') -Recurse
 $target=Join-Path $installation $bundle.build_id
 $process=Install $installer.file (Join-Path $evidenceRoot 'interrupted-install.log')
 $deadline=[DateTime]::UtcNow.AddSeconds(90);$partialCount=0
 while([DateTime]::UtcNow -lt $deadline -and -not $process.HasExited){
  if(Test-Path -LiteralPath $target){$partialCount=@(Get-ChildItem -LiteralPath $target -File -Recurse -ErrorAction SilentlyContinue).Count;if($partialCount -ge 40){break}}
  Start-Sleep -Milliseconds 50
 }
 $manifest=Get-Content -LiteralPath (Join-Path $bundle.directory 'distribution.json') -Raw | ConvertFrom-Json
 if($process.HasExited -or $partialCount -lt 40 -or $partialCount -ge $manifest.files.Count){throw 'Could not interrupt while files were partially installed'}
 # Stop only this installer and its descendants, while the owned root is alive.
 $owned=@([uint32]$process.Id);$all=@(Get-CimInstance Win32_Process)
 do {$added=@($all | Where-Object {$owned -contains [uint32]$_.ParentProcessId -and $owned -notcontains [uint32]$_.ProcessId} | Select-Object -ExpandProperty ProcessId);$owned+=@($added)} while($added.Count -gt 0)
 [array]::Reverse($owned)
 foreach($ownedId in $owned){Stop-Process -Id $ownedId -Force -ErrorAction SilentlyContinue}
 $process.WaitForExit()
 if((DataProof) -ne $factsBefore -or (Digest $configuration) -ne $qaConfigBefore){throw 'Financial data changed after installer interruption'}
 $retry=Install $installer.file (Join-Path $evidenceRoot 'retry-install.log');$retry.WaitForExit();if($retry.ExitCode -ne 0){throw 'Retry installation failed'}
 foreach($file in $manifest.files){if((Digest (Join-Path $target $file.path)) -ne $file.sha256){throw ('Installed hash mismatch: '+$file.path)}}
 if((DataProof) -ne $factsBefore -or (Digest $configuration) -ne $qaConfigBefore){throw 'Financial data changed after retry'}
 # Damage only a QA application file, then repair it with the same installer.
 $damaged=Join-Path $target 'front-Venprox/dist/index.html'
 Set-Content -LiteralPath $damaged -Value 'INTENTIONALLY DAMAGED QA APPLICATION' -Encoding utf8
 $repair=Install $installer.file (Join-Path $evidenceRoot 'repair-install.log');$repair.WaitForExit();if($repair.ExitCode -ne 0){throw 'Repair installation failed'}
 foreach($file in $manifest.files){if((Digest (Join-Path $target $file.path)) -ne $file.sha256){throw ('Repair hash mismatch: '+$file.path)}}
 if((DataProof) -ne $factsBefore -or (Digest $configuration) -ne $qaConfigBefore){throw 'Data changed during program repair'}
 $uninstall=Start-Process -FilePath (Join-Path $installation 'unins000.exe') -ArgumentList @('/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART') -WindowStyle Hidden -PassThru -Wait
 if($uninstall.ExitCode -ne 0){throw 'QA uninstall failed'}
 if((RegistryProof) -ne $registryBefore -or (Digest $realConfig) -ne $configBefore){throw 'Operational registration/configuration changed'}
 @{passed=$true;build_id=$bundle.build_id;scope='isolated installation and synthetic financial data';forced_process_termination=$true;files_at_interruption=$partialCount;database_integrity_after_interruption='ok';financial_facts_and_ids_preserved=$true;retry_completed=$true;installed_manifest_files=$manifest.files.Count;program_file_deliberately_corrupted=$true;repair_completed=$true;operational_registration_and_configuration_preserved=$true;physical_power_failure_simulated=$false;qa_directory=$temporary} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $evidenceRoot 'proof.json') -Encoding utf8
 Write-Output 'Interrupted update, retry and program repair passed; financial data preserved.'
} finally {Pop-Location}
