/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 *
 * Copyright (C) 2021 Red Hat, Inc.
 */

import cockpit from 'cockpit';
import React, { useEffect, useRef, useState } from 'react';

import type { ConnectionName, VM } from '../../types';

import { Alert } from "@patternfly/react-core/dist/esm/components/Alert";
import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Checkbox } from "@patternfly/react-core/dist/esm/components/Checkbox";
import { Flex, FlexItem } from "@patternfly/react-core/dist/esm/layouts/Flex";
import { Form, FormGroup } from "@patternfly/react-core/dist/esm/components/Form";
import {
    Modal, ModalBody, ModalFooter, ModalHeader
} from '@patternfly/react-core/dist/esm/components/Modal';
import { Progress, ProgressMeasureLocation } from "@patternfly/react-core/dist/esm/components/Progress";
import { Radio } from "@patternfly/react-core/dist/esm/components/Radio";
import { Spinner } from "@patternfly/react-core/dist/esm/components/Spinner";
import { TextInput } from "@patternfly/react-core/dist/esm/components/TextInput";
import { PopoverPosition } from "@patternfly/react-core/dist/esm/components/Popover";

import { Table, Tbody, Td, Th, Thead, Tr } from '@patternfly/react-table';

import { FormHelper } from 'cockpit-components-form-helper.jsx';
import {
    domainAbortJob, domainGetAll, domainGetMigrationProgress, domainMigrateToUri, type MigrationProgress,
} from '../../libvirtApi/domain.js';
import { useClusterOverview, type ClusterEntry, type ClusterOverview } from '../../libvirtApi/cluster.js';
import { appState } from '../../state';
import { isEmpty, isObjectEmpty } from '../../helpers.js';
import { ModalError } from 'cockpit-components-inline-notification.jsx';
import { superuser } from 'superuser';
import { useDialogs } from 'dialogs.jsx';

import { InfoPopover } from '../common/infoPopover.jsx';
import { NodeCpu, NodeMemory, clusterErrorText, clusterProblemText, errorText } from '../cluster/clusterUtils.jsx';

import { VMS_CONFIG } from "../../config.js";

import './vmMigrateDialog.css';

const _ = cockpit.gettext;

interface ValidationFailed {
    destUri?: string;
}

type DestinationMode = "cluster" | "uri";

function isAvailable(node: ClusterEntry): boolean {
    return !!node.status && node.status.problems.length === 0;
}

const NodeAvailability = ({ node } : { node: ClusterEntry }) => {
    if (node.error)
        return <>{clusterErrorText(node.error)}</>;
    if (!node.status)
        return <Spinner size="md" aria-label={_("Checking")} />;
    if (node.status.problems.length === 0)
        return <>{_("Available")}</>;
    return <>{node.status.problems.map((problem, index) => <div key={index}>{clusterProblemText(problem)}</div>)}</>;
};

const ClusterNodes = ({
    overview,
    selected,
    setSelected,
    onManage,
} : {
    overview: ClusterOverview,
    selected: string | null,
    setSelected: (id: string) => void,
    onManage: () => void,
}) => {
    const { entries, vmProblems, error } = overview;

    if (error)
        return <Alert isInline variant="danger" title={errorText(error).text}>{errorText(error).detail}</Alert>;
    if (entries === null)
        return <Spinner size="lg" aria-label={_("Loading")} />;

    const nodes = entries.filter(node => !node.self);
    if (nodes.length === 0)
        return (
            <div id="migrate-no-hosts">
                {_("There are no other hosts in the cluster yet.")} {" "}
                <Button variant="link" isInline onClick={onManage}>{_("Add hosts")}</Button>
            </div>
        );

    const blocked = !!vmProblems && vmProblems.length > 0;

    return (
        <>
            {blocked &&
                <Alert isInline variant="warning" id="migrate-vm-problems" title={_("This VM cannot be migrated")}>
                    {vmProblems.map((problem, index) => <p key={index}>{clusterProblemText(problem)}</p>)}
                </Alert>
            }
            <Table variant="compact" aria-label={_("Destination")} id="migrate-hosts">
                <Thead>
                    <Tr>
                        <Th aria-label={_("Select")} />
                        <Th width={25}>{_("Host")}</Th>
                        <Th width={25}>{_("CPU")}</Th>
                        <Th width={25}>{_("Memory")}</Th>
                        <Th width={25}>{_("State")}</Th>
                    </Tr>
                </Thead>
                <Tbody>
                    {nodes.map((node, rowIndex) => {
                        const selectable = isAvailable(node) && !blocked;
                        return (
                            <Tr key={node.id}
                                data-host={node.name}
                                isClickable={selectable}
                                isRowSelected={selected === node.id}
                                {...selectable && { onRowClick: () => setSelected(node.id) }}>
                                <Td select={{
                                    rowIndex,
                                    variant: "radio",
                                    isSelected: selected === node.id,
                                    isDisabled: !selectable,
                                    onSelect: () => setSelected(node.id),
                                }} />
                                <Td dataLabel={_("Host")}>
                                    <div>{node.name}</div>
                                    <div className="cluster-node-address">{node.address}</div>
                                </Td>
                                <Td dataLabel={_("CPU")}>{node.status && <NodeCpu status={node.status} />}</Td>
                                <Td dataLabel={_("Memory")}>{node.status && <NodeMemory status={node.status} />}</Td>
                                <Td dataLabel={_("State")} className="migrate-host-state"><NodeAvailability node={node} /></Td>
                            </Tr>
                        );
                    })}
                </Tbody>
            </Table>
        </>
    );
};

