#!/usr/bin/env bun
/**
 * Standalone stdio MCP server for aMule.
 *
 * Exposes the same 19 MCP tools as Nuxt's `/mcp` endpoint, talking directly to
 * `amuleapi` (aMule 3.1 REST) and/or External Connection (EC) without Nuxt or
 * Nitro at runtime. Designed to be compiled to a native binary via
 * `bun build --compile --aot cli/amule-mcp.ts --outfile dist/amule-mcp`.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { version as packageVersion } from '../package.json';
import { splitLinks } from '../shared/utils/addLinks';
import { AmuleApiClient } from '../server/utils/amule-api/AmuleApiClient';
import { AmuleBackend, resolveBackendMode } from '../server/utils/amule-backend';
import { addLinksWithStatus } from '../server/utils/amule-ec/addLinks';
import { AmuleECClient } from '../server/utils/amule-ec/AmuleECClient';
import type { CommandResult, SearchType } from '../server/utils/amule-types';
import {
    DURATIONS,
    createAutoSearch,
    getAutoSearch,
    listAutoSearches,
    patchAutoSearch,
    removeAutoSearch
} from '../server/utils/autoSearchStore';
import { redirectLogsToStderr } from '../server/utils/logger';

const DEFAULT_EC_PORT = 4712;
const DEFAULT_API_PORT = 4713;

const SERVER_INSTRUCTIONS = [
    'Use amule-status first to check whether the daemon and the networks are connected.',
    'Downloads are identified by their 32 hex character file hash, which amule-downloads returns.',
    'amule-download-remove and amule-server-remove are destructive: confirm with the user before calling them.',
    'Start a search with amule-search, then poll amule-search-results - results keep arriving for a few seconds.',
    'For keywords worth watching over hours or days, create an automatic search with amule-auto-search-start; the server re-runs it every few minutes and amule-auto-searches reads what it has accumulated.',
    'amule-auto-search-control with action delete discards the accumulated results: confirm with the user before calling it.'
].join(' ');

function parseApiUrl(rawUrl: string | undefined): { host?: string; port?: number } {
    if (!rawUrl?.trim()) return {};
    try {
        const url = new URL(rawUrl.trim());
        const port = url.port ? Number(url.port) : undefined;
        return {
            host: url.hostname || undefined,
            port: port && Number.isFinite(port) ? port : undefined
        };
    } catch {
        return {};
    }
}

function parsePort(raw: string | undefined, fallback: number): number {
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Builds an `AmuleBackend` from environment variables matching `server/utils/getAmuleClient.ts`
 * (`AMULE_EC_HOST`, `AMULE_EC_PORT`, `AMULE_EC_PASSWORD`, `AMULE_API_HOST`,
 * `AMULE_API_PORT`, `AMULE_API_PASSWORD`, `AMULE_BACKEND`), with `AMULE_HOST`
 * and `AMULE_API_URL` accepted as fallbacks.
 */
export function createAmuleBackendFromEnv(env: Record<string, string | undefined> = process.env): AmuleBackend {
    const ecHost = env.AMULE_EC_HOST || env.AMULE_HOST || 'localhost';
    const ecPort = parsePort(env.AMULE_EC_PORT, DEFAULT_EC_PORT);
    const ecPassword = env.AMULE_EC_PASSWORD || '';

    const apiFromUrl = parseApiUrl(env.AMULE_API_URL);
    const apiHost = env.AMULE_API_HOST || apiFromUrl.host || ecHost;
    const apiPort = parsePort(env.AMULE_API_PORT, apiFromUrl.port ?? DEFAULT_API_PORT);
    const apiPassword = env.AMULE_API_PASSWORD || '';

    const mode = resolveBackendMode(env.AMULE_BACKEND);
    const ec = new AmuleECClient({ host: ecHost, port: ecPort, password: ecPassword });
    const api = new AmuleApiClient({ host: apiHost, port: apiPort, password: apiPassword });

    return new AmuleBackend(ec, api, mode, {
        configured: Boolean(ecPassword),
        address: `${ecHost}:${ecPort}`
    });
}

function textResult(text: string, isError = false) {
    return { isError, content: [{ type: 'text' as const, text }] };
}

function jsonResult(data: unknown, isError = false) {
    return textResult(JSON.stringify(data, null, 2), isError);
}

