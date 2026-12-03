/* eslint-disable @n8n/community-nodes/no-restricted-imports */
import { test, expect } from '@playwright/test';
import {
	PACKAGE,
	createCredential,
	createWorkflow,
	loginViaUi,
	runWorkflow,
	waitForExecution,
} from './helpers';

/**
 * Regression: when OpenCloud is unreachable, the OpenCloud node must surface
 * a clear, actionable error message. Previously n8n's stock string
 * ("The connection cannot be established, this usually occurs due to an
 * incorrect host (domain) value") leaked through unchanged, and downstream
 * Code nodes consuming a continueOnFail-substituted `{error}` item produced
 * cryptic "[null,null,...] No personal drive..." messages.
 *
 * This test points the credential at an unresolvable host, runs a one-node
 * Space:List workflow, and asserts the error message names the server URL.
 */

const unreachableUrl = 'https://opencloud-not-resolvable.invalid:9200';

test('unreachable OpenCloud surfaces a clear error', async ({ page, context }) => {
	await loginViaUi(page, context);
	const api = page.request;

	const credId = await createCredential(api, `OpenCloud-unreachable-${Date.now()}`, unreachableUrl);
	const wf = await createWorkflow(api, {
		name: `unreachable-${Date.now()}`,
		nodes: [
			{
				parameters: {},
				type: 'n8n-nodes-base.manualTrigger',
				typeVersion: 1,
				position: [200, 300],
				id: 'trigger',
				name: 'When clicking',
			},
			{
				parameters: { resource: 'space', operation: 'list' },
				type: `${PACKAGE}.openCloud`,
				typeVersion: 1,
				position: [400, 300],
				id: 'list',
				name: 'List drives',
				credentials: { openCloudApi: { id: credId } },
			},
		],
		connections: {
			'When clicking': { main: [[{ node: 'List drives', type: 'main', index: 0 }]] },
		},
	});
	const execId = await runWorkflow(api, wf.id, 'When clicking');
	const exec = await waitForExecution(api, execId, 30_000);

	expect(exec.status, 'execution should have failed').toBe('error');
	expect(exec.data).toContain('Cannot reach OpenCloud server at');
	expect(exec.data).toContain(unreachableUrl);
});
