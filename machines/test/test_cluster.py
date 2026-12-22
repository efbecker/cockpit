#!/usr/bin/python3
# SPDX-License-Identifier: LGPL-2.1-or-later

"""Unit tests for src/scripts/cluster.py, run with python3 test/test_cluster.py"""

import importlib.util
import os
import tempfile
import unittest
import unittest.mock
import xml.etree.ElementTree as ET

spec = importlib.util.spec_from_file_location(
    "cluster", os.path.join(os.path.dirname(__file__), "../src/scripts/cluster.py"))
assert spec
assert spec.loader
cluster = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cluster)

KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICM/WZE4Yzkmfrt5Hyv782i90aTDYPLWGXROLw0SsjaU"


def node(rev, *, removed=False, address="192.0.2.1", **kwargs):
    return {"name": "n", "address": address, "port": 22, "hostkey": KEY, "pubkey": KEY,
            "rev": rev, "removed": removed, **kwargs}


class TestState(unittest.TestCase):
    def test_merge(self):
        a = {"nodes": {"1": node(1), "2": node(3, removed=True), "3": node(1, address="192.0.2.3")}}
        b = {"nodes": {"1": node(2, address="192.0.2.9"), "2": node(2), "3": node(1, address="192.0.2.4"),
                       "4": node(1)}}
        merged = cluster.merge(a, b)
        self.assertEqual(merged, cluster.merge(b, a))
        self.assertEqual(merged["nodes"]["1"]["address"], "192.0.2.9")
        # does not come back from a host that missed the removal
        self.assertEqual(sorted(cluster.live(merged)), ["1", "3", "4"])
        self.assertEqual(cluster.merge(merged, a), merged)

    def test_check_state(self):
        cluster.check_state({"nodes": {"1": node(1)}})
        for bad in ({"address": "-oProxyCommand=x"}, {"address": "a b"}, {"port": "22"},
                    {"pubkey": KEY + "\nssh-rsa AAAA"}, {"hostkey": "x"}):
            with self.assertRaises(cluster.ClusterError):
                cluster.check_state({"nodes": {"1": {**node(1), **bad}}})

    def test_authorized_keys(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            path = f"{tmpdir}/.ssh/authorized_keys"
            with unittest.mock.patch.object(cluster, "AUTHORIZED_KEYS", path):
                cluster.update_authorized_keys([])
                self.assertFalse(os.path.exists(path))
                cluster.update_authorized_keys([KEY])
                with open(path, "a") as f:
                    f.write("ssh-rsa AAAA admin@example\n\n# comment\n")
                cluster.update_authorized_keys([KEY])
                with open(path) as f:
                    self.assertEqual(f.read(), "ssh-rsa AAAA admin@example\n\n# comment\n"
                                               f"restrict {KEY} cockpit-machines-cluster\n")
                cluster.update_authorized_keys([])
                with open(path) as f:
                    self.assertEqual(f.read(), "ssh-rsa AAAA admin@example\n\n# comment\n")
                self.assertEqual(os.stat(path).st_mode & 0o777, 0o600)


class TestStorage(unittest.TestCase):
    def test_files(self):
        def same(fs_a, inode_a, fs_b, inode_b):
            return cluster.same_storage({"type": "file", "fs": fs_a, "inode": inode_a},
                                        {"type": "file", "fs": fs_b, "inode": inode_b})

        self.assertTrue(same("nfs4", 5, "nfs4", 5))
        self.assertTrue(same("ceph", 5, "fuse.ceph", 5))
        self.assertTrue(same("cifs", 5, "cifs", 6))
        # another file with the same name
        self.assertFalse(same("nfs4", 5, "nfs4", 6))
        self.assertFalse(same("nfs4", 5, "ext4", 5))

    def test_block(self):
        def same(a, b):
            empty = {"type": "block", "size": "100", "dm": None, "wwid": None}
            return cluster.same_storage({**empty, **a}, {**empty, **b})

        self.assertTrue(same({"wwid": "naa.1"}, {"wwid": "naa.1"}))
        self.assertFalse(same({"wwid": "naa.1"}, {"wwid": "naa.2"}))
        self.assertFalse(same({"dm": "LVM-a"}, {"dm": "LVM-b"}))
        self.assertFalse(same({}, {"size": "200"}))
        # multipath on only one of the hosts
        self.assertTrue(same({"dm": "mpath-1"}, {"wwid": "naa.1"}))

    def test_describe_disk(self):
        disk = ET.fromstring("""
            <disk type='network' device='disk'>
              <auth username='libvirt'><secret type='ceph' uuid='1234'/></auth>
              <source protocol='rbd' name='vms/web'>
                <host name='192.0.2.5'/><host name='192.0.2.6' port='3300'/>
              </source>
              <target dev='vda'/>
              <backingStore type='network'>
                <source protocol='rbd' name='vms/base'><host name='192.0.2.5'/></source>
              </backingStore>
            </disk>""")
        images = list(cluster.describe_disk(disk))
        self.assertEqual(images[0]["hosts"], [["192.0.2.5", 6789], ["192.0.2.6", 3300]])
        self.assertEqual(images[0]["secret"], "1234")
        self.assertEqual([image["readonly"] for image in images], [False, True])

        empty_cdrom = ET.fromstring("<disk type='file' device='cdrom'><target dev='sda'/></disk>")
        self.assertEqual(list(cluster.describe_disk(empty_cdrom)), [])


if __name__ == '__main__':
    unittest.main()
