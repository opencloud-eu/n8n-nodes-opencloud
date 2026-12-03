/* eslint-disable @n8n/community-nodes/no-restricted-imports, @n8n/community-nodes/no-restricted-globals */
import { describe, it, expect, afterAll } from 'vitest';
import { NodeApiError, type IDataObject, type WorkflowActivateMode } from 'n8n-workflow';
import { OpenCloudTrigger } from '../../nodes/OpenCloudTrigger/OpenCloudTrigger.node';
import {
	beforeAll,
	createProjectSpace,
	deleteProjectSpace,
	fakeActivityLog,
	fixtures,
	IS_INTEGRATION,
	isolateNetwork,
	makeLoadOptionsFunctions,
	makePollFunctions,
	mockOnly,
	nock,
	uploadTextFile,
	type FakeActivity,
} from './helpers';

const ADDED = '{user} added {resource} to {folder}';
const UPDATED = '{user} updated {resource} in {folder}';
const LINK_REMOVED = '{user} removed link to {resource}';
const MEMBER_REMOVED = '{user} removed {sharee} from {space}';
const UNKNOWN = '{user} did something new with {resource}';
const OTHER_SPACE = 'storage-users-1$00000000-0000-0000-0000-000000000002';
const LOOKBACK_MS = 10 * 60 * 1000;

const NOW = Date.parse('2026-12-03T12:00:00.000Z');
const at = (offsetSeconds: number) => new Date(NOW + offsetSeconds * 1000).toISOString();
const activity = (
	id: string,
	message: string,
	offsetSeconds: number,
	resourceName = `${id}.txt`,
): FakeActivity => ({
	id,
	recordedTime: at(offsetSeconds),
	message,
	resourceName,
});

const node = new OpenCloudTrigger();

type Item = IDataObject & { id: string; event: string; spaceId: string };

function pollFunctions(
	staticData: IDataObject,
	parameters: Record<string, unknown> = {},
	options: {
		mode?: 'manual' | 'trigger';
		activationMode?: WorkflowActivateMode;
		spaceId?: string;
	} = {},
) {
	return makePollFunctions({
		parameters: { spaceId: options.spaceId ?? fixtures.MOCK_DRIVE, events: ['*'], ...parameters },
		mode: options.mode,
		activationMode: options.activationMode,
		staticData,
	});
}

async function runPoll(fns: ReturnType<typeof pollFunctions>['fns']): Promise<Item[] | null> {
	const result = (await node.poll.call(fns)) as Array<Array<{ json: Item }>> | null;
	return result ? result[0].map((i) => i.json) : null;
}

async function poll(
	staticData: IDataObject,
	parameters: Record<string, unknown> = {},
	options: Parameters<typeof pollFunctions>[2] = {},
) {
	const f = pollFunctions(staticData, parameters, options);
	const items = await runPoll(f.fns);
	const kql = f.requestSpy.mock.calls.map((c) =>
		decodeURIComponent(new URL(c[1].url as string).searchParams.get('kql') ?? ''),
	);
	return { ...f, items, kql };
}

const ids = (items: Item[] | null) => (items ?? []).map((i) => i.id);

/** State of a trigger that has seen `seen` (id -> recordedTime) with the given cutoff. */
const stateWith = (
	seen: Record<string, string>,
	cutoffOffsetSeconds = -600,
	spaceId = fixtures.MOCK_DRIVE,
) => ({
	spaceId,
	cutoff: at(cutoffOffsetSeconds),
	seen: { ...seen },
});

