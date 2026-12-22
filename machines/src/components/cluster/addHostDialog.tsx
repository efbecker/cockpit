/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import React, { useState } from 'react';
import cockpit from 'cockpit';

import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { ClipboardCopy } from "@patternfly/react-core/dist/esm/components/ClipboardCopy";
import { Form, FormGroup } from "@patternfly/react-core/dist/esm/components/Form";
import { Grid, GridItem } from "@patternfly/react-core/dist/esm/layouts/Grid";
import { Modal, ModalBody, ModalFooter, ModalHeader } from '@patternfly/react-core/dist/esm/components/Modal';
import { Radio } from "@patternfly/react-core/dist/esm/components/Radio";
import { TextInput } from "@patternfly/react-core/dist/esm/components/TextInput";

import { FormHelper } from 'cockpit-components-form-helper.jsx';
import { ModalError } from 'cockpit-components-inline-notification.jsx';
import { useDialogs } from 'dialogs.jsx';

import { clusterAdd, clusterProbe, type ClusterProbe } from '../../libvirtApi/cluster.js';
import { errorText, notifyUnreached } from './clusterUtils.jsx';

const _ = cockpit.gettext;

/**
 * Add a host in two steps: First only connect to it, so that the user can check its host key.
 * Then authenticate, and exchange keys.
 */
