#! /usr/bin/python3
# SPDX-License-Identifier: LGPL-2.1-or-later

"""Manage a cluster of virtualization hosts for live migration

libvirt has no notion of a cluster, so this keeps one: each node knows the address, SSH host key,
and SSH public key of all others, and lets them log in as root. That is what libvirtd needs for
migrating to a qemu+ssh:// URI. There is no daemon and no master. Each operation runs on the host
that the user is logged into, and sends this very script to the other nodes through SSH, so that
these don't need to have the same version of Cockpit.

usage: cluster.py OPERATION < JSON-ARGUMENTS

This must run as root. The result is JSON on stdout. Failures that the user can do something about
are {"error": {"code": ..., "detail": ...}}, the UI has the messages for the codes.
"""

import base64
import binascii
import contextlib
import errno
import fcntl
import glob
import hashlib
import json
import os
import re
import shlex
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor

CLUSTER_DIR = "/etc/cockpit/machines-cluster"
STATE_FILE = f"{CLUSTER_DIR}/cluster.json"
KEY_FILE = f"{CLUSTER_DIR}/id_ed25519"
KNOWN_HOSTS = f"{CLUSTER_DIR}/known_hosts"
LOCK_FILE = f"{CLUSTER_DIR}/lock"
SSH_CONFIG = "/etc/ssh/ssh_config.d/50-cockpit-machines-cluster.conf"
AUTHORIZED_KEYS = os.path.expanduser("~root/.ssh/authorized_keys")
# Marks our lines in authorized_keys
MARKER = "cockpit-machines-cluster"

CONNECT_TIMEOUT = 5
REMOTE_TIMEOUT = 40

HOSTKEY_TYPES = ("ssh-ed25519", "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521", "ssh-rsa")

# Everything else is assumed to be reachable from several hosts, like NFS or CephFS
LOCAL_FILESYSTEMS = {
    "bcachefs", "btrfs", "exfat", "ext2", "ext3", "ext4", "f2fs", "jfs", "ntfs", "ntfs3", "overlay", "ramfs",
    "reiserfs", "squashfs", "tmpfs", "vfat", "xfs", "zfs",
}
# The same file can have different inode numbers on different hosts
UNSTABLE_INODES = {"9p", "cifs", "fuse.sshfs", "smb3", "virtiofs"}


class ClusterError(Exception):
    def __init__(self, code, detail=None):
        super().__init__(code)
        self.code = code
        self.detail = detail


def run(cmd, stdin=None, timeout=30, env=None):
    return subprocess.run(cmd, input=stdin, stdin=subprocess.DEVNULL if stdin is None else None,
                          capture_output=True, text=True, timeout=timeout, check=False,
                          env={**os.environ, "LC_ALL": "C.UTF-8", **(env or {})})


def write_file(path, content, mode):
    """Atomically replace a file, but leave it alone if it is already right"""
    path = os.path.realpath(path)
    with contextlib.suppress(OSError), open(path) as f:
        if f.read() == content and os.fstat(f.fileno()).st_mode & 0o777 == mode:
            return
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".cluster-")
    try:
        with os.fdopen(fd, "w") as f:
            os.fchmod(f.fileno(), mode)
            f.write(content)
            f.flush()
            os.fsync(f.fileno())
        os.rename(tmp, path)
    except BaseException:
        os.unlink(tmp)
        raise


#
# Cluster state
#
# {"nodes": {ID: {"name", "address", "port", "hostkey", "pubkey", "rev", "removed"}}}
#
# Any node can be changed at any time, possibly while others are down. For each entry the highest
# revision wins, so states can be merged in any order. Removed nodes stay in there, or else they
# would come back from a node that missed the removal.
#

@contextlib.contextmanager
def locked():
    os.makedirs(CLUSTER_DIR, mode=0o700, exist_ok=True)
    with open(LOCK_FILE, "w") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        yield


def valid_address(address):
    return isinstance(address, str) and re.fullmatch(r"[A-Za-z0-9_:][A-Za-z0-9_.:%-]*", address) is not None


def valid_port(port):
    return isinstance(port, int) and 0 < port < 65536


def valid_key(key):
    return isinstance(key, str) and re.fullmatch(r"[a-z0-9-]+ [A-Za-z0-9+/]+=*", key) is not None


