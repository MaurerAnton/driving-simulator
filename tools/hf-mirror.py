#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Spiegelt map-assets von raw.githubusercontent.com nach huggingface.co.

Der Weg: GitHub bleibt die Quelle, HF ist der zweite Standort. Alles wird
einzeln geholt, auf Platte gelegt und mit Pfad hochgeladen – nur so greift
Xet (haelt man die Datei im Speicher, lehnt HF sie mit „binary IO buffer is
not supported" ab und die Deduplizierung faellt aus).

Arten:
  parts   N.tar, Bereich start…end
  index   index.json und regions.json
  regions regions/** – in Saetzen, damit nicht 30 000 Commits entstehen

Aufruf:
  hf_mirror.py parts   1 1110 8
  hf_mirror.py index
  hf_mirror.py regions 0 2000 8
"""
import concurrent.futures as cf
import json
import os
import shutil
import sys
import tempfile
import time
import urllib.request

from huggingface_hub import HfApi

REPO_ID = os.environ.get("HF_REPO", "drivesim/map-assets")
REPO_TYPE = "dataset"
SRC = ("https://raw.githubusercontent.com/"
       "drivesim-org/driving-simulator.ts/main/map-assets")
TREE = ("https://api.github.com/repos/drivesim-org/driving-simulator.ts/git/trees/"
        "main:map-assets/regions?recursive=1")


def already(api: HfApi) -> set[str]:
    """Was liegt schon im Dataset – damit ein abgebrochener Lauf weiterkommt."""
    return set(api.list_repo_files(REPO_ID, repo_type=REPO_TYPE))


def get(url: str, tries: int = 4) -> bytes:
    for i in range(tries):
        try:
            req = urllib.request.Request(url)
            tok = os.environ.get("GITHUB_TOKEN")
            if tok and "api.github.com" in url:
                req.add_header("Authorization", "Bearer " + tok)
            return urllib.request.urlopen(req, timeout=600).read()
        except Exception:  # noqa: BLE001
            if i == tries - 1:
                raise
            time.sleep(2 ** i * 5)
    raise RuntimeError(url)


def region_paths() -> list[str]:
    tree = json.loads(get(TREE).decode())
    return ["regions/" + e["path"] for e in tree["tree"] if e["type"] == "blob"]


def main() -> None:
    kind = sys.argv[1]
    start = int(sys.argv[2]) if len(sys.argv) > 2 else 1
    end = int(sys.argv[3]) if len(sys.argv) > 3 else 0
    workers = int(sys.argv[4]) if len(sys.argv) > 4 else 8

    api = HfApi(token=os.environ["HF_TOKEN"])
    done = already(api)
    print(f"{len(done)} Dateien liegen schon im Dataset", flush=True)

    if kind == "index":
        rels = ["index.json", "regions.json"]
    elif kind == "parts":
        rels = [f"{n}.tar" for n in range(start, (end or start) + 1)]
    elif kind == "regions":
        allp = region_paths()
        print(f"{len(allp)} Regionsdateien in GitHub", flush=True)
        rels = allp[start:end or len(allp)]
    else:
        raise SystemExit(f"unbekannte Art: {kind}")

    todo = [r for r in rels if r not in done]
    print(f"{len(todo)} offen, {len(rels) - len(todo)} schon da", flush=True)

    t0 = time.time()
    mib = 0

    def one(rel: str) -> None:
        nonlocal mib
        with tempfile.TemporaryDirectory() as tmp:
            local = os.path.join(tmp, "f")
            with open(local, "wb") as fh:
                fh.write(get(f"{SRC}/{rel}"))
            size = os.path.getsize(local)
            api.upload_file(path_or_fileobj=local, path_in_repo=rel,
                            repo_id=REPO_ID, repo_type=REPO_TYPE)
            mib += size
        return rel

    def batch(rels_: list[str]) -> None:
        """Regionssatz: erst holen, dann als Ordner in einem Rutsch hochladen."""
        with tempfile.TemporaryDirectory() as tmp:
            for rel in rels_:
                local = os.path.join(tmp, rel)
                os.makedirs(os.path.dirname(local), exist_ok=True)
                with open(local, "wb") as fh:
                    fh.write(get(f"{SRC}/{rel}"))
            api.upload_folder(folder_path=tmp, path_in_repo="",
                              repo_id=REPO_ID, repo_type=REPO_TYPE,
                              commit_message=f"regions: {len(rels_)} Dateien")

    ok = 0
    if kind == "regions":
        size = 400
        for i in range(0, len(todo), size):
            for attempt in range(4):
                try:
                    batch(todo[i:i + size])
                    break
                except Exception as exc:  # noqa: BLE001
                    print(f"FEHLER Satz {i}: {exc}", flush=True)
                    time.sleep(2 ** attempt * 5)
            ok += min(size, len(todo) - i)
            print(f"{ok}/{len(todo)} Regionsdateien", flush=True)
    else:
        with cf.ThreadPoolExecutor(workers) as pool:
            for n, fut in enumerate(cf.as_completed(
                    [pool.submit(one, r) for r in todo]), 1):
                try:
                    fut.result()
                    ok += 1
                except Exception as exc:  # noqa: BLE001
                    print(f"FEHLER: {exc}", flush=True)
                if n % 25 == 0:
                    print(f"{n}/{len(todo)}, {mib / 1048576:.0f} MB, "
                          f"{(time.time() - t0) / 60:.1f} min", flush=True)

    print(f"fertig: {ok} Dateien, {mib / 1048576:.0f} MB, "
          f"{(time.time() - t0) / 60:.1f} min", flush=True)


if __name__ == "__main__":
    main()
