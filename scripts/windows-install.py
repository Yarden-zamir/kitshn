"""Exercise Windows PowerShell, the portable tools and the guided installer in a real terminal."""

import base64
import io
import json
import os
import re
import subprocess
import tarfile
import tempfile
import threading
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

from winpty import PtyProcess

public = Path("packages/edge/public")
entry = (public / "install.ps1").read_text(encoding="utf-8")
shell = (public / "install").read_text(encoding="utf-8")
token = "synthetic-token-123"
asset = bytes(range(256))
digest = "ab" * 16
bundle = io.BytesIO()
with tarfile.open(fileobj=bundle, mode="w:gz") as archive:
    for path, content in {
        "version": b"smoke\n",
        "worker.js": b"export default {}",
        "assets.json": json.dumps({"/test.png": {"hash": digest, "type": "image/png", "size": len(asset)}}).encode(),
        f"assets/ab/{digest}": asset,
    }.items():
        info = tarfile.TarInfo(path)
        info.size = len(content)
        archive.addfile(info, io.BytesIO(content))

writes = []
# A second run gets an answer that the installer cannot read, which must not stop it.
schedules = {"schedules": []}


class Cloudflare(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        path = self.path.split("?")[0].removeprefix("/accounts/acc")
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        if path == "/bundle":
            data = bundle.getvalue()
        else:
            upload = path == "/workers/assets/upload"
            assert self.headers["Authorization"] == "Bearer " + ("upload-jwt" if upload else token)
            if self.command != "GET" and not path.endswith("/telemetry/query"):
                writes.append(path)
            result = {
                "/user/tokens/verify": {"status": "active"},
                "/accounts": [{"id": "acc"}],
                "/workers/subdomain": {"subdomain": "studio"},
                "/zones": [{"id": "zone", "name": "example.com"}],
                "/access/organizations": {"auth_domain": "team.cloudflareaccess.com"},
                "/access/identity_providers": [{"id": "pin", "type": "onetimepin"}],
                "/r2/buckets": {"buckets": []},
                "/r2/buckets/kitshn/lifecycle": {"rules": []},
                "/workers/scripts/kitshn/assets-upload-session": {"jwt": "upload-jwt", "buckets": [[digest]]},
                "/workers/assets/upload": {"jwt": "complete-jwt"},
                "/workers/scripts/kitshn/schedules": schedules,
            }.get(path, [])
            if upload:
                assert base64.b64encode(asset) in body
            if path == "/workers/scripts/kitshn":
                assert b"complete-jwt" in body and b"export default {}" in body
                secret = {"type": "secret_text", "name": "CLOUDFLARE_API_TOKEN", "text": token}
                assert json.dumps(secret, separators=(",", ":")).encode() in body
            if path in ("/access/apps", "/access/policies", "/access/custom_pages") and self.command == "POST":
                result = dict(json.loads(body), id=str(len(writes)), aud="aud", uid="page")
            reply = {"success": True, "result": result}
            if isinstance(result, list):
                reply["result_info"] = dict(count=len(result), page=1, total_count=len(result), per_page=50)
            data = json.dumps(reply).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    do_PUT = do_POST = do_PATCH = do_GET


def run(root, answer, expected, domain="Example.com"):
    writes.clear()
    env = {k: v for k, v in os.environ.items() if not k.startswith(("KITSHN_", "CLOUDFLARE_"))}
    env.update(TMP=str(root), TEMP=str(root), NO_PROXY="127.0.0.1")
    proc = PtyProcess.spawn([
        "powershell.exe", "-NoProfile", "-Command",
        "& ([scriptblock]::Create([IO.File]::ReadAllText('entry.ps1')))",
    ], cwd=str(root), env=env, dimensions=(60, 200))
    proc.fileobj.settimeout(120)
    prompts = [("Cloudflare domain", domain), ("Owner email", "Owner@example.com"),
               ("token (hidden)", token), ("[y/N]", answer)]
    output = ""
    try:
        while True:
            output += proc.read(4096)
            if prompts and prompts[0][0] in output:
                proc.write(prompts.pop(0)[1] + "\r")
    except EOFError:
        pass
    assert token not in output
    assert expected in output, output
    assert (proc.wait() == 0) == (answer == "y"), output
    assert not list(root.glob("kitshn-*")), "temporary files left behind"
    if answer == "y":
        assert {"/workers/assets/upload", "/workers/scripts/kitshn"} <= set(writes)
        assert "/workers/scripts/kitshn/secrets" not in writes
        readable = isinstance(schedules, dict)
        assert ("/workers/scripts/kitshn/schedules" in writes) == readable, writes
        assert ("could not set the daily wake-up" in output) != readable, output
    else:
        assert not writes


with tempfile.TemporaryDirectory(prefix="Windows setup ") as directory, HTTPServer(("127.0.0.1", 0), Cloudflare) as server:
    root = Path(directory)
    # Fetch only pinned public tools. Run every setup against local files and loopback.
    for url, name in re.findall(r"Download '(https://[^']+)' '([^']+)' '[0-9a-f]{64}'", entry):
        urllib.request.urlretrieve(url, root / name)
    assert entry.count('& "$system\\curl.exe"') == 1
    entry = re.sub(r'& "\$system\\curl.exe".*', 'Copy-Item -LiteralPath $file -Destination $path\n        $LASTEXITCODE = 0', entry)
    local = f"http://127.0.0.1:{server.server_port}"
    shell = shell.replace("https://api.cloudflare.com/client/v4", local)
    shell = shell.replace("https://github.com/Yarden-zamir/kitshn/releases/latest/download/kitshn-edge.tar.gz", local + "/bundle")
    (root / "install").write_text(shell, encoding="utf-8", newline="\r\n")
    (root / "entry.ps1").write_text(entry, encoding="utf-8", newline="\r\n")
    threading.Thread(target=server.serve_forever, daemon=True).start()
    git_bash = subprocess.run([r"C:\Program Files\Git\bin\sh.exe", "-s", "--", "--interactive"],
                              input=shell.encode(), capture_output=True)
    assert git_bash.returncode == 1 and b"Open PowerShell" in git_bash.stderr and not writes, git_bash
    run(root, "n", "setup cancelled before making changes")
    run(root, "y", "Installed kitshn smoke at https://kitshn.example.com")
    schedules = []
    run(root, "y", "Installed kitshn smoke at https://kitshn.studio.workers.dev", domain="")
    (root / "jq.exe").write_bytes(b"corrupt")
    run(root, "", "checksum mismatch for jq.exe")
    server.shutdown()