const MigrationProgressBar = ({ vm, destination } : { vm: VM, destination: string }) => {
    const [progress, setProgress] = useState<MigrationProgress | null>(null);
    // A running VM keeps changing its memory, so the remaining amount can grow again
    const percent = useRef(0);

    useEffect(() => {
        const timer = window.setInterval(() => {
            domainGetMigrationProgress({ connectionName: vm.connectionName, objPath: vm.id })
                    .then(result => {
                        if (result) {
                            percent.current = Math.max(percent.current, 100 * (1 - result.remaining / result.total));
                            setProgress(result);
                        }
                    })
                    // the VM is gone at the end
                    .catch(ex => console.debug("Failed to get migration progress:", String(ex)));
        }, 1000);
        return () => window.clearInterval(timer);
    }, [vm.connectionName, vm.id]);

    return (
        <Progress id="migrate-progress"
                  title={cockpit.format(_("Migrating $0 to $1"), vm.name, destination)}
                  value={percent.current}
                  label={`${Math.floor(percent.current)}%`}
                  measureLocation={ProgressMeasureLocation.outside}
                  helperText={progress
                      ? cockpit.format(_("$0 of $1 remaining, $2 seconds elapsed"),
                                       cockpit.format_bytes(progress.remaining),
                                       cockpit.format_bytes(progress.total),
                                       Math.round(progress.elapsed / 1000))
                      : _("Preparing the destination...")} />
    );
};

const DestUriRow = ({
    validationFailed,
    destUri,
    setDestUri
} : {
    validationFailed: ValidationFailed,
    destUri: string,
    setDestUri: (val: string) => void,
}) => {
    return (
        <FormGroup label={_("Destination URI")} fieldId="dest-uri-input">
            <TextInput id='dest-uri-input'
                       validated={validationFailed.destUri ? "error" : "default"}
                       value={destUri}
                       placeholder={cockpit.format(_("Example, $0"), "qemu+ssh://192.0.2.16/system")}
                       onChange={(_, value) => setDestUri(value)} />
            <FormHelper helperTextInvalid={validationFailed.destUri} />
        </FormGroup>
    );
};

const DurationRow = ({
    temporary,
    setTemporary
} : {
    temporary: boolean,
    setTemporary: (val: boolean) => void,
}) => {
    return (
        <FormGroup hasNoPaddingTop
                   fieldId="temporary"
                   label={_("Duration")}
                   labelHelp={
                       <InfoPopover aria-label="Duration popover"
                                position={PopoverPosition.bottom}
                                enableFlip
                                bodyContent={<Flex direction={{ default: 'column' }}>
                                    <FlexItem>
                                        <h4 className="popover-headline">{_("Permanent (default)")}</h4>
                                        <p>{_("The migrated VM configuration is removed from the source host. The destination host is considered the new home of the VM.")}</p>
                                    </FlexItem>
                                    <FlexItem>
                                        <h4 className="popover-headline">{_("Temporary")}</h4>
                                        <p>{_("A copy of the VM will run on the destination and will disappear when it is shut off. Meanwhile, the origin host keeps its copy of the VM configuration.")}</p>
                                    </FlexItem>
                                </Flex>}
                       />
                   }>
            <Checkbox id="temporary"
                      isChecked={temporary}
                      label={_("Temporary migration")}
                      onChange={(_, val) => setTemporary(val)} />
        </FormGroup>
    );
};

