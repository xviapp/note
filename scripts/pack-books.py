"""Package a static HTML directory or a built bookshelf without changing the source."""

import argparse
import json
import re
from urllib.parse import unquote, urljoin, urlsplit
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

parser = argparse.ArgumentParser()
parser.add_argument("directory", type=Path)
parser.add_argument("--catalog", type=Path)
parser.add_argument("--out", type=Path, default=Path("artifacts/htmlbooks"))
args = parser.parse_args()
root = args.directory.resolve()
out = args.out.resolve()
if out.is_relative_to(root):
    parser.error("输出目录不能位于书籍目录内。")
out.mkdir(parents=True, exist_ok=True)


def pack(name, manifest, folders):
    entries = manifest.get("volumes", [manifest])
    for item in entries:
        cover = item.get("cover")
        if cover and not (root / cover).is_file():
            optimized = Path(cover).with_suffix(".webp")
            if not (root / optimized).is_file():
                parser.error(f"找不到封面 {cover}")
            item["cover"] = optimized.as_posix()
        entry = root / item.get("entry", "index.html")
        if not entry.is_file() or not entry.resolve().is_relative_to(root):
            parser.error(f"找不到入口 {entry}")
    dest = out / (name + ".htmlbook")
    with ZipFile(dest, "w", ZIP_DEFLATED, compresslevel=3) as archive:
        archive.writestr("book.json", json.dumps(manifest, ensure_ascii=False))
        landing = {item.get("entry", "index.html") for item in entries}
        files = {}
        for folder in folders:
            for path in sorted(folder.rglob("*")):
                relative = path.relative_to(root)
                if any(part.startswith(".") for part in relative.parts):
                    continue
                if path.is_file() and path.resolve().is_relative_to(root) and relative.as_posix() != "book.json":
                    files[relative.as_posix()] = path

        def priority(key):
            suffix = files[key].suffix.lower()
            if suffix == ".css":
                return 0
            if suffix in (".woff", ".woff2", ".ttf", ".otf"):
                return 1
            if key in landing:
                return 2
            return 3 if suffix in (".htm", ".html") else 4

        for key in sorted(files, key=priority):
            path = files.pop(key, None)
            if not path:
                continue
            archive.write(path, key)
            if path.suffix.lower() in (".htm", ".html"):
                for ref in re.findall(r"""(?:src|href)\s*=\s*["']([^"']+)""", path.read_text(errors="replace"), re.I):
                    target = urlsplit(urljoin("/" + key, ref))
                    asset = unquote(target.path.lstrip("/"))
                    if not target.netloc and not target.scheme and asset in files and priority(asset) == 4:
                        archive.write(files.pop(asset), asset)
    print(dest, flush=True)


catalog = args.catalog or root.parent / "shelf/catalog.json"
if args.catalog or ((root / "books").is_dir() and catalog.exists()):
    for slug, info in json.loads(catalog.read_text()).items():
        if Path(slug).name != slug or slug in (".", ".."):
            parser.error("无效书籍目录")
        base = f"books/{slug}"
        book = dict(version=1, title=info["title"], author=info.get("author", ""))
        if "volumes" in info:
            book["volumes"] = volumes = []
            for key, volume in info["volumes"].items():
                prefix = f"{base}/{key}"
                cover = f"{prefix}/{volume['book_cover']}" if "book_cover" in volume else volume.get("cover")
                volumes.append(dict(title=volume["title"], entry=f"{prefix}/index.html", cover=cover))
        else:
            book["entry"] = f"{base}/index.html"
            book["cover"] = f"{base}/{info['book_cover']}" if "book_cover" in info else info.get("cover")
        pack(slug, book, [root / base, root / "shelf"])
else:
    metadata = root / "book.json"
    book = json.loads(metadata.read_text()) if metadata.exists() else dict(version=1, title=root.name, entry="index.html")
    pack(root.name, book, [root])
