/* eslint-disable @n8n/community-nodes/no-restricted-imports, @n8n/community-nodes/no-restricted-globals */
import { test, expect, type APIRequestContext } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import {
	cfg,
	createCredential,
	createWorkflow,
	loginViaUi,
	runWorkflow,
	waitForExecution,
	type WorkflowInput,
} from './helpers';

/**
 * End-to-end smoke test.
 *
 * Logs into the local n8n (the docker compose stack from this repo), creates
 * an OpenCloud credential, imports the example smoke workflow patched with
 * that credential id, runs it from the manual trigger, and asserts the
 * execution finished with `status: 'success'`.
 *
 * Prereqs:
 *   - `docker compose up` from this repo (n8n bound at N8N_URL with the dev
 *     owner auto-provisioned by N8N_INSTANCE_OWNER_MANAGED_BY_ENV).
 *   - A reachable OpenCloud server with admin write access to the personal
 *     drive of OPENCLOUD_USER.
 *
 * Env vars: see helpers.ts. OPENCLOUD_URL is required.
 */

test.skip(!cfg.openCloudUrl, 'OPENCLOUD_URL is required for the e2e smoke test');

test.describe('OpenCloud node end-to-end smoke', () => {
	test('runs the example smoke workflow against a real OpenCloud', async ({ page, context }) => {
		await test.step('log in', async () => loginViaUi(page, context));

		const api = page.request;
		const credId = await test.step('create OpenCloud credential', async () =>
			createCredential(api, `OpenCloud (e2e ${Date.now()})`));

		const wfId = await test.step('import patched smoke workflow', async () =>
			importPatchedWorkflow(api, credId));

		const execId = await test.step('run from manual trigger', async () =>
			runFromManualTrigger(api, wfId));

		const exec = await test.step('wait for execution to finish', async () =>
			waitForExecution(api, execId, 60_000));

		if (exec.status !== 'success') {
			// Surface the topmost error message of the string-pool serialized data.
			const match = exec.data.match(
				/"name":"NodeApiError|NodeOperationError"[\s\S]{0,400}?"message":"([^"]+)"/,
			);
			if (match) test.info().annotations.push({ type: 'execution-error', description: match[1] });
		}
		expect(exec.status, `execution ${execId} ended with non-success status`).toBe('success');
	});
});

async function importPatchedWorkflow(api: APIRequestContext, credId: string): Promise<string> {
	const patcher = path.resolve(process.cwd(), 'examples', 'apply-credentials.sh');
	const wf = JSON.parse(execFileSync(patcher, [credId]).toString()) as WorkflowInput;
	return (await createWorkflow(api, wf)).id;
}

async function runFromManualTrigger(api: APIRequestContext, wfId: string): Promise<string> {
	const wfRes = await api.get(`${cfg.n8nUrl}/rest/workflows/${wfId}`);
	const wfJson = (await wfRes.json()) as {
		data: { nodes: Array<{ name: string; type: string }> };
	};
	const trigger = wfJson.data.nodes.find((n) => n.type === 'n8n-nodes-base.manualTrigger');
	expect(trigger, 'workflow has no manualTrigger node').toBeDefined();
	return await runWorkflow(api, wfId, trigger!.name);
}
