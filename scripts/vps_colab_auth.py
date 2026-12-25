"""One-time standalone Google Colab OAuth2 setup for the Oracle VPS (zero gcloud CLI required in Docker).

Usage on VPS (host or container):
  python3 scripts/vps_colab_auth.py --client-id <CID> --client-secret <CSEC> --out-dir ./data/colab_profile
Or if you already authorized with gcloud on the VPS:
  gcloud auth application-default login --scopes=openid,https://www.googleapis.com/auth/userinfo.email,https://www.googleapis.com/auth/cloud-platform,https://www.googleapis.com/auth/colaboratory
  cp ~/.config/gcloud/application_default_credentials.json /opt/sensenova-v5-editor/data/colab_profile/
  chmod 600 /opt/sensenova-v5-editor/data/colab_profile/application_default_credentials.json
"""

from __future__ import annotations

import argparse
import json
import os
import stat
import sys
from pathlib import Path
from urllib.parse import urlencode

import httpx

SCOPES = "openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/colaboratory"
REDIRECT_URI = "http://localhost:8085/"


def main() -> int:
    ap = argparse.ArgumentParser(description="Standalone Colab OAuth2 ADC creator (0600, zero token printing).")
    ap.add_argument("--client-id", required=True)
    ap.add_argument("--client-secret", required=True)
    ap.add_argument("--quota-project", default="opendirector-colab")
    ap.add_argument("--out-dir", default="/opt/sensenova-v5-editor/data/colab_profile")
    args = ap.parse_args()

    out_dir = Path(args.out_dir).expanduser().resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    os.chmod(out_dir, 0o700)

    url = "https://accounts.google.com/o/oauth2/v2/auth?" + urlencode({
        "client_id": args.client_id,
        "redirect_uri": REDIRECT_URI,
        "response_type": "code",
        "scope": SCOPES,
        "access_type": "offline",
        "prompt": "consent",
    })
    print("Open this URL in your browser and approve access:\n")
    print(url)
    print("\nAfter redirect to localhost:8085/?code=..., paste the `code` query value below:")
    code = input("Authorization code: ").strip()
    if not code:
        print("Aborted: empty code.", file=sys.stderr)
        return 1

    r = httpx.post("https://oauth2.googleapis.com/token", data={
        "client_id": args.client_id,
        "client_secret": args.client_secret,
        "code": code,
        "redirect_uri": REDIRECT_URI,
        "grant_type": "authorization_code",
    }, timeout=20.0)
    if r.status_code != 200:
        print(f"Token exchange failed: HTTP {r.status_code}", file=sys.stderr)
        return 1
    tok = r.json()
    if not tok.get("refresh_token"):
        print("No refresh_token returned; re-run with prompt=consent.", file=sys.stderr)
        return 1

    adc = {
        "type": "authorized_user",
        "client_id": args.client_id,
        "client_secret": args.client_secret,
        "refresh_token": tok["refresh_token"],
        "quota_project_id": args.quota_project,
    }
    adc_path = out_dir / "application_default_credentials.json"
    fd = os.open(adc_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, (json.dumps(adc, indent=2) + "\n").encode("utf-8"))
    finally:
        os.close(fd)
    os.chmod(adc_path, stat.S_IRUSR | stat.S_IWUSR)
    print(f"Saved 0600 credentials to {adc_path} (values never printed).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
