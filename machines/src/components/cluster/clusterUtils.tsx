/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import React from 'react';
import cockpit from 'cockpit';

import { Progress, ProgressMeasureLocation, ProgressSize, ProgressVariant } from "@patternfly/react-core/dist/esm/components/Progress";

import { appState } from '../../state';
import { ClusterError, type ClusterNodeStatus, type ClusterProblem } from '../../libvirtApi/cluster.js';

import "./cluster.scss";

const _ = cockpit.gettext;

export function clusterProblemText({ code, arg }: ClusterProblem): string {
    switch (code) {
    // about the VM
    case "host-devices":
        return _("It uses devices of this host. Remove them from the VM first.");
    case "snapshots":
        return _("It has snapshots, and libvirt cannot migrate these. Delete them first.");
    case "local-disk":
        return cockpit.format(_("Disk $0 is only on this host. Move it to storage that all hosts share, like NFS, Ceph, or iSCSI."), arg);
    // about a host
    case "libvirt":
        return _("The virtualization service (libvirt) is not running");
    case "kvm":
        return _("Hardware virtualization (KVM) is not available");
    case "machine-type":
        return cockpit.format(_("QEMU does not support the machine type $0"), arg);
    case "cpu":
        return _("The CPU is not compatible");
    case "memory":
        return _("Not enough free memory");
    case "network":
        return cockpit.format(_("Network $0 is not active"), arg);
    case "bridge":
        return cockpit.format(_("Bridge $0 does not exist"), arg);
    case "interface":
        return cockpit.format(_("Network interface $0 does not exist"), arg);
    case "disk-missing":
        return cockpit.format(_("Disk $0 is not available. Its storage may not be mounted or active."), arg);
    case "disk-differs":
        return cockpit.format(_("$0 exists, but is not the same disk"), arg);
    case "media-missing":
        return cockpit.format(_("CD/DVD image $0 is not available. Eject it to migrate."), arg);
    case "pool-inactive":
        return cockpit.format(_("Storage pool $0 is not active"), arg);
    case "no-block-driver":
        return cockpit.format(_("QEMU has no support for $0 storage. Install the qemu-block-extra package."), arg);
    case "no-secret":
        return cockpit.format(_("The libvirt secret for disk $0 is not defined"), arg);
    case "storage-unreachable":
        return cockpit.format(_("Cannot connect to the storage at $0"), arg);
    case "name-taken":
        return _("There is another VM with the same name");
    case "already-running":
        return _("This VM is already running there");
    case "same-hostname":
        return cockpit.format(_("It has the same host name as this host, $0. Each host needs its own."), arg);
    case "same-host-uuid":
        return _("It has the same libvirt host UUID as this host. Set host_uuid in libvirtd.conf.");
    case "ports-blocked":
        return cockpit.format(_("Cannot connect to port $0. Open TCP ports 49152 to 49215 in the firewall."), arg);
    default:
        return arg ? `${code}: ${arg}` : code;
    }
}

export function clusterErrorText(error: { code: string, detail?: string | null }): string {
    const detail = error.detail ?? "";
    switch (error.code) {
    case "unreachable":
        return _("Cannot connect through SSH");
    case "login-failed":
        return _("The host rejected the SSH login");
    case "hostkey-changed":
        return _("The SSH host key has changed. If that is expected, remove the host from the cluster and add it again.");
    case "sudo-failed":
        return _("This user cannot become administrator with sudo");
    case "remote-failed":
        return _("The host could not run the necessary commands");
    case "invalid-address":
        return _("Invalid address");
    case "invalid-local-address":
        return _("This is not an address of this host");
    case "local-ssh":
        return cockpit.format(_("This host has no SSH server on $0. Other hosts need it for migrating VMs here."), detail);
    case "is-self":
        return _("This is the host that you are logged into");
    case "already-member":
        return cockpit.format(_("This host is already in the cluster as $0"), detail);
    case "same-hostname":
        return cockpit.format(_("A host with the name $0 is already in the cluster. libvirt cannot migrate between hosts with the same name, change it first."), detail);
    case "other-cluster":
        return cockpit.format(_("This host is already in a cluster with $0. Remove it from there first."), detail);
    case "root-login":
        return _("The host does not allow root to log in with an SSH key. Set \"PermitRootLogin prohibit-password\" in its SSH server configuration.");
    case "no-way-back":
        return cockpit.format(_("The new host cannot connect back to this host at $0"), detail);
    case "missing-command":
        return cockpit.format(_("The $0 command is not installed"), detail);
    case "vm-not-found":
        return _("The VM does not exist any more");
    default:
        return detail || error.code;
    }
}

export function errorText(error: unknown): { text: string, detail?: string } {
    if (error instanceof ClusterError) {
        const text = clusterErrorText(error);
        // only show raw output when there is some
        const raw = ["unreachable", "login-failed", "hostkey-changed", "sudo-failed", "remote-failed", "root-login"];
        return { text, ...error.detail && raw.includes(error.code) && { detail: error.detail } };
    }
    return { text: _("Unexpected error"), detail: error instanceof Error ? error.message : (error as cockpit.BasicError).message };
}

export function notifyUnreached(unreached: string[]) {
    if (unreached.length > 0)
        appState.addNotification({
            type: "warning",
            text: cockpit.format(_("Some hosts could not be reached: $0"), unreached.join(", ")),
            detail: _("They will learn about the change as soon as they are online and the cluster is shown on any host."),
        });
}

const Usage = ({ label, used, text } : { label: string, used: number, text: string }) => (
    <div className="cluster-usage">
        <div>{text}</div>
        <Progress aria-label={label}
                  size={ProgressSize.sm}
                  measureLocation={ProgressMeasureLocation.none}
                  value={100 * used}
                  valueText={text}
                  variant={used > 0.9 ? ProgressVariant.danger : undefined} />
    </div>
);

export const NodeCpu = ({ status } : { status: ClusterNodeStatus }) => {
    const free = Math.round(100 * (1 - status.cpu_usage));
    return (
        <Usage label={_("CPU usage")}
               used={status.cpu_usage}
               text={cockpit.format(cockpit.ngettext("$0% of $1 CPU free", "$0% of $1 CPUs free", status.cpus), free, status.cpus)} />
    );
};

export const NodeMemory = ({ status } : { status: ClusterNodeStatus }) => (
    <Usage label={_("Memory usage")}
           used={1 - status.memory_available / status.memory_total}
           text={cockpit.format(_("$0 of $1 free"),
                                cockpit.format_bytes(status.memory_available),
                                cockpit.format_bytes(status.memory_total))} />
);