function commandResult(result: CommandResult) {
    return textResult(result.message, !result.success);
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function failTool(prefix: string, error: unknown) {
    return textResult(`${prefix}: ${errorMessage(error)}`, true);
}

export function createAmuleMcpServer(client: AmuleBackend = createAmuleBackendFromEnv()): McpServer {
    const server = new McpServer(
        {
            name: 'aMule Nuxt',
            version: process.env.APP_VERSION || packageVersion,
            description: 'Control an aMule daemon: downloads, uploads, shared files, servers, search, Kad and preferences.'
        },
        {
            instructions: SERVER_INSTRUCTIONS
        }
    );

    server.registerTool(
        'amule-status',
        {
            title: 'Amule Status',
            description: 'Get the aMule daemon status: External Connection state, ed2k and Kad connection state, connected server, client ID and current transfer speeds.',
            inputSchema: {}
        },
        async () => {
            try {
                return jsonResult(await client.status());
            } catch (error) {
                return failTool('Error getting aMule status', error);
            }
        }
    );

    server.registerTool(
        'amule-downloads',
        {
            title: 'Amule Downloads',
            description: 'List the aMule download queue. Each entry includes the 32 hex character file hash needed by the other download tools, plus size, progress, speed, sources and status.',
            inputSchema: {}
        },
        async () => {
            try {
                return jsonResult(await client.getDownloads());
            } catch (error) {
                return failTool('Error getting aMule downloads', error);
            }
        }
    );

    server.registerTool(
        'amule-download-add',
        {
            title: 'Amule Download Add',
            description: 'Add one or more downloads to aMule from ed2k:// or magnet: links. Each link is reported as added, duplicate (already queued or already shared, so aMule only merged sources) or rejected with the reason.',
            inputSchema: {
                links: z.array(z.string()).min(1)
                    .describe('ed2k:// or magnet: links to add. An entry holding several links is split, so a pasted batch works as one entry too')
            }
        },
        async ({ links }) => {
            try {
                const data = await addLinksWithStatus(client, links.flatMap(splitLinks));
                return jsonResult(data, data.rejected === data.results.length);
            } catch (error) {
                return failTool('Error adding links', error);
            }
        }
    );

    server.registerTool(
        'amule-download-control',
        {
            title: 'Amule Download Control',
            description: 'Pause, resume or change the priority of an aMule download, addressed by its file hash (see amule-downloads).',
            inputSchema: {
                hash: z.string().regex(/^[0-9a-fA-F]{32}$/).describe('32 hex character file hash of the download'),
                action: z.enum(['pause', 'resume', 'priority']).describe('What to do with the download'),
                priority: z.enum(['Auto', 'High', 'Normal', 'Low']).optional().describe("Required when action is 'priority'")
            }
        },
        async ({ hash, action, priority }) => {
            try {
                const result = action === 'pause'
                    ? await client.pause(hash)
                    : action === 'resume'
                        ? await client.resume(hash)
                        : await client.setPriority(hash, priority ?? 'Auto');
                return commandResult(result);
            } catch (error) {
                return failTool('Error controlling download', error);
            }
        }
    );

    server.registerTool(
        'amule-download-remove',
        {
            title: 'Amule Download Remove',
            description: 'DESTRUCTIVE: remove a download from the aMule queue. aMule deletes the data downloaded so far. Confirm with the user before calling this.',
            inputSchema: {
                hash: z.string().regex(/^[0-9a-fA-F]{32}$/).describe('32 hex character file hash of the download to remove'),
                confirm: z.literal(true).describe('Must be true to acknowledge that partial data is deleted')
            }
        },
        async ({ hash }) => {
            try {
                return commandResult(await client.cancel(hash));
            } catch (error) {
                return failTool('Error removing download', error);
            }
        }
    );

    server.registerTool(
        'amule-uploads',
        {
            title: 'Amule Uploads',
            description: 'List the clients aMule is currently uploading to, including the file, remote user, address, client software, speed, session and all-time bytes and queue position.',
            inputSchema: {}
        },
        async () => {
            try {
                return jsonResult(await client.showUploads());
            } catch (error) {
                return failTool('Error getting uploads', error);
            }
        }
    );

    server.registerTool(
        'amule-shared-files',
        {
            title: 'Amule Shared Files',
            description: 'List the files aMule shares, with size, requests, accepted requests, bytes uploaded, share ratio, queued clients and the ed2k link.',
            inputSchema: {
                filter: z.string().optional().describe('Only return files whose name contains this text'),
                limit: z.number().int().min(1).max(500).optional().describe('Maximum number of files to return (default 50)')
            }
        },
        async ({ filter, limit }) => {
            try {
                const files = await client.getSharedFiles();
                const needle = filter?.trim().toLowerCase();
                const selected = (needle ? files.filter(file => file.fileName.toLowerCase().includes(needle)) : files)
                    .sort((a, b) => b.transferredAll - a.transferredAll)
                    .slice(0, limit ?? 50);

                return jsonResult({ total: files.length, returned: selected.length, files: selected });
            } catch (error) {
                return failTool('Error getting shared files', error);
            }
        }
    );

    server.registerTool(
        'amule-search',
        {
            title: 'Amule Search',
            description: 'Start a file search on the Kad or eD2k network, or on the connected server. Results keep arriving for a few seconds, so poll amule-search-results afterwards.',
            inputSchema: {
                keyword: z.string().min(1).describe('Search keywords'),
                network: z.enum(['Kad', 'Global', 'Local']).optional().describe('Network to search (default Kad)')
            }
        },
        async ({ keyword, network }) => {
            try {
                return commandResult(await client.search(network ?? 'Kad', keyword));
            } catch (error) {
                return failTool('Error starting search', error);
            }
        }
    );

    server.registerTool(
        'amule-search-results',
        {
            title: 'Amule Search Results',
            description: 'Return the results collected so far for the running (or last) aMule search, sorted by source count. Each result carries the file hash needed by amule-search-download.',
            inputSchema: {
                limit: z.number().int().min(1).max(200).optional().describe('Maximum number of results (default 25)')
            }
        },
        async ({ limit }) => {
            try {
                const { results, progress } = await client.getSearchResults();
                const top = [...results].sort((a, b) => b.sources - a.sources).slice(0, limit ?? 25);
                return jsonResult({ progress, total: results.length, results: top });
            } catch (error) {
                return failTool('Error getting search results', error);
            }
        }
    );

    server.registerTool(
        'amule-search-download',
        {
            title: 'Amule Search Download',
            description: 'Queue a file from the current aMule search results for download, addressed by its file hash (see amule-search-results).',
            inputSchema: {
                hash: z.string().regex(/^[0-9a-fA-F]{32}$/).describe('32 hex character file hash of the search result')
            }
        },
        async ({ hash }) => {
            try {
                return commandResult(await client.download(hash));
            } catch (error) {
                return failTool('Error downloading search result', error);
            }
        }
    );

    server.registerTool(
        'amule-auto-search-start',
        {
            title: 'Amule Auto Search Start',
            description: 'Create an automatic search the server re-runs every few minutes for the chosen time span (or until stopped), cycling the chosen networks and accumulating results deduplicated by file hash. Useful for finding files on machines that are not online right now. Follow up with amule-auto-searches.',
            inputSchema: {
                keyword: z.string().min(1).describe('Search keywords'),
                networks: z.array(z.enum(['Kad', 'Global', 'Local'])).min(1).optional().describe('Networks cycled pass by pass (default Kad and Global)'),
                duration: z.enum(['1h', '1d', '1w', '1m', 'forever']).optional().describe('How long to keep re-running: an hour, a day, a week, a month, or forever until stopped (default 1d)')
            }
        },
        async ({ keyword, networks, duration }) => {
            try {
                const search = await createAutoSearch({
                    keyword,
                    networks: [...new Set<SearchType>(networks ?? ['Kad', 'Global'])],
                    duration: duration ?? '1d'
                });
                const { results: _results, ...summary } = search;
                return jsonResult(summary);
            } catch (error) {
                return failTool('Error creating the automatic search', error);
            }
        }
    );

    server.registerTool(
        'amule-auto-searches',
        {
            title: 'Amule Auto Searches',
            description: 'List the automatic searches the server keeps re-running, or read one by id including its accumulated results. Results are deduplicated by file hash across passes; each carries the eD2k link amule-download-add accepts.',
            inputSchema: {
                id: z.string().optional().describe('Read this search with its results; omit for the overview of all searches'),
                limit: z.number().int().min(1).max(200).optional().describe('Maximum results to return for one search, sorted by source count (default 25)')
            }
        },
        async ({ id, limit }) => {
            try {
                if (!id) {
                    const searches = (await listAutoSearches()).map(({ results, ...rest }) => ({
                        ...rest,
                        resultCount: results.length
                    }));
                    return jsonResult({ searches });
                }

                const search = await getAutoSearch(id);
                if (!search) {
                    return textResult(`No automatic search with id ${id}`, true);
                }

                const top = [...search.results].sort((a, b) => b.sources - a.sources).slice(0, limit ?? 25);
                return jsonResult({ ...search, resultCount: search.results.length, results: top });
            } catch (error) {
                return failTool('Error reading automatic searches', error);
            }
        }
    );

    server.registerTool(
        'amule-auto-search-control',
        {
            title: 'Amule Auto Search Control',
            description: 'Stop, resume or delete an automatic search by id (see amule-auto-searches). Stopping keeps the accumulated results; deleting discards them, so confirm deletions with the user. Resuming restarts the clock: the search gets its full duration again from now.',
            inputSchema: {
                id: z.string().describe('Id of the automatic search'),
                action: z.enum(['stop', 'resume', 'delete']).describe('What to do with it')
            }
        },
        async ({ id, action }) => {
            try {
                const existing = await getAutoSearch(id);
                if (!existing) {
                    return textResult(`No automatic search with id ${id}`, true);
                }

                if (action === 'delete') {
                    await removeAutoSearch(id);
                    return textResult(`Automatic search "${existing.keyword}" and its results were removed`);
                }

                if (action === 'stop') {
                    await patchAutoSearch(id, { status: 'stopped' });
                    return textResult(`Automatic search "${existing.keyword}" stopped; its results are kept`);
                }

                const now = Date.now();
                const span = DURATIONS[existing.duration];
                await patchAutoSearch(id, {
                    status: 'active',
                    createdAt: now,
                    endsAt: span === null ? null : now + span,
                    nextRunAt: now
                });
                return textResult(`Automatic search "${existing.keyword}" resumed for another ${existing.duration}`);
            } catch (error) {
                return failTool('Error controlling the automatic search', error);
            }
        }
    );

    server.registerTool(
        'amule-servers',
        {
            title: 'Amule Servers',
            description: 'List the eD2k servers aMule knows, with address, users, files, ping, priority and failed connection count.',
            inputSchema: {
                limit: z.number().int().min(1).max(200).optional().describe('Maximum number of servers to return (default 25)')
            }
        },
        async ({ limit }) => {
            try {
                const servers = await client.showServers();
                const top = [...servers].sort((a, b) => b.users - a.users).slice(0, limit ?? 25);
                return jsonResult({ total: servers.length, servers: top });
            } catch (error) {
                return failTool('Error getting servers', error);
            }
        }
    );

    server.registerTool(
        'amule-server-control',
        {
            title: 'Amule Server Control',
            description: 'Manage the eD2k server list: connect to a server, add one, remove one (destructive, confirm first), or reload the list from a server.met URL. Servers are addressed as ip:port.',
            inputSchema: {
                action: z.enum(['connect', 'add', 'remove', 'update-list']).describe('What to do'),
                address: z.string().optional().describe('Server address as ip:port (required for connect, add and remove)'),
                name: z.string().optional().describe('Display name when adding a server'),
                url: z.string().optional().describe('server.met URL for update-list (defaults to the configured one)'),
                confirm: z.boolean().optional().describe('Must be true for remove')
            }
        },
        async ({ action, address, name, url, confirm }) => {
            try {
                if (action !== 'update-list' && !address) {
                    return textResult('An address (ip:port) is required for this action', true);
                }
                if (action === 'remove' && confirm !== true) {
                    return textResult('Removing a server requires confirm: true', true);
                }

                const result = action === 'connect'
                    ? await client.connectToServer(address!)
                    : action === 'add'
                        ? await client.addServer(address!, name)
                        : action === 'remove'
                            ? await client.removeServer(address!)
                            : await client.updateServerListFromUrl(url);
                return commandResult(result);
            } catch (error) {
                return failTool('Error managing servers', error);
            }
        }
    );

    server.registerTool(
        'amule-network',
        {
            title: 'Amule Network',
            description: 'Connect or disconnect the aMule networks, or control Kad: start, stop, bootstrap from a known node, or reload nodes.dat from a URL.',
            inputSchema: {
                action: z
                    .enum(['connect', 'disconnect', 'kad-start', 'kad-stop', 'kad-bootstrap', 'kad-update-nodes'])
                    .describe('What to do'),
                network: z.enum(['ed2k', 'kad']).optional().describe('Limits connect / disconnect to one network'),
                ip: z.string().optional().describe('Node IP for kad-bootstrap'),
                port: z.number().int().min(1).max(65535).optional().describe('Node port for kad-bootstrap'),
                url: z.string().optional().describe('nodes.dat URL for kad-update-nodes')
            }
        },
        async ({ action, network, ip, port, url }) => {
            try {
                let result: CommandResult;
                switch (action) {
                    case 'connect':
                        result = await client.connect(network);
                        break;
                    case 'disconnect':
                        result = await client.disconnect(network);
                        break;
                    case 'kad-start':
                        result = await client.setKadRunning(true);
                        break;
                    case 'kad-stop':
                        result = await client.setKadRunning(false);
                        break;
                    case 'kad-bootstrap':
                        if (!ip || !port) {
                            return textResult('kad-bootstrap needs both ip and port', true);
                        }
                        result = await client.bootstrapKad(ip, port);
                        break;
                    default:
                        result = await client.updateKadNodes(url ?? '');
                }
                return commandResult(result);
            } catch (error) {
                return failTool('Error controlling the network', error);
            }
        }
    );

    server.registerTool(
        'amule-statistics',
        {
            title: 'Amule Statistics',
            description: 'Get aMule transfer statistics: totals, current rates, limits, queued clients, shared file count and eD2k/Kad network size. Pass tree=true for the full statistics tree aMule maintains.',
            inputSchema: {
                tree: z.boolean().optional().describe('Return the full statistics tree instead of the summary')
            }
        },
        async ({ tree }) => {
            try {
                const data = tree ? await client.getStatsTree() : await client.getStatistics();
                return jsonResult(data);
            } catch (error) {
                return failTool('Error getting statistics', error);
            }
        }
    );

    server.registerTool(
        'amule-logs',
        {
            title: 'Amule Logs',
            description: 'Read the aMule daemon log. Useful to find out why an action failed, because aMule logs the detailed reason there while the External Connection only returns a short message.',
            inputSchema: {
                lines: z.number().int().min(1).max(500).optional().describe('How many of the most recent lines to return (default 50)'),
                filter: z.string().optional().describe('Only return lines containing this text')
            }
        },
        async ({ lines, filter }) => {
            try {
                const entries = await client.showLog();
                const needle = filter?.trim().toLowerCase();
                const selected = (needle ? entries.filter(line => line.toLowerCase().includes(needle)) : entries)
                    .slice(-(lines ?? 50));
                return textResult(selected.join('\n') || 'The log is empty');
            } catch (error) {
                return failTool('Error reading the log', error);
            }
        }
    );

    server.registerTool(
        'amule-preferences',
        {
            title: 'Amule Preferences',
            description: 'Read or change aMule preferences: nickname, bandwidth limits (KB/s, 0 = unlimited) and connection limits. Call with no arguments to read the current values; any argument given is applied and the resulting preferences are returned.',
            inputSchema: {
                nickname: z.string().optional().describe('New client nickname'),
                maxUpload: z.number().int().min(0).optional().describe('Upload limit in KB/s, 0 = unlimited'),
                maxDownload: z.number().int().min(0).optional().describe('Download limit in KB/s, 0 = unlimited'),
                maxConnections: z.number().int().min(0).optional().describe('Maximum number of connections'),
                maxSourcesPerFile: z.number().int().min(0).optional().describe('Maximum sources per file')
            }
        },
        async ({ nickname, maxUpload, maxDownload, maxConnections, maxSourcesPerFile }) => {
            try {
                const changes: string[] = [];
                if (nickname !== undefined) {
                    changes.push((await client.setNickname(nickname)).message);
                }
                const connection = { maxUpload, maxDownload, maxConnections, maxSourcesPerFile };
                if (Object.values(connection).some(value => value !== undefined)) {
                    changes.push((await client.setConnectionPreferences(connection)).message);
                }
                const preferences = await client.getPreferences();
                return jsonResult({ changes, preferences });
            } catch (error) {
                return failTool('Error with preferences', error);
            }
        }
    );

    return server;
}

async function main(): Promise<void> {
    // StdioServerTransport owns stdout for JSON-RPC frames; keep all logs on stderr.
    redirectLogsToStderr();
    const toStderr = (...args: unknown[]) => console.error(...args);
    console.log = toStderr;
    console.info = toStderr;
    console.debug = toStderr;

    const server = createAmuleMcpServer();
    const transport = new StdioServerTransport();
    await server.connect(transport);
}

if (import.meta.main) {
    main().catch((error) => {
        console.error('Fatal error in amule-mcp:', error);
        process.exit(1);
    });
}
