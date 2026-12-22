/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/*
 * The cluster of virtualization hosts, see ../scripts/cluster.py
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import cockpit from 'cockpit';
import * as python from 'python';

import clusterScript from '../scripts/cluster.py';

export interface ClusterErrorInfo {
    code: string;
    detail?: string | null;
}

export class ClusterError extends Error {
    code: string;
    detail: string | null;

    constructor({ code, detail }: ClusterErrorInfo) {
        super(detail || code);
        this.code = code;
        this.detail = detail ?? null;
    }
}

export interface ClusterNode {
    id: string;
    name: string;
    address: string;
    port: number;
    self: boolean;
    uri: string;
    migrate_uri: string;
}

// Something that keeps a VM from running on a host
export interface ClusterProblem {
    code: string;
    arg: string | null;
}

export interface ClusterNodeStatus {
    hostname: string;
    cpus: number;
    cpu_usage: number; // 0 to 1
    memory_total: number;
    memory_available: number;
    running_vms?: number;
    problems: ClusterProblem[];
}

export interface ClusterProbe {
    hostkey: string;
    fingerprint: string;
    local_address: string;
    is_new_cluster: boolean;
    authorize_command: string;
}

type Message = Record<string, unknown> & { error?: ClusterErrorInfo };

/* Run one operation. All but the last line of the output go to onMessage. */
async function run<T>(operation: string, args: object, onMessage?: (message: Message) => void): Promise<T> {
    const proc = python.spawn(clusterScript, [operation], { superuser: "require", err: "message" });
    let last: Message | null = null;
    let buffer = "";

    proc.stream(data => {
        const lines = (buffer + data).split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
            if (last)
                onMessage?.(last);
            last = JSON.parse(line);
        }
    });
    // the arguments may have a password, so they must not go on the command line
    proc.input(JSON.stringify(args));
    await proc;

    const result = last as Message | null;
    if (!result)
        throw new ClusterError({ code: "internal" });
    // an entry for a node has its own "error"
    if (result.error)
        throw new ClusterError(result.error);
    return result as T;
}

export async function clusterList(): Promise<ClusterNode[]> {
    return (await run<{ nodes: ClusterNode[] }>("list", {})).nodes;
}

export function clusterProbe(address: string, port: number): Promise<ClusterProbe> {
    return run("probe", { address, port });
}

export function clusterAdd(args: {
    address: string,
    port: number,
    hostkey: string,
    user: string,
    password: string | null,
    local_address: string,
}): Promise<{ name: string, unreached: string[] }> {
    return run("add", args);
}

export function clusterRemove(id: string): Promise<{ unreached: string[] }> {
    return run("remove", { id });
}

export interface ClusterEntry extends ClusterNode {
    status?: ClusterNodeStatus;
    error?: ClusterErrorInfo;
}

export interface ClusterOverview {
    // null while loading
    entries: ClusterEntry[] | null;
    // reasons for why the VM cannot go anywhere; null while loading
    vmProblems: ClusterProblem[] | null;
    error: Error | null;
    refresh: () => void;
}

/**
 * Follow the status of all cluster nodes
 *
 * Nodes show up immediately, and get their "status" or "error" once they have answered.
 *
 * @param vm check if this VM (UUID) can be migrated to the nodes
 * @param interval refresh after this many milliseconds
 */
export function useClusterOverview(
    { vm, interval, enabled = true }: { vm?: string, interval?: number, enabled?: boolean }
): ClusterOverview {
    const [entries, setEntries] = useState<ClusterEntry[] | null>(null);
    const [vmProblems, setVmProblems] = useState<ClusterProblem[] | null>(null);
    const [error, setError] = useState<Error | null>(null);
    // answers to outdated questions get ignored; this is a counter, not a reference to an element
    const generation = useRef(0);

    const refresh = useCallback(async () => {
        const current = ++generation.current;
        const isCurrent = () => generation.current === current;

        const updateNodes = async () => {
            const nodes = await clusterList();
            if (isCurrent())
                setEntries(old => nodes.map(node => ({ ...old?.find(entry => entry.id === node.id), ...node })));
        };

        try {
            await updateNodes();
            const { changed } = await run<{ changed: boolean }>("overview", vm ? { vm } : {}, message => {
                if (!isCurrent())
                    return;
                if (message.vm_problems)
                    setVmProblems(message.vm_problems as ClusterProblem[]);
                else
                    setEntries(old => old && old.map(entry => {
                        if (entry.id !== message.id)
                            return entry;
                        const node = { ...entry };
                        delete node.status;
                        delete node.error;
                        if (message.error)
                            node.error = message.error;
                        else
                            node.status = message.status as ClusterNodeStatus;
                        return node;
                    }));
            });
            if (changed)
                await updateNodes();
            if (isCurrent())
                setError(null);
        } catch (ex) {
            console.warn("Failed to get cluster status:", String(ex));
            if (isCurrent()) {
                setEntries(old => old ?? []);
                setError(ex instanceof Error ? ex : new Error((ex as cockpit.BasicError).message));
            }
        }
    }, [vm]);

    useEffect(() => {
        if (!enabled)
            return;

        let timer: number | undefined;
        let stopped = false;
        const loop = async () => {
            await refresh();
            if (interval && !stopped)
                timer = window.setTimeout(loop, interval);
        };
        loop();

        return () => {
            stopped = true;
            generation.current++; // eslint-disable-line react-hooks/exhaustive-deps
            window.clearTimeout(timer);
        };
    }, [refresh, interval, enabled]);

    return { entries, vmProblems, error, refresh };
}
