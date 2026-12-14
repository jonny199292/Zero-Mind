# Downloads AihubWorker.exe, checks that it is the file this script was made for, and starts it.
# It installs nothing by itself: the program asks first.
param(
  [string]$Url = '__URL__',
  [string]$Sha256 = '__SHA256__'
)
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
if ($Url -notmatch '^https://') { throw 'Give the https address of AihubWorker.exe: install.ps1 -Url https://...' }
$folder = Join-Path $env:TEMP ('aihub-worker-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $folder | Out-Null
$exe = Join-Path $folder 'AihubWorker.exe'
Write-Host "Downloading $Url"
Invoke-WebRequest -Uri $Url -OutFile $exe -UseBasicParsing
$got = (Get-FileHash -Algorithm SHA256 -Path $exe).Hash.ToLower()
if ($got -ne $Sha256.ToLower()) {
  Remove-Item -Recurse -Force $folder
  throw "The file downloaded is not the expected one (sha256 $got). It was deleted."
}
Start-Process -FilePath $exe