def check_state(state):
    # These end up in root's authorized_keys and in ssh command lines
    for node in state["nodes"].values():
        if not (valid_address(node["address"]) and valid_port(node["port"]) and
                valid_key(node["hostkey"]) and valid_key(node["pubkey"]) and isinstance(node["rev"], int)):
            raise ClusterError("invalid-state")
    return state


def read_state():
    try:
        with open(STATE_FILE) as f:
            return check_state(json.load(f))
    except FileNotFoundError:
        return {"nodes": {}}


def merge(a, b):
    nodes = dict(a["nodes"])
    for node_id, node in b["nodes"].items():
        mine = nodes.get(node_id)
        # the last item only makes this independent of the order
        if mine is None or (
                (node["rev"], node["removed"], json.dumps(node, sort_keys=True)) >
                (mine["rev"], mine["removed"], json.dumps(mine, sort_keys=True))):
            nodes[node_id] = node
    return {"nodes": nodes}


def live(state):
    return {node_id: node for node_id, node in state["nodes"].items() if not node["removed"]}


def key_blob(key):
    try:
        return base64.b64decode(key.split()[1], validate=True)
    except (binascii.Error, IndexError) as e:
        raise ClusterError("invalid-state") from e


def key_id(pubkey):
    return hashlib.sha256(key_blob(pubkey)).hexdigest()[:16]


def fingerprint(key):
    return "SHA256:" + base64.b64encode(hashlib.sha256(key_blob(key)).digest()).decode().rstrip("=")


def own_pubkey(create=False):
    if not os.path.exists(KEY_FILE):
        if not create:
            return None
        with locked():
            if not os.path.exists(KEY_FILE):
                res = run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", MARKER, "-f", KEY_FILE])
                if res.returncode != 0:
                    raise ClusterError("internal", res.stderr)
    with open(KEY_FILE + ".pub") as f:
        return " ".join(f.read().split()[:2])


def known_hosts_name(address, port):
    return address if port == 22 else f"[{address}]:{port}"


def update_authorized_keys(pubkeys):
    try:
        with open(AUTHORIZED_KEYS) as f:
            old = f.read().splitlines()
    except FileNotFoundError:
        if not pubkeys:
            return
        os.makedirs(os.path.dirname(AUTHORIZED_KEYS), mode=0o700, exist_ok=True)
        old = []
    lines = [line for line in old if line.split()[-1:] != [MARKER]]
    # libvirt only needs to run commands
    lines += [f"restrict {pubkey} {MARKER}" for pubkey in sorted(pubkeys)]
    write_file(AUTHORIZED_KEYS, "".join(line + "\n" for line in lines), 0o600)


def leave(forget_key):
    """Forget about the cluster, needs the lock"""
    update_authorized_keys([])
    for path in (SSH_CONFIG, STATE_FILE, KNOWN_HOSTS, *((KEY_FILE, KEY_FILE + ".pub") if forget_key else ())):
        with contextlib.suppress(FileNotFoundError):
            os.unlink(path)


def store(state, replace=False):
    """Merge into the local state and put it into effect; returns the result"""
    check_state(state)
    own_id = key_id(own_pubkey(create=True))
    with locked():
        if not replace:
            state = merge(read_state(), state)
        nodes = live(state)
        if own_id not in nodes or len(nodes) < 2:
            # nobody else is left, or this host got removed and needs a new identity to come back
            leave(forget_key=own_id not in nodes)
            return state

        others = [node for node_id, node in nodes.items() if node_id != own_id]
        write_file(KNOWN_HOSTS, "".join(f"{known_hosts_name(n['address'], n['port'])} {n['hostkey']}\n"
                                        for n in others), 0o600)
        # libvirt's URIs have no way to specify known hosts
        write_file(SSH_CONFIG,
                   "# Generated by Cockpit for migrating virtual machines\n"
                   "Match localuser root\n"
                   f"    GlobalKnownHostsFile /etc/ssh/ssh_known_hosts /etc/ssh/ssh_known_hosts2 {KNOWN_HOSTS}\n",
                   0o644)
        update_authorized_keys([n["pubkey"] for n in others])
        write_file(STATE_FILE, json.dumps(state, indent=2, sort_keys=True) + "\n", 0o600)
        return state


