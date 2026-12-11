"""Hash a regular file opened beneath a pinned workspace directory."""

import hashlib
import os
import stat
import sys
from contextlib import ExitStack
from pathlib import Path


def open_posix(root, parts):
    """Open each component relative to a directory descriptor without following links."""
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    with ExitStack() as opened:
        parent = os.open(os.path.sep, flags | os.O_DIRECTORY)
        opened.callback(os.close, parent)
        for segment in (*Path(root).parts[1:], *parts[:-1]):
            parent = os.open(segment, flags | os.O_DIRECTORY, dir_fd=parent)
            opened.callback(os.close, parent)
        return os.open(parts[-1], flags, dir_fd=parent)


def open_windows(root, parts):
    """Hold each directory open without delete sharing and reject reparse points."""
    import ctypes
    import msvcrt
    from ctypes import wintypes

    library = ctypes.WinDLL("kernel32", use_last_error=True)
    create = library.CreateFileW
    create.argtypes = [
        wintypes.LPCWSTR,
        wintypes.DWORD,
        wintypes.DWORD,
        wintypes.LPVOID,
        wintypes.DWORD,
        wintypes.DWORD,
        wintypes.HANDLE,
    ]
    create.restype = wintypes.HANDLE
    close = library.CloseHandle
    close.argtypes = [wintypes.HANDLE]
    close.restype = wintypes.BOOL
    get_attributes = library.GetFileInformationByHandleEx
    get_attributes.argtypes = [
        wintypes.HANDLE,
        ctypes.c_int,
        wintypes.LPVOID,
        wintypes.DWORD,
    ]
    get_attributes.restype = wintypes.BOOL
    invalid_handle = wintypes.HANDLE(-1).value
    read_access = 0x80000000
    read_sharing = 1
    open_existing = 3
    open_reparse_or_directory = 0x00200000 | 0x02000000

    def open_handle(filename):
        handle = create(
            str(filename),
            read_access,
            read_sharing,
            None,
            open_existing,
            open_reparse_or_directory,
            None,
        )
        if handle == invalid_handle:
            raise ctypes.WinError(ctypes.get_last_error())
        return handle

    def verify_handle(handle, directory):
        info = (wintypes.DWORD * 2)()
        file_attribute_tag_info = 9
        if not get_attributes(
            handle, file_attribute_tag_info, info, ctypes.sizeof(info)
        ):
            raise ctypes.WinError(ctypes.get_last_error())
        attributes = info[0]
        if attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise OSError("Reparse point")
        if bool(attributes & stat.FILE_ATTRIBUTE_DIRECTORY) != directory:
            raise OSError("Unexpected file type")

    path = Path(root)
    current = Path(path.anchor)
    with ExitStack() as opened:
        root_handle = open_handle(current)
        opened.callback(close, root_handle)
        verify_handle(root_handle, directory=True)
        for segment in (*path.parts[1:], *parts[:-1]):
            current = current / segment
            directory_handle = open_handle(current)
            opened.callback(close, directory_handle)
            verify_handle(directory_handle, directory=True)
        handle = open_handle(current / parts[-1])
        try:
            verify_handle(handle, directory=False)
            return msvcrt.open_osfhandle(handle, os.O_RDONLY | os.O_BINARY)
        except Exception:
            close(handle)
            raise


def hash_file(root, parts):
    if not os.path.isabs(root) or not parts:
        raise ValueError("Invalid file path")
    for part in parts:
        if not part or part in (".", "..") or any(c in part for c in "/\\:\0"):
            raise ValueError("Invalid file path")
        if os.name == "nt" and (part.endswith((".", " ")) or Path(part).is_reserved()):
            raise ValueError("Invalid file path")
    opener = open_windows if os.name == "nt" else open_posix
    with os.fdopen(opener(root, parts), "rb") as file:
        if not stat.S_ISREG(os.fstat(file.fileno()).st_mode):
            raise OSError("Invalid file type")
        digest = hashlib.sha256()
        for chunk in iter(lambda: file.read(65536), b""):
            digest.update(chunk)
        return digest.hexdigest()


if __name__ == "__main__":
    try:
        print(hash_file(sys.argv[1], sys.argv[2:]))
    except (OSError, ValueError):
        sys.exit(1)
