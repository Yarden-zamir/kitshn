# Windows 11 includes curl.exe and tar.exe. Windows on Arm can run these x64 tools.
& {
    $ErrorActionPreference = 'Stop'
    $system = [Environment]::SystemDirectory
    $root = Join-Path ([IO.Path]::GetTempPath()) ("kitshn-" + [guid]::NewGuid())

    function Download($url, $file, $sha256) {
        $path = Join-Path $root $file
        & "$system\curl.exe" -q -fsSL --proto '=https' -o $path $url
        if ($LASTEXITCODE -ne 0) { throw "kitshn: could not download $file." }
        if ($sha256) {
            $stream = [IO.File]::OpenRead($path)
            $hash = [Security.Cryptography.SHA256]::Create()
            try {
                $digest = [BitConverter]::ToString($hash.ComputeHash($stream)).Replace('-', '')
                if ($digest -ne $sha256) { throw "kitshn: checksum mismatch for $file." }
            } finally {
                $stream.Dispose()
                $hash.Dispose()
            }
        }
    }

    New-Item -ItemType Directory -Path $root | Out-Null
    try {
        Write-Host 'Downloading temporary tools for kitshn setup (about 73 MB)...'
        # Windows tar reads the Worker bundle, but cannot decode PortableGit's LZMA options.
        Download 'https://github.com/ip7z/7zip/releases/download/26.06/7zr.exe' '7zr.exe' 'e80db2dad715a6c5adabe292d31ed54e11f4e9b99ca349827b50573b175891bc'
        Download 'https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/PortableGit-2.56.1.2-64-bit.7z.exe' 'tools.7z.exe' '61c3b2828a05e801c8b0f70abfd6df3d8af8c25dfd117d96aadb28f6f326f391'
        Download 'https://github.com/jqlang/jq/releases/download/jq-1.8.2/jq-windows-amd64.exe' 'jq.exe' 'a6fc67fedaf9128a3309a1e2ebb8b986aeccf70122ee46d2cb4849e423f0c627'
        Download 'https://kitshn.com/install.sh' 'install'
        $tools = 'bash','base64','cat','cp','cut','cygpath','date','grep','head','mkdir','mktemp','rm','sleep','stty','tr' |
            ForEach-Object { "usr\bin\$_.exe" }
        $tools += 'msys-2.0','msys-intl-8','msys-iconv-2','msys-pcre2-8-0' | ForEach-Object { "usr\bin\$_.dll" }
        & "$root\7zr.exe" x -t7z -y "-o$root" "$root\tools.7z.exe" @tools | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'kitshn: could not unpack the temporary tools.' }
        foreach ($tool in $tools) {
            if (![IO.File]::Exists("$root\$tool")) { throw "kitshn: missing $tool in the temporary tools." }
        }

        # It checks who made the release. Its path goes over the environment, because the shell sees only its own programs.
        $gh = Get-Command gh -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($gh) { $env:KITSHN_GH = $gh.Source }

        # Use relative paths for native Windows programs, including curl multipart fields.
        # The shell and its temporary files stay inside this copy of the MSYS root.
        $start = @'
set -eu
cd /
PATH="/usr/bin:$(/usr/bin/cygpath -u -S)"
export TMPDIR=. MSYS2_ARG_CONV_EXCL='*'
unset CLOUDFLARE_API_TOKEN
umask 077

# Supply headers and multipart fields on stdin. This also avoids the Windows
# command length limit when Cloudflare asks for a large bucket of assets. A body
# comes from a file. The last --max-time counts, as in install.
curl() {
    local -a args=()
    local config='' option value
    while (($#)); do
        case $1 in
        -H|-F)
            option=$1
            value=$2
            [[ $value != *$'\r'* && $value != *$'\n'* ]] || return 1
            value=${value//\\/\\\\}
            config+="$option \"${value//\"/\\\"}\""$'\n'
            shift ;;
        *) args+=("$1") ;;
        esac
        shift
    done
    printf '%s' "$config" | curl.exe -q -K - --max-time 60 "${args[@]}"
}

# Native jq writes CRLF unless given -b. Keep secrets out of its process arguments.
jq() {
    local -a args=()
    while (($#)); do
        case "$1:${2-}" in
        --arg:token|--arg:jwt|--arg:secret)
            printf '%s' "$3" > "$WORK/$2" || return 1
            args+=(--rawfile "$2" "$WORK/$2")
            shift 2 ;;
        *) args+=("$1") ;;
        esac
        shift
    done
    ./jq.exe -b "${args[@]}"
}

if [[ ${KITSHN_GH-} ]]; then gh() { "$KITSHN_GH" "$@"; }; fi

. ./install --interactive
'@
        $utf8 = New-Object Text.UTF8Encoding($false)
        [IO.File]::WriteAllText("$root\start.sh", $start.Replace("`r`n", "`n"), $utf8)
        $install = [IO.File]::ReadAllText("$root\install")
        [IO.File]::WriteAllText("$root\install", $install.Replace("`r`n", "`n"), $utf8)
        & "$root\usr\bin\bash.exe" --noprofile --norc -p /start.sh
        if ($LASTEXITCODE -ne 0) { throw 'kitshn: setup did not finish.' }
    } finally {
        $env:KITSHN_GH = $null
        Remove-Item -LiteralPath $root -Recurse -Force
    }
}