#
# SSH
#

def own_source():
    if "__file__" in globals():
        with open(__file__) as f:
            return f.read()
    # Cockpit runs this with python3 -c
    return sys.orig_argv[sys.orig_argv.index("-c") + 1]


class Login:
    """A way to run this script on another host as root"""

    def __init__(self, address, port, hostkey, user="root", password=None):
        self.address = address
        self.port = port
        self.hostkey = hostkey
        self.user = user
        self.password = password

    def ssh(self, command, stdin="", timeout=REMOTE_TIMEOUT):
        with tempfile.TemporaryDirectory(dir=CLUSTER_DIR, prefix=".ssh-") as tmpdir:
            known_hosts = f"{tmpdir}/known_hosts"
            write_file(known_hosts, f"{known_hosts_name(self.address, self.port)} {self.hostkey}\n", 0o600)
            cmd = ["ssh", "-T", "-p", str(self.port), "-l", self.user,
                   "-o", f"ConnectTimeout={CONNECT_TIMEOUT}",
                   "-o", "ServerAliveInterval=5",
                   "-o", "StrictHostKeyChecking=yes",
                   "-o", f"UserKnownHostsFile={known_hosts}",
                   "-o", "GlobalKnownHostsFile=/dev/null",
                   "-o", "UpdateHostKeys=no",
                   "-o", "ControlPath=none",
                   "-o", "LogLevel=ERROR"]
            env = {}
            if self.password is None:
                cmd += ["-i", KEY_FILE, "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes"]
            else:
                askpass = f"{tmpdir}/askpass"
                write_file(askpass, "#!/bin/sh\nprintf '%s\\n' \"$CLUSTER_PASSWORD\"\n", 0o700)
                cmd += ["-o", "PubkeyAuthentication=no",
                        "-o", "PreferredAuthentications=password,keyboard-interactive",
                        "-o", "NumberOfPasswordPrompts=1"]
                env = {"SSH_ASKPASS": askpass, "SSH_ASKPASS_REQUIRE": "force", "CLUSTER_PASSWORD": self.password}
            try:
                res = run([*cmd, "--", self.address, command], stdin=stdin, timeout=timeout, env=env)
            except subprocess.TimeoutExpired as e:
                raise ClusterError("unreachable", f"{self.address}: timeout") from e

        # ssh's own failures
        if res.returncode == 255:
            if "Permission denied" in res.stderr or "Too many authentication failures" in res.stderr:
                raise ClusterError("login-failed", res.stderr.strip())
            if "verification failed" in res.stderr:
                raise ClusterError("hostkey-changed", res.stderr.strip())
            raise ClusterError("unreachable", res.stderr.strip())
        return res

    def call(self, operation, args=None, timeout=REMOTE_TIMEOUT):
        source = own_source()
        stdin = source + json.dumps(args or {})
        loader = f"import sys; exec(sys.stdin.read({len(source)}))"
        command = f"python3 -c {shlex.quote(loader)} {operation}"

        if self.user != "root":
            # sudo must not mistake the script for a password, so know in advance if it wants one
            if self.ssh("sudo -n true").returncode == 0:
                command = f"sudo -n {command}"
            else:
                password = (self.password or "") + "\n"
                res = self.ssh("sudo -S -p '' true", stdin=password)
                if res.returncode != 0:
                    raise ClusterError("sudo-failed", res.stderr.strip())
                command = f"sudo -S -p '' {command}"
                stdin = password + stdin

        res = self.ssh(command, stdin=stdin, timeout=timeout)
        try:
            result = json.loads(res.stdout)
        except ValueError as e:
            raise ClusterError("remote-failed", (res.stderr or res.stdout).strip()[-1000:]) from e
        if "error" in result:
            raise ClusterError(result["error"]["code"], result["error"].get("detail"))
        return result


def node_login(node):
    return Login(node["address"], node["port"], node["hostkey"])


def scan_hostkey(address, port):
    res = run(["ssh-keyscan", "-T", str(CONNECT_TIMEOUT), "-p", str(port), "-t", "ed25519,ecdsa,rsa", "--", address])
    keys = {}
    for line in res.stdout.splitlines():
        fields = line.split()
        if len(fields) >= 3 and not line.startswith("#"):
            keys[fields[1]] = f"{fields[1]} {fields[2]}"
    for keytype in HOSTKEY_TYPES:
        if keytype in keys:
            return keys[keytype]
    raise ClusterError("unreachable", address)


