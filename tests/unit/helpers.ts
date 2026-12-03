/* eslint-disable @n8n/community-nodes/no-restricted-imports, @n8n/community-nodes/no-restricted-globals */
// Test-only imports — vitest, nock, axios are devDependencies that don't ship
// at runtime, so the n8n-cloud "no extra runtime deps" rule doesn't apply.
import { vi, beforeEach, afterEach, beforeAll, it as vitestIt } from 'vitest';
import { mock } from 'vitest-mock-extended';
import nock from 'nock';
import axios, { type AxiosRequestConfig, type ResponseType } from 'axios';
import https from 'node:https';
import type {
	IDataObject,
	IExecuteFunctions,
	IGetNodeParameterOptions,
	IHttpRequestOptions,
	ILoadOptionsFunctions,
	INode,
	IPollFunctions,
	NodeParameterValueType,
	WorkflowActivateMode,
	WorkflowExecuteMode,
} from 'n8n-workflow';

/**
 * Mode switch driven entirely by env vars:
 *
 *   OPENCLOUD_URL       set → INTEGRATION mode (real backend, no nock interception)
 *                       unset → MOCK mode (fast, hermetic, default for CI)
 *   OPENCLOUD_USER      default 'admin'    (OpenCloud dev seed user)
 *   OPENCLOUD_PASSWORD  default 'admin'
 *
 * Same test file works in both modes. Mock-only test cases are tagged with
 * `mockOnly.it(...)` so they auto-skip against a real backend. Integration
 * runs use a tmp folder per process so concurrent runs don't collide.
 */
const INTEGRATION_URL = (process.env.OPENCLOUD_URL ?? '').trim();
export const IS_INTEGRATION = INTEGRATION_URL.length > 0;
const MOCK_SERVER = 'https://opencloud.test';

export const fixtures = {
	/** Server URL — the real backend in integration mode, a synthetic .test host otherwise. */
	TEST_SERVER: IS_INTEGRATION ? INTEGRATION_URL : MOCK_SERVER,
	/** Synthetic drive id used for mock-mode tests AND for the mock /me/drives reply. */
	MOCK_DRIVE: 'storage-users-1$00000000-0000-0000-0000-000000000001',
	get MOCK_DRIVE_ENC() {
		return encodeURIComponent(this.MOCK_DRIVE);
	},
};

const credentials = {
	serverUrl: fixtures.TEST_SERVER,
	user: process.env.OPENCLOUD_USER ?? 'admin',
	password: process.env.OPENCLOUD_PASSWORD ?? 'admin',
};

/** Unique per-process tmp path so concurrent integration runs don't collide. */
const TMP_PREFIX = `/n8n-test-${process.pid}-${Date.now()}`;
export function tmpPath(...segments: string[]): string {
	return [TMP_PREFIX, ...segments].join('/');
}
export const TMP_ROOT = TMP_PREFIX;

/**
 * `it.skipIf(IS_INTEGRATION)` shorthand for tests that only make sense
 * against mocked HTTP (error-path simulation, cross-storage edge cases,
 * specific-mock-data assertions).
 */
export const mockOnly = {
	it: IS_INTEGRATION ? vitestIt.skip : vitestIt,
};

/** Cached personal-drive id so we only resolve it once per test run. */
let cachedPersonalDriveId: string | undefined;

/**
 * Returns a drive id usable in both modes:
 *   - mock: a stable synthetic id (callers separately set up a nock interceptor
 *     for /me/drives if they exercise space:list)
 *   - integration: the user's real personal drive, looked up once
 */
export async function getPersonalDriveId(): Promise<string> {
	if (!IS_INTEGRATION) return fixtures.MOCK_DRIVE;
	if (cachedPersonalDriveId) return cachedPersonalDriveId;

	const res = await axios.get(`${INTEGRATION_URL}/graph/v1.0/me/drives`, {
		auth: { username: credentials.user, password: credentials.password },
		httpsAgent: new https.Agent({ rejectUnauthorized: false }),
		validateStatus: () => true,
	});
	if (res.status !== 200) {
		throw new Error(
			`Could not list drives at ${INTEGRATION_URL} (HTTP ${res.status}). ` +
				`Check OPENCLOUD_URL/USER/PASSWORD env vars.`,
		);
	}
	const drives = (res.data as { value?: Array<{ id?: string; driveType?: string }> }).value ?? [];
	const personal = drives.find((d) => d.driveType === 'personal');
	if (!personal?.id) {
		throw new Error(
			`No personal drive on ${INTEGRATION_URL}. Drive types found: ` +
				drives.map((d) => d.driveType ?? '<none>').join(', '),
		);
	}
	cachedPersonalDriveId = personal.id;
	return personal.id;
}

