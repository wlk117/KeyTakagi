param([switch]$Run)
$ErrorActionPreference='Stop'
$projectRoot=Split-Path -Parent $PSScriptRoot
Push-Location $projectRoot
try {
    & pnpm build
    if($LASTEXITCODE -ne 0){throw '前端构建失败'}
    $cargo=Join-Path $env:USERPROFILE '.cargo\bin\cargo.exe'
    if(-not (Test-Path -LiteralPath $cargo)){throw '请先安装 Rust stable'}
    $vcvars='C:\BuildTools\VC\Auxiliary\Build\vcvars64.bat'
    if(-not (Test-Path -LiteralPath $vcvars)){
        $vswhere=Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
        if(Test-Path -LiteralPath $vswhere){
            $vsPath=& $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
            if($vsPath){$vcvars=Join-Path $vsPath 'VC\Auxiliary\Build\vcvars64.bat'}
        }
    }
    if(-not (Test-Path -LiteralPath $vcvars)){throw '请安装 Visual Studio C++ 桌面生成工具和 Windows SDK'}
    & cmd /c "`"$vcvars`" >nul && `"$cargo`" build --release --manifest-path src-tauri\Cargo.toml --features tauri/custom-protocol --bin KuroCat"
    if($LASTEXITCODE -ne 0){throw 'Windows 程序构建失败'}
    $appDir=Join-Path $projectRoot 'app'
    New-Item -ItemType Directory -Path $appDir -Force | Out-Null
    $appPath=Join-Path $appDir 'KuroCat.exe'
    $runningPets=@(Get-Process KuroCat -ErrorAction SilentlyContinue | Where-Object {$_.Path -eq $appPath})
    foreach($pet in $runningPets){Stop-Process -Id $pet.Id;[void]$pet.WaitForExit(5000)}
    Copy-Item -LiteralPath (Join-Path $projectRoot 'src-tauri\target\release\KuroCat.exe') -Destination $appPath -Force
    Write-Output "已生成：$appPath"
    if($Run){Start-Process -FilePath $appPath -WorkingDirectory $appDir}
} finally { Pop-Location }