def for_all(function, nodes):
    if nodes:
        with ThreadPoolExecutor(max_workers=16) as pool:
            return list(pool.map(function, nodes))
    return []


def push(state, node_ids):
    """Send state to other nodes, returns the names of those which could not be updated"""
    def push_one(node_id):
        node = state["nodes"][node_id]
        try:
            node_login(node).call("apply", {"state": state})
        except ClusterError:
            return node["name"]
        return None

    return [name for name in for_all(push_one, node_ids) if name]


#
# What VMs need, and what hosts have
#

def virsh(*args, stdin=None):
    return run(["virsh", "-q", "-c", "qemu:///system", *args], stdin=stdin)


def node_name():
    """The host name that libvirt goes by; migrating between hosts with the same one is not possible"""
    res = virsh("hostname")
    return res.stdout.strip() if res.returncode == 0 else socket.gethostname()


def virsh_names(*args):
    res = virsh(*args, "--name")
    return [line.strip() for line in res.stdout.splitlines() if line.strip()] if res.returncode == 0 else []


def filesystem_type(path):
    path = os.path.realpath(path)
    best = ("", "")
    with open("/proc/self/mountinfo") as f:
        for line in f:
            fields = line.split()
            mountpoint = re.sub(r"\\([0-7]{3})", lambda m: chr(int(m.group(1), 8)), fields[4])
            if (path == mountpoint or path.startswith(mountpoint.rstrip("/") + "/")) and \
                    len(mountpoint) >= len(best[0]):
                best = (mountpoint, fields[fields.index("-") + 1])
    return best[1]


def read_sys(path):
    with contextlib.suppress(OSError), open(path) as f:
        return f.read().strip() or None
    return None


def identify(path):
    """Describe a disk image or device such that it can be recognized on another host"""
    try:
        st = os.stat(path)
    except OSError:
        return None
    if stat.S_ISBLK(st.st_mode):
        sys_dir = f"/sys/dev/block/{os.major(st.st_rdev)}:{os.minor(st.st_rdev)}"
        return {
            "type": "block",
            "size": read_sys(f"{sys_dir}/size"),
            "dm": read_sys(f"{sys_dir}/dm/uuid"),
            "wwid": read_sys(f"{sys_dir}/wwid") or read_sys(f"{sys_dir}/device/wwid"),
        }
    return {"type": "file", "fs": filesystem_type(path), "inode": st.st_ino}


def same_storage(a, b):
    if a["type"] != b["type"]:
        return False
    if a["type"] == "block":
        return all(a[key] == b[key] for key in ("size", "dm", "wwid") if a[key] and b[key])
    if b["fs"] in LOCAL_FILESYSTEMS:
        return False
    return a["fs"] in UNSTABLE_INODES or b["fs"] in UNSTABLE_INODES or a["inode"] == b["inode"]


def volume_path(pool, volume):
    res = virsh("vol-path", "--pool", pool, "--vol", volume)
    return res.stdout.strip() if res.returncode == 0 else None


def qemu_block_module(protocol):
    for path in glob.glob(f"/usr/lib*/**/block-{protocol}.so", recursive=True):
        if "/qemu" in path:
            return True
    return False


def describe_disk(disk):
    """Returns all images that a <disk> consists of"""
    target = disk.find("target").get("dev", "")
    removable = disk.get("device") in ("cdrom", "floppy")
    readonly = removable or disk.find("readonly") is not None

    layer = disk
    while layer is not None:
        source = layer.find("source")
        if source is not None and not (removable and source.get("startupPolicy") == "optional"):
            kind = layer.get("type")
            image = {"target": target, "kind": kind, "removable": removable, "readonly": readonly}
            if kind in ("file", "block"):
                image["path"] = source.get("file") or source.get("dev")
            elif kind == "volume":
                image["pool"] = source.get("pool")
                image["volume"] = source.get("volume")
                image["path"] = volume_path(image["pool"], image["volume"])
            elif kind == "network":
                image["protocol"] = source.get("protocol")
                image["module"] = qemu_block_module(image["protocol"])
                default_port = {"rbd": 6789, "iscsi": 3260, "nbd": 10809, "gluster": 24007}.get(image["protocol"])
                image["hosts"] = [[host.get("name"), int(host.get("port") or default_port)]
                                  for host in source.findall("host")
                                  if host.get("name") and (host.get("port") or default_port)]
                secret = disk.find("auth/secret")
                if secret is None:
                    secret = source.find("auth/secret")
                if secret is not None:
                    image["secret"] = secret.get("uuid") or secret.get("usage")
            if kind != "network" and (image.get("path") or "").startswith("/"):
                image["id"] = identify(image["path"])
            yield image
        # lower layers are only read
        readonly = True
        layer = layer.find("backingStore")


