"""Descriptor-relative data plane for agent-fs-guard. No grant management on stdin."""
import base64
import contextlib
import secrets
import fcntl
import hashlib
import json
import os
import re
import stat
import sys
import unicodedata
from pathlib import Path

DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
READ = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
LIMIT = 64 * 1024
FILE_LIMIT = 1024 * 1024
STATE = ".agent-fs-guard"
REGISTRY = "folders.json"
PROTECTED = {".openclaw", ".ssh", "keychains", STATE, "secrets", "credentials",
             ".git", "agents", "scripts", "plugins", "safebin"}


def require(condition):
    if not condition:
        raise ValueError("Folder operation denied")


def folded(name):
    return unicodedata.normalize("NFKC", name).casefold()


def safe_name(name):
    key = folded(name)
    require(key not in PROTECTED and key not in ("", ".", "..") and "/" not in key
            and key not in {"auth-profiles.json", "models.json", "service-env"}
            and not key.startswith("openclaw.json")
            and not re.search(r"(?:^|[._-])tokens?(?:[._-]|$)|\.(?:sqlite.*|db)$", key)
            and not key.startswith((".env", ".guard-")) and not key.endswith((".keychain", ".keychain-db"))
            and not any(unicodedata.category(c).startswith("C") for c in key))


def root_parts(home, root):
    parts = Path(root).relative_to(home).parts
    require(parts and str(home.joinpath(*parts)) == root)
    for part in parts:
        safe_name(part)
    return parts


def owned(info):
    require(info.st_uid == os.getuid() and not info.st_mode & 0o022)


@contextlib.contextmanager
def directory(home, parts):
    fd = os.open(home, DIRECTORY)
    try:
        owned(os.fstat(fd))
        with directory_at(fd, parts) as child:
            yield child
    finally:
        os.close(fd)


@contextlib.contextmanager
def directory_at(root, path):
    with contextlib.ExitStack() as stack:
        for component in path:
            child = os.open(component, DIRECTORY, dir_fd=root)
            stack.callback(os.close, child)
            owned(os.fstat(child))
            root = child
        yield root


@contextlib.contextmanager
def regular(parent, name, private=False, limit=LIMIT):
    prior = os.stat(name, dir_fd=parent, follow_symlinks=False)
    require(stat.S_ISREG(prior.st_mode) and prior.st_nlink == 1)
    with os.fdopen(os.open(name, READ, dir_fd=parent), "rb") as stream:
        info = os.fstat(stream.fileno())
        owned(info)
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1
                and os.path.samestat(prior, info) and info.st_size <= limit
                and (not private or not info.st_mode & 0o077))
        yield stream


def validate(home, grants):
    require(isinstance(grants, list))
    roots = set()
    for grant in grants:
        require(isinstance(grant, dict) and set(grant) == {"agent", "path", "mode"})
        agent = grant["agent"]
        require(agent == "*" or re.fullmatch("[a-z0-9_-]+", agent))
        require(grant["mode"] in ("read", "write"))
        parts = tuple(map(folded, root_parts(home, grant["path"])))
        require((agent, parts) not in roots)
        roots.add((agent, parts))
    for agent, parts in roots:
        require(all((agent, parts[:i]) not in roots for i in range(1, len(parts))))


@contextlib.contextmanager
def registry(home, *, exclusive=False):
    with directory(home, [STATE]) as fd:
        require(not os.fstat(fd).st_mode & 0o077)
        fcntl.flock(fd, (fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH) | fcntl.LOCK_NB)
        try:
            with regular(fd, REGISTRY, private=True) as stream:
                grants = json.load(stream)
        except FileNotFoundError:
            grants = []
        validate(home, grants)
        yield fd, grants


def listing(parent):
    entries = []
    with os.scandir(parent) as directory_entries:
        for count, entry in enumerate(directory_entries):
            require(count < 4096)
            try:
                safe_name(entry.name)
                info = entry.stat(follow_symlinks=False)
                owned(info)
                if stat.S_ISDIR(info.st_mode):
                    entries.append(entry.name + "/")
                elif stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= FILE_LIMIT:
                    entries.append(entry.name)
            except (OSError, ValueError):
                continue
    require(sum(len(os.fsencode(name)) for name in entries) <= LIMIT)
    return {"entries": sorted(entries)}


def digest(data):
    return hashlib.sha256(data).hexdigest()


def payload(args):
    data = base64.b64decode(args["base64"], validate=True) if "base64" in args else args["text"].encode()
    require(len(data) <= FILE_LIMIT)
    return data


