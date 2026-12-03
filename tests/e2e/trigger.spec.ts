/* eslint-disable @n8n/community-nodes/no-restricted-imports, @n8n/community-nodes/no-restricted-globals */
import { test, expect, type APIRequestContext, type BrowserContext } from '@playwright/test';
import { randomUUID } from 'node:crypto';

/**
 * End-to-end test of the OpenCloud Trigger against a real n8n and OpenCloud.
 *
 * Creates a project space of its own (other specs run in parallel and write
 * to the personal space), then checks:
 *   1. the space picker finds the space,
 *   2. a manual run of the trigger returns a new upload,
 *   3. an active workflow fires once for an upload after activation, does not
 *      replay what was there before, and does not fire again for the same upload.
 *
 * All access to OpenCloud goes through n8n, so OPENCLOUD_URL only has to be
 * reachable from the n8n container (e.g. https://opencloud:9200).
 *
 * Env vars: as in smoke.spec.ts.
 */

const cfg = {
	openCloudUrl: (process.env.OPENCLOUD_URL ?? '').replace(/\/+$/, ''),
	openCloudUser: process.env.OPENCLOUD_USER ?? 'admin',
	openCloudPassword: process.env.OPENCLOUD_PASSWORD ?? 'admin',
	n8nUrl: process.env.N8N_URL ?? 'http://localhost:5678',
	n8nEmail: process.env.N8N_EMAIL ?? 'admin@example.com',
	n8nPassword: process.env.N8N_PASSWORD ?? 'admin',
};

const PACKAGE = '@opencloud-eu/n8n-nodes-opencloud';
const TRIGGER = 'OpenCloud Trigger';
const stamp = Date.now().toString(36);

test.skip(!cfg.openCloudUrl, 'OPENCLOUD_URL is required for the trigger e2e test');
test.describe.configure({ mode: 'serial' });

test.describe('OpenCloud Trigger — end-to-end', () => {
	let context: BrowserContext;
	let api: APIRequestContext;
	let credId: string;
	let spaceId = '';
	const spaceName = `n8n-trigger-e2e-${stamp}`;
	const activeWorkflows: string[] = [];

	test.beforeAll(async ({ browser }) => {
		test.setTimeout(120_000);
		// n8n requires a `browser-id` header on every REST call.
		context = await browser.newContext({ extraHTTPHeaders: { 'browser-id': randomUUID() } });
		api = context.request;
		const login = await api.post(`${cfg.n8nUrl}/rest/login`, {
			data: { emailOrLdapLoginId: cfg.n8nEmail, password: cfg.n8nPassword },
		});
		expect(login.status(), `POST /rest/login → ${login.status()}: ${await login.text()}`).toBe(200);
		credId = await createCredential(api);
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
		if (spaceId) {
			// Disable the space (it moves to the trash). Purging it needs a `Purge: T`
			// header, which the HTTP Request node of n8n 3.3 does not send, so the
			// disabled space stays. Best effort: a cleanup hiccup must not hide a real failure.
			await runOnce(api, `disable space ${spaceName}`, [
				httpRequestNode(credId, 'DELETE', `/graph/v1.0/drives/${spaceId}`),
			]).catch(() => undefined);
		}
		await context?.close();
	});

	test('the space picker finds the new project space', async () => {
		const res = await api.post(
			`${cfg.n8nUrl}/rest/dynamic-node-parameters/resource-locator-results`,
			{
				data: {
					path: 'parameters.spaceId',
					nodeTypeAndVersion: { name: `${PACKAGE}.openCloudTrigger`, version: 1 },
					currentNodeParameters: { spaceId: { __rl: true, mode: 'list', value: '' }, events: [] },
					methodName: 'searchSpaces',
					credentials: { openCloudApi: { id: credId, name: 'OpenCloud' } },
					filter: spaceName,
				},
			},
		);
		expect(res.status(), `resource-locator-results → ${res.status()}: ${await res.text()}`).toBe(
			200,
		);
		const results = (
			(await res.json()) as { data: { results: Array<{ name: string; value: string }> } }
		).data.results;
		expect(results.map((r) => r.name)).toEqual([`${spaceName} (project)`]);
		spaceId = results[0].value;
	});

	test('a manual run returns a new upload', async () => {
		expect(spaceId, 'the picker test must find the space first').not.toBe('');
		const fileName = `manual-${stamp}.txt`;
		await upload(api, credId, spaceId, fileName);
		const raw = await waitForActivity(api, credId, spaceId, fileName);
		expect(raw).toContain('fileAdded');
	});

	test('an active workflow fires once for a new upload, without replaying history', async () => {
		test.setTimeout(360_000);
		expect(spaceId, 'the picker test must find the space first').not.toBe('');

		// History: an upload that is in the activity log before activation.
		const before = `before-${stamp}.txt`;
		await upload(api, credId, spaceId, before);
		await waitForActivity(api, credId, spaceId, before);

		const wf = await createWorkflow(api, `trigger-active-${stamp}`, [
			triggerNode(credId, spaceId, { pollTimes: { item: [{ mode: 'everyMinute' }] } }),
		]);
		const activate = await api.post(`${cfg.n8nUrl}/rest/workflows/${wf.id}/activate`, {
			data: { versionId: wf.versionId },
		});
		expect(activate.status(), `activate → ${activate.status()}: ${await activate.text()}`).toBe(
			200,
		);
		activeWorkflows.push(wf.id);

		// Wait for the first scheduled poll to store its baseline, so that the next
		// upload is new to the trigger.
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
		const raw = dataOf(await finished(api, first.id));
		expect(raw).toContain(after);
		expect(raw, 'activation must not replay activities from before').not.toContain(before);

		// The next scheduled poll sees the same upload again and must not fire.
		await new Promise((r) => setTimeout(r, 70_000));
		expect((await executionsOf(api, wf.id)).length).toBe(1);
	});
});