def host_cpu():
    """This host's CPU in the form that `virsh cpu-compare` understands"""
    cpu = ET.fromstring(virsh("capabilities").stdout).find("host/cpu")
    if cpu is None:
        return None
    for child in list(cpu):
        if child.tag not in ("arch", "model", "vendor", "feature"):
            cpu.remove(child)
    return ET.tostring(cpu, encoding="unicode")


def describe_vm(uuid):
    """Returns requirements of a VM, and problems which prevent moving it anywhere"""
    res = virsh("dumpxml", "--domain", uuid)
    if res.returncode != 0:
        raise ClusterError("vm-not-found", res.stderr.strip())
    dom = ET.fromstring(res.stdout)
    os_type = dom.find("os/type")
    cpu = dom.find("cpu")
    devices = dom.find("devices")

    vm = {
        "name": dom.findtext("name"),
        "uuid": dom.findtext("uuid"),
        "memory": int(dom.findtext("currentMemory") or dom.findtext("memory")),
        "virttype": dom.get("type"),
        "arch": os_type.get("arch"),
        "machine": os_type.get("machine"),
        "networks": [],
        "disks": [image for disk in devices.findall("disk") for image in describe_disk(disk)],
    }
    if cpu is not None and cpu.get("mode") in ("host-passthrough", "maximum"):
        vm["host_cpu"] = host_cpu()
    elif cpu is not None and cpu.find("model") is not None:
        vm["cpu"] = ET.tostring(cpu, encoding="unicode")

    for interface in devices.findall("interface"):
        source = interface.find("source")
        if source is not None and interface.get("type") in ("network", "bridge", "direct"):
            item = [interface.get("type"), source.get("network") or source.get("bridge") or source.get("dev")]
            if item[0] == "direct" and source.get("network"):
                item[0] = "network"
            if item not in vm["networks"]:
                vm["networks"].append(item)

    problems = []
    if devices.find("hostdev") is not None:
        problems.append(problem("host-devices"))
    if virsh_names("snapshot-list", "--domain", uuid):
        problems.append(problem("snapshots"))
    for disk in vm["disks"]:
        ident = disk.get("id")
        if ident and ident["type"] == "file" and ident["fs"] in LOCAL_FILESYSTEMS and not disk["readonly"]:
            problems.append(problem("local-disk", disk["path"]))
    return vm, problems


def problem(code, arg=None):
    return {"code": code, "arg": arg}


def can_connect(address, port, timeout=3):
    """If packets get through; it does not matter if something listens"""
    try:
        with socket.create_connection((address, port), timeout=timeout):
            return True
    except ConnectionRefusedError:
        return True
    except OSError as e:
        return e.errno == errno.ECONNREFUSED


def check_disk(disk):
    # what the user knows this disk as
    name = disk.get("path") or (disk["volume"] if disk["kind"] == "volume" else disk["target"])

    if disk["kind"] == "network":
        if disk["module"] and not qemu_block_module(disk["protocol"]):
            return problem("no-block-driver", disk["protocol"])
        if disk.get("secret") and disk["secret"] not in virsh("secret-list").stdout.split():
            return problem("no-secret", disk["target"])
        if disk["hosts"] and not any(can_connect(*host) for host in disk["hosts"]):
            return problem("storage-unreachable", ", ".join(host[0] for host in disk["hosts"]))
        return None

    if disk["kind"] == "volume":
        if disk["pool"] not in virsh_names("pool-list"):
            return problem("pool-inactive", disk["pool"])
        if not volume_path(disk["pool"], disk["volume"]):
            return problem("disk-missing", name)

    if disk.get("id"):
        ident = identify(disk["path"])
        if ident is None:
            return problem("media-missing" if disk["removable"] else "disk-missing", name)
        # ISO images may well be copies
        if not disk["removable"] and not same_storage(disk["id"], ident):
            return problem("disk-differs", name)
    return None