type StorageCopyMode = "copy" | "nocopy";

const StorageRow = ({
    storage,
    setStorage
} : {
    storage: StorageCopyMode,
    setStorage: (val: StorageCopyMode) => void,
}) => {
    return (
        <FormGroup hasNoPaddingTop
                   label={_("Storage")}
                   labelHelp={
                       <InfoPopover aria-label="Storage popover"
                                position={PopoverPosition.bottom}
                                enableFlip
                                bodyContent={<Flex direction={{ default: 'column' }}>
                                    <FlexItem>
                                        <h4 className="popover-headline">{_("Shared storage")}</h4>
                                        <p>{_("Use the same location on both the origin and destination hosts for your storage. This can be a shared storage pool, NFS, or any other method of sharing storage.")}</p>
                                    </FlexItem>
                                    <FlexItem>
                                        <h4 className="popover-headline">{_("Copy storage")}</h4>
                                        <p>{_("Full disk images and the domain's memory will be migrated. Only non-shared, writable disk images will be transferred. Unused storage will remain on the origin after migration.")}</p>
                                    </FlexItem>
                                </Flex>}
                       />
                   }>
            <Radio id="shared"
                   name="storage"
                   label={_("Storage is at a shared location")}
                   isChecked={storage === "nocopy"}
                   onChange={() => setStorage("nocopy")} />
            <Radio id="copy"
                   name="storage"
                   label={_("Copy storage")}
                   isChecked={storage === "copy"}
                   onChange={() => setStorage("copy")} />
        </FormGroup>
    );
};

interface DialogError {
    dialogError?: string;
    message?: string;
}

