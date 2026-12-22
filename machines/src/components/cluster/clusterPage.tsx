/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import React, { useState } from 'react';
import cockpit from 'cockpit';

import { Alert } from "@patternfly/react-core/dist/esm/components/Alert";
import { Breadcrumb, BreadcrumbItem } from "@patternfly/react-core/dist/esm/components/Breadcrumb";
import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Card, CardHeader, CardTitle } from '@patternfly/react-core/dist/esm/components/Card';
import { Modal, ModalBody, ModalFooter, ModalHeader } from '@patternfly/react-core/dist/esm/components/Modal';
import { Page, PageBreadcrumb, PageSection } from "@patternfly/react-core/dist/esm/components/Page";
import { Spinner } from "@patternfly/react-core/dist/esm/components/Spinner";

import { ModalError } from 'cockpit-components-inline-notification.jsx';
import { ListingTable } from 'cockpit-components-table.jsx';
import { superuser } from 'superuser';
import { WithDialogs, useDialogs } from 'dialogs.jsx';
import { useEvent } from 'hooks';

import { clusterRemove, useClusterOverview, type ClusterEntry } from '../../libvirtApi/cluster.js';
import { AddHostDialog } from './addHostDialog.jsx';
import { NodeCpu, NodeMemory, clusterErrorText, clusterProblemText, errorText, notifyUnreached } from './clusterUtils.jsx';

const _ = cockpit.gettext;

const REFRESH_INTERVAL = 15000;

const NodeState = ({ node } : { node: ClusterEntry }) => {
    if (node.error)
        return <span className="cluster-node-error">{clusterErrorText(node.error)}</span>;
    if (!node.status)
        return <Spinner size="md" aria-label={_("Checking")} />;
    if (node.status.problems.length > 0)
        return <>{node.status.problems.map(clusterProblemText).join(" ")}</>;
    return <>{_("Online")}</>;
};

const RemoveHostDialog = ({ node, onRemoved } : { node: ClusterEntry, onRemoved: () => void }) => {
    const Dialogs = useDialogs();
    const [inProgress, setInProgress] = useState(false);
    const [error, setError] = useState<unknown>(null);

    const remove = async () => {
        setInProgress(true);
        try {
            const { unreached } = await clusterRemove(node.id);
            notifyUnreached(unreached);
            Dialogs.close();
            onRemoved();
        } catch (ex) {
            setError(ex);
            setInProgress(false);
        }
    };

    return (
        <Modal id="cluster-remove-dialog" position="top" variant="small" isOpen onClose={Dialogs.close}>
            <ModalHeader title={cockpit.format(_("Remove $0 from the cluster?"), node.name)} titleIconVariant="warning" />
            <ModalBody>
                {!!error && <ModalError dialogError={errorText(error).text} dialogErrorDetail={errorText(error).detail ?? ""} />}
                {_("Virtual machines keep running, but can no longer be migrated to or from this host. The other hosts revoke its SSH access.")}
            </ModalBody>
            <ModalFooter>
                <Button variant="danger" id="cluster-remove-confirm" isLoading={inProgress} isDisabled={inProgress} onClick={remove}>
                    {_("Remove")}
                </Button>
                <Button variant="link" isDisabled={inProgress} onClick={Dialogs.close}>{_("Cancel")}</Button>
            </ModalFooter>
        </Modal>
    );
};

const RemoveAction = ({ node, refresh } : { node: ClusterEntry, refresh: () => void }) => {
    const Dialogs = useDialogs();

    return (
        <Button variant="secondary"
                id={`cluster-remove-${node.name}`}
                onClick={() => Dialogs.show(<RemoveHostDialog node={node} onRemoved={refresh} />)}>
            {_("Remove")}
        </Button>
    );
};

const AddHostButton = ({ refresh } : { refresh: () => void }) => {
    const Dialogs = useDialogs();

    return (
        <Button id="cluster-add-host" variant="secondary"
                onClick={() => Dialogs.show(<AddHostDialog onAdded={refresh} />)}>
            {_("Add host")}
        </Button>
    );
};

export const ClusterPage = () => {
    useEvent(superuser, "changed");
    const allowed = !!superuser.allowed;
    const { entries, error, refresh } = useClusterOverview({ interval: REFRESH_INTERVAL, enabled: allowed });

    return (
        <WithDialogs key="cluster">
            <Page className="pf-m-no-sidebar">
                <PageBreadcrumb hasBodyWrapper={false} stickyOnBreakpoint={{ default: "top" }}>
                    <Breadcrumb className='machines-listing-breadcrumb'>
                        <BreadcrumbItem to='#'>
                            {_("Virtual machines")}
                        </BreadcrumbItem>
                        <BreadcrumbItem isActive>
                            {_("Cluster")}
                        </BreadcrumbItem>
                    </Breadcrumb>
                </PageBreadcrumb>
                <PageSection hasBodyWrapper={false} id='cluster-listing'>
                    {!allowed && <Alert isInline variant="info" title={_("Administrative access is required to manage the cluster")} />}
                    {error && <Alert isInline variant="danger" title={errorText(error).text}>{errorText(error).detail}</Alert>}
                    {allowed && <Card isPlain>
                        <CardHeader actions={{ actions: <AddHostButton refresh={refresh} /> }}>
                            <CardTitle component="h2">{_("Cluster")}</CardTitle>
                        </CardHeader>
                        <ListingTable aria-label={_("Cluster")}
                            variant='compact'
                            columns={[
                                { title: _("Host"), header: true, props: { width: 20 } },
                                { title: _("CPU"), props: { width: 20 } },
                                { title: _("Memory"), props: { width: 20 } },
                                { title: _("VMs"), props: { width: 10 } },
                                { title: _("State"), props: { width: 20 } },
                                { title: "", props: { width: 10, "aria-label": _("Actions") } },
                            ]}
                            emptyCaption={entries === null
                                ? _("Loading...")
                                : _("Add the other hosts to migrate virtual machines between them without shutting them down. Each host only needs to be added once, from any host.")}
                            rows={(entries ?? []).map(node => ({
                                columns: [
                                    {
                                        title: <>
                                            <div>{node.name}{node.self && <> ({_("this host")})</>}</div>
                                            <div className="cluster-node-address">{node.address}</div>
                                        </>
                                    },
                                    { title: node.status ? <NodeCpu status={node.status} /> : null },
                                    { title: node.status ? <NodeMemory status={node.status} /> : null },
                                    { title: node.status?.running_vms ?? null },
                                    { title: <NodeState node={node} /> },
                                    { title: <RemoveAction node={node} refresh={refresh} /> },
                                ],
                                props: { key: node.id, "data-row-id": `cluster-${node.name}` },
                            }))} />
                    </Card>}
                </PageSection>
            </Page>
        </WithDialogs>
    );
};
