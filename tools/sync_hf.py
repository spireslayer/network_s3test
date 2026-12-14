#!/usr/bin/env python3.12
"""
Reproducible, selective Hugging Face Bucket sync tool for branchstate (3 SOTA games).
Usage:
  python3 tools/sync_hf.py all               # Replace entire bucket with clean tinybunny/ + slaytheprincess/ + va11halla/
  python3 tools/sync_hf.py tinybunny         # Patch only tinybunny/
  python3 tools/sync_hf.py slaytheprincess   # Patch only slaytheprincess/
  python3 tools/sync_hf.py va11halla         # Patch only va11halla/
  python3 tools/sync_hf.py all --dry-run     # Preview exact sync plan without uploading/deleting
"""
import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

BUCKET = "hf://buckets/nanohit1/branchstate"
STAGE_ROOT = Path("/tmp/hf-branchstate-stage")

TB_SOTA = Path("/Volumes/Untitled/tiny_bunny/port/sota/r1")
STP_SITE = Path("/Volumes/Untitled/.stp-audit3/sota/site")
STP_DESK = Path("/Volumes/Untitled/.stp-audit3/play/dist-r2/bucket/objects")
STP_MOB = Path("/Volumes/Untitled/.stp-audit3/play/dist-r2-mobile/bucket/objects")
VA11_SITE = Path("/Volumes/Untitled/va11halla/sota/site")
MILK_OUT = Path("/Volumes/Untitled/milk/sota_out")
MILKOUT_OUT = Path("/Volumes/Untitled/milkoutside/sota_out")
ANALOGUE_OUT = Path("/Volumes/Untitled/Analogue/port/sota_out")
ROADWARDEN_OUT = Path("/Volumes/Untitled/roadwarden/port/sota_out")
SPUNGLASS_OUT = Path("/Volumes/Untitled/SpunGlass/port/sota_out")


def link(src: Path, dst: Path):
    real = src.resolve()
    if not real.is_file():
        raise FileNotFoundError(f"Missing required SOTA asset: {src} -> {real}")
    dst.parent.mkdir(parents=True, exist_ok=True)
    if dst.exists() or dst.is_symlink():
        dst.unlink()
    dst.symlink_to(real)


def link_tree(src_dir: Path, dst_dir: Path, skip_names: set[str] | None = None, skip_suffixes: tuple[str, ...] = ()):
    skip_names = skip_names or set()
    for p in sorted(src_dir.rglob("*")):
        if not p.is_file():
            continue
        if any(part.startswith("._") or part == ".DS_Store" for part in p.relative_to(src_dir).parts):
            continue
        if p.name in skip_names or (skip_suffixes and p.name.endswith(skip_suffixes)):
            continue
        rel = p.relative_to(src_dir)
        link(p, dst_dir / rel)


