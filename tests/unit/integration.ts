/* eslint-disable @n8n/community-nodes/no-restricted-imports */
// Admin client for integration mode (OPENCLOUD_URL set): sets up and removes
// test data on the real backend, outside of the node under test.
import axios, { type AxiosRequestConfig } from 'axios';
import https from 'node:https';
import { fixtures, testCredentials } from './helpers';

const request = (config: AxiosRequestConfig) =>
	axios.request({
		...config,
		url: `${fixtures.TEST_SERVER}${config.url}`,
		auth: { username: testCredentials.user, password: testCredentials.password },
		httpsAgent: new https.Agent({ rejectUnauthorized: false }),
		validateStatus: () => true,
	});

/** Creates a project space and returns its drive id. */
export async function createProjectSpace(name: string): Promise<string> {
	const res = await request({
		method: 'POST',
		url: '/graph/v1.0/drives',
		data: { name, driveType: 'project' },
	});
	if (res.status !== 201 && res.status !== 200) {
		throw new Error(`Could not create project space ${name} (HTTP ${res.status})`);
	}
	return (res.data as { id: string }).id;
}

/** Disables and purges a project space. */
export async function deleteProjectSpace(driveId: string): Promise<void> {
	await request({ method: 'DELETE', url: `/graph/v1.0/drives/${driveId}` });
	await request({
		method: 'DELETE',
		url: `/graph/v1.0/drives/${driveId}`,
		headers: { Purge: 'T' },
	});
}

/** Uploads a small text file to the root of a drive, or a new version of it. */
export async function uploadTextFile(
	driveId: string,
	name: string,
	content: string,
): Promise<void> {
	const res = await request({
		method: 'PUT',
		url: `/dav/spaces/${driveId}/${encodeURIComponent(name)}`,
		data: content,
		headers: { 'Content-Type': 'text/plain' },
	});
	if (res.status >= 300) throw new Error(`Could not upload ${name} (HTTP ${res.status})`);
}
