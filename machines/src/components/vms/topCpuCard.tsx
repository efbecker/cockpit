/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import React, { useEffect, useState } from 'react';
import cockpit from 'cockpit';

import type { VM } from '../../types';

import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Card, CardBody, CardHeader, CardTitle } from "@patternfly/react-core/dist/esm/components/Card";
import { Content, ContentVariants } from "@patternfly/react-core/dist/esm/components/Content";
import { Progress, ProgressVariant } from "@patternfly/react-core/dist/esm/components/Progress";

import { vmId } from "../../helpers.js";

import "./topCpuCard.scss";

const _ = cockpit.gettext;

const MAX_ENTRIES = 5;

/**
 * Number of host CPUs' worth of time that a VM is consuming.
 *
 * vm.cpuUsage is the average over the VM's own vCPUs, so a busy VM with one vCPU and a
 * busy VM with eight both show 100%. Weighting by the vCPU count makes them comparable.
 */
function vmCpusUsed(vm: VM): number {
    if (vm.state !== "running" || !vm.cpuUsage || !isFinite(vm.cpuUsage))
        return 0;
    return Math.max(0, vm.cpuUsage) / 100 * (Number(vm.vcpus.count) || 1);
}

export const TopCpuCard = ({ vms } : { vms: VM[] }) => {
    const [hostCpus, setHostCpus] = useState<number | null>(null);

    useEffect(() => {
        cockpit.spawn(["getconf", "_NPROCESSORS_ONLN"], { err: "message" })
                .then(output => setHostCpus(parseInt(output) || null))
                .catch(ex => console.warn("Failed to read number of host CPUs:", String(ex)));
    }, []);

    if (!hostCpus || !vms.some(vm => vm.state === "running"))
        return null;

    const top = vms
            .map(vm => ({ vm, cpus: vmCpusUsed(vm) }))
            .filter(({ cpus }) => cpus > 0)
            .sort((a, b) => b.cpus - a.cpus || a.vm.name.localeCompare(b.vm.name))
            .slice(0, MAX_ENTRIES);

    return (
        <Card isPlain id="top-cpu-vms">
            <CardHeader>
                <CardTitle component="h2">{_("Virtual machines using the most CPU")}</CardTitle>
                <Content component={ContentVariants.small}>
                    {cockpit.format(cockpit.ngettext("Share of the host's $0 CPU", "Share of the host's $0 CPUs", hostCpus), hostCpus)}
                </Content>
            </CardHeader>
            <CardBody>
                {/* usage is the difference between two samples, so there is nothing to show after the first one */}
                {top.length === 0 && _("Measuring CPU usage...")}
                {top.map(({ vm, cpus }) => {
                    const percent = Math.min(100, 100 * cpus / hostCpus);
                    const vcpus = Number(vm.vcpus.count) || 1;
                    const id = `${vmId(vm.name)}-${vm.connectionName}-top-cpu`;

                    return (
                        <div key={vm.connectionName + vm.id} id={id} className="top-cpu-row">
                            <Button variant="link" isInline component="a"
                                    href={'#' + cockpit.format("vm?name=$0&connection=$1", encodeURIComponent(vm.name), vm.connectionName)}>
                                {vm.name}
                            </Button>
                            <Progress value={percent}
                                      aria-label={cockpit.format(_("CPU usage of $0"), vm.name)}
                                      className="ct-simple-percentage-progress"
                                      min={0} max={100}
                                      label={`${percent.toFixed(1)}%`}
                                      variant={percent > 90 ? ProgressVariant.danger : undefined} />
                            <span className="top-cpu-vcpus">
                                {cockpit.format(cockpit.ngettext("$0 of $1 vCPU", "$0 of $1 vCPUs", vcpus), cpus.toFixed(2), vcpus)}
                            </span>
                        </div>
                    );
                })}
            </CardBody>
        </Card>
    );
};