/**
 * Builds the axios-backed `httpRequestWithAuthentication` mock shared by both
 * IExecuteFunctions and ILoadOptionsFunctions helper factories. Nock intercepts
 * at the wire in mock mode; integration mode reaches the real backend.
 *
 * Honors `encoding: 'arraybuffer'` so binary downloads return a Buffer.
 */
function buildRequestSpy() {
	return vi.fn(async (_credType: string, options: IHttpRequestOptions) => {
		const axiosConfig: AxiosRequestConfig = {
			method: options.method,
			url: options.url,
			headers: { ...(options.headers as Record<string, string>) },
			params: options.qs,
			data: options.body,
			auth: { username: credentials.user, password: credentials.password },
			validateStatus: () => true,
			httpsAgent: new https.Agent({ rejectUnauthorized: false }),
		};
		if (options.encoding) axiosConfig.responseType = options.encoding as ResponseType;

		const res = await axios.request(axiosConfig);

		if (res.status >= 200 && res.status < 300) {
			if (options.encoding === 'arraybuffer') return Buffer.from(res.data as ArrayBuffer);
			return res.data;
		}

		const inner = (res.data as { error?: { message?: string } })?.error?.message;
		const e: Error & { httpCode?: number; description?: string } = new Error(
			`HTTP ${res.status}`,
		);
		e.httpCode = res.status;
		if (inner) e.description = inner;
		throw e;
	});
}

function parameterValue(
	parameters: Record<string, unknown>,
	name: string,
	fallback: unknown,
	options?: IGetNodeParameterOptions,
): NodeParameterValueType | object {
	if (!(name in parameters)) return fallback as NodeParameterValueType;
	const raw = parameters[name];
	// Mirror n8n's runtime behavior: with extractValue: true, a
	// resourceLocator-shaped value ({__rl, mode, value}) unwraps to .value.
	if (options?.extractValue && raw !== null && typeof raw === 'object' && (raw as { __rl?: boolean }).__rl === true) {
		return (raw as { value?: unknown }).value as NodeParameterValueType;
	}
	return raw as NodeParameterValueType;
}

function testNode(name: string, type: string): INode {
	return { id: 'test-node', name, type, typeVersion: 1, position: [0, 0], parameters: {} };
}

/**
 * Builds a mocked IExecuteFunctions wired to fire real axios calls, so nock
 * intercepts at the wire (mock mode) or requests pass through to the real
 * backend (integration mode).
 */
export function makeExecuteFunctions(opts: {
	parameters: Record<string, unknown>;
	inputBinary?: { property: string; data: Buffer; mimeType?: string; fileName?: string };
	continueOnFail?: boolean;
}) {
	const fns = mock<IExecuteFunctions>();

	fns.getNodeParameter.mockImplementation((name, _itemIndex, fallback, options) =>
		parameterValue(opts.parameters, name, fallback, options),
	);

	fns.getCredentials.mockResolvedValue(credentials);

	const inputItem = opts.inputBinary
		? {
				json: {},
				binary: {
					[opts.inputBinary.property]: {
						data: opts.inputBinary.data.toString('base64'),
						mimeType: opts.inputBinary.mimeType ?? 'application/octet-stream',
						fileName: opts.inputBinary.fileName ?? 'input',
					},
				},
			}
		: { json: {} };
	fns.getInputData.mockReturnValue([inputItem as never]);

	fns.continueOnFail.mockReturnValue(opts.continueOnFail ?? false);
	fns.getNode.mockReturnValue(testNode('OpenCloud', '@opencloud-eu/n8n-nodes-opencloud.openCloud'));

	const requestSpy = buildRequestSpy();

	const helpers = {
		httpRequestWithAuthentication: requestSpy,
		assertBinaryData: () => {
			if (!opts.inputBinary) throw new Error('No binary data on input item');
		},
		getBinaryDataBuffer: async () => {
			if (!opts.inputBinary) throw new Error('No binary data on input item');
			return opts.inputBinary.data;
		},
		prepareBinaryData: async (buffer: Buffer, fileName?: string, mimeType?: string) => ({
			data: buffer.toString('base64'),
			fileName: fileName ?? 'output',
			mimeType: mimeType ?? 'application/octet-stream',
		}),
	};
	(fns as unknown as { helpers: typeof helpers }).helpers = helpers;

	return { fns, requestSpy };
}

