// Node does not expose Linux xattr or inode-flag inspection. Run this fixed, read-only
// program with isolated system Python; no repo-supplied code, modules, shell or interpreter.
// Status 0 and the exact success token are required. Anything unsupported retains the data.
export const inspectLinuxMetadata = String.raw`
import array, ctypes, fcntl, os, stat, struct, sys

if sys.platform != 'linux':
    sys.exit(1)
mask = int(sys.argv[1])
owned = {p.split(':', 1)[1] for p in sys.argv[2:] if p.startswith('owned:')}
libc = ctypes.CDLL(None, use_errno=True)
attrsize = libc.flistxattr
attrsize.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_size_t]
attrsize.restype = ctypes.c_ssize_t
# Linux FS_IOC_GETFLAGS = _IOR('f', 1, long), on supported x86_64/aarch64 ABIs.
if os.uname().machine not in ('x86_64', 'aarch64') or struct.calcsize('l') != 8:
    sys.exit(1)
getflags = 0x80086601
def mount(fd):
    with open('/proc/self/fdinfo/%d' % fd, 'rb') as info:
        return next(line for line in info if line.startswith(b'mnt_id:'))

def check(parent, name, mnt, kind, root=False, lock=False, backlink=False, last_child=None):
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    try:
        s = os.fstat(fd)
        isdir = stat.S_ISDIR(s.st_mode)
        if root and isdir != (kind in ('tree', 'admin', 'parent')):
            sys.exit(1)
        # Git can prune an empty administrative parent. A shared directory with
        # surviving siblings won't be removed; don't impose our umask on it.
        if last_child is not None and any(entry not in (last_child, last_child + '.lock') for entry in os.listdir(fd)):
            return
        if not isdir and not (stat.S_ISREG(s.st_mode) and s.st_nlink == (2 if lock or kind == 'lock-pair' else 1)):
            sys.exit(1)
        executable = kind == 'tree' and name != '.git' and s.st_mode & 0o111
        mode = (0o777 if isdir or executable else 0o666) & ~mask
        modes = {mode}
        if root and kind == 'tree': modes = {0o700 & ~mask}
        if lock or kind in ('receipt', 'lock-pair'): modes = {0o600}
        if backlink or kind == 'backlink': modes.add(0o600) # atomic move/rollback uses writePrivate
        if s.st_uid != os.geteuid() or s.st_gid != os.getegid() or stat.S_IMODE(s.st_mode) not in modes:
            sys.exit(1)
        # Reject *any* visible namespace, including ACLs and labels. Even ENOTSUP
        # isn't a clean result. Never follow a symlink or cross a nested/bind mount.
        if attrsize(fd, None, 0) != 0 or mount(fd) != mnt:
            sys.exit(1)
        flags = array.array('l', [0])
        fcntl.ioctl(fd, getflags, flags, True)
        if flags[0] & ~(0x80000 | (0x1000 if isdir else 0)): # extent allocation and directory indexing only
            sys.exit(1)
        if isdir and kind != 'parent':
            for child in os.listdir(fd):
                admin = root and kind == 'admin'
                check(fd, child, mnt, kind, lock=admin and os.path.join(path, child) in owned,
                      backlink=admin and child == 'gitdir')
    finally:
        os.close(fd)

for target in sys.argv[2:]:
    kind, path = target.split(':', 1)
    if kind == 'owned': continue # already proven hard links to our lock receipts
    last_child = None
    if kind == 'parent':
        path, last_child = os.path.split(path)
    parent, name = os.path.split(path)
    if os.path.realpath(parent) != parent:
        sys.exit(1)
    pfd = os.open(parent, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        check(pfd, name, mount(pfd), kind, root=True, last_child=last_child)
    finally:
        os.close(pfd)
print('metadata-clear')
`;
