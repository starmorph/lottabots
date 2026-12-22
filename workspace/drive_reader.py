"""Read the mounted drive using directory descriptors; never follow links."""
from __future__ import annotations

import base64
import codecs
import errno
import hashlib
import uuid
import json
import os
import stat
import sys
from contextlib import ExitStack

DIRECTORY = os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW
PAGE = 32768


class DriveConflict(Exception):
    pass


def publish_new(directory: int, staged: str, name: str) -> None:
    # Publish a complete file exclusively. Some mounted filesystems only
    # implement exclusive rename, while others implement hard links.
    try:
        os.link(staged, name, src_dir_fd=directory, dst_dir_fd=directory,
                follow_symlinks=False)
    except OSError as error:
        if error.errno not in (errno.ENOSYS, errno.EOPNOTSUPP, errno.EPERM) or sys.platform != "linux":
            raise
        import ctypes
        libc = ctypes.CDLL(None, use_errno=True)
        if libc.renameat2(directory, os.fsencode(staged), directory, os.fsencode(name), 1):
            code = ctypes.get_errno()
            raise OSError(code, os.strerror(code))


def change_file(directory: int, name: str, request: dict) -> dict:
    lock = ".render-bots-lock-" + hashlib.sha256(os.fsencode(name)).hexdigest()
    staged = ".render-bots-stage-" + uuid.uuid4().hex
    try:
        os.mkdir(lock, dir_fd=directory)
    except FileExistsError:
        raise DriveConflict("Another drive edit is pending for this file.")
    try:
        if request["mode"] == "upload":
            encoded = base64.b64decode(request["base64"], validate=True)
        elif request["mode"] == "create":
            encoded = request["content"].encode("utf-8")
        else:
            fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
            with os.fdopen(fd, "rb") as source:
                if not stat.S_ISREG(os.fstat(fd).st_mode):
                    raise ValueError()
                data = source.read(1024 * 1024 + 1)
            if len(data) > 1024 * 1024 or b"\0" in data:
                raise DriveConflict("Drive edits require a UTF-8 text file of at most 1 MiB.")
            text = data.decode("utf-8")
            old = request["oldText"]
            if not old or text.count(old) != 1:
                raise DriveConflict("Read the current file and select one unique passage to edit.")
            encoded = text.replace(old, request["newText"], 1).encode("utf-8")
        limit = 4000000 if request["mode"] == "upload" else 1024 * 1024
        if len(encoded) > limit:
            raise DriveConflict("The edited file exceeds 1 MiB.")
        fd = os.open(staged, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644, dir_fd=directory)
        try:
            with os.fdopen(fd, "wb") as target:
                target.write(encoded)
            if request["mode"] in ("create", "upload"):
                try:
                    publish_new(directory, staged, name)
                except FileExistsError:
                    if request["mode"] != "upload":
                        raise DriveConflict("A file already exists at that path.")
                    existing = os.open(name, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=directory)
                    with os.fdopen(existing, "rb") as source:
                        if not stat.S_ISREG(os.fstat(existing).st_mode) or source.read(len(encoded) + 1) != encoded:
                            raise DriveConflict("A different file already has that name in this folder. Rename the upload or choose the existing file.")
            else:
                os.replace(staged, name, src_dir_fd=directory, dst_dir_fd=directory)
        finally:
            try:
                os.unlink(staged, dir_fd=directory)
            except FileNotFoundError:
                pass
        return {"path":request["path"], "bytes":len(encoded), "sha256":hashlib.sha256(encoded).hexdigest()}
    finally:
        os.rmdir(lock, dir_fd=directory)


