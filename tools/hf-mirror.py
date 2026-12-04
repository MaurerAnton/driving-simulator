#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Spiegelt map-assets von raw.githubusercontent.com nach huggingface.co.

GitHub bleibt die Quelle, HF ist der zweite Standort. Alles wird einzeln
geholt, auf Platte gelegt und **ordnerweise** hochgeladen:

- pro Datei einen Commit zu machen ist nicht erlaubt: HF zaehlt
  „128 commits per hour" und antwortet sonst mit 429.
- im Speicher (BytesIO) lehnt Xet ab und die Deduplizierung faellt aus,
  deshalb der Umweg ueber die Platte.

Arten:
  index    index.json und regions.json            – 1 Commit
  parts    N.tar, Bereich start…end               – ein Commit je `batch` Teile
  regions  regions/**                             – ein Commit je `batch` Dateien

Aufruf:
  hf_mirror.py index
  hf_mirror.py parts 1 1110 20
  hf_mirror.py regions 0 0 400
"""
import concurrent.futures as cf
import json
import os
import shutil
import sys
import tempfile
import time
import urllib.parse
import urllib.request


def prt(*a):
    """Umlaute sicher ausgeben, auch wenn die Konsole ASCII kann."""
    txt = " ".join(str(x) for x in a) + "\n"
    try:
        sys.stdout.buffer.write(txt.encode("utf-8", "replace"))
        sys.stdout.buffer.flush()
    except Exception:  # noqa: BLE001
        sys.stdout.write(txt.encode("ascii", "replace").decode())

from huggingface_hub import HfApi

REPO_ID = os.environ.get("HF_REPO", "drivesim/map-assets")
REPO_TYPE = "dataset"
SRC = ("https://raw.githubusercontent.com/"
       "drivesim-org/driving-simulator.ts/main/map-assets")
TREE = ("https://api.github.com/repos/drivesim-org/driving-simulator.ts/git/trees/"
        "main:map-assets/regions?recursive=1")
MAX_PER_COMMIT = 100  # HF empfiehlt <100 Dateien je Commit


def already(api: HfApi) -> set:
    """Was liegt schon im Dataset – damit ein abgebrochener Lauf weiterkommt."""
    return set(api.list_repo_files(REPO_ID, repo_type=REPO_TYPE))


def get(url: str, tries: int = 4):
    for i in range(tries):
        try:
            req = urllib.request.Request(url)
            tok = os.environ.get("GITHUB_TOKEN")
            if tok and "api.github.com" in url:
                req.add_header("Authorization", "Bearer " + tok)
            return urllib.request.urlopen(req, timeout=900).read()
        except Exception:  # noqa: BLE001
            if i == tries - 1:
                raise
            time.sleep(2 ** i * 3)
    raise RuntimeError(url)


def region_paths():
    tree = json.loads(get(TREE).decode())
    return ["regions/" + e["path"] for e in tree["tree"] if e["type"] == "blob"]


def fetch_into(rels, tmp, workers):
    """Holt die Dateien parallel in einen Ordner – Upload danach in einem Rutsch."""
    def one(rel):
        local = os.path.join(tmp, rel)
        os.makedirs(os.path.dirname(local), exist_ok=True)
        with open(local, "wb") as fh:
            fh.write(get(f"{SRC}/{urllib.parse.quote(rel)}"))
        return os.path.getsize(local)

    total = 0
    with cf.ThreadPoolExecutor(workers) as pool:
        for size in pool.map(one, rels):
            total += size
    return total


def upload_batch(api, rels, workers, kind, done_n, todo_n, mib):
    """Laedt rels als einen Ordner hoch; wartet bei 429, statt aufzugeben."""
    with tempfile.TemporaryDirectory() as tmp:
        mib += fetch_into(rels, tmp, workers) / 1048576
        for attempt in range(30):
            try:
                api.upload_folder(
                    folder_path=tmp, path_in_repo="",
                    repo_id=REPO_ID, repo_type=REPO_TYPE,
                    commit_message=f"{kind}: {len(rels)} Dateien")
                break
            except Exception as exc:  # noqa: BLE001
                txt = str(exc)
                limited = "429" in txt or "Too Many Requests" in txt
                # 128 Commits je Stunde: nach ~30 s wird einer wieder frei.
                wait = min(60 + attempt * 30, 300) if limited else 15
                if limited:
                    prt(f"Commit-Limit ({attempt + 1}) – warte {wait} s")
                if attempt == 29:
                    prt(f"FEHLER, Satz wird uebersprungen: {txt[:200]}")
                    return mib, 0
                time.sleep(wait)
    done_n += len(rels)
    prt(f"{done_n}/{todo_n} Dateien, {mib:.0f} MB, Commit mit {len(rels)} Dateien")
    return mib, len(rels)


def main():
    kind = sys.argv[1]
    start = int(sys.argv[2]) if len(sys.argv) > 2 else 1
    end = int(sys.argv[3]) if len(sys.argv) > 3 else 0
    batch = int(sys.argv[4]) if len(sys.argv) > 4 else 20
    workers = int(sys.argv[5]) if len(sys.argv) > 5 else 8
    batch = min(batch, MAX_PER_COMMIT)

    api = HfApi(token=os.environ["HF_TOKEN"])
    done = already(api)
    prt(f"{len(done)} Dateien liegen schon im Dataset")

    if kind == "index":
        rels = ["index.json", "regions.json"]
    elif kind == "parts":
        rels = [f"{n}.tar" for n in range(start, (end or start) + 1)]
    elif kind == "regions":
        allp = region_paths()
        prt(f"{len(allp)} Regionsdateien in GitHub")
        rels = allp[start:end or len(allp)]
    else:
        raise SystemExit(f"unbekannte Art: {kind}")

    todo = [r for r in rels if r not in done]
    if kind == "index":
        # (index.json and regions.json must always be current: they are two small files, and the
        #  mirror is also the only thing that writes them – a stale index would hide new parts)
        todo = rels
    prt(f"{len(todo)} offen, {len(rels) - len(todo)} schon da, {batch} je Commit")

    t0 = time.time()
    mib = 0.0
    ok = 0
    for i in range(0, len(todo), batch):
        mib, n = upload_batch(api, todo[i:i + batch], workers, kind,
                              ok, len(todo), mib)
        ok += n

    prt(f"fertig: {ok} Dateien, {mib:.0f} MB, {(time.time() - t0) / 60:.1f} min")


if __name__ == "__main__":
    main()