def check_cpu(vm):
    target = ["--virttype", vm["virttype"], "--arch", vm["arch"], "--machine", vm["machine"]]
    if vm["virttype"] == "kvm" and not os.path.exists("/dev/kvm"):
        return problem("kvm")
    if virsh("domcapabilities", *target).returncode != 0:
        return problem("machine-type", vm["machine"])
    if vm.get("host_cpu"):
        res = virsh("cpu-compare", "/dev/stdin", stdin=vm["host_cpu"])
    elif vm.get("cpu"):
        res = virsh("hypervisor-cpu-compare", *target, "/dev/stdin", stdin=vm["cpu"])
    else:
        return None
    # other failures mean that libvirt cannot tell, it will check again when migrating
    return problem("cpu") if "incompatible" in res.stdout else None


def check_vm(vm, memory_available):
    """Find out why a VM would not run on this host"""
    problems = [check_cpu(vm)]

    if vm["memory"] * 1024 > memory_available:
        problems.append(problem("memory"))

    for kind, name in vm["networks"]:
        if kind == "network":
            if name not in virsh_names("net-list"):
                problems.append(problem("network", name))
        elif not os.path.exists(f"/sys/class/net/{name}"):
            problems.append(problem("bridge" if kind == "bridge" else "interface", name))

    problems += [check_disk(disk) for disk in vm["disks"]]

    # The same VM may be defined here from an earlier temporary migration, as long as it's off
    same_name = virsh("domuuid", vm["name"])
    if same_name.returncode == 0 and same_name.stdout.strip() != vm["uuid"]:
        problems.append(problem("name-taken"))
    elif vm["uuid"] in virsh("list", "--uuid").stdout.split():
        problems.append(problem("already-running"))

    return [p for p in problems if p]


def cpu_times():
    with open("/proc/stat") as f:
        times = [int(value) for value in f.readline().split()[1:9]]
    return sum(times), times[3] + times[4]


def migration_port():
    with contextlib.suppress(OSError), open("/etc/libvirt/qemu.conf") as f:
        match = re.search(r"^\s*migration_port_min\s*=\s*(\d+)", f.read(), re.MULTILINE)
        if match:
            return int(match.group(1))
    return 49152


def get_status(vm=None):
    total1, idle1 = cpu_times()
    started = time.monotonic()

    memory = {}
    with open("/proc/meminfo") as f:
        for line in f:
            name, value = line.split(":")
            memory[name] = int(value.split()[0]) * 1024

    status = {
        "hostname": node_name(),
        "cpus": os.cpu_count(),
        "memory_total": memory["MemTotal"],
        "memory_available": memory["MemAvailable"],
        "problems": [],
    }

    capabilities = virsh("capabilities")
    if capabilities.returncode == 0:
        status["host_uuid"] = ET.fromstring(capabilities.stdout).findtext("host/uuid")
        status["running_vms"] = len(virsh_names("list", "--state-running"))
        status["migration_port"] = migration_port()
        if vm:
            status["problems"] = check_vm(vm, memory["MemAvailable"])
    else:
        status["problems"].append(problem("libvirt", capabilities.stderr.strip()))

    time.sleep(max(0, 0.5 - (time.monotonic() - started)))
    total2, idle2 = cpu_times()
    status["cpu_usage"] = 1 - (idle2 - idle1) / max(1, total2 - total1)
    return status


#
# Operations that nodes run on each other
#

def op_join_info(_args):
    pubkey = own_pubkey(create=True)
    return {"hostname": node_name(), "pubkey": pubkey, "state": read_state()}


def op_apply(args):
    store(args["state"], replace=args.get("replace", False))
    return {}


def op_check_peer(args):
    node_login(args["node"]).ssh("true")
    return {}


def op_status(args):
    # exchange news about the cluster while at it
    state = store(args["state"])
    return {"state": state, "status": get_status(args.get("vm"))}


#
# Operations for the UI
#

