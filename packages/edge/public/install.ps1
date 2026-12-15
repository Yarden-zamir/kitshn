# Windows 11 includes curl.exe and tar.exe. Windows on Arm can run these x64 tools.
& {
    $ErrorActionPreference = 'Stop'
    $system = [Environment]::SystemDirectory
    $root = Join-Path ([IO.Path]::GetTempPath()) ("kitshn-" + [guid]::NewGuid())

    function Download($url, $file, $sha256) {
        $path = Join-Path $root $file
        & "$system\curl.exe" -q -fsSL --proto '=https' -o $path $url
        if ($LASTEXITCODE -ne 0) { throw "kitshn: could not download $file." }
        if ($sha256 -and (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $sha256) {
            throw "kitshn: checksum mismatch for $file."
        }
    }

    New-Item -ItemType Directory -Path $root | Out-Null
    try {
        Write-Host 'Downloading temporary tools for kitshn setup (about 200 MB)...'
        Download 'https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/Git-2.56.1.2-64-bit.tar.bz2' 'git.tar.bz2' '72af905d9b890c0d3f9d5107dad790cc9a6218d9fd66514556cb790e5ea91875'
        Download 'https://github.com/jqlang/jq/releases/download/jq-1.8.2/jq-windows-amd64.exe' 'jq.exe' 'a6fc67fedaf9128a3309a1e2ebb8b986aeccf70122ee46d2cb4849e423f0c627'
        Download 'https://github.com/Yarden-zamir/kitshn/releases/download/edge/kitshn-install.sh' 'install'
        $tools = 'bash','base64','cat','cp','cut','cygpath','date','grep','head','mkdir','mktemp','rm','sleep','stty','tr' |
            ForEach-Object { "usr/bin/$_.exe" }
        & "$system\tar.exe" -xf "$root\git.tar.bz2" -C $root 'usr/bin/*.dll' @tools
        if ($LASTEXITCODE -ne 0) { throw 'kitshn: could not unpack the temporary tools.' }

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
# command length limit when Cloudflare asks for a large bucket of assets.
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
    printf '%s' "$config" | curl.exe -q -K - "${args[@]}"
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

. ./install --interactive
'@
        $utf8 = New-Object Text.UTF8Encoding($false)
        [IO.File]::WriteAllText("$root\start.sh", $start.Replace("`r`n", "`n"), $utf8)
        $install = [IO.File]::ReadAllText("$root\install")
        [IO.File]::WriteAllText("$root\install", $install.Replace("`r`n", "`n"), $utf8)
        & "$root\usr\bin\bash.exe" --noprofile --norc -p /start.sh
        if ($LASTEXITCODE -ne 0) { throw 'kitshn: setup did not finish.' }
    } finally {
        Remove-Item -LiteralPath $root -Recurse -Force
    }
}