describe('OpenCloudTrigger against the activity log', () => {
	isolateNetwork();

	// A space of its own in integration mode, so other suites' uploads stay out.
	let space = fixtures.MOCK_DRIVE;
	let log: ReturnType<typeof fakeActivityLog> | undefined;
	beforeAll(async () => {
		if (IS_INTEGRATION)
			space = await createProjectSpace(`n8n-trigger-test-${process.pid}-${Date.now()}`);
	});
	afterAll(async () => {
		if (IS_INTEGRATION && space !== fixtures.MOCK_DRIVE) await deleteProjectSpace(space);
	});
	const freshLog = () => {
		if (!IS_INTEGRATION) log = fakeActivityLog([]);
	};

	async function upload(name: string): Promise<void> {
		if (IS_INTEGRATION) {
			await uploadTextFile(space, name, `trigger test ${name}\n`);
		} else {
			log?.add({
				id: `id-${name}`,
				recordedTime: new Date().toISOString(),
				message: ADDED,
				resourceName: name,
			});
		}
	}

	/** Polls until an emitted item names `fileName`; the server stores activities with a delay. */
	async function pollUntilEmitted(fns: ReturnType<typeof pollFunctions>['fns'], fileName: string) {
		const emitted: Item[] = [];
		const deadline = Date.now() + 60_000;
		while (Date.now() < deadline) {
			emitted.push(...((await runPoll(fns)) ?? []));
			if (emitted.some((i) => JSON.stringify(i.variables).includes(fileName))) return emitted;
			await new Promise((r) => setTimeout(r, 2_000));
		}
		throw new Error(`no activity for ${fileName} within 60s`);
	}

	const named = (items: Item[] | null, fileName: string) =>
		(items ?? []).filter((i) => JSON.stringify(i.variables).includes(fileName));

	it(
		'emits an upload after the baseline once, and the server applies the cutoff',
		{ timeout: 120_000 },
		async () => {
			freshLog();
			const staticData: IDataObject = {};
			const f = pollFunctions(staticData, {}, { spaceId: space });
			expect(await runPoll(f.fns)).toBeNull();

			const fileName = `trigger-${Date.now().toString(36)}.txt`;
			await upload(fileName);
			const emitted = named(await pollUntilEmitted(f.fns, fileName), fileName);
			expect(emitted).toHaveLength(1);
			expect(emitted[0]).toMatchObject({ event: 'fileAdded', spaceId: space });
			expect(named(await runPoll(f.fns), fileName)).toHaveLength(0);

			// With an empty seen set, only the server's cutoff filter keeps the upload out.
			const recorded = Date.parse(emitted[0].recordedTime as string);
			const after = { spaceId: space, cutoff: new Date(recorded + 1).toISOString(), seen: {} };
			expect(named((await poll(after, {}, { spaceId: space })).items, fileName)).toHaveLength(0);
			const before = { spaceId: space, cutoff: new Date(recorded - 1).toISOString(), seen: {} };
			expect(named((await poll(before, {}, { spaceId: space })).items, fileName)).toHaveLength(1);
		},
	);

	it(
		'a manual run with an event filter returns the newest matching activities',
		{ timeout: 120_000 },
		async () => {
			freshLog();
			const fileName = `manual-${Date.now().toString(36)}.txt`;
			await upload(fileName);
			const deadline = Date.now() + 60_000;
			let items: Item[] | null = null;
			while (Date.now() < deadline) {
				items = (await poll({}, { events: ['fileAdded'] }, { mode: 'manual', spaceId: space }))
					.items;
				if (named(items, fileName).length > 0) break;
				await new Promise((r) => setTimeout(r, 2_000));
			}
			expect(named(items, fileName)).toHaveLength(1);
			expect((items ?? []).every((i) => i.event === 'fileAdded')).toBe(true);
		},
	);

	it('explains a 403 for a space that does not exist', async () => {
		const missing = 'storage-users-1$00000000-0000-0000-0000-00000000dead';
		if (!IS_INTEGRATION) {
			nock.cleanAll();
			nock(fixtures.TEST_SERVER)
				.get('/graph/v1beta1/extensions/org.libregraph/activities')
				.query(true)
				.reply(403, {});
		}
		await expect(poll({}, {}, { spaceId: missing })).rejects.toThrow(
			`may not read the activities of space ${missing}, or the space does not exist`,
		);
	});
});

