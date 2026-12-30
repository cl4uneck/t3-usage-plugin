# Windows PowerShell 5.1+ or PowerShell 7. This block keeps settings local when piped to iex.
& {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'
    $repo = 'cl4uneck/t3-usage-plugin'
    $dir = $env:T3_USAGE_MONITOR_DIR
    if (!$dir) { $dir = Join-Path $env:USERPROFILE 't3code-usage-monitor' }
    $version = $env:T3_CODE_VERSION
    $sourceBuild = $false
    $companionAction = $null

    for ($i = 0; $i -lt $args.Count; $i++) {
        switch -Regex ($args[$i]) {
            '^--?source-?build$' { $sourceBuild = $true }
            '^--?(with|uninstall)-?companion$' {
                if ($companionAction) { throw 'Choose one companion action.' }
                $companionAction = '--' + $Matches[1].ToLowerInvariant() + '-companion'
            }
            '^--?dir$' { $dir = $args[++$i]; if (!$dir) { throw 'Missing directory' } }
            '^--?(t3-)?version$' { $version = $args[++$i]; if (!$version) { throw 'Missing version' } }
            '^(-h|--help)$' { Write-Host 'install.ps1 [--version 0.1.18] [--dir PATH] [--source-build] [-WithCompanion | -UninstallCompanion]'; return }
            default {
                if ($args[$i] -like '-*') { throw "Unknown option $($args[$i])" }
                $version = $args[$i]
            }
        }
    }

    function Read-AsarVersion($path) {
        $reader = [IO.BinaryReader]::new([IO.File]::OpenRead($path))
        try {
            $reader.BaseStream.Position = 4
            $offset = 8L + $reader.ReadUInt32()
            $reader.BaseStream.Position = 12
            $length = $reader.ReadUInt32()
            if (!$length -or $length -gt 32MB) { return }
            $header = [Text.Encoding]::UTF8.GetString($reader.ReadBytes($length)) | ConvertFrom-Json
            $entry = $header.files.'package.json'
            if (!$entry -or $entry.size -lt 1 -or $entry.size -gt 1MB) { return }
            $reader.BaseStream.Position = $offset + [long]$entry.offset
            $pkg = [Text.Encoding]::UTF8.GetString($reader.ReadBytes($entry.size)) | ConvertFrom-Json
            return $pkg.version
        } finally { $reader.Dispose() }
    }

    function Read-T3DirectoryVersion($directory) {
        $pattern = '^\d+\.\d+\.\d+(?:-[a-z0-9]+(?:[.-][a-z0-9]+)*)?$'
        if (!$directory -or $directory -match 'Extensions') { return }
        try {
                foreach ($name in @('resources/app/package.json', 'resources/package.json', 'package.json')) {
                    $path = Join-Path $directory $name
                    try {
                        $pkg = Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json
                        if ($pkg.version -match $pattern) { return $pkg.version }
                    } catch { continue }
                }
                try {
                    $packaged = Read-AsarVersion (Join-Path $directory 'resources/app.asar')
                    if ($packaged -match $pattern) { return $packaged }
                } catch { } # Fall back to executable metadata.
                foreach ($file in Get-ChildItem -LiteralPath $directory -File -Filter 'T3 Code*.exe' -ErrorAction SilentlyContinue | Where-Object { $_.Name -notmatch 'Extensions' }) {
                    foreach ($value in @($file.VersionInfo.ProductVersion, $file.VersionInfo.FileVersion)) {
                        if ($value -match '\d+\.\d+\.\d+(?:-[\w.-]+)?') { return $Matches[0] }
                    }
                }
        } catch { } # A missing or inaccessible installation is ignored.
    }

    function Find-T3DesktopVersion {
        $bases = @()
        if ($env:LOCALAPPDATA) { $bases += (Join-Path $env:LOCALAPPDATA 'Programs'), $env:LOCALAPPDATA }
        if ($env:ProgramFiles) { $bases += $env:ProgramFiles }
        $pattern = '^\d+\.\d+\.\d+(?:-[a-z0-9]+(?:[.-][a-z0-9]+)*)?$'
        foreach ($base in $bases) {
            foreach ($folder in Get-ChildItem -LiteralPath $base -Directory -Filter 'T3 Code*' -ErrorAction SilentlyContinue | Where-Object { $_.Name -notmatch 'Extensions' }) {
                $found = Read-T3DirectoryVersion $folder.FullName
                if ($found) { return $found }
            }
        }
        try {
            $keys = @('HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
                'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
                'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*')
            foreach ($entry in Get-ItemProperty -Path $keys -ErrorAction SilentlyContinue | Where-Object {
                $_.DisplayName -match '^T3 Code' -and $_.DisplayName -notmatch 'Extensions'
            }) {
                if ($entry.InstallLocation -match 'Extensions') { continue }
                $found = Read-T3DirectoryVersion $entry.InstallLocation
                if ($found) { return $found }
                if ($entry.DisplayVersion -match $pattern) { return $entry.DisplayVersion }
            }
        } catch { } # Registry access can be unavailable.
    }

    function Save-HttpsFile([Uri]$uri, $path) {
        $request = [Net.HttpWebRequest]::CreateHttp($uri)
        $request.UserAgent = 'T3-Usage-Monitor'
        $response = $request.GetResponse()
        try {
            if ($response.ResponseUri.Scheme -ne 'https') { throw 'Refusing insecure download redirect' }
            $output = [IO.File]::OpenWrite($path)
            try { $response.GetResponseStream().CopyTo($output) }
            finally { $output.Dispose() }
        } finally { $response.Dispose() }
    }

    function Expand-SafeZip($zip, $unpacked) {
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $prefix = [IO.Path]::GetFullPath($unpacked) + [IO.Path]::DirectorySeparatorChar
        $archive = [IO.Compression.ZipFile]::OpenRead($zip)
        try {
            foreach ($entry in $archive.Entries) {
                $name = $entry.FullName.Replace('\', '/')
                $attrs = $entry.ExternalAttributes
                if (!$name -or $name -match '^/|:|(^|/)\.\.(/|$)' -or $null -eq $attrs -or
                    ($attrs -band [IO.FileAttributes]::ReparsePoint) -or (($attrs -shr 16) -band 0xf000) -eq 0xa000) {
                    throw "Unsafe ZIP entry: $name"
                }
                $target = [IO.Path]::GetFullPath([IO.Path]::Combine($prefix, $name))
                if (!$target.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) -or $target.Length -le $prefix.Length) {
                    throw "Unsafe ZIP entry: $name"
                }
                if ($name.EndsWith('/')) {
                    [void][IO.Directory]::CreateDirectory($target)
                } else {
                    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target))
                    [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $target, $false)
                }
            }
        } finally { $archive.Dispose() }
    }

    if ($companionAction) {
        if (!(Get-Command node.exe -ErrorAction SilentlyContinue)) { throw 'The companion requires Node.js 22 or later.' }
        & node.exe -e 'process.exit(parseInt(process.versions.node,10) >= 22 ? 0 : 1)'
        if ($LASTEXITCODE) { throw 'The companion requires Node.js 22 or later.' }
        if ($companionAction -eq '--uninstall-companion') {
            $folder = Join-Path $dir 'companion'
            if (!(Test-Path -LiteralPath $folder)) { Write-Host 'Companion is not installed.'; return }
            $folder = (Get-Item -LiteralPath $folder -Force).FullName
            $marker = Join-Path $folder '.t3-usage-monitor'
            foreach ($path in @($folder, $marker, (Join-Path $folder 'daemon'), (Join-Path $folder 'daemon/index.js'))) {
                if ((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
                    throw 'Refusing to remove a linked companion folder or file.'
                }
            }
            if ([IO.File]::ReadAllText($marker) -cne "T3 Usage Monitor Companion`n") { throw 'Unmanaged companion folder.' }
            Push-Location -LiteralPath $folder
            try {
                & node.exe daemon/index.js cleanup
                if ($LASTEXITCODE) { throw 'Companion cleanup failed. Stop the daemon and retry.' }
            } finally { Pop-Location }
            Remove-Item -LiteralPath $folder -Recurse -Force
            Write-Host 'Companion removed.'
            return
        }
    }
    if (!$version) { $version = Find-T3DesktopVersion }
    if ($version) {
        $version = $version -replace '^v', ''
        if ($version -notmatch '^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$') {
            throw 'Invalid T3 Code version. Try --version 0.1.18.'
        }
    }
    $dir = [IO.Path]::GetFullPath($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($dir))
    $options = @('--dir', $dir)
    if ($version) { $options += @('--version', $version) }
    if ($companionAction) { $options += $companionAction }
    if (($sourceBuild -or $companionAction) -and $PSCommandPath -and $PSScriptRoot) {
        $installer = Join-Path $PSScriptRoot 'install.mjs'
        if (Test-Path -LiteralPath $installer -PathType Leaf) {
            if ($sourceBuild) { $options += '--source-build' }
            & node.exe $installer @options
            if ($LASTEXITCODE) { throw "Installation failed ($LASTEXITCODE)" }
            return
        }
    }
    $stage = Join-Path $dir ('.install-' + [Guid]::NewGuid().ToString('N'))
    $backup = Join-Path $stage 'previous'
    $dist = Join-Path $dir 'dist'
    [void][IO.Directory]::CreateDirectory($stage)
    $protocol = [Net.ServicePointManager]::SecurityProtocol
    try {
        [Net.ServicePointManager]::SecurityProtocol = $protocol -bor [Net.SecurityProtocolType]::Tls12
        $list = Join-Path $stage 'releases.json'
        Save-HttpsFile "https://api.github.com/repos/$repo/releases" $list
        $releases = Get-Content -LiteralPath $list -Raw -Encoding UTF8 | ConvertFrom-Json
        $release = $releases | Where-Object {
            !$_.draft -and (!$_.prerelease -or $_.tag_name -like 'v0.*')
        } | Select-Object -First 1
        $tag = $release.tag_name
        if (!$tag -or $tag -notmatch '^v\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$') { throw 'No compatible release.' }
        $frontend = "t3-usage-monitor-frontend-$tag-t3-$version.zip"
        if (!$companionAction -and !$sourceBuild -and $version -and $release.assets.name -ccontains $frontend) {
            $name = $frontend
        } else {
            $name = "t3-usage-monitor-module-$tag.zip"
            if (!(Get-Command node.exe -ErrorAction SilentlyContinue)) {
                throw 'No matching prebuilt frontend. Check --version 0.1.18 or install Node.js and Git to build from source.'
            }
        }
        $base = "https://github.com/$repo/releases/download/$tag"
        $zip = Join-Path $stage 'bundle.zip'
        $sums = Join-Path $stage 'SHA256SUMS'
        Save-HttpsFile "$base/SHA256SUMS" $sums
        $rows = @(Get-Content -LiteralPath $sums -Encoding UTF8 | Where-Object { $_.EndsWith("  $name") })
        if ($rows.Count -ne 1 -or $rows[0] -cnotmatch ('^[a-f0-9]{64}  ' + [regex]::Escape($name) + '$')) {
            throw "Missing or ambiguous checksum for $name"
        }
        Write-Host "Downloading $name"
        Save-HttpsFile "$base/$name" $zip
        if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne $rows[0].Substring(0, 64)) {
            throw "SHA-256 mismatch for $name"
        }
        $unpacked = Join-Path $stage 'unpacked'
        Expand-SafeZip $zip $unpacked
        if ($name -ne $frontend) {
            if ($sourceBuild -or (!$companionAction -and $version)) { $options += '--source-build' }
            & node.exe (Join-Path $unpacked 'install.mjs') @options
            if ($LASTEXITCODE) { throw "Installation failed ($LASTEXITCODE)" }
            return
        }
        if (!(Test-Path -LiteralPath (Join-Path $unpacked 'index.html') -PathType Leaf)) {
            throw 'Missing frontend index.html'
        }
        [IO.File]::WriteAllText((Join-Path $unpacked '.t3-usage-monitor'), 'T3 Usage Monitor')
        if (Test-Path -LiteralPath $dist) {
            if (((Get-Item -LiteralPath $dist -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) -or
                !(Test-Path -LiteralPath (Join-Path $dist '.t3-usage-monitor') -PathType Leaf)) {
                throw "Refusing to replace an unmanaged folder $dist"
            }
            [IO.Directory]::Move($dist, $backup)
        }
        try { [IO.Directory]::Move($unpacked, $dist) }
        catch {
            if (Test-Path -LiteralPath $backup) { [IO.Directory]::Move($backup, $dist) }
            throw
        }
        if (Test-Path -LiteralPath $backup) { Remove-Item -LiteralPath $backup -Recurse -Force }
        try { Set-Clipboard -Value $dist } catch { Write-Warning 'Copy the folder path below.' }
        Write-Host "Custom Frontend folder: $dist"
        Write-Host '1. Open View -> Use Custom Frontend... in T3 Code and paste the folder path.'
        Write-Host '2. Choose Trust and Use.'
        Write-Host '3. To undo, select View -> Restore Bundled Frontend.'
    } finally {
        [Net.ServicePointManager]::SecurityProtocol = $protocol
        if (Test-Path -LiteralPath $backup) { Write-Warning "Previous frontend preserved in $backup" }
        else { Remove-Item -LiteralPath $stage -Recurse -Force }
    }
} @args