// --- workflow building blocks ------------------------------------------------

type WfNode = Record<string, unknown> & { name: string };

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

function triggerNode(credId: string, spaceId: string, extra: Record<string, unknown> = {}): WfNode {
	return {
		parameters: {
			spaceId: { __rl: true, mode: 'id', value: spaceId },
			events: ['fileAdded'],
			...extra,
		},
		type: `${PACKAGE}.openCloudTrigger`,
		typeVersion: 1,
		position: [0, 0],
		id: randomUUID(),
		name: TRIGGER,
		credentials: { openCloudApi: { id: credId, name: 'OpenCloud' } },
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
		credentials: { openCloudApi: { id: credId, name: 'OpenCloud' } },
	};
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
			credentials: { openCloudApi: { id: credId, name: 'OpenCloud' } },
		},
	]);
}

/**
 * Runs the trigger manually until its output contains `fileName`. The
 * activitylog stores activities with a delay (a write buffer of 10s by default).
 */
async function waitForActivity(
	api: APIRequestContext,
	credId: string,
	spaceId: string,
	fileName: string,
): Promise<string> {
	const wf = await createWorkflow(api, `trigger-manual-${fileName}`, [
		triggerNode(credId, spaceId),
	]);
	let raw = '';
	await expect
		.poll(
			async () => {
				const execId = await run(api, wf.id, TRIGGER);
				raw = dataOf(await finished(api, execId));
				return raw.includes(fileName);
			},
			{ timeout: 60_000, intervals: [3_000], message: `no activity for ${fileName}` },
		)
		.toBe(true);
	return raw;
}

// --- n8n REST helpers --------------------------------------------------------

async function createCredential(api: APIRequestContext): Promise<string> {
	const res = await api.post(`${cfg.n8nUrl}/rest/credentials`, {
		data: {
			name: `OpenCloud (trigger e2e ${stamp})`,
			type: 'openCloudApi',
			data: {
				serverUrl: cfg.openCloudUrl,
				user: cfg.openCloudUser,
				password: cfg.openCloudPassword,
				skipTlsVerification: true,
			},
		},
	});
	expect(res.status(), `POST /rest/credentials → ${res.status()}: ${await res.text()}`).toBe(200);
	return ((await res.json()) as { data: { id: string } }).data.id;
}

