$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$base = "$env:LOCALAPPDATA\Android"
$jdkExe = Get-ChildItem "$base\jdk17" -Depth 2 -Filter "javac.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $jdkExe) { throw "未找到 OpenJDK 17 ($base\jdk17)" }
$javaBin = Split-Path -Parent $jdkExe.FullName
$env:JAVA_HOME = Split-Path -Parent $javaBin
$env:PATH = "$javaBin;$env:PATH"
$sdk = "$base\Sdk"
$bt = "$sdk\build-tools\35.0.0"
$androidJar = "$sdk\platforms\android-35\android.jar"
if (-not (Test-Path $androidJar)) { throw "未找到 android-35 SDK ($androidJar)" }

# aapt2 在 Windows 下不支持中文路径，使用纯 ASCII 临时工作目录完成编译后拷回
$work = Join-Path $env:TEMP 'gemini_tiyan_apk_build'
if (Test-Path $work) { Remove-Item $work -Recurse -Force }
$gen = Join-Path $work 'gen'
$obj = Join-Path $work 'obj'
New-Item -ItemType Directory -Force -Path $work, $gen, $obj | Out-Null

Copy-Item (Join-Path $root 'AndroidManifest.xml') (Join-Path $work 'AndroidManifest.xml')
Copy-Item (Join-Path $root 'res') (Join-Path $work 'res') -Recurse
Copy-Item (Join-Path $root 'src') (Join-Path $work 'src') -Recurse

# 内置前端 vendor 依赖库到 APK assets 根目录（扁平文件名，避开 Windows aapt2 子目录反斜杠 bug）
$nm = Join-Path (Split-Path -Parent $root) 'node_modules'
$assets = Join-Path $work 'assets'
New-Item -ItemType Directory -Force -Path $assets | Out-Null
Copy-Item "$nm\marked\lib\marked.umd.js" "$assets\marked.umd.js"
Copy-Item "$nm\dompurify\dist\purify.min.js" "$assets\purify.min.js"
Copy-Item "$nm\@highlightjs\cdn-assets\highlight.min.js" "$assets\highlight.min.js"
Copy-Item "$nm\@highlightjs\cdn-assets\styles\github.min.css" "$assets\github.min.css"
Copy-Item "$nm\@highlightjs\cdn-assets\styles\github-dark.min.css" "$assets\github-dark.min.css"
Copy-Item "$nm\katex\dist\katex.min.js" "$assets\katex.min.js"
Copy-Item "$nm\katex\dist\katex.min.css" "$assets\katex.min.css"
Copy-Item "$nm\katex\dist\contrib\auto-render.min.js" "$assets\auto-render.min.js"

$resFlat = Join-Path $work 'res.zip'
$apkUnaligned = Join-Path $work 'app-unaligned.apk'
$apkAligned = Join-Path $work 'app-aligned.apk'
$apkSignedTmp = Join-Path $work 'GeminiTiyan.apk'
$keystoreWork = Join-Path $work 'debug.keystore'
$keystorePersist = Join-Path $root 'debug.keystore'
$apkFinal = Join-Path $root 'Gemini体验.apk'

if (Test-Path $keystorePersist) { Copy-Item $keystorePersist $keystoreWork }

Write-Host "[1/5] aapt2 compile..."
& "$bt\aapt2.exe" compile --dir (Join-Path $work 'res') -o $resFlat
if ($LASTEXITCODE -ne 0) { throw "aapt2 compile failed ($LASTEXITCODE)" }

Write-Host "[2/5] aapt2 link..."
& "$bt\aapt2.exe" link `
  -I $androidJar `
  --manifest (Join-Path $work 'AndroidManifest.xml') `
  -A $assets `
  -o $apkUnaligned `
  --java $gen `
  $resFlat
if ($LASTEXITCODE -ne 0) { throw "aapt2 link failed ($LASTEXITCODE)" }

Write-Host "[3/5] javac..."
$javaFiles = @(Get-ChildItem $gen -Recurse -Filter "*.java" | Select-Object -ExpandProperty FullName) +
             @(Get-ChildItem (Join-Path $work 'src') -Recurse -Filter "*.java" | Select-Object -ExpandProperty FullName)
& "$javaBin\javac.exe" -encoding UTF-8 -source 11 -target 11 -classpath $androidJar -d $obj @javaFiles
if ($LASTEXITCODE -ne 0) { throw "javac failed ($LASTEXITCODE)" }

Write-Host "[4/5] d8 & pack..."
$classFiles = Get-ChildItem $obj -Recurse -Filter "*.class" | Select-Object -ExpandProperty FullName
& "$bt\d8.bat" --min-api 26 --lib $androidJar --output $work @classFiles
if ($LASTEXITCODE -ne 0) { throw "d8 failed ($LASTEXITCODE)" }
Push-Location $work
& "$javaBin\jar.exe" uf $apkUnaligned "classes.dex"
Pop-Location
if ($LASTEXITCODE -ne 0) { throw "jar uf failed ($LASTEXITCODE)" }

Write-Host "[5/5] zipalign & apksigner..."
& "$bt\zipalign.exe" -f 4 $apkUnaligned $apkAligned
if ($LASTEXITCODE -ne 0) { throw "zipalign failed ($LASTEXITCODE)" }
if (-not (Test-Path $keystoreWork)) {
  & "$javaBin\keytool.exe" -genkeypair -keystore $keystoreWork -storepass android -alias androiddebugkey -keypass android -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=Gemini Tiyan,O=Personal,C=CN"
  Copy-Item $keystoreWork $keystorePersist -Force
}
& "$bt\apksigner.bat" sign --ks $keystoreWork --ks-pass pass:android --key-pass pass:android --out $apkSignedTmp $apkAligned
if ($LASTEXITCODE -ne 0) { throw "apksigner sign failed ($LASTEXITCODE)" }
& "$bt\apksigner.bat" verify $apkSignedTmp
if ($LASTEXITCODE -ne 0) { throw "apksigner verify failed ($LASTEXITCODE)" }

Copy-Item $apkSignedTmp $apkFinal -Force
$sizeKB = [Math]::Round((Get-Item $apkFinal).Length / 1024, 1)
Write-Host "✅ 构建并签名验证成功：$apkFinal ($sizeKB KB)" -ForegroundColor Green