def public_nodes(state):
    own_pub = own_pubkey()
    own_id = key_id(own_pub) if own_pub else None
    result = []
    for node_id, node in live(state).items():
        host = f"[{node['address']}]" if ":" in node["address"] else node["address"]
        result.append({
            "id": node_id,
            "name": node["name"],
            "address": node["address"],
            "port": node["port"],
            "self": node_id == own_id,
            "uri": f"qemu+ssh://root@{host}:{node['port']}/system?no_tty=1&keyfile={KEY_FILE}",
            # Without this, the destination tells its host name, which often does not resolve
            "migrate_uri": f"tcp://{host}",
        })
    return sorted(result, key=lambda node: (node["name"], node["address"]))


def op_list(_args):
    return {"nodes": public_nodes(read_state())}


def op_probe(args):
    """First step of adding a node: find out what to ask the user"""
    address, port = args["address"], args["port"]
    if not valid_address(address) or not valid_port(port):
        raise ClusterError("invalid-address")

    try:
        family, _, _, _, sockaddr = socket.getaddrinfo(address, port, type=socket.SOCK_DGRAM)[0]
        with socket.socket(family, socket.SOCK_DGRAM) as s:
            s.connect(sockaddr)
            local_address = s.getsockname()[0]
    except OSError as e:
        raise ClusterError("unreachable", str(e)) from e
    if local_address == sockaddr[0]:
        raise ClusterError("is-self")

    hostkey = scan_hostkey(address, port)
    authorize = f"restrict {own_pubkey(create=True)} {MARKER}"
    own_node = live(read_state()).get(key_id(own_pubkey()))
    return {
        "hostkey": hostkey,
        "fingerprint": fingerprint(hostkey),
        "local_address": own_node["address"] if own_node else local_address,
        "is_new_cluster": own_node is None,
        "authorize_command": "(umask 077; mkdir -p /root/.ssh; "
                             f"echo '{authorize}' >> /root/.ssh/authorized_keys)",
    }


def make_node(state, pubkey, name, address, port, hostkey):
    previous = state["nodes"].get(key_id(pubkey))
    return {"name": name, "address": address, "port": port, "hostkey": hostkey, "pubkey": pubkey,
            "rev": previous["rev"] + 1 if previous else 1, "removed": False}


def local_node(state, address):
    """Describe this host for a new cluster"""
    if not valid_address(address):
        raise ClusterError("invalid-local-address")
    port = 22
    with contextlib.suppress(FileNotFoundError):
        match = re.search(r"^port (\d+)$", run(["/usr/sbin/sshd", "-T"]).stdout, re.MULTILINE)
        if match:
            port = int(match.group(1))
    try:
        hostkey = scan_hostkey(address, port)
    except ClusterError as e:
        raise ClusterError("local-ssh", f"{address}:{port}") from e

    own_hostkeys = []
    for path in glob.glob("/etc/ssh/ssh_host_*_key.pub"):
        with open(path) as f:
            own_hostkeys.append(" ".join(f.read().split()[:2]))
    if own_hostkeys and hostkey not in own_hostkeys:
        raise ClusterError("invalid-local-address")
    return make_node(state, own_pubkey(create=True), node_name(), address, port, hostkey)


