/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 *
 * Copyright (C) 2018 Red Hat, Inc.
 */
import React, { useEffect, useState } from 'react';
import cockpit from 'cockpit';

import type { StoragePool, Network } from '../types';

import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Card, CardHeader } from "@patternfly/react-core/dist/esm/components/Card";
import { Divider } from "@patternfly/react-core/dist/esm/components/Divider";
import { Flex, FlexItem } from "@patternfly/react-core/dist/esm/layouts/Flex";
import { ClusterIcon, ServerIcon, NetworkIcon, ArrowCircleUpIcon, ArrowCircleDownIcon } from '@patternfly/react-icons';

import { superuser } from 'superuser';
import { useEvent } from 'hooks';

import { clusterList } from '../libvirtApi/cluster.js';

import './aggregateStatusCards.css';
import './cluster/cluster.scss';

const _ = cockpit.gettext;

const ClusterCard = () => {
    useEvent(superuser, "changed");
    const allowed = !!superuser.allowed;
    const [hosts, setHosts] = useState<number | null>(null);

    useEffect(() => {
        if (allowed)
            clusterList()
                    .then(nodes => setHosts(nodes.length))
                    .catch(ex => console.warn("Failed to read cluster:", String(ex)));
    }, [allowed]);

    if (!allowed)
        return null;

    return (
        <Card id='card-pf-cluster'
            className='ct-card-info'>
            <CardHeader>
                <Flex alignItems={{ default: 'alignItemsCenter' }}>
                    <ClusterIcon />
                    <Button onClick={() => cockpit.location.go(['cluster'])} variant="link">
                        {hosts
                            ? cockpit.format(cockpit.ngettext("Cluster with $0 host", "Cluster with $0 hosts", hosts), hosts)
                            : _("Cluster")}
                    </Button>
                </Flex>
            </CardHeader>
        </Card>
    );
};

export const AggregateStatusCards = ({
    storagePools,
    networks,
} : {
    storagePools: StoragePool[],
    networks: Network[],
}) => {
    return (
        <>
            <Card id='card-pf-storage-pools'
                className='ct-card-info'>
                <CardHeader>
                    <Flex alignItems={{ default: 'alignItemsCenter' }}>
                        <ServerIcon />
                        <Button onClick={() => cockpit.location.go(['storages'])} variant="link">
                            {cockpit.format(cockpit.ngettext("$0 Storage pool", "$0 Storage pools", storagePools.length), storagePools.length)}
                        </Button>
                    </Flex>
                    <Flex alignItems={{ default: 'alignItemsCenter' }}>
                        <FlexItem className="active-resources">
                            <ArrowCircleUpIcon />
                            { storagePools.filter(pool => pool && pool.active).length }
                        </FlexItem>
                        <Divider orientation={{ default: "vertical" }} />
                        <FlexItem className="active-resources">
                            <ArrowCircleDownIcon />
                            { storagePools.filter(pool => pool && !pool.active).length }
                        </FlexItem>
                    </Flex>
                </CardHeader>
            </Card>
            <Card id='card-pf-networks'
                className='ct-card-info'>
                <CardHeader>
                    <Flex alignItems={{ default: 'alignItemsCenter' }}>
                        <NetworkIcon />
                        <Button onClick={() => cockpit.location.go(['networks'])} variant="link">
                            {cockpit.format(cockpit.ngettext("$0 Network", "$0 Networks", networks.length), networks.length)}
                        </Button>
                    </Flex>
                    <Flex alignItems={{ default: 'alignItemsCenter' }}>
                        <FlexItem className="active-resources">
                            <ArrowCircleUpIcon />
                            { networks.filter(network => network && network.active).length }
                        </FlexItem>
                        <Divider orientation={{ default: "vertical" }} />
                        <FlexItem className="active-resources">
                            <ArrowCircleDownIcon />
                            { networks.filter(network => network && !network.active).length }
                        </FlexItem>
                    </Flex>
                </CardHeader>
            </Card>
            <ClusterCard />
        </>
    );
};