/** Chains the nodes behind a manual trigger, or uses the first node as the trigger if it is one. */
async function createWorkflow(
	api: APIRequestContext,
	name: string,
	nodes: WfNode[],
): Promise<{ id: string; versionId: string }> {
	const all = nodes[0].name === TRIGGER ? nodes : [manualTrigger(), ...nodes];
	const connections: Record<string, unknown> = {};
	all.forEach((n, i) => {
		n.position = [i * 220, 0];
		if (i + 1 < all.length)
			connections[n.name] = { main: [[{ node: all[i + 1].name, type: 'main', index: 0 }]] };
	});
	const res = await api.post(`${cfg.n8nUrl}/rest/workflows`, {
		data: { name, nodes: all, connections, settings: {} },
	});
	expect(res.status(), `POST /rest/workflows → ${res.status()}: ${await res.text()}`).toBe(200);
	return ((await res.json()) as { data: { id: string; versionId: string } }).data;
}

async function run(api: APIRequestContext, wfId: string, triggerName: string): Promise<string> {
	const res = await api.post(`${cfg.n8nUrl}/rest/workflows/${wfId}/run`, {
		data: { triggerToStartFrom: { name: triggerName } },
	});
	expect(
		res.status(),
		`POST /rest/workflows/${wfId}/run → ${res.status()}: ${await res.text()}`,
	).toBe(200);
	return ((await res.json()) as { data: { executionId: string } }).data.executionId;
}

/** Creates a workflow from `nodes`, runs it once and fails unless it succeeds. */
async function runOnce(api: APIRequestContext, name: string, nodes: WfNode[]): Promise<string> {
	const wf = await createWorkflow(api, `trigger-e2e ${name}`, nodes);
	const execId = await run(api, wf.id, 'Start');
	const exec = await finished(api, execId);
	expect(exec.status, `${name}: ${exec.data ?? ''}`.slice(0, 2000)).toBe('success');
	return exec.data ?? '';
}

type Execution = { id: string; status: string; data?: string };

async function finished(api: APIRequestContext, execId: string): Promise<Execution> {
	let exec: Execution = { id: execId, status: '' };
	await expect
		.poll(
			async () => {
				const r = await api.get(`${cfg.n8nUrl}/rest/executions/${execId}`);
				if (r.ok()) exec = ((await r.json()) as { data: Execution }).data;
				return ['success', 'error', 'crashed', 'canceled'].includes(exec.status);
			},
			{ timeout: 60_000, intervals: [500, 1_000], message: `execution ${execId} did not finish` },
		)
		.toBe(true);
	return exec;
}

/**
 * n8n stores execution data in a string-pool serialization, so the tests only
 * check that values occur in it.
 */
function dataOf(exec: Execution): string {
	return typeof exec.data === 'string' ? exec.data : JSON.stringify(exec.data ?? '');
}

async function executionsOf(api: APIRequestContext, wfId: string): Promise<Array<{ id: string }>> {
	const filter = encodeURIComponent(JSON.stringify({ workflowId: wfId }));
	const r = await api.get(`${cfg.n8nUrl}/rest/executions?filter=${filter}`);
	expect(r.ok(), `GET /rest/executions → ${r.status()}`).toBe(true);
	return ((await r.json()) as { data: { results: Array<{ id: string }> } }).data.results;
}

async function staticDataOf(
	api: APIRequestContext,
	wfId: string,
): Promise<Record<string, unknown>> {
	const r = await api.get(`${cfg.n8nUrl}/rest/workflows/${wfId}`);
	const wf = (
		(await r.json()) as { data: { staticData?: Record<string, Record<string, unknown>> | null } }
	).data;
	return wf.staticData?.[`node:${TRIGGER}`] ?? {};
}