def inspect(root: str, request: dict) -> dict:
    path = request["path"]
    parts = path.split("/") if path else []
    if any(p in ("", ".", "..") or "\0" in p for p in parts):
        raise ValueError()
    mode = request["mode"]
    with ExitStack() as stack:
        def opened(name: str, flags: int, parent: int | None = None) -> int:
            fd = os.open(name, flags, dir_fd=parent)
            stack.callback(os.close, fd)
            return fd
        directory = opened(root, DIRECTORY)
        if any(p.startswith(".render-bots-") for p in parts):
            raise ValueError()
        for part in (parts[:-1] if mode in ("read", "snapshot", "attachment", "upload", "create", "edit") else parts):
            if mode in ("create", "upload"):
                try:
                    os.mkdir(part, dir_fd=directory)
                except FileExistsError:
                    pass
            directory = opened(part, DIRECTORY, directory)
        if mode in ("create", "edit", "upload"):
            return change_file(directory, parts[-1], request)
        if mode in ("read", "snapshot", "attachment"):
            fd = opened(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, directory)
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                raise ValueError()
            if mode == "attachment":
                with os.fdopen(os.dup(fd), "rb") as source:
                    data = source.read(4000001)
                if not data or len(data) > 4000000:
                    raise DriveConflict("Choose a nonempty file up to 4 MB to attach.")
                return {"base64": base64.b64encode(data).decode("ascii")}
            if mode == "snapshot":
                with os.fdopen(os.dup(fd), "rb") as source:
                    data = source.read(300001)
                if len(data) > 300000:
                    raise DriveConflict("Text artifacts support up to 300 KB per drive file.")
                if not data or b"\0" in data:
                    raise DriveConflict("Choose a nonempty UTF-8 text file.")
                return {"content": data.decode("utf-8"), "nextOffset": None}
            offset = request["offset"]
            os.lseek(fd, offset, os.SEEK_SET)
            data = os.read(fd, PAGE + 1)
            if b"\0" in data:
                raise UnicodeError()
            decoder = codecs.getincrementaldecoder("utf-8")()
            more = len(data) > PAGE
            content = decoder.decode(data[:PAGE], final=not more)
            consumed = len(data[:PAGE]) - len(decoder.getstate()[0])
            return {"content": content, "nextOffset": offset + consumed if more else None}

        entries: list[dict] = []
        scanned = 0
        incomplete = False
        needle = request.get("query", "").casefold()
        def visit(parent: int, prefix: str, depth: int) -> None:
            nonlocal scanned, incomplete
            with os.scandir(parent) as children:
                for child in children:
                    if scanned >= 10000 or (mode == "find" and len(entries) >= 100):
                        incomplete = True
                        break
                    scanned += 1
                    if child.name.startswith(".render-bots-"):
                        continue
                    relative = "/".join(filter(None, (prefix, child.name)))
                    try:
                        folder = child.is_dir(follow_symlinks=False)
                        if not folder and not child.is_file(follow_symlinks=False):
                            continue
                        if mode == "list" or (not folder and needle in relative.casefold()):
                            entries.append({"path": relative, "directory": folder})
                        if folder and mode == "find":
                            if depth >= 32:
                                incomplete = True
                                continue
                            sub = os.open(child.name, DIRECTORY, dir_fd=parent)
                            try:
                                visit(sub, relative, depth + 1)
                            finally:
                                os.close(sub)
                    except OSError:
                        incomplete = True
        visit(directory, path, 0)
        entries.sort(key=lambda e: (not e["directory"], e["path"]))
        offset = request["offset"]
        return {"entries": entries[offset:offset+100], "incomplete": incomplete,
                "nextOffset": offset+100 if offset+100 < len(entries) else None}


if __name__ == "__main__":
    try:
        # Root comes from trusted application code, never the request.
        result = inspect(sys.argv[1], json.load(sys.stdin) if sys.argv[2] == "-" else json.loads(base64.b64decode(sys.argv[2])))
    except DriveConflict as error:
        result = {"error": str(error)}
    except UnicodeError:
        result = {"error": "This file has no UTF-8 text preview."}
    except (OSError, ValueError, IndexError):
        result = {"error": "Drive path is unavailable. Search again if the file moved."}
    print(json.dumps(result, ensure_ascii=True))
