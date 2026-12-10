/* eslint-disable @n8n/community-nodes/no-restricted-imports, @n8n/community-nodes/no-restricted-globals */
import { test, expect, type APIRequestContext, type BrowserContext } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import {
	PACKAGE,
	cfg,
	createCredential,
	createWorkflow,
	executionsOf,
	loginViaApi,
	runWorkflow,
	waitForExecution,
} from './helpers';

/**
 * End-to-end test of the OpenCloud Trigger against a real n8n and OpenCloud,
 * in a project space of its own (the other specs run in parallel and write to
 * the personal space). Checks the space picker, a manual run, and that an
 * active workflow fires once for an upload after activation without replaying
 * older activities. Waits for n8n's one-minute polls, about 2.5 minutes.
 */

const TRIGGER = 'OpenCloud Trigger';
const stamp = Date.now().toString(36);

test.skip(!cfg.openCloudUrl, 'OPENCLOUD_URL is required for the trigger e2e test');
test.describe.configure({ mode: 'serial' });

test.describe('OpenCloud Trigger end-to-end', () => {
	let context: BrowserContext;
	let api: APIRequestContext;
	let credId: string;
	let spaceId = '';
	const spaceName = `n8n-trigger-e2e-${stamp}`;
	const activeWorkflows: string[] = [];

	test.beforeAll(async ({ browser }) => {
		test.setTimeout(120_000);
		context = await browser.newContext({ ignoreHTTPSErrors: true });
		api = await loginViaApi(context);
		credId = await createCredential(api, `OpenCloud (trigger e2e ${stamp})`);
		await runOnce(api, `create space ${spaceName}`, [
			httpRequestNode(credId, 'POST', '/graph/v1.0/drives', {
				jsonBody: JSON.stringify({ name: spaceName, driveType: 'project' }),
			}),
		]);
	});

	test.afterAll(async () => {
		if (!api) return;
		for (const id of activeWorkflows) {
			await api.post(`${cfg.n8nUrl}/rest/workflows/${id}/deactivate`).catch(() => undefined);
		}
		if (spaceId) await deleteSpace(api, credId, spaceId);
		await context?.close();
	});

	test('the space picker finds the new project space', async () => {
		const res = await api.post(
			`${cfg.n8nUrl}/rest/dynamic-node-parameters/resource-locator-results`,
			{
				data: {
					path: 'parameters.spaceId',
					nodeTypeAndVersion: { name: `${PACKAGE}.openCloudTrigger`, version: 1 },
					currentNodeParameters: { spaceId: { __rl: true, mode: 'list', value: '' } },
					methodName: 'searchSpaces',
					credentials: { openCloudApi: { id: credId, name: 'OpenCloud' } },
					filter: spaceName,
				},
			},
		);
		expect(res.status(), `resource-locator-results -> ${res.status()}: ${await res.text()}`).toBe(
			200,
		);
		const { results } = (
			(await res.json()) as {
				data: { results: Array<{ name: string; value: string }> };
			}
		).data;
		expect(results.map((r) => r.name)).toEqual([`${spaceName} (project)`]);
		spaceId = results[0].value;
	});

	test('a manual run returns a new upload', async () => {
		expect(spaceId, 'the picker test must find the space first').not.toBe('');
		const fileName = `manual-${stamp}.txt`;
		await upload(api, credId, spaceId, fileName);
		expect(await waitForActivity(api, credId, spaceId, fileName)).toContain('fileAdded');
	});

	test('an active workflow fires once for a new upload, without replaying history', async () => {
		test.setTimeout(360_000);
		expect(spaceId, 'the picker test must find the space first').not.toBe('');

		const before = `before-${stamp}.txt`;
		await upload(api, credId, spaceId, before);
		await waitForActivity(api, credId, spaceId, before);

		const wf = await createWorkflow(api, {
			name: `trigger-active-${stamp}`,
			nodes: [triggerNode(credId, spaceId, { pollTimes: { item: [{ mode: 'everyMinute' }] } })],
			connections: {},
		});
		const activate = await api.post(`${cfg.n8nUrl}/rest/workflows/${wf.id}/activate`, {
			data: { versionId: wf.versionId },
		});
		expect(activate.status(), `activate -> ${activate.status()}: ${await activate.text()}`).toBe(
			200,
		);
		activeWorkflows.push(wf.id);

		await expect
			.poll(async () => staticDataOf(api, wf.id), { timeout: 120_000, intervals: [2_000] })
			.toHaveProperty('cutoff');

		const after = `after-${stamp}.txt`;
		await upload(api, credId, spaceId, after);

		await expect
			.poll(async () => (await executionsOf(api, wf.id)).length, {
				timeout: 150_000,
				intervals: [3_000],
			})
			.toBeGreaterThan(0);
		const [first] = await executionsOf(api, wf.id);
		const { data } = await waitForExecution(api, first.id);
		expect(data).toContain(after);
		expect(data, 'activation must not replay activities from before').not.toContain(before);

		await new Promise((r) => setTimeout(r, 70_000));
		expect((await executionsOf(api, wf.id)).length, 'the next poll must not fire again').toBe(1);
	});
});

type WfNode = Record<string, unknown> & { name: string };

const openCloudCredentials = (credId: string) => ({
	openCloudApi: { id: credId, name: 'OpenCloud' },
});