describe('OpenCloudTrigger.poll', () => {
	isolateNetwork();

	mockOnly.it(
		'baselines an empty space with a cutoff that lets every later activity through',
		async () => {
			fakeActivityLog([]);
			const staticData: IDataObject = {};
			const { items, kql } = await poll(staticData);
			expect(items).toBeNull();
			expect(kql).toEqual([`itemid:"${fixtures.MOCK_DRIVE}" AND sort:desc AND limit:1`]);
			expect(staticData).toMatchObject({
				spaceId: fixtures.MOCK_DRIVE,
				cutoff: new Date(0).toISOString(),
				seen: {},
			});
		},
	);

	mockOnly.it(
		'baselines from the newest activity on the server, not from the n8n clock',
		async () => {
			fakeActivityLog([
				activity('old', ADDED, -3600),
				activity('a', ADDED, -120),
				activity('b', ADDED, -60),
			]);
			const staticData: IDataObject = {};
			const { items, kql } = await poll(staticData);
			expect(items).toBeNull();
			expect(kql[1]).toBe(`itemid:"${fixtures.MOCK_DRIVE}" AND mtime>"${at(-60 - 600)}"`);
			expect(staticData.cutoff).toBe(at(-60 - 600));
			expect(Object.keys(staticData.seen as IDataObject).sort()).toEqual(['a', 'b']);
		},
	);

	mockOnly.it('queries only activities after the cutoff', async () => {
		fakeActivityLog([]);
		const staticData = stateWith({});
		const { kql } = await poll(staticData);
		expect(kql).toEqual([`itemid:"${fixtures.MOCK_DRIVE}" AND mtime>"${at(-600)}"`]);
	});

	mockOnly.it('emits only activities not seen before', async () => {
		fakeActivityLog([
			activity('a', ADDED, -120),
			activity('b', ADDED, -60),
			activity('c', ADDED, 10),
		]);
		const staticData = stateWith({ a: at(-120), b: at(-60) });
		const { items } = await poll(staticData);
		expect(ids(items)).toEqual(['c']);
		expect(items?.[0]).toMatchObject({
			event: 'fileAdded',
			spaceId: fixtures.MOCK_DRIVE,
			recordedTime: at(10),
		});
		expect(Object.keys(staticData.seen).sort()).toEqual(['a', 'b', 'c']);
	});

	mockOnly.it('emits both activities that share one recordedTime', async () => {
		fakeActivityLog([activity('a', ADDED, -60), activity('x', ADDED, 5), activity('y', ADDED, 5)]);
		const { items } = await poll(stateWith({ a: at(-60) }));
		expect(ids(items).sort()).toEqual(['x', 'y']);
	});

	mockOnly.it('emits an activity that arrives late, older than the newest one seen', async () => {
		const log = fakeActivityLog([activity('new', ADDED, 60)]);
		const staticData = stateWith({ new: at(60) });
		log.add(activity('late', ADDED, 30));
		const { items } = await poll(staticData);
		expect(ids(items)).toEqual(['late']);
	});

	mockOnly.it('does not re-emit an activity that was missing from one response', async () => {
		const staticData = stateWith({ a: at(-60), b: at(-30) });
		fakeActivityLog([activity('a', ADDED, -60)]);
		expect((await poll(staticData)).items).toBeNull();
		nock.cleanAll();
		fakeActivityLog([activity('a', ADDED, -60), activity('b', ADDED, -30)]);
		expect((await poll(staticData)).items).toBeNull();
	});

	mockOnly.it(
		'forgets ids once the cutoff has passed them, and never moves the cutoff back',
		async () => {
			const log = fakeActivityLog([activity('old', ADDED, -300), activity('new', ADDED, 1200)]);
			const staticData = stateWith({ old: at(-300) });
			await poll(staticData);
			expect(staticData.cutoff).toBe(at(1200 - LOOKBACK_MS / 1000));
			expect(Object.keys(staticData.seen)).toEqual(['new']);

			log.activities.length = 0;
			await poll(staticData);
			expect(staticData.cutoff).toBe(at(1200 - LOOKBACK_MS / 1000));
			expect(Object.keys(staticData.seen)).toEqual(['new']);
		},
	);

	mockOnly.it('ignores activities without an id or a valid time', async () => {
		nock(fixtures.TEST_SERVER)
			.get('/graph/v1beta1/extensions/org.libregraph/activities')
			.query(true)
			.reply(200, {
				value: [
					{ times: { recordedTime: at(1) }, template: { message: ADDED } },
					{ id: 'no-time', template: { message: ADDED } },
					{ id: 'bad-time', times: { recordedTime: 'yesterday' }, template: { message: ADDED } },
					{ id: 'ok', times: { recordedTime: at(2) }, template: { message: ADDED } },
				],
			});
		const { items } = await poll(stateWith({}));
		expect(ids(items)).toEqual(['ok']);
	});

	mockOnly.it(
		'starts a new baseline when the space changes, instead of replaying its history',
		async () => {
			fakeActivityLog([activity('h1', ADDED, -120), activity('h2', ADDED, -90)]);
			const staticData = stateWith({ a: at(-60) }, -600, OTHER_SPACE);
			const { items } = await poll(staticData);
			expect(items).toBeNull();
			expect(staticData.spaceId).toBe(fixtures.MOCK_DRIVE);
			expect(Object.keys(staticData.seen).sort()).toEqual(['h1', 'h2']);
		},
	);

	mockOnly.it(
		'starts a new baseline when the workflow is activated again, then polls normally',
		async () => {
			const log = fakeActivityLog([activity('paused', ADDED, 60)]);
			const staticData = stateWith({});
			const f = pollFunctions(staticData, {}, { activationMode: 'activate' });
			expect(await runPoll(f.fns)).toBeNull();
			expect(Object.keys(staticData.seen)).toEqual(['paused']);

			log.add(activity('after', ADDED, 120));
			expect(ids(await runPoll(f.fns))).toEqual(['after']);
		},
	);

	for (const activationMode of ['init', 'update'] as const) {
		mockOnly.it(
			`catches up after activation mode "${activationMode}" (n8n restart, new version)`,
			async () => {
				fakeActivityLog([activity('during', ADDED, 60)]);
				const { items } = await poll(stateWith({}), {}, { activationMode });
				expect(ids(items)).toEqual(['during']);
			},
		);
	}

	mockOnly.it('filters by event type but still marks all fetched ids seen', async () => {
		fakeActivityLog([activity('u1', UPDATED, 1), activity('a1', ADDED, 2)]);
		const staticData = stateWith({});
		const { items } = await poll(staticData, { events: ['fileAdded'] });
		expect(ids(items)).toEqual(['a1']);
		expect(Object.keys(staticData.seen).sort()).toEqual(['a1', 'u1']);
	});

	mockOnly.it(
		'"Any Event" emits every activity, unknown ones included, also next to other events',
		async () => {
			for (const events of [['*'], ['fileAdded', '*'], []]) {
				nock.cleanAll();
				fakeActivityLog([
					activity('u1', UPDATED, 1),
					activity('l1', LINK_REMOVED, 2),
					activity('n1', UNKNOWN, 3),
				]);
				const { items } = await poll(stateWith({}), { events });
				expect(items?.map((i) => i.event)).toEqual(['fileUpdated', 'linkRemoved', 'other']);
			}
		},
	);

	mockOnly.it(
		'knows every activity template of the server and does not warn about them',
		async () => {
			fakeActivityLog([activity('l', LINK_REMOVED, 1), activity('m', MEMBER_REMOVED, 2)]);
			const { items, logger } = await poll(stateWith({}));
			expect(items?.map((i) => i.event)).toEqual(['linkRemoved', 'spaceUnshared']);
			expect(logger.warn).not.toHaveBeenCalled();
		},
	);

	mockOnly.it(
		'warns about activities of an unknown template, also when the filter excludes them',
		async () => {
			fakeActivityLog([activity('n1', UNKNOWN, 1)]);
			const staticData = stateWith({});
			const { items, logger } = await poll(staticData, { events: ['fileAdded'] });
			expect(items).toBeNull();
			expect(logger.warn).toHaveBeenCalledOnce();
			expect(Object.keys(staticData.seen)).toEqual(['n1']);
		},
	);

	mockOnly.it(
		'does not warn when new activities are only of other known types than selected',
		async () => {
			fakeActivityLog([activity('u1', UPDATED, 1)]);
			const { items, logger } = await poll(stateWith({}), { events: ['fileAdded'] });
			expect(items).toBeNull();
			expect(logger.warn).not.toHaveBeenCalled();
		},
	);

	mockOnly.it(
		'manual mode returns the 20 newest activities in one request and leaves the state alone',
		async () => {
			fakeActivityLog(Array.from({ length: 30 }, (_, i) => activity(`a${i}`, ADDED, i)));
			const staticData = stateWith({ a0: at(0) });
			const before = structuredClone(staticData);
			const { items, kql } = await poll(staticData, {}, { mode: 'manual' });
			expect(ids(items)).toEqual(Array.from({ length: 20 }, (_, i) => `a${29 - i}`));
			expect(kql).toEqual([`itemid:"${fixtures.MOCK_DRIVE}" AND sort:desc AND limit:20`]);
			expect(staticData).toEqual(before);
		},
	);

	mockOnly.it(
		'manual mode with a filter pages back until it finds matching activities',
		async () => {
			fakeActivityLog([
				activity('u-old', UPDATED, 0),
				...Array.from({ length: 150 }, (_, i) => activity(`a${i}`, ADDED, 10 + i)),
			]);
			const { items, kql } = await poll({}, { events: ['fileUpdated'] }, { mode: 'manual' });
			expect(ids(items)).toEqual(['u-old']);
			expect(kql).toEqual([
				`itemid:"${fixtures.MOCK_DRIVE}" AND sort:desc AND limit:100`,
				`itemid:"${fixtures.MOCK_DRIVE}" AND sort:desc AND limit:100 AND mtime<"${at(60)}"`,
			]);
		},
	);

	mockOnly.it('sends Accept-Language: en and the url-encoded, quoted space id', async () => {
		fakeActivityLog([]);
		const { requestSpy } = await poll({});
		const options = requestSpy.mock.calls[0][1];
		expect(options.url).toContain(encodeURIComponent(`itemid:"${fixtures.MOCK_DRIVE}"`));
		expect((options.headers as Record<string, string>)['Accept-Language']).toBe('en');
	});

	mockOnly.it('unwraps a resourceLocator spaceId (production-shaped input)', async () => {
		fakeActivityLog([]);
		const { kql } = await poll(
			{},
			{ spaceId: { __rl: true, mode: 'list', value: ` ${fixtures.MOCK_DRIVE} ` } },
		);
		expect(kql[0]).toContain(`itemid:"${fixtures.MOCK_DRIVE}"`);
	});

	mockOnly.it('rejects an empty space and a space id with a quote', async () => {
		await expect(poll({}, { spaceId: { __rl: true, mode: 'list', value: '' } })).rejects.toThrow(
			'No space selected',
		);
		await expect(poll({}, { spaceId: 'a"b' })).rejects.toThrow('Invalid space ID a"b');
	});

	mockOnly.it('reports a 400 as a rejected query, without claiming more', async () => {
		nock(fixtures.TEST_SERVER)
			.get('/graph/v1beta1/extensions/org.libregraph/activities')
			.query(true)
			.reply(400, {});
		await expect(poll({}, { spaceId: 'nonsense' })).rejects.toThrow(
			'OpenCloud rejected the activity query for space nonsense',
		);
	});

	mockOnly.it('passes other errors through with their HTTP code', async () => {
		nock(fixtures.TEST_SERVER)
			.get('/graph/v1beta1/extensions/org.libregraph/activities')
			.query(true)
			.reply(500, {});
		const error = await poll({}).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(NodeApiError);
		expect(String((error as NodeApiError).httpCode)).toBe('500');
	});
});