/**
 * Builds a mocked ILoadOptionsFunctions for testing loadOptions methods
 * (getShareRoles, getRecipients, etc). Wires the same axios-backed request
 * spy as makeExecuteFunctions so nock intercepts at the wire.
 *
 * `currentParameters` populates `getCurrentNodeParameter` (the n8n API
 * loadOptions uses to read sibling fields like the current resource type or
 * recipient type).
 */
export function makeLoadOptionsFunctions(opts: {
	currentParameters?: Record<string, unknown>;
}) {
	const fns = mock<ILoadOptionsFunctions>();

	fns.getCurrentNodeParameter.mockImplementation(
		(name) => opts.currentParameters?.[name] as NodeParameterValueType,
	);
	fns.getCredentials.mockResolvedValue(credentials);
	fns.getNode.mockReturnValue(testNode('OpenCloud', '@opencloud-eu/n8n-nodes-opencloud.openCloud'));

	const requestSpy = buildRequestSpy();
	(fns as unknown as { helpers: { httpRequestWithAuthentication: typeof requestSpy } }).helpers = {
		httpRequestWithAuthentication: requestSpy,
	};

	return { fns, requestSpy };
}

/**
 * Builds a mocked IPollFunctions for testing a polling trigger's poll() method.
 * Same axios-backed request spy as the other factories. `mode` selects manual
 * vs scheduled, `activationMode` how the workflow was activated. `staticData`
 * is the persisted workflow static data: pass the SAME object across poll()
 * calls to exercise de-duplication across runs. Calling poll() repeatedly on
 * the same `fns` models the polls of one activation.
 */
export function makePollFunctions(opts: {
	parameters: Record<string, unknown>;
	mode?: WorkflowExecuteMode;
	activationMode?: WorkflowActivateMode;
	staticData?: IDataObject;
}) {
	const fns = mock<IPollFunctions>();
	const staticData: IDataObject = opts.staticData ?? {};

	fns.getNodeParameter.mockImplementation((name, fallback, options) =>
		parameterValue(opts.parameters, name, fallback, options),
	);
	fns.getMode.mockReturnValue(opts.mode ?? 'trigger');
	fns.getActivationMode.mockReturnValue(opts.activationMode ?? 'init');
	fns.getWorkflowStaticData.mockReturnValue(staticData);
	fns.getCredentials.mockResolvedValue(credentials);
	const logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() };
	Object.assign(fns, { logger });
	fns.getNode.mockReturnValue(testNode('OpenCloud Trigger', '@opencloud-eu/n8n-nodes-opencloud.openCloudTrigger'));

	const requestSpy = buildRequestSpy();
	const helpers = {
		httpRequestWithAuthentication: requestSpy,
		returnJsonArray: (items: IDataObject | IDataObject[]) =>
			(Array.isArray(items) ? items : [items]).map((json) => ({ json })),
	};
	(fns as unknown as { helpers: typeof helpers }).helpers = helpers;

	return { fns, requestSpy, staticData, logger };
}

/**
 * In mock mode, blocks accidental real network calls + cleans interceptors
 * between tests. In integration mode, allows the network through; nock is
 * still cleaned each test so leftover interceptors from a mockOnly test
 * don't affect a following integration-friendly test.
 */
export function isolateNetwork(): void {
	beforeEach(() => {
		if (!IS_INTEGRATION) nock.disableNetConnect();
	});
	afterEach(() => {
		nock.cleanAll();
		nock.enableNetConnect();
	});
}

