"""Enumerate every retained file, including extended-length Windows paths, and verify archive bytes."""

import hashlib
import os
from pathlib import Path
import stat
import zipfile


def native_path(path: Path) -> Path:
    value = os.path.abspath(path)
    if os.name == "nt" and not value.startswith("\\\\?\\"):
        value = "\\\\?\\UNC\\" + value[2:] if value.startswith("\\\\") else "\\\\?\\" + value
    return Path(value)


def files(root: Path, *, missing_ok: bool = False):
    root = native_path(root)
    try:
        info = root.lstat()
    except FileNotFoundError:
        if missing_ok:
            return
        raise
    if not stat.S_ISDIR(info.st_mode) or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        raise ValueError(f"Expected an ordinary evidence directory: {root}")
    pending = [root]
    while pending:
        directory = pending.pop()
        with os.scandir(directory) as children:
            for child in sorted(children, key=lambda entry: entry.name):
                path = Path(child.path)
                info = child.stat(follow_symlinks=False)
                if child.is_symlink() or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
                    raise ValueError(f"Linked evidence is unsupported: {path}")
                if stat.S_ISDIR(info.st_mode):
                    pending.append(path)
                elif stat.S_ISREG(info.st_mode):
                    yield path.relative_to(root).as_posix(), path
                else:
                    raise ValueError(f"Unsupported evidence entry: {path}")


def file_hash(path: Path) -> str:
    with native_path(path).open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def verify_archive(path: Path, expected: dict[str, str]) -> None:
    with zipfile.ZipFile(native_path(path)) as archive:
        if sorted(archive.namelist()) != sorted(expected):
            raise ValueError("Frozen archive membership differs from the file manifest.")
        for name, digest in expected.items():
            with archive.open(name) as stream:
                if hashlib.file_digest(stream, "sha256").hexdigest() != digest:
                    raise ValueError(f"Archived evidence changed: {name}")