def snapshot(parent, name):
    with regular(parent, name, limit=FILE_LIMIT) as stream:
        data = stream.read(FILE_LIMIT + 1)
        info = os.fstat(stream.fileno())
        require(len(data) <= FILE_LIMIT and info.st_nlink == 1 and info.st_size == len(data)
                and os.path.samestat(info, os.stat(name, dir_fd=parent, follow_symlinks=False)))
        return data


def open_new(parent, name):
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
    return os.fdopen(os.open(name, flags, 0o600, dir_fd=parent), "wb")


def write_new(stream, data):
    with stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())


@contextlib.contextmanager
def staged(parent, data):
    temp = ".guard-" + secrets.token_hex(16)
    stream = open_new(parent, temp)
    try:
        write_new(stream, data)
        yield temp
    except BaseException:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(temp, dir_fd=parent)
        raise


def replace_file(parent, name, data):
    with staged(parent, data) as temp:
        os.replace(temp, name, src_dir_fd=parent, dst_dir_fd=parent)


def operate(home, agent, tool, args, authorize):
    fields = {
        "folder_grants": set(), "folder_list": {"id", "path"}, "folder_read": {"id", "path"},
        "folder_create": {"id", "path", "text"}, "folder_edit": {"id", "path", "text"},
    }
    require(isinstance(args, dict) and all(isinstance(v, str) for v in args.values()))
    if "base64" in args and tool in ("folder_edit", "folder_create"):
        fields[tool] = {"id", "path", "base64"}
    require(set(args) == fields[tool])
    with registry(home, exclusive=tool == "folder_edit") as (private, grants):
        require(re.fullmatch("[a-z0-9_-]+", agent))
        # Grants are additive. An explicit read cannot narrow a wildcard write.
        allowed = {}
        for entry in grants:
            if entry["agent"] in ("*", agent):
                root = entry["path"]
                if root not in allowed or entry["mode"] == "write":
                    allowed[root] = dict(entry, id=root)
        if tool == "folder_grants":
            return {"grants": list(allowed.values())}
        grant = allowed[args["id"]]
        parts = root_parts(home, grant["path"])
        require(os.path.realpath(grant["path"]) == grant["path"])
        path = args["path"].split("/") if args["path"] else []
        for name in path:
            safe_name(name)
        if tool != "folder_list":
            name = path.pop()
        if tool in ("folder_create", "folder_edit"):
            require(grant["mode"] == "write")
        with directory(home, parts) as root:
            with directory_at(root, path) as parent:
                if tool == "folder_list":
                    return listing(parent)
                if tool == "folder_read":
                    data = snapshot(parent, name)
                    try:
                        text = data.decode("utf-8")
                        require("\x00" not in text)
                        body = {"text": text}
                    except ValueError:
                        body = {"base64": base64.b64encode(data).decode("ascii")}
                    return {**body, "sha256": digest(data)}
                replacement = payload(args)
                with contextlib.ExitStack() as stack:
                    if tool == "folder_edit":
                        original = os.stat(name, dir_fd=parent, follow_symlinks=False)
                        previous = snapshot(parent, name)
                        backup = digest((agent + ":" + grant["path"] + "/" + args["path"]).encode()) + ".bak"
                        saved = stack.enter_context(staged(private, previous))
                        pending = stack.enter_context(staged(parent, replacement))

                    # Both writes and fsyncs must finish before the final host check.
                    authorize()
                    with directory(home, parts) as current, directory_at(current, path) as target:
                        require(os.path.samestat(os.fstat(target), os.fstat(parent)))
                        if tool == "folder_create":
                            write_new(open_new(target, name), replacement)
                            return {"created": True, "sha256": digest(replacement)}
                        latest = os.stat(name, dir_fd=target, follow_symlinks=False)
                        require(stat.S_ISREG(latest.st_mode) and latest.st_nlink == 1
                                and os.path.samestat(original, latest))
                        os.replace(saved, backup, src_dir_fd=private, dst_dir_fd=private)
                        os.replace(pending, name, src_dir_fd=parent, dst_dir_fd=target)
                    return {"changed": True, "sha256": digest(replacement), "backup": backup}


def confirm_invocation():
    print("ready", flush=True)
    require(sys.stdin.buffer.readline(8) == b"commit\n")


if __name__ == "__main__":
    try:
        line = sys.stdin.buffer.readline(2 * 1024 * 1024 + 1)
        require(line.endswith(b"\n"))
        request = json.loads(line)
        print(json.dumps(operate(Path.home(), request["agent"], request["tool"], request["args"], confirm_invocation)))
    except Exception:
        print(json.dumps({"error": "Folder operation refused or incomplete. Check before retrying."}))