def op_add(args):
    if not valid_address(args["address"]) or not valid_port(args["port"]) or not valid_key(args["hostkey"]):
        raise ClusterError("invalid-address")
    if not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.@\\-]*", args["user"]):
        raise ClusterError("login-failed")

    own_id = key_id(own_pubkey(create=True))
    state = read_state()
    nodes = live(state)
    if own_id not in nodes:
        state["nodes"][own_id] = local_node(state, args["local_address"])

    login = Login(args["address"], args["port"], args["hostkey"], args["user"], args.get("password"))
    info = login.call("join-info")
    new_id = key_id(info["pubkey"])
    if new_id == own_id:
        raise ClusterError("is-self")
    if new_id in nodes:
        raise ClusterError("already-member", nodes[new_id]["name"])
    # libvirt refuses to migrate between hosts with the same name
    if info["hostname"] in [node["name"] for node in live(state).values()]:
        raise ClusterError("same-hostname", info["hostname"])
    foreign = {i: node for i, node in live(info["state"]).items() if i != new_id}
    if foreign and not set(foreign) & set(state["nodes"]):
        raise ClusterError("other-cluster", ", ".join(sorted(node["name"] for node in foreign.values())))

    new_node = make_node(merge(state, info["state"]), info["pubkey"], info["hostname"],
                         args["address"], args["port"], args["hostkey"])
    state["nodes"][new_id] = new_node
    # the new node might have missed being removed, don't let it bring back old news
    login.call("apply", {"state": state, "replace": True})
    try:
        state = store(state)
        try:
            node_login(new_node).ssh("true")
        except ClusterError as e:
            raise ClusterError("root-login", e.detail) from e
        try:
            node_login(new_node).call("check-peer", {"node": state["nodes"][own_id]})
        except ClusterError as e:
            raise ClusterError("no-way-back", state["nodes"][own_id]["address"]) from e
    except BaseException:
        state["nodes"][new_id] = {**new_node, "rev": new_node["rev"] + 1, "removed": True}
        with contextlib.suppress(ClusterError, subprocess.SubprocessError):
            login.call("apply", {"state": state})
        store(state)
        raise

    unreached = push(state, [i for i in live(state) if i not in (own_id, new_id)])
    return {"name": new_node["name"], "unreached": unreached}


def op_remove(args):
    own_id = key_id(own_pubkey(create=True))
    state = read_state()
    others = [i for i in live(state) if i != own_id]
    node = state["nodes"].get(args["id"])
    if node is None or node["removed"]:
        return {"unreached": []}
    state["nodes"][args["id"]] = {**node, "rev": node["rev"] + 1, "removed": True}

    # This may revoke our own access or throw away our key, so do it last
    unreached = push(state, others)
    store(state)
    return {"unreached": unreached}


def op_overview(args):
    """Status of all nodes, one line of JSON for each as soon as it arrives

    With a "vm" UUID, also check which nodes it can be migrated to.
    """
    state = read_state()
    own_pub = own_pubkey()
    own_id = key_id(own_pub) if own_pub else None
    output_lock = threading.Lock()

    def output(message):
        with output_lock:
            print(json.dumps(message), flush=True)

    vm = None
    if args.get("vm"):
        vm, problems = describe_vm(args["vm"])
        output({"vm_problems": problems})
    own_name = node_name()
    own_status = get_status() if own_id in live(state) else None
    if own_status:
        output({"id": own_id, "status": own_status})

    def query(node_id):
        node = state["nodes"][node_id]
        try:
            result = node_login(node).call("status", {"state": state, "vm": vm})
            status = result["status"]
            if vm:
                if status["hostname"] == own_name:
                    status["problems"].append(problem("same-hostname", own_name))
                elif own_status and status.get("host_uuid") and status["host_uuid"] == own_status.get("host_uuid"):
                    status["problems"].append(problem("same-host-uuid"))
                if "migration_port" in status and not can_connect(node["address"], status["migration_port"]):
                    status["problems"].append(problem("ports-blocked", f"{status['migration_port']}"))
            output({"id": node_id, "status": status})
            return check_state(result["state"])
        except ClusterError as e:
            output({"id": node_id, "error": {"code": e.code, "detail": e.detail}})
        except Exception as e:
            output({"id": node_id, "error": {"code": "internal", "detail": repr(e)}})
        return None

    news = state
    for result in for_all(query, [i for i in live(state) if i != own_id]):
        if result:
            news = merge(news, result)
    if news != state:
        store(news)
    return {"changed": news != state}


OPERATIONS = {
    "add": op_add,
    "apply": op_apply,
    "check-peer": op_check_peer,
    "join-info": op_join_info,
    "list": op_list,
    "overview": op_overview,
    "probe": op_probe,
    "remove": op_remove,
    "status": op_status,
}


def main():
    os.umask(0o077)
    args = sys.stdin.read()
    try:
        result = OPERATIONS[sys.argv[1]](json.loads(args) if args else {})
    except ClusterError as e:
        result = {"error": {"code": e.code, "detail": e.detail}}
    except FileNotFoundError as e:
        if e.filename not in ("ssh", "ssh-keygen", "ssh-keyscan", "virsh"):
            raise
        result = {"error": {"code": "missing-command", "detail": e.filename}}
    print(json.dumps(result))


if __name__ == "__main__":
    main()
