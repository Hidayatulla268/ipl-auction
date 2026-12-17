$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$androidDir = $PSScriptRoot
$buildDir = Join-Path $androidDir 'build'
$sdk = Join-Path $env:LOCALAPPDATA 'Android\Sdk'
$buildTools = Join-Path $sdk 'build-tools\35.0.0'
$platformJar = Join-Path $sdk 'platforms\android-35\android.jar'
$jbr = 'C:\Program Files\Android\Android Studio\jbr\bin'

$aapt2 = Join-Path $buildTools 'aapt2.exe'
$d8Jar = Join-Path $buildTools 'lib\d8.jar'
$zipalign = Join-Path $buildTools 'zipalign.exe'
$apksignerJar = Join-Path $buildTools 'lib\apksigner.jar'
$java = Join-Path $jbr 'java.exe'
$javac = Join-Path $jbr 'javac.exe'
$keytool = Join-Path $jbr 'keytool.exe'

$env:JAVA_HOME = Split-Path -Parent $jbr
$env:PATH = "$jbr;$env:PATH"

if (Test-Path $buildDir) { Remove-Item -Recurse -Force $buildDir }
New-Item -ItemType Directory -Force -Path "$buildDir\res_flat", "$buildDir\gen", "$buildDir\classes", "$buildDir\dex" | Out-Null

# Bundle latest offline web app into android/assets/web (excluding downloads/)
$webAssets = Join-Path $androidDir 'assets\web'
if (Test-Path $webAssets) { Remove-Item -Recurse -Force $webAssets }
New-Item -ItemType Directory -Force -Path $webAssets | Out-Null
$publicDir = Join-Path $root 'public'
Get-ChildItem $publicDir | Where-Object { $_.Name -ne 'downloads' } | ForEach-Object {
  Copy-Item $_.FullName -Destination $webAssets -Recurse -Force
}

Write-Host '1/6 Compiling Android resources...'
& $aapt2 compile --dir "$androidDir\res" -o "$buildDir\res_flat"
if ($LASTEXITCODE -ne 0) { throw 'aapt2 compile failed' }

Write-Host '2/6 Linking APK resources & manifest...'
$flatFiles = Get-ChildItem "$buildDir\res_flat" -Filter '*.flat' | ForEach-Object { $_.FullName }
& $aapt2 link -o "$buildDir\unaligned.apk" `
  -I $platformJar `
  --manifest "$androidDir\AndroidManifest.xml" `
  -A "$androidDir\assets" `
  --java "$buildDir\gen" `
  $flatFiles
if ($LASTEXITCODE -ne 0) { throw 'aapt2 link failed' }

Write-Host '3/6 Compiling Java sources...'
$javaSources = @(
  Get-ChildItem "$buildDir\gen" -Recurse -Filter '*.java' | ForEach-Object { $_.FullName }
  Get-ChildItem "$androidDir\src" -Recurse -Filter '*.java' | ForEach-Object { $_.FullName }
)
& $javac --release 17 -classpath $platformJar -d "$buildDir\classes" $javaSources
if ($LASTEXITCODE -ne 0) { throw 'javac failed' }

Write-Host '4/6 Converting bytecode to classes.dex...'
$classFiles = Get-ChildItem "$buildDir\classes" -Recurse -Filter '*.class' | ForEach-Object { $_.FullName }
& $java -cp $d8Jar com.android.tools.r8.D8 --min-api 24 --lib $platformJar --output "$buildDir\dex" $classFiles
if ($LASTEXITCODE -ne 0) { throw 'd8 failed' }

Write-Host '5/6 Packaging classes.dex, normalizing APK ZIP paths & aligning...'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$normApk = "$buildDir\normalized.apk"
Copy-Item "$buildDir\unaligned.apk" $normApk -Force

$zip = [System.IO.Compression.ZipFile]::Open($normApk, [System.IO.Compression.ZipArchiveMode]::Update)
$backslashEntries = @($zip.Entries | Where-Object { $_.FullName.Contains('\') })
foreach ($entry in $backslashEntries) {
  $cleanName = $entry.FullName.Replace('\', '/')
  $ms = New-Object System.IO.MemoryStream
  $inS = $entry.Open()
  $inS.CopyTo($ms)
  $inS.Dispose()
  $bytes = $ms.ToArray()
  $ms.Dispose()
  $entry.Delete()

  $newEntry = $zip.CreateEntry($cleanName, [System.IO.Compression.CompressionLevel]::Optimal)
  $outS = $newEntry.Open()
  $outS.Write($bytes, 0, $bytes.Length)
  $outS.Dispose()
}
[System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, "$buildDir\dex\classes.dex", 'classes.dex') | Out-Null
$zip.Dispose()

& $zipalign -f -p 4 $normApk "$buildDir\aligned.apk"
if ($LASTEXITCODE -ne 0) { throw 'zipalign failed' }

Write-Host '6/6 Signing APK...'
$keystore = Join-Path $androidDir 'debug.keystore'
if (-not (Test-Path $keystore)) {
  & $keytool -genkeypair -v -keystore $keystore -storepass android -alias androiddebugkey -keypass android -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=IPL Auction, OU=Dev, O=IPL, L=BLR, ST=KA, C=IN"
  if ($LASTEXITCODE -ne 0) { throw 'keytool failed' }
}

$outDir = Join-Path $root 'public\downloads'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
$finalApk = Join-Path $outDir 'IPL-Auction-Liquid-Glass.apk'

& $java -jar $apksignerJar sign --ks $keystore --ks-pass pass:android --key-pass pass:android --out $finalApk "$buildDir\aligned.apk"
if ($LASTEXITCODE -ne 0) { throw 'apksigner failed' }

& $java -jar $apksignerJar verify --verbose $finalApk
if ($LASTEXITCODE -ne 0) { throw 'apksigner verify failed' }

$verifyZip = [System.IO.Compression.ZipFile]::OpenRead($finalApk)
$badEntries = $verifyZip.Entries | Where-Object { $_.FullName.Contains('\') }
$verifyZip.Dispose()
if ($badEntries) { throw "Found invalid backslash ZIP entries: $($badEntries.FullName -join ', ')" }

Write-Host "`nAPK built and signed successfully: $finalApk"
