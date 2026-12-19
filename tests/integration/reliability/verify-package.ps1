# Run after pnpm build from an existing pnpm installation, with no registry requests.
# pwsh -NoProfile -File tests/integration/reliability/verify-package.ps1
[CmdletBinding()]
param([string]$StoreDir)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $true
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "../../..")).Path
$base = (Resolve-Path -LiteralPath ([IO.Path]::GetTempPath())).Path.TrimEnd('\','/')
$name = "code-agent-accept-" + [guid]::NewGuid().ToString()
$temp = (New-Item -ItemType Directory -Path (Join-Path $base $name)).FullName
$consumer = (New-Item -ItemType Directory -Path (Join-Path $temp "consumer")).FullName
$envBefore = @{}
Push-Location -LiteralPath $repo
try {
    if (-not $StoreDir) {
        $modules = Get-Content -Raw -LiteralPath "node_modules/.modules.yaml"
        $versioned = [regex]::Match($modules, '(?m)^storeDir: (.+)$').Groups[1].Value.Trim()
        if (-not $versioned) { throw "需要已安装工作区依赖，或通过 -StoreDir 指定 pnpm 缓存目录" }
        $StoreDir = Split-Path -Parent $versioned
    }
    $settings = @{
        HOME = $temp
        USERPROFILE = $temp
        NPM_CONFIG_USERCONFIG = (Join-Path $temp "empty.npmrc")
        NPM_CONFIG_OFFLINE = "true"
        NO_COLOR = "1"
    }
    foreach ($key in $settings.Keys) {
        $envBefore[$key] = [Environment]::GetEnvironmentVariable($key)
        [Environment]::SetEnvironmentVariable($key, $settings[$key])
    }

    pnpm pack --pack-destination $consumer
    $tar = Get-ChildItem -LiteralPath $consumer -Filter "*.tgz" -File
    $pkg = tar -xOf $tar.FullName package/package.json | ConvertFrom-Json
    if ($pkg.name -ne "code-agent-cli" -or $pkg.bin.'code-agent' -ne "./dist/index.js") {
        throw "安装包缺少 code-agent 入口"
    }
    $sha = [Security.Cryptography.SHA512]::HashData([IO.File]::ReadAllBytes($tar.FullName))
    $integrity = "sha512-" + [Convert]::ToBase64String($sha)
    Write-Output $integrity

    # The offline store may have every locked package but no registry metadata.
    # Keep the workspace's transitive resolutions and pin the single local tarball
    # to its actual manifest and integrity. Do not link or copy node_modules.
    $ref = "file:" + $tar.Name
    $manifest = @{name="package-consumer"; private=$true; dependencies=@{"code-agent-cli"=$ref}}
    $manifest | ConvertTo-Json | Set-Content -Encoding utf8 -LiteralPath (Join-Path $consumer "package.json")
    $lock = (Get-Content -LiteralPath "pnpm-lock.yaml" -Raw).Replace("`r`n","`n")
    if (-not $lock.StartsWith("lockfileVersion: '9.0'")) { throw "需使用 pnpm lockfile 9" }
    $importer = $lock.Substring(0,$lock.IndexOf("`npackages:"))
    $dependencies = foreach ($item in $pkg.dependencies.PSObject.Properties) {
        $key = [regex]::Escape($item.Name)
        $match = [regex]::Match($importer, "(?m)^      '?$key'?:\n        specifier: (.+)\n        version: (.+)$")
        if (-not $match.Success -or $match.Groups[1].Value.Trim("'") -ne $item.Value) {
            throw "包内依赖与锁文件不匹配 $($item.Name)"
        }
        "      '$($item.Name)': $($match.Groups[2].Value)"
    }
    $consumerLock = @(
        $lock.Substring(0,$lock.IndexOf("`nimporters:"))
        "importers:"
        "  .:"
        "    dependencies:"
        "      code-agent-cli:"
        "        specifier: $ref"
        "        version: $ref"
        "packages:"
        "  code-agent-cli@${ref}:"
        "    resolution: {integrity: $integrity, tarball: $ref}"
        "    version: $($pkg.version)"
        "    hasBin: true"
        $lock.Substring($lock.IndexOf("`npackages:")+10)
        "  code-agent-cli@${ref}:"
        "    dependencies:"
        $dependencies
    )
    $consumerLock | Set-Content -LiteralPath (Join-Path $consumer "pnpm-lock.yaml") -Encoding utf8
    pnpm --dir $consumer install --prod --offline --frozen-lockfile --ignore-scripts --store-dir $StoreDir
    $installed = Join-Path $consumer "node_modules/code-agent-cli/dist/index.js"
    if ((Get-FileHash -LiteralPath $installed).Hash -ne (Get-FileHash -LiteralPath "dist/index.js").Hash) {
        throw "安装后的入口与当前构建不符"
    }
    $runner = Join-Path $temp "package-smoke.mjs"
    pnpm exec esbuild tests/integration/reliability/package-smoke.ts --bundle --platform=node --format=esm --outfile=$runner
    Push-Location -LiteralPath $consumer
    try {
        $help = & (Join-Path $consumer "node_modules/.bin/code-agent.ps1") --help
        if (($help -join "`n") -notmatch '--trust-workspace' -or ($help -join "`n") -notmatch '--verify') {
            throw "安装后的 code-agent --help 缺少本期参数"
        }
        Write-Output "PASS code-agent --help"
        node $runner $installed
    } finally { Pop-Location }
} finally {
    Pop-Location
    foreach ($key in $envBefore.Keys) { [Environment]::SetEnvironmentVariable($key,$envBefore[$key]) }
    $target = (Resolve-Path -LiteralPath $temp).Path
    if ((Split-Path -Parent $target) -ne $base -or (Split-Path -Leaf $target) -ne $name) {
        throw "临时目录不匹配，已停止清理"
    }
    Remove-Item -LiteralPath $target -Recurse -Force
}