def write_release_manifest(game_dir: Path, game_id: str, version: str):
    files = {}
    total_bytes = 0
    for p in sorted(game_dir.rglob("*")):
        if p.is_dir() or p.name == "release.json":
            continue
        sz = p.resolve().stat().st_size
        rel = p.relative_to(game_dir).as_posix()
        files[rel] = sz
        total_bytes += sz
    manifest = {
        "game": game_id,
        "version": version,
        "updatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "totalFiles": len(files),
        "totalBytes": total_bytes,
    }
    (game_dir / "release.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return manifest


def stage_tinybunny(out: Path):
    # Boot & snapshot .gz payloads (stream-decompressed in browser via DecompressionStream('gzip'))
    boot_files = [
        "index.json.gz",
        "renpy.wasm.gz",
        "renpy.data.gz",
        "start.zip.gz",
        "stdlib-extra.zip",
        "snap-manifest.json",
        "snap-desktop.json.gz", "snap-desktop.fs.gz", "snap-desktop.mem.gz",
        "snap-phone.json.gz", "snap-phone.fs.gz", "snap-phone.mem.gz",
        "snap-tablet.json.gz", "snap-tablet.fs.gz", "snap-tablet.mem.gz",
    ]
    for name in boot_files:
        link(TB_SOTA / name, out / name)

    # Locales
    for p in sorted((TB_SOTA / "locales").resolve().glob("*.zip")):
        if not p.name.startswith("._"):
            link(p, out / "locales" / p.name)

    # Media shards (Range-read .bin packs, including sota-extra.bin)
    for p in sorted((TB_SOTA / "media").iterdir()):
        if p.name.startswith("._") or not p.name.endswith(".bin"):
            continue
        link(p, out / "media" / p.name)

    return write_release_manifest(out, "tinybunny", "tb-sota-r3")


def stage_slaytheprincess(out: Path):
    eng_src = STP_SITE / "engine"
    eng_files = [
        "sota-extra.bin",
        "sota-extra-index.json.gz",
        "media-index-desktop.json.gz",
        "media-index-mobile.json.gz",
        "renpy.wasm.gz",
        "renpy.data.gz",
        "start.zip.gz",
        "stdlib-extra.zip",
        "snap-manifest.json",
        "snap-desktop.json.gz", "snap-desktop.fs.gz", "snap-desktop.mem.gz",
        "snap-phone.json.gz", "snap-phone.fs.gz", "snap-phone.mem.gz",
        "snap-tablet.json.gz", "snap-tablet.fs.gz", "snap-tablet.mem.gz",
    ]
    for name in eng_files:
        link(eng_src / name, out / "engine" / name)

    # Locales: use 345 KB SOTA split russian.zip + full remaining locales
    for p in sorted((STP_SITE / "locales").glob("*.zip")):
        if p.name.startswith("._"):
            continue
        if p.name == "russian.zip":
            link(STP_SITE / "locales-sota" / "russian.zip", out / "locales" / "russian.zip")
        else:
            link(p, out / "locales" / p.name)

    # Heavy optional UI media (menu video/music, intro bridge, posters)
    link_tree(STP_SITE / "menu-media", out / "menu-media")
    link_tree(STP_SITE / "intro", out / "intro")
    link_tree(STP_SITE / "posters", out / "posters")

    # Unified deduplicated Range-read media packs (audio-01, video-01, mobile-art-01 shared!)
    packs_out = out / "packs" / "objects"
    for name in (
        "audio-01.bin",
        "video-01.bin",
        "original-00.bin", "original-01.bin", "original-02.bin",
        "original-03.bin", "original-04.bin", "original-05.bin", "original-06.bin",
    ):
        link(STP_DESK / name, packs_out / name)
    for name in ("fallback-01.bin", "mobile-art-01.bin"):
        link(STP_MOB / name, packs_out / name)

    # Match the exact, versioned Pages fallback when doing a future --delete sync.
    boot = Path(__file__).resolve().parents[1] / "slaytheprincess" / "engine" / "r4"
    for name in ("runtime.br", "game.br", "renpy.data.br", "renpy.wasm.br", "east.br"):
        link(boot / name, out / "r4" / name)

    return write_release_manifest(out, "slaytheprincess", "stp-sota-r4")


def stage_va11halla(out: Path):
    top_files = [
        "sota-manifest.json.gz",
        "meta-ru.bin.gz",
        "meta-en.bin.gz",
        "scripts-ru.pack.gz",
        "scripts-en.pack.gz",
        "atlases.bin",
        "sfx.bin",
    ]
    for name in top_files:
        link(VA11_SITE / name, out / name)

    link(VA11_SITE / "wasm-jspi" / "butterscotch.wasm.gz", out / "wasm-jspi" / "butterscotch.wasm.gz")
    link(VA11_SITE / "wasm-asyncify" / "butterscotch.wasm.gz", out / "wasm-asyncify" / "butterscotch.wasm.gz")
    link_tree(VA11_SITE / "audio", out / "audio")

    return write_release_manifest(out, "va11halla", "va11-sota-r4")


def stage_milk(out: Path):
    for name in ("index.json.gz", "renpy.wasm.gz", "renpy.data.gz", "start.zip.gz", "stdlib-extra.zip"):
        link(MILK_OUT / name, out / name)
    link(MILK_OUT / "media" / "audio.bin", out / "media" / "audio.bin")
    return write_release_manifest(out, "milk", "milk-sota-r1")


def stage_milkoutside(out: Path):
    for name in ("index.json.gz", "renpy.wasm.gz", "renpy.data.gz", "start.zip.gz", "stdlib-extra.zip"):
        link(MILKOUT_OUT / name, out / name)
    link(MILKOUT_OUT / "media" / "audio.bin", out / "media" / "audio.bin")
    link(MILKOUT_OUT / "media" / "art.bin", out / "media" / "art.bin")
    link_tree(MILKOUT_OUT / "media" / "videos", out / "media" / "videos")
    return write_release_manifest(out, "milkoutside", "milkout-sota-r3")


def stage_analogue(out: Path):
    for name in ("index.json.gz", "renpy.wasm.gz", "renpy.data.gz", "start.zip.gz", "stdlib-extra.zip", "renpy.js.gz", "renpy-pre.js.gz"):
        link(ANALOGUE_OUT / name, out / name)
    for shard in ("art.bin", "omake.bin", "audio.bin", "locale.bin"):
        link(ANALOGUE_OUT / "media" / shard, out / "media" / shard)
    rel = json.loads((ANALOGUE_OUT / "release.json").read_text("utf-8"))
    return write_release_manifest(out, "analogue", rel.get("build", "analogue-sota-r1"))


def stage_roadwarden(out: Path):
    """Boot files + shards + one file per streamed track (audio/**.m4a, played by URL with Range)."""
    # renpy.wasm.gz / renpy.data.gz come from the shared _engine/<v>/ (see stage_engine)
    for name in ("index.json.gz", "start.zip.gz", "index-ru.json.gz", "start-ru.zip.gz", "renpy.js.gz", "renpy-pre.js.gz"):
        link(ROADWARDEN_OUT / name, out / name)
    for shard in ("art.bin", "scripts.bin", "extra.bin", "scripts-ru.bin", "morph-ru.bin"):
        link(ROADWARDEN_OUT / "media" / shard, out / "media" / shard)
    for p in sorted((ROADWARDEN_OUT / "audio").rglob("*.m4a")):
        if not p.name.startswith("._"):
            link(p, out / p.relative_to(ROADWARDEN_OUT))
    rel = json.loads((ROADWARDEN_OUT / "release.json").read_text("utf-8"))
    return write_release_manifest(out, "roadwarden", rel.get("build", "roadwarden-r3"))


def stage_spunglass(out: Path):
    """Boot files + shards + loose streams (music/sounds .m4a, movies .mp4: played by URL with Range)."""
    for name in ("index.json.gz", "start.zip.gz", "renpy.js.gz", "renpy-pre.js.gz"):
        link(SPUNGLASS_OUT / name, out / name)
    for p in sorted((SPUNGLASS_OUT / "media").glob("*.bin")):
        if not p.name.startswith("._"):
            link(p, out / "media" / p.name)
    for top in ("music", "sounds", "movies"):
        for p in sorted((SPUNGLASS_OUT / top).rglob("*")):
            if p.is_file() and not p.name.startswith("._"):
                link(p, out / p.relative_to(SPUNGLASS_OUT))
    rel = json.loads((SPUNGLASS_OUT / "release.json").read_text("utf-8"))
    return write_release_manifest(out, "spunglass", rel.get("build", "spunglass-r1"))


LLQ_OUT = Path("/Volumes/Untitled/llq/port/sota_out")


def stage_llq(out: Path):
    """Long Live The Queen: boot files + shards + loose music streams (.m4a, played by URL with Range)."""
    for name in ("index.json.gz", "start.zip.br", "start-game.zip.br", "renpy.js.gz", "renpy-pre.js.gz", "engine/primary.wasm.br", "engine/secondary.wasm.br", "engine/renpy.data.br"):
        link(LLQ_OUT / name, out / name)
    for p in sorted((LLQ_OUT / "media").glob("*.bin")):
        if not p.name.startswith("._"):
            link(p, out / "media" / p.name)
    for p in sorted(LLQ_OUT.rglob("*.m4a")):
        if p.is_file() and not p.name.startswith("._"):
            link(p, out / p.relative_to(LLQ_OUT))
    rel = json.loads((LLQ_OUT / "release.json").read_text("utf-8"))
    return write_release_manifest(out, "longlivethequeen", rel.get("build", "llq-r1"))


TCOAAL_OUT = Path("/Volumes/Untitled/tcoaal/port/web/hf/thecoffinofandyandleyley")


def stage_tcoaal(out: Path):
    """The Coffin of Andy and Leyley: streamed boot pack + Range asset packs (img/aud/dat) per build dir."""
    link_tree(TCOAAL_OUT, out)
    builds = sorted(p.name for p in (TCOAAL_OUT / "b").iterdir() if p.is_dir() and not p.name.startswith("._"))
    return write_release_manifest(out, "thecoffinofandyandleyley", builds[-1])


OMORI_OUT = Path("/Volumes/Untitled/omori/port/web/hf/omori")


def stage_omori(out: Path):
    """OMORI (RU): streamed boot pack, Range asset packs (img/aud/dat) and loose movies (m/, played by <video> with CORS)."""
    link_tree(OMORI_OUT, out)
    builds = sorted(p.name for p in (OMORI_OUT / "b").iterdir() if p.is_dir() and not p.name.startswith("._"))
    return write_release_manifest(out, "omori", builds[-1])


YAMAH_OUT = Path("/Volumes/Untitled/Operation_MWraith_King/web/out")


def stage_youandmeandher(out: Path):
    """YOU and ME and HER (Nitro+ Diesel on a Squirrel 2.2.4 wasm VM): only what web/out/build.json names —
    the current boot pack, the content-addressed asset packs (a/) and the loose movies (m/, <video> with CORS)."""
    cfg = json.loads((YAMAH_OUT / "build.json").read_text("utf-8"))
    hf = YAMAH_OUT / "hf" / "youandmeandher"
    link(hf / "b" / cfg["build"] / cfg["boot"], out / "b" / cfg["build"] / cfg["boot"])
    for p in cfg["packs"]:
        link(hf / "a" / p["n"], out / "a" / p["n"])
    for rel in cfg["movies"].values():
        link(hf / rel, out / rel)
    return write_release_manifest(out, "youandmeandher", cfg["build"])


ENGINE_DIR = Path(__file__).resolve().parent.parent / "engine"
ENGINE_V = "r3"


def stage_engine(out: Path):
    """Shared Ren'Py web engine (games with sharedEngine: true). Refuses to stage if a game's build
    ships a different engine than the shared one."""
    import hashlib
    for name in ("renpy.wasm.gz", "renpy.data.gz"):
        import gzip
        ref = hashlib.sha256(gzip.decompress((ENGINE_DIR / name).read_bytes())).hexdigest()
        # LLQ ships its own split engine + pruned stdlib (engine/*.br); its renpy.data differs by design.
        for game_out in (ROADWARDEN_OUT, SPUNGLASS_OUT) + ((LLQ_OUT,) if name == "renpy.wasm.gz" else ()):
            got = hashlib.sha256(gzip.decompress((game_out / name).read_bytes())).hexdigest()
            if got != ref:
                raise SystemExit(f"engine mismatch: {game_out / name} != {ENGINE_DIR / name}")
        link(ENGINE_DIR / name, out / ENGINE_V / name)
    # Streaming brotli decoder for .br boot files (lib/hf-transport.js loads it from here first).
    link(ENGINE_DIR.parent / "lib" / "bsbrotli.wasm.gz", out / "lib" / "bsbrotli.wasm.gz")
    return write_release_manifest(out, "_engine", ENGINE_V)


def stage_bseng(out: Path):
    """Native zero-WASM/zero-Python bs_engine builds for all 8 Ren'Py titles
    (reusing existing game media packs on HF with zero duplication)."""
    BSENG_DISTS = {
        "slaytheprincess": Path("/Volumes/Untitled/.stp-audit3/sota/bs_probe/dist"),
        "longlivethequeen": Path("/Volumes/Untitled/llq/port/bs_probe/dist"),
        "milk": Path("/Volumes/Untitled/milk/bs_probe/dist"),
        "milkoutside": Path("/Volumes/Untitled/milkoutside/bs_probe/dist"),
        "analogue": Path("/Volumes/Untitled/Analogue/port/bs_probe/dist"),
        "spunglass": Path("/Volumes/Untitled/SpunGlass/port/bs_probe/dist"),
        "tinybunny": Path("/Volumes/Untitled/tiny_bunny/port/bs_probe/dist"),
        "roadwarden": Path("/Volumes/Untitled/roadwarden/port/bs_probe/dist"),
    }
    for slug, dist in BSENG_DISTS.items():
        g_out = out / slug
        link(dist / "boot.json.gz", g_out / "boot.json.gz")
        link(dist / "ui.json.gz", g_out / "ui.json.gz")
        for opt in ("extra.bin", "main_menu_web.mp4"):
            if (dist / opt).is_file():
                link(dist / opt, g_out / opt)
        if (dist / "chunks").is_dir():
            for p in sorted((dist / "chunks").glob("*.json.gz")):
                if not p.name.startswith("._"):
                    link(p, g_out / "chunks" / p.name)
        if (dist / "chunks" / "ru").is_dir():
            for p in sorted((dist / "chunks" / "ru").glob("*.json.gz")):
                if not p.name.startswith("._"):
                    link(p, g_out / "chunks" / "ru" / p.name)
    return write_release_manifest(out, "bseng", "bseng-multi8-v3")


STAGERS = {
    "_engine": stage_engine,
    "bseng": stage_bseng,
    "tinybunny": stage_tinybunny,
    "slaytheprincess": stage_slaytheprincess,
    "va11halla": stage_va11halla,
    "milk": stage_milk,
    "milkoutside": stage_milkoutside,
    "analogue": stage_analogue,
    "roadwarden": stage_roadwarden,
    "spunglass": stage_spunglass,
    "longlivethequeen": stage_llq,
    "thecoffinofandyandleyley": stage_tcoaal,
    "omori": stage_omori,
    "youandmeandher": stage_youandmeandher,
}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("target", choices=["all", *STAGERS])
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    if STAGE_ROOT.exists():
        shutil.rmtree(STAGE_ROOT)
    STAGE_ROOT.mkdir(parents=True)

    targets = list(STAGERS.keys()) if args.target == "all" else [args.target]
    manifests = {}
    for g in targets:
        m = STAGERS[g](STAGE_ROOT / g)
        manifests[g] = m
        print(f"[stage] {g:16s}: {m['totalFiles']:3d} files | {m['totalBytes']/1048576:8.2f} MiB ({m['version']})")

    if args.target == "all":
        root_m = {
            "bucket": "nanohit1/branchstate",
            "updatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "games": manifests,
        }
        (STAGE_ROOT / "bucket-manifest.json").write_text(json.dumps(root_m, indent=2) + "\n", encoding="utf-8")
        src = STAGE_ROOT
        dst = BUCKET
    else:
        src = STAGE_ROOT / args.target
        dst = f"{BUCKET}/{args.target}"

    cmd = [
        "hf", "buckets", "sync",
        str(src), dst,
        "--delete",
        "--exclude", "._*",
        "--exclude", ".DS_Store",
    ]
    if args.dry_run:
        cmd.append("--dry-run")
    print(f"\n[sync] Running: {' '.join(cmd)}", flush=True)
    subprocess.run(cmd, check=True)


if __name__ == "__main__":
    main()