export const AddHostDialog = ({ onAdded } : { onAdded: () => void }) => {
    const Dialogs = useDialogs();
    const [address, setAddress] = useState("");
    const [port, setPort] = useState("22");
    const [probe, setProbe] = useState<ClusterProbe | null>(null);
    const [auth, setAuth] = useState<"password" | "command">("password");
    const [user, setUser] = useState("root");
    const [password, setPassword] = useState("");
    const [localAddress, setLocalAddress] = useState("");
    const [inProgress, setInProgress] = useState(false);
    const [error, setError] = useState<unknown>(null);

    const portNumber = /^\d+$/.test(port) ? Number(port) : 0;
    const portValid = portNumber > 0 && portNumber < 65536;
    const canSubmit = probe
        ? (auth === "command" || (!!user && !!password)) && !!localAddress
        : !!address.trim() && portValid;

    const submit = async () => {
        if (!canSubmit || inProgress)
            return;
        setInProgress(true);
        setError(null);
        try {
            if (!probe) {
                const result = await clusterProbe(address.trim(), portNumber);
                setLocalAddress(result.local_address);
                setProbe(result);
            } else {
                const { unreached } = await clusterAdd({
                    address: address.trim(),
                    port: portNumber,
                    hostkey: probe.hostkey,
                    user: auth === "password" ? user.trim() : "root",
                    password: auth === "password" ? password : null,
                    local_address: localAddress.trim(),
                });
                notifyUnreached(unreached);
                Dialogs.close();
                onAdded();
                return;
            }
        } catch (ex) {
            setError(ex);
        }
        setInProgress(false);
    };

    const back = () => {
        setProbe(null);
        setError(null);
    };

    const firstStep = (
        <Grid hasGutter>
            <GridItem span={9}>
                <FormGroup label={_("Address")} fieldId="cluster-address">
                    <TextInput id="cluster-address"
                               value={address}
                               placeholder={cockpit.format(_("Example, $0"), "192.0.2.16")}
                               onChange={(_ev, value) => setAddress(value)} />
                    <FormHelper helperText={_("Host name or IP address. All hosts of the cluster must be able to reach it.")} />
                </FormGroup>
            </GridItem>
            <GridItem span={3}>
                <FormGroup label={_("SSH port")} fieldId="cluster-port">
                    <TextInput id="cluster-port"
                               value={port}
                               validated={portValid ? "default" : "error"}
                               onChange={(_ev, value) => setPort(value)} />
                </FormGroup>
            </GridItem>
        </Grid>
    );

    const secondStep = probe && (
        <>
            <FormGroup label={_("SSH host key")} hasNoPaddingTop>
                <div id="cluster-fingerprint" className="cluster-fingerprint">
                    {probe.hostkey.split(" ")[0]} {probe.fingerprint}
                </div>
                <FormHelper helperText={cockpit.format(_("To make sure that this is the right host, compare it with the output of $0 there."),
                                                       "ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub")} />
            </FormGroup>
            <FormGroup role="radiogroup" label={_("Authorization")} hasNoPaddingTop>
                <Radio id="cluster-auth-password" name="cluster-auth"
                       label={_("Log in with a password")}
                       isChecked={auth === "password"}
                       onChange={() => setAuth("password")}
                       body={auth === "password" && (
                           <Grid hasGutter>
                               <GridItem span={6}>
                                   <FormGroup label={_("User")} fieldId="cluster-user">
                                       <TextInput id="cluster-user" value={user} onChange={(_ev, value) => setUser(value)} />
                                   </FormGroup>
                               </GridItem>
                               <GridItem span={6}>
                                   <FormGroup label={_("Password")} fieldId="cluster-password">
                                       <TextInput id="cluster-password" type="password" autoComplete="off"
                                                  value={password} onChange={(_ev, value) => setPassword(value)} />
                                   </FormGroup>
                               </GridItem>
                               <GridItem span={12} className="cluster-note">
                                   {_("Only used once and not saved. Use a user who can run sudo if the host does not allow root to log in with a password through SSH, which is the default in Debian.")}
                               </GridItem>
                           </Grid>
                       )} />
                <Radio id="cluster-auth-command" name="cluster-auth"
                       label={_("Run a command on the new host")}
                       isChecked={auth === "command"}
                       onChange={() => setAuth("command")}
                       body={auth === "command" && (
                           <>
                               <ClipboardCopy id="cluster-authorize-command" isReadOnly isCode
                                              hoverTip={_("Copy to clipboard")} clickTip={_("Copied")}>
                                   {probe.authorize_command}
                               </ClipboardCopy>
                               <span className="cluster-note">
                                   {_("Run this as root on the new host, for example in Cockpit's terminal there, and then add the host.")}
                               </span>
                           </>
                       )} />
            </FormGroup>
            {probe.is_new_cluster &&
                <FormGroup label={_("Address of this host")} fieldId="cluster-local-address">
                    <TextInput id="cluster-local-address" value={localAddress}
                               onChange={(_ev, value) => setLocalAddress(value)} />
                    <FormHelper helperText={_("The other hosts use this address for migrating VMs here.")} />
                </FormGroup>
            }
        </>
    );

    const { text, detail } = error ? errorText(error) : { text: "", detail: "" };

    return (
        <Modal id="cluster-add-dialog" position="top" variant="medium" isOpen onClose={Dialogs.close}>
            <ModalHeader title={probe ? cockpit.format(_("Add $0 to the cluster"), address.trim()) : _("Add host to the cluster")}
                         description={!probe && _("The hosts of a cluster get root access to each other through SSH, which live migration needs.")} />
            <ModalBody>
                {!!error && <ModalError dialogError={text} dialogErrorDetail={detail ?? ""} />}
                <Form onSubmit={ev => { ev.preventDefault(); submit() }}>
                    {secondStep || firstStep}
                    {/* let the Enter key work */}
                    <input type="submit" hidden />
                </Form>
            </ModalBody>
            <ModalFooter>
                <Button id="cluster-add-submit" variant="primary"
                        isDisabled={!canSubmit || inProgress} isLoading={inProgress} onClick={submit}>
                    {probe ? _("Trust and add host") : _("Continue")}
                </Button>
                {probe && <Button variant="secondary" isDisabled={inProgress} onClick={back}>{_("Back")}</Button>}
                <Button variant="link" isDisabled={inProgress} onClick={Dialogs.close}>{_("Cancel")}</Button>
            </ModalFooter>
        </Modal>
    );
};