describe('OpenCloudTrigger.searchSpaces', () => {
	isolateNetwork();

	mockOnly.it('lists the drives, without the virtual Shares drive and mount points', async () => {
		nock(fixtures.TEST_SERVER)
			.get('/graph/v1.0/me/drives')
			.reply(200, {
				value: [
					{ id: fixtures.MOCK_DRIVE, name: 'Personal', driveType: 'personal' },
					{ id: OTHER_SPACE, name: 'Marketing', driveType: 'project' },
					{ id: 'virtual-id', name: 'Shares', driveType: 'virtual' },
					{ id: 'mount-id', name: 'Shared folder', driveType: 'mountpoint' },
				],
			});
		const { fns } = makeLoadOptionsFunctions({});
		const res = await node.methods.listSearch.searchSpaces.call(fns, '');
		expect(res.results).toEqual([
			{ name: 'Personal (personal)', value: fixtures.MOCK_DRIVE },
			{ name: 'Marketing (project)', value: OTHER_SPACE },
		]);
	});

	mockOnly.it('filters by name', async () => {
		nock(fixtures.TEST_SERVER)
			.get('/graph/v1.0/me/drives')
			.reply(200, {
				value: [
					{ id: fixtures.MOCK_DRIVE, name: 'Personal', driveType: 'personal' },
					{ id: OTHER_SPACE, name: 'Marketing', driveType: 'project' },
				],
			});
		const { fns } = makeLoadOptionsFunctions({});
		const res = await node.methods.listSearch.searchSpaces.call(fns, 'mark');
		expect(res.results.map((r) => r.value)).toEqual([OTHER_SPACE]);
	});
});

describe('OpenCloudTrigger.description', () => {
	it('offers "Any Event" first and by default, followed by the 13 event types', () => {
		const events = node.description.properties.find((p) => p.name === 'events');
		expect(events?.default).toEqual(['*']);
		expect(events?.options?.[0]).toMatchObject({ name: 'Any Event', value: '*' });
		expect(events?.options).toHaveLength(14);
	});

	it('shows the space name in the subtitle, or the id when it was pasted', () => {
		const expression = (node.description.subtitle as string)
			.replace(/^=\{\{/, '')
			.replace(/\}\}$/, '');
		const subtitle = new Function('$parameter', `return ${expression}`) as (p: unknown) => string;
		expect(
			subtitle({ spaceId: { mode: 'list', value: 'x$y', cachedResultName: 's1 (project)' } }),
		).toBe('Space: s1 (project)');
		expect(subtitle({ spaceId: { mode: 'id', value: 'x$y' } })).toBe('Space: x$y');
	});
});
