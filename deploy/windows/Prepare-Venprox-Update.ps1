param(
 [Parameter(Mandatory=$true)][string]$InstallationRoot,
 [Parameter(Mandatory=$true)][string]$DataRoot,
 [ValidateRange(1,60)][int]$WaitSeconds=45
)
$ErrorActionPreference='Stop'
$installBase=[IO.Path]::GetFullPath($InstallationRoot).TrimEnd('\')
$dataDirectoryRoot=[IO.Path]::GetFullPath($DataRoot).TrimEnd('\')
if((Split-Path $installBase -Leaf) -ne 'Venprox' -or $dataDirectoryRoot.Length -lt 5){throw 'Invalid update scope'}
$installPrefix=$installBase+'\'
$currentSession=[Diagnostics.Process]::GetCurrentProcess().SessionId
function AppProcesses {
 @(Get-CimInstance Win32_Process -Filter "Name='Venprox.exe' OR Name='node.exe'" | Where-Object {
   $_.SessionId -eq $currentSession -and $_.ExecutablePath -and
   ([IO.Path]::GetFullPath($_.ExecutablePath)).StartsWith($installPrefix,[StringComparison]::OrdinalIgnoreCase) -and
   ($_.Name -eq 'Venprox.exe' -or $_.CommandLine -match '[\\/]dist[\\/]apps[\\/]local-service[\\/]src[\\/]main\.js')
 })
}
$hasher=[Security.Cryptography.SHA256]::Create()
try{$mutexSuffix=[BitConverter]::ToString($hasher.ComputeHash([Text.Encoding]::UTF8.GetBytes($dataDirectoryRoot.ToLowerInvariant()))).Replace('-','')}finally{$hasher.Dispose()}
$updateMutex=New-Object Threading.Mutex($false,('Local\Venprox-Update-'+$mutexSuffix))
$ownsMutex=$false
try {
 try{$ownsMutex=$updateMutex.WaitOne(0)}catch [Threading.AbandonedMutexException]{$ownsMutex=$true}
 if(-not $ownsMutex){throw 'Another Venprox update is active'}
 # Request normal application shutdown. The app waits for its SQLite service;
 # never terminate every node.exe or force a live database owner out of a write.
 $deadline=[DateTime]::UtcNow.AddSeconds($WaitSeconds)
 do {
  $running=@(AppProcesses)
  foreach($candidate in $running){
   if($candidate.Name -eq 'Venprox.exe'){
    $window=Get-Process -Id $candidate.ProcessId -ErrorAction SilentlyContinue
    if($window -and $window.MainWindowHandle -ne [IntPtr]::Zero){$null=$window.CloseMainWindow()}
   }
  }
  if($running.Count -eq 0){break}
  Start-Sleep -Milliseconds 200
 }while([DateTime]::UtcNow -lt $deadline)
 if(@(AppProcesses).Count -gt 0){throw 'Venprox is still running. Close it before continuing the update.'}
 $configuration=Join-Path $dataDirectoryRoot 'config\local.env'
 if(-not (Test-Path -LiteralPath $configuration)){Write-Output 'Update preparation complete; no existing configuration.';return}
 $configText=[IO.File]::ReadAllText($configuration)
 $entries=[Regex]::Matches($configText,'(?m)^\s*LOCAL_DATABASE_PATH\s*=\s*(.*?)\s*$')
 if($entries.Count -eq 0){throw 'Existing database location could not be verified'}
 $raw=$entries[$entries.Count-1].Groups[1].Value.Trim()
 if($raw.StartsWith('"')){if($raw -notmatch '^"([^"]+)"\s*(?:#.*)?$'){throw 'Invalid database location'};$raw=$Matches[1]}
 elseif($raw.StartsWith("'")){if($raw -notmatch "^'([^']+)'\s*(?:#.*)?$"){throw 'Invalid database location'};$raw=$Matches[1]}
 else{$raw=($raw -split '#',2)[0].Trim()}
 if(-not [IO.Path]::IsPathRooted($raw) -or $raw.StartsWith('\\')){throw 'Database location must be local and absolute'}
 $databaseFile=[IO.Path]::GetFullPath($raw.Replace('/','\'))
 $ownerFile=$databaseFile+'.owner.lock'
 if(-not (Test-Path -LiteralPath $ownerFile)){Write-Output 'Update preparation complete; database owner lock is free.';return}
 if(-not $databaseFile.StartsWith($dataDirectoryRoot+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'Custom database location requires explicit support; nothing was changed'}
 $ancestor=Split-Path $databaseFile -Parent
 while($ancestor.Length -ge $dataDirectoryRoot.Length){
  if((Get-Item -LiteralPath $ancestor -Force).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Redirected data directory requires explicit support'}
  if($ancestor -eq $dataDirectoryRoot){break};$ancestor=Split-Path $ancestor -Parent
 }
 if(Test-Path -LiteralPath ($databaseFile+'.maintenance.lock')){throw 'Database maintenance is active'}
 $ownerInfo=Get-Item -LiteralPath $ownerFile -Force
 if($ownerInfo.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Invalid owner lock'}
 $ownerText=[IO.File]::ReadAllText($ownerFile)
 $lockOwnerId=0
 if(-not [int]::TryParse($ownerText.Trim(),[ref]$lockOwnerId) -or $lockOwnerId -le 0){throw 'Unknown owner lock; nothing was changed'}
 if(Get-Process -Id $lockOwnerId -ErrorAction SilentlyContinue){throw 'The database owner is alive; its lock was preserved'}
 $logs=Join-Path $dataDirectoryRoot 'logs';New-Item -ItemType Directory -Path $logs -Force | Out-Null
 $archived=Join-Path $logs ('stale-owner-lock-'+[Guid]::NewGuid().ToString()+'.txt')
 # Recheck ownership and file identity immediately before archiving only this
 # abandoned marker. Database, WAL/SHM, identity and recovery markers are untouched.
 if(@(AppProcesses).Count -gt 0 -or (Get-Process -Id $lockOwnerId -ErrorAction SilentlyContinue)){throw 'Venprox restarted; preserve its database lock'}
 $latest=Get-Item -LiteralPath $ownerFile -Force
 if($latest.LastWriteTimeUtc -ne $ownerInfo.LastWriteTimeUtc -or [IO.File]::ReadAllText($ownerFile) -ne $ownerText){throw 'Database owner changed; nothing was changed'}
 Move-Item -LiteralPath $ownerFile -Destination $archived
 Write-Output 'Update preparation complete; verified abandoned owner marker archived.'
}finally{if($ownsMutex){$updateMutex.ReleaseMutex()};$updateMutex.Dispose()}
