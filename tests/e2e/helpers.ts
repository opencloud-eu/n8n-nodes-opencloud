/* eslint-disable @n8n/community-nodes/no-restricted-imports, @n8n/community-nodes/no-restricted-globals */
import { expect, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';

/**
 * Shared setup for the e2e specs: configuration, n8n login, and the n8n REST
 * calls to create credentials and workflows, run them and read executions.
 *
 * Env vars:
 *   OPENCLOUD_URL       the OpenCloud URL as n8n reaches it, e.g. https://opencloud:9200
 *   OPENCLOUD_USER      default 'admin'
 *   OPENCLOUD_PASSWORD  default 'admin'
 *   N8N_URL             default 'http://localhost:5678'
 *   N8N_EMAIL           default 'admin@example.com'
 *   N8N_PASSWORD        default 'admin'
 */
export const cfg = {
	openCloudUrl: (process.env.OPENCLOUD_URL ?? '').replace(/\/+$/, ''),
	openCloudUser: process.env.OPENCLOUD_USER ?? 'admin',
	openCloudPassword: process.env.OPENCLOUD_PASSWORD ?? 'admin',
	n8nUrl: process.env.N8N_URL ?? 'http://localhost:5678',
	n8nEmail: process.env.N8N_EMAIL ?? 'admin@example.com',
	n8nPassword: process.env.N8N_PASSWORD ?? 'admin',
};

export const PACKAGE = '@opencloud-eu/n8n-nodes-opencloud';

/** Logs in through the n8n sign-in form. n8n requires a `browser-id` header on every REST call. */
export async function loginViaUi(page: Page, context: BrowserContext): Promise<void> {
	await context.setExtraHTTPHeaders({ 'browser-id': randomUUID() });
	await page.goto(`${cfg.n8nUrl}/signin`, { waitUntil: 'domcontentloaded' });
	await page.getByRole('textbox', { name: /email/i }).fill(cfg.n8nEmail);
	await page.getByRole('textbox', { name: /password/i }).fill(cfg.n8nPassword);
	await Promise.all([
		page.waitForURL((u) => !/\/signin\b/.test(u.toString()), { timeout: 15_000 }),
		page.getByRole('button', { name: /sign in/i }).click(),
	]);
}

/** Logs in through the REST API, for specs that do not need the UI. */
export async function loginViaApi(context: BrowserContext): Promise<APIRequestContext> {
	await context.setExtraHTTPHeaders({ 'browser-id': randomUUID() });
	const api = context.request;
	const res = await api.post(`${cfg.n8nUrl}/rest/login`, {
		data: { emailOrLdapLoginId: cfg.n8nEmail, password: cfg.n8nPassword },
	});
	expect(res.status(), `POST /rest/login -> ${res.status()}: ${await res.text()}`).toBe(200);
	return api;
}

export async function createCredential(
	api: APIRequestContext,
	name: string,
	serverUrl = cfg.openCloudUrl,
): Promise<string> {
	const res = await api.post(`${cfg.n8nUrl}/rest/credentials`, {
		data: {
			name,
			type: 'openCloudApi',
			data: {
				serverUrl,
				user: cfg.openCloudUser,
				password: cfg.openCloudPassword,
				skipTlsVerification: true,
			},
		},
	});
	expect(res.status(), `POST /rest/credentials -> ${res.status()}: ${await res.text()}`).toBe(200);
	return ((await res.json()) as { data: { id: string } }).data.id;
}

export interface WorkflowInput {
	name: string;
	nodes: unknown[];
	connections: unknown;
	settings?: unknown;
}

export async function createWorkflow(
	api: APIRequestContext,
	wf: WorkflowInput,
): Promise<{ id: string; versionId: string }> {
	const res = await api.post(`${cfg.n8nUrl}/rest/workflows`, {
		data: {
			name: wf.name,
			nodes: wf.nodes,
			connections: wf.connections,
			settings: wf.settings ?? {},
		},
	});
	expect(res.status(), `POST /rest/workflows -> ${res.status()}: ${await res.text()}`).toBe(200);
	return ((await res.json()) as { data: { id: string; versionId: string } }).data;
}

/** Runs a workflow manually, starting from the named trigger, and returns the execution id. */
export async function runWorkflow(
	api: APIRequestContext,
	wfId: string,
	triggerName: string,
): Promise<string> {
	const res = await api.post(`${cfg.n8nUrl}/rest/workflows/${wfId}/run`, {
		data: { triggerToStartFrom: { name: triggerName } },
	});
	expect(
		res.status(),
		`POST /rest/workflows/${wfId}/run -> ${res.status()}: ${await res.text()}`,
	).toBe(200);
	return ((await res.json()) as { data: { executionId: string } }).data.executionId;
}

export interface Execution {
	id: string;
	status: string;
	/** n8n's string-pool serialization of the execution data; check values with includes(). */
	data: string;
}

export async function waitForExecution(
	api: APIRequestContext,
	execId: string,
	timeoutMs = 60_000,
): Promise<Execution> {
	const deadline = Date.now() + timeoutMs;
	let exec: Execution = { id: execId, status: '', data: '' };
	while (Date.now() < deadline) {
		const r = await api.get(`${cfg.n8nUrl}/rest/executions/${execId}`);
		if (r.ok()) {
			const d = ((await r.json()) as { data: { status?: string; data?: unknown } }).data;
			exec = {
				id: execId,
				status: d.status ?? '',
				data: typeof d.data === 'string' ? d.data : JSON.stringify(d.data ?? ''),
			};
			if (['success', 'error', 'crashed', 'canceled'].includes(exec.status)) return exec;
		}
		await new Promise((resolve) => setTimeout(resolve, 1_000));
	}
	throw new Error(`timed out waiting for execution ${execId}; last status '${exec.status}'`);
}

export async function executionsOf(
	api: APIRequestContext,
	wfId: string,
): Promise<Array<{ id: string }>> {
	const filter = encodeURIComponent(JSON.stringify({ workflowId: wfId }));
	const r = await api.get(`${cfg.n8nUrl}/rest/executions?filter=${filter}`);
	expect(r.ok(), `GET /rest/executions -> ${r.status()}`).toBe(true);
	return ((await r.json()) as { data: { results: Array<{ id: string }> } }).data.results;
}