function manualTrigger(): WfNode {
	return {
		parameters: {},
		type: 'n8n-nodes-base.manualTrigger',
		typeVersion: 1,
		position: [0, 0],
		id: randomUUID(),
		name: 'Start',
	};
}

/** Without an `events` parameter, so the default "Any Event" applies. */
function triggerNode(credId: string, spaceId: string, extra: Record<string, unknown> = {}): WfNode {
	return {
		parameters: { spaceId: { __rl: true, mode: 'id', value: spaceId }, ...extra },
		type: `${PACKAGE}.openCloudTrigger`,
		typeVersion: 1,
		position: [0, 0],
		id: randomUUID(),
		name: TRIGGER,
		credentials: openCloudCredentials(credId),
	};
}

function httpRequestNode(
	credId: string,
	method: 'POST' | 'DELETE',
	path: string,
	opts: { jsonBody?: string } = {},
): WfNode {
	return {
		parameters: {
			method,
			url: `${cfg.openCloudUrl}${path}`,
			authentication: 'predefinedCredentialType',
			nodeCredentialType: 'openCloudApi',
			...(opts.jsonBody ? { sendBody: true, specifyBody: 'json', jsonBody: opts.jsonBody } : {}),
			options: { allowUnauthorizedCerts: true },
		},
		type: 'n8n-nodes-base.httpRequest',
		typeVersion: 4.2,
		position: [0, 0],
		id: randomUUID(),
		name: `${method} ${randomUUID().slice(0, 8)}`,
		credentials: openCloudCredentials(credId),
	};
}

/** Chains the nodes behind a manual trigger, runs the workflow once and requires success. */
async function runOnce(api: APIRequestContext, name: string, nodes: WfNode[]): Promise<void> {
	const all = [manualTrigger(), ...nodes];
	const connections: Record<string, unknown> = {};
	all.forEach((n, i) => {
		n.position = [i * 220, 0];
		if (i + 1 < all.length)
			connections[n.name] = { main: [[{ node: all[i + 1].name, type: 'main', index: 0 }]] };
	});
	const wf = await createWorkflow(api, { name: `trigger-e2e ${name}`, nodes: all, connections });
	const exec = await waitForExecution(api, await runWorkflow(api, wf.id, 'Start'));
	expect(exec.status, `${name}: ${exec.data}`.slice(0, 2000)).toBe('success');
}

async function upload(
	api: APIRequestContext,
	credId: string,
	spaceId: string,
	name: string,
): Promise<void> {
	await runOnce(api, `upload ${name}`, [
		{
			parameters: {
				resource: 'file',
				operation: 'upload',
				space: spaceId,
				path: '',
				name,
				binaryDataUpload: false,
				fileContent: `trigger e2e ${name}\n`,
			},
			type: `${PACKAGE}.openCloud`,
			typeVersion: 1,
			position: [0, 0],
			id: randomUUID(),
			name: 'Upload',
			credentials: openCloudCredentials(credId),
		},
	]);
}

/** Runs the trigger manually until its output names `fileName`; OpenCloud stores activities with a delay. */
async function waitForActivity(
	api: APIRequestContext,
	credId: string,
	spaceId: string,
	fileName: string,
): Promise<string> {
	const wf = await createWorkflow(api, {
		name: `trigger-manual-${fileName}`,
		nodes: [triggerNode(credId, spaceId)],
		connections: {},
	});
	let data = '';
	await expect
		.poll(
			async () => {
				data = (await waitForExecution(api, await runWorkflow(api, wf.id, TRIGGER))).data;
				return data.includes(fileName);
			},
			{ timeout: 60_000, intervals: [3_000], message: `no activity for ${fileName}` },
		)
		.toBe(true);
	return data;
}

async function staticDataOf(
	api: APIRequestContext,
	wfId: string,
): Promise<Record<string, unknown>> {
	const r = await api.get(`${cfg.n8nUrl}/rest/workflows/${wfId}`);
	const wf = (
		(await r.json()) as {
			data: { staticData?: Record<string, Record<string, unknown>> | null };
		}
	).data;
	return wf.staticData?.[`node:${TRIGGER}`] ?? {};
}

/**
 * Disables and purges the space with direct requests, as n8n's HTTP Request
 * node does not send the `Purge` header. Falls back to disabling it through
 * n8n when the test runner cannot reach OPENCLOUD_URL itself.
 */
async function deleteSpace(api: APIRequestContext, credId: string, spaceId: string): Promise<void> {
	const url = `${cfg.openCloudUrl}/graph/v1.0/drives/${spaceId}`;
	const auth = `Basic ${btoa(`${cfg.openCloudUser}:${cfg.openCloudPassword}`)}`;
	const steps: Array<Record<string, string>> = [
		{ Authorization: auth },
		{ Authorization: auth, Purge: 'T' },
	];
	try {
		for (const headers of steps) {
			const res = await api.delete(url, { headers });
			if (!res.ok()) throw new Error(`DELETE ${url} -> ${res.status()}`);
		}
	} catch {
		await runOnce(api, `disable space ${spaceId}`, [
			httpRequestNode(credId, 'DELETE', `/graph/v1.0/drives/${spaceId}`),
		]).catch(() => undefined);
	}
}