export const MigrateDialog = ({
    vm,
    connectionName
} : {
    vm: VM,
    connectionName: ConnectionName,
}) => {
    const Dialogs = useDialogs();
    const [destUri, setDestUri] = useState("");
    const [error, setDialogError] = useState<DialogError>({});
    const [inProgress, setInProgress] = useState(false);
    const [storage, setStorage] = useState<StorageCopyMode>("nocopy");
    const [temporary, setTemporary] = useState(false);
    const [validationFailed, setValidationFailed] = useState<ValidationFailed>({});

    // The cluster belongs to the system's libvirt, and only root has the keys
    const clusterSupported = connectionName === "system" && !!superuser.allowed;
    const [mode, setMode] = useState<DestinationMode>(clusterSupported ? "cluster" : "uri");
    const [selectedNode, setSelectedNode] = useState<string | null>(null);
    const [canceling, setCanceling] = useState(false);
    const canceled = useRef(false);
    const overview = useClusterOverview({ vm: vm.uuid, enabled: clusterSupported });
    const node = overview.entries?.find(entry => entry.id === selectedNode);

    // Clusters only have shared storage, that has been checked already
    const copyStorageHidden = mode === "cluster" || !VMS_CONFIG.StorageMigrationSupported;
    const effectiveStorage = mode === "cluster" ? "nocopy" : storage;

    function validateParams() {
        const validation: ValidationFailed = {};
        if (mode === "uri" && isEmpty(destUri.trim()))
            validation.destUri = _("Destination URI must not be empty");

        return validation;
    }

    function onMigrate() {
        const v = validateParams();
        if (!isObjectEmpty(v)) {
            setValidationFailed(v);
            return;
        }

        setInProgress(true);
        setDialogError({});
        canceled.current = false;
        return domainMigrateToUri({
            connectionName,
            objPath: vm.id,
            destUri: mode === "cluster" && node ? node.uri : destUri,
            migrateUri: mode === "cluster" ? node?.migrate_uri : undefined,
            storage: effectiveStorage,
            temporary
        })
                .then(() => {
                    Dialogs.close();
                    if (mode === "cluster" && node)
                        appState.addNotification({
                            type: "success",
                            text: cockpit.format(_("$0 is now running on $1"), vm.name, node.name),
                            detail: "",
                        });
                    if (!temporary)
                        cockpit.location.go(["vms"]);
                })
                .then(() => {
                    // Because of bug, we don't get event when migration undefines a VM
                    // https://gitlab.com/libvirt/libvirt/-/issues/186
                    return domainGetAll({ connectionName });
                })
                .catch(exc => {
                    setInProgress(false);
                    setCanceling(false);
                    if (!canceled.current)
                        setDialogError({ dialogError: _("Migration failed"), message: exc.message });
                });
    }

    function onCancel() {
        if (!inProgress) {
            Dialogs.close();
            return;
        }
        setCanceling(true);
        canceled.current = true;
        domainAbortJob({ connectionName, objPath: vm.id })
                .catch(exc => {
                    // most likely it was just about to finish, or has not really started
                    console.warn("Failed to cancel migration:", exc.message);
                    canceled.current = false;
                    setCanceling(false);
                });
    }

    function onManageCluster() {
        Dialogs.close();
        cockpit.location.go(["cluster"]);
    }

    const body = (
        <Form onSubmit={e => e.preventDefault()} isHorizontal={mode === "uri"}>
            {clusterSupported &&
                <FormGroup role="radiogroup" isInline hasNoPaddingTop label={_("Destination")}>
                    <Radio id="dest-mode-cluster" name="dest-mode"
                           label={_("Host in the cluster")}
                           isChecked={mode === "cluster"}
                           onChange={() => setMode("cluster")} />
                    <Radio id="dest-mode-uri" name="dest-mode"
                           label={_("Other host")}
                           isChecked={mode === "uri"}
                           onChange={() => setMode("uri")} />
                </FormGroup>
            }
            {mode === "cluster"
                ? <ClusterNodes overview={overview}
                                selected={selectedNode}
                                setSelected={setSelectedNode}
                                onManage={onManageCluster} />
                : <DestUriRow destUri={destUri}
                              setDestUri={setDestUri}
                              validationFailed={validationFailed} />
            }
            <DurationRow temporary={temporary}
                         setTemporary={setTemporary} />
            {!copyStorageHidden && <StorageRow storage={storage}
                                               setStorage={setStorage} />
            }
        </Form>
    );

    const dataCorruptionWarning = () => {
        const hasWriteableDisks = Object.values(vm.disks).findIndex(a => !a.readonly) !== -1;

        if (temporary && effectiveStorage === "nocopy" && hasWriteableDisks)
            return <div className="footer-warning">{_("Do not run this VM on the origin and destination hosts at the same time.")}</div>;
        else if (temporary && effectiveStorage === "copy")
            return <div className="footer-warning">{_("All VM activity, including storage, will be temporary. This will result in data loss on the destination host.")}</div>;
    };

    const footer = (
        <ModalFooter>
            {dataCorruptionWarning()}
            <Button variant='primary'
                    id="migrate-button"
                    isLoading={inProgress}
                    isDisabled={inProgress || (mode === "cluster" && (!node || !isAvailable(node)))}
                    onClick={onMigrate}>
                {_("Migrate")}
            </Button>
            <Button id="cancel-button" variant='link' isDisabled={canceling} onClick={onCancel}>
                {inProgress ? _("Cancel migration") : _("Cancel")}
            </Button>
        </ModalFooter>
    );

    return (
        <Modal id="migrate-modal" position="top" variant={mode === "cluster" ? "large" : "medium"} isOpen
            {...!inProgress && { onClose: Dialogs.close }}>
            <ModalHeader title={_("Migrate VM to another host")}
                description={mode === "uri" && copyStorageHidden && _("Storage volumes must be shared between this host and the destination host.")}
            />
            <ModalBody>
                {error.dialogError &&
                    <ModalError
                        dialogError={error.dialogError}
                        {...error.message && { dialogErrorDetail: error.message } }
                    />
                }
                {inProgress
                    ? <MigrationProgressBar vm={vm} destination={mode === "cluster" && node ? node.name : destUri} />
                    : body}
            </ModalBody>
            {footer}
        </Modal>
    );
};
