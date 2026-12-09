# 打包 Windows Microsoft Store MSIX(默认产出未签名 .msix,直接上传 Partner Center 由微软官方重签)。
# 本机调试安装可额外传 -SignCertThumbprint <拇指印>,对产物执行本地自签名。
param(
  [string]$ExePath = '',
  [string]$Version = '',
  [string]$OutPath = '',
  [string]$SignCertThumbprint = ''
)

$ErrorActionPreference = 'Stop'

$msixDir = $PSScriptRoot
$desktopDir = Split-Path -Parent $msixDir
$tauriDir = Join-Path $desktopDir 'src-tauri'
$tauriConf = Get-Content (Join-Path $tauriDir 'tauri.conf.json') -Raw | ConvertFrom-Json

# 版本号:MSIX 严格要求 4 段 Major.Minor.Build.Revision(把 3 段 semver 补 .0)
$rawVersion = if ($Version) { $Version.Trim() } else { [string]$tauriConf.version }
if ($rawVersion -match '^\d+\.\d+\.\d+$') {
  $semver = $rawVersion
  $msixVersion = "$rawVersion.0"
} elseif ($rawVersion -match '^(\d+\.\d+\.\d+)\.\d+$') {
  $semver = $Matches[1]
  $msixVersion = $rawVersion
} else {
  throw "Invalid version '$rawVersion': expected X.Y.Z or X.Y.Z.W"
}

if (-not $ExePath) {
  $candidates = @(
    (Join-Path $tauriDir 'target\release\rallyvox-desktop.exe'),
    (Join-Path $tauriDir "target\release\$($tauriConf.productName).exe")
  )
  foreach ($candidate in $candidates) {
    if (Test-Path $candidate) {
      $ExePath = $candidate
      break
    }
  }
}
if (-not $ExePath -or -not (Test-Path $ExePath)) {
  throw "Desktop binary not found. Build release first or pass -ExePath."
}

if (-not $OutPath) {
  $outDir = Join-Path $msixDir 'out'
  New-Item -ItemType Directory -Force -Path $outDir | Out-Null
  $OutPath = Join-Path $outDir "RallyVox-$semver-windows-x64-msstore.msix"
} else {
  $parent = Split-Path -Parent $OutPath
  if ($parent) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
}

# 按版本号降序查找 Windows SDK 工具(MakePri / MakeAppx / SignTool)
$kitsRoot = 'C:\Program Files (x86)\Windows Kits\10\bin'
$sdkBin = $null
if (Test-Path $kitsRoot) {
  $dirs = Get-ChildItem $kitsRoot -Directory | Sort-Object {
    try { [version]$_.Name } catch { [version]'0.0.0.0' }
  } -Descending
  foreach ($dir in $dirs) {
    $x64 = Join-Path $dir.FullName 'x64'
    if ((Test-Path (Join-Path $x64 'MakeAppx.exe')) -and (Test-Path (Join-Path $x64 'MakePri.exe'))) {
      $sdkBin = $x64
      break
    }
  }
}
if (-not $sdkBin) {
  throw "Windows SDK MakeAppx.exe / MakePri.exe not found under $kitsRoot"
}

$makePri = Join-Path $sdkBin 'MakePri.exe'
$makeAppx = Join-Path $sdkBin 'MakeAppx.exe'
$signTool = Join-Path $sdkBin 'SignTool.exe'

$staging = Join-Path ([IO.Path]::GetTempPath()) ("rallyvox-msix-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $staging | Out-Null

try {
  Copy-Item -LiteralPath $ExePath -Destination (Join-Path $staging 'RallyVox.exe') -Force
  Copy-Item -Path (Join-Path $msixDir 'Assets') -Destination (Join-Path $staging 'Assets') -Recurse -Force

  $manifestTemplate = Get-Content (Join-Path $msixDir 'AppxManifest.xml.in') -Raw -Encoding UTF8
  $manifestXml = $manifestTemplate.Replace('{{VERSION}}', $msixVersion)
  $manifestPath = Join-Path $staging 'AppxManifest.xml'
  [IO.File]::WriteAllText($manifestPath, $manifestXml, [Text.UTF8Encoding]::new($false))

  # 生成单一合并的 resources.pri(单包 .msix 不拆分 scale-200.pri),使 scale-200 与任务栏 altform-unplated 图标生效
  $priConfig = Join-Path $staging 'priconfig.xml'
  & $makePri createconfig /cf $priConfig /dq zh-CN_scale-100 /pv 10.0.0 /o
  if ($LASTEXITCODE -ne 0) { throw "MakePri createconfig failed with exit code $LASTEXITCODE" }
  $priXml = Get-Content -LiteralPath $priConfig -Raw -Encoding UTF8
  $priXml = [Regex]::Replace($priXml, '<packaging>[\s\S]*?</packaging>', '')
  [IO.File]::WriteAllText($priConfig, $priXml, [Text.UTF8Encoding]::new($false))

  & $makePri new /pr $staging /cf $priConfig /mn $manifestPath /of (Join-Path $staging 'resources.pri') /o
  if ($LASTEXITCODE -ne 0) { throw "MakePri new failed with exit code $LASTEXITCODE" }
  Remove-Item -LiteralPath $priConfig -Force

  & $makeAppx pack /d $staging /p $OutPath /o
  if ($LASTEXITCODE -ne 0) { throw "MakeAppx pack failed with exit code $LASTEXITCODE" }

  if ($SignCertThumbprint) {
    if (-not (Test-Path $signTool)) { throw "SignTool.exe not found at $signTool" }
    & $signTool sign /fd SHA256 /sha1 $SignCertThumbprint $OutPath
    if ($LASTEXITCODE -ne 0) { throw "SignTool failed with exit code $LASTEXITCODE" }
  }

  $item = Get-Item -LiteralPath $OutPath
  Write-Output "MSIX built: $($item.FullName) ($($item.Length) bytes, version $msixVersion)"
} finally {
  if (Test-Path $staging) { Remove-Item -LiteralPath $staging -Recurse -Force }
}