/** Convenience: run a node operation once and return the first output item's json. */
export async function runOnce<T = Record<string, unknown>>(
	node: { execute: (this: IExecuteFunctions) => Promise<unknown> },
	parameters: Record<string, unknown>,
	extra?: { inputBinary?: { property: string; data: Buffer; mimeType?: string; fileName?: string } },
): Promise<T> {
	const { fns } = makeExecuteFunctions({ parameters, ...extra });
	const result = (await node.execute.call(fns as never)) as Array<Array<{ json: T }>>;
	return result[0]?.[0]?.json as T;
}

/**
 * Mock helper that registers /me/drives → returns the synthetic drive.
 * No-op in integration mode (real /me/drives is hit instead).
 */
export function nockMeDrives(): void {
	if (IS_INTEGRATION) return;
	nock(MOCK_SERVER)
		.get('/graph/v1.0/me/drives')
		.reply(200, {
			value: [{ id: fixtures.MOCK_DRIVE, name: 'Personal', driveType: 'personal' }],
		});
}

const integrationRequest = (config: AxiosRequestConfig) =>
	axios.request({
		...config,
		url: `${INTEGRATION_URL}${config.url}`,
		auth: { username: credentials.user, password: credentials.password },
		httpsAgent: new https.Agent({ rejectUnauthorized: false }),
		validateStatus: () => true,
	});

/** Integration mode only: creates a project space and returns its drive id. */
export async function createProjectSpace(name: string): Promise<string> {
	const res = await integrationRequest({
		method: 'POST',
		url: '/graph/v1.0/drives',
		data: { name, driveType: 'project' },
	});
	if (res.status !== 201 && res.status !== 200) {
		throw new Error(`Could not create project space ${name} (HTTP ${res.status})`);
	}
	return (res.data as { id: string }).id;
}

/** Integration mode only: disables and purges a project space. */
export async function deleteProjectSpace(driveId: string): Promise<void> {
	await integrationRequest({ method: 'DELETE', url: `/graph/v1.0/drives/${driveId}` });
	await integrationRequest({
		method: 'DELETE',
		url: `/graph/v1.0/drives/${driveId}`,
		headers: { Purge: 'T' },
	});
}

/** Integration mode only: uploads a small text file to the root of a drive. */
export async function uploadTextFile(driveId: string, name: string, content: string): Promise<void> {
	const res = await integrationRequest({
		method: 'PUT',
		url: `/dav/spaces/${driveId}/${encodeURIComponent(name)}`,
		data: content,
		headers: { 'Content-Type': 'text/plain' },
	});
	if (res.status >= 300) throw new Error(`Could not upload ${name} (HTTP ${res.status})`);
}

export interface FakeActivity {
	id: string;
	recordedTime: string;
	message: string;
	resourceName?: string;
}

/**
 * Mock mode: answers the activitylog endpoint from an in-memory list, applying
 * the KQL terms the way the server does (`mtime>` and `mtime<` are exclusive,
 * `sort:desc` reverses the ascending order, `limit` cuts after sorting).
 * Register it in each test, as isolateNetwork() removes all interceptors.
 */
export function fakeActivityLog(activities: FakeActivity[] = []) {
	nock(MOCK_SERVER)
		.persist()
		.get('/graph/v1beta1/extensions/org.libregraph/activities')
		.query(true)
		.reply((request: { url: string }) => {
			const kql = new URL(request.url).searchParams.get('kql') ?? '';
			let result = [...activities].sort((a, b) => Date.parse(a.recordedTime) - Date.parse(b.recordedTime));
			let limit = 0;
			for (const term of kql.split(' AND ')) {
				const time = /^mtime([<>])"(.+)"$/.exec(term);
				if (time) {
					const bound = Date.parse(time[2]);
					result = result.filter((a) =>
						time[1] === '>' ? Date.parse(a.recordedTime) > bound : Date.parse(a.recordedTime) < bound,
					);
				}
				if (term === 'sort:desc') result.reverse();
				if (term.startsWith('limit:')) limit = Number(term.slice('limit:'.length));
			}
			if (limit > 0) result = result.slice(0, limit);
			return [
				200,
				{
					value: result.map((a) => ({
						id: a.id,
						times: { recordedTime: a.recordedTime },
						template: { message: a.message, variables: { resource: { name: a.resourceName ?? '' } } },
					})),
				},
			];
		});
	return {
		activities,
		add(activity: FakeActivity) {
			activities.push(activity);
		},
	};
}

/** Re-export shapes used by tests. */
export { nock, beforeAll };
