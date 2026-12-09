/* eslint-disable @n8n/community-nodes/no-restricted-imports, @n8n/community-nodes/no-restricted-globals */
import { describe, it, expect, afterAll } from 'vitest';
import { NodeApiError, type IDataObject, type WorkflowActivateMode } from 'n8n-workflow';
import { LOOKBACK_MS, OpenCloudTrigger } from '../../nodes/OpenCloudTrigger/OpenCloudTrigger.node';
import {
	beforeAll,
	fixtures,
	IS_INTEGRATION,
	isolateNetwork,
	makeLoadOptionsFunctions,
	makePollFunctions,
	mockOnly,
	nock,
} from './helpers';
import { createProjectSpace, deleteProjectSpace, uploadTextFile } from './integration';
import { fakeActivityLog, type FakeActivity } from './fake-activity-log';

const ADDED = '{user} added {resource} to {folder}';
const UPDATED = '{user} updated {resource} in {folder}';
const LINK_REMOVED = '{user} removed link to {resource}';
const MEMBER_REMOVED = '{user} removed {sharee} from {space}';
const UNKNOWN = '{user} did something new with {resource}';
const SPACE = fixtures.MOCK_DRIVE;
const OTHER_SPACE = 'storage-users-1$00000000-0000-0000-0000-000000000002';

const NOW = Date.parse('2026-12-03T12:00:00.000Z');
const at = (offsetSeconds: number) => new Date(NOW + offsetSeconds * 1000).toISOString();
const activity = (
	id: string,
	message: string,
	offsetSeconds: number,
	resourceName = `${id}.txt`,
): FakeActivity => ({ id, recordedTime: at(offsetSeconds), message, resourceName });

/** A fake activity log of the mock space, activities in storage order. */
const log = (...activities: FakeActivity[]) => fakeActivityLog(SPACE, activities);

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
		parameters: { spaceId: options.spaceId ?? SPACE, events: ['*'], ...parameters },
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

const named = (items: Item[] | null, fileName: string) =>
	(items ?? []).filter((i) => JSON.stringify(i.variables).includes(fileName));

/** Retries `attempt` until it returns a value: the server stores activities with a delay. */
async function eventually<T>(what: string, attempt: () => Promise<T | undefined>): Promise<T> {
	const deadline = Date.now() + 60_000;
	for (;;) {
		const value = await attempt();
		if (value !== undefined) return value;
		if (Date.now() > deadline) throw new Error(`${what} within 60s`);
		await new Promise((r) => setTimeout(r, 2_000));
	}
}

/** State of a trigger that has seen `seen` (id -> recordedTime) with the given cutoff. */
const stateWith = (seen: Record<string, string>, cutoffOffsetSeconds = -600, spaceId = SPACE) => ({
	spaceId,
	cutoff: at(cutoffOffsetSeconds),
	seen: { ...seen },
});

describe('OpenCloudTrigger against the activity log', () => {
	isolateNetwork();

	// A space of its own in integration mode, so other suites' uploads stay out.
	let space = SPACE;
	let fake: ReturnType<typeof fakeActivityLog> | undefined;
	beforeAll(async () => {
		if (IS_INTEGRATION) {
			space = await createProjectSpace(`n8n-trigger-test-${process.pid}-${Date.now()}`);
		}
	});
	afterAll(async () => {
		if (IS_INTEGRATION && space !== SPACE) await deleteProjectSpace(space);
	});
	const freshLog = () => {
		if (!IS_INTEGRATION) fake = fakeActivityLog(SPACE, []);
	};

	let uploads = 0;
	async function upload(name: string, message = ADDED): Promise<void> {
		if (IS_INTEGRATION) {
			await uploadTextFile(space, name, `trigger test ${name} ${uploads++}\n`);
		} else {
			// One millisecond apart, as real uploads are.
			fake?.add({
				id: `id-${uploads}`,
				recordedTime: new Date(Date.now() + uploads++).toISOString(),
				message,
				resourceName: name,
			});
		}
	}

	/** Waits until a manual run shows an activity of `fileName`. */
	const visible = (fileName: string) =>
		eventually(`no activity for ${fileName}`, async () => {
			const { items } = await poll({}, {}, { mode: 'manual', spaceId: space });
			return named(items, fileName).length > 0 ? true : undefined;
		});

	it(
		'baselines what is there, emits a later upload once, and the server applies the cutoff',
		{ timeout: 180_000 },
		async () => {
			freshLog();
			const stamp = Date.now().toString(36);
			const before = `before-${stamp}.txt`;
			await upload(before);
			await visible(before);

			const staticData: IDataObject = {};
			const f = pollFunctions(staticData, {}, { spaceId: space });
			expect(await runPoll(f.fns)).toBeNull();

			const after = `after-${stamp}.txt`;
			await upload(after);
			const emitted: Item[] = [];
			await eventually(`no activity for ${after}`, async () => {
				emitted.push(...((await runPoll(f.fns)) ?? []));
				return named(emitted, after).length > 0 ? true : undefined;
			});
			expect(named(emitted, before)).toHaveLength(0);
			const [item] = named(emitted, after);
			expect(named(emitted, after)).toHaveLength(1);
			expect(item).toMatchObject({ event: 'fileAdded', spaceId: space });
			expect(named(await runPoll(f.fns), after)).toHaveLength(0);

			// With an empty seen set, only the server's cutoff filter keeps the upload out.
			const recorded = Date.parse(item.recordedTime as string);
			const later = { spaceId: space, cutoff: new Date(recorded + 1).toISOString(), seen: {} };
			expect(named((await poll(later, {}, { spaceId: space })).items, after)).toHaveLength(0);
			const earlier = { spaceId: space, cutoff: new Date(recorded - 1).toISOString(), seen: {} };
			expect(named((await poll(earlier, {}, { spaceId: space })).items, after)).toHaveLength(1);
		},
	);

	it(
		'a manual run with an event filter pages back to older matching activities',
		{ timeout: 300_000 },
		async () => {
			freshLog();
			const stamp = Date.now().toString(36);
			const versioned = `versioned-${stamp}.txt`;
			await upload(versioned);
			await upload(versioned, UPDATED);
			for (let i = 0; i < 101; i++) await upload(`filler-${stamp}-${i}.txt`);
			await visible(`filler-${stamp}-100.txt`);

			const { items, kql } = await poll(
				{},
				{ events: ['fileUpdated'] },
				{ mode: 'manual', spaceId: space },
			);
			expect(kql.length).toBeGreaterThan(1);
			expect(named(items, versioned).map((i) => i.event)).toEqual(['fileUpdated']);
			expect((items ?? []).every((i) => i.event === 'fileUpdated')).toBe(true);
		},
	);

	it('explains a 403 for a space that does not exist', async () => {
		const missing = 'storage-users-1$00000000-0000-0000-0000-00000000dead';
		if (!IS_INTEGRATION) fakeActivityLog(SPACE, []);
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
			log();
			const staticData: IDataObject = {};
			const { items, kql } = await poll(staticData);
			expect(items).toBeNull();
			expect(kql).toEqual([`itemid:"${SPACE}" AND sort:desc AND limit:1`]);
			expect(staticData).toMatchObject({
				spaceId: SPACE,
				cutoff: new Date(0).toISOString(),
				seen: {},
			});
		},
	);

	mockOnly.it(
		'baselines from the newest activity on the server, not from the n8n clock',
		async () => {
			log(activity('old', ADDED, -3600), activity('a', ADDED, -120), activity('b', ADDED, -60));
			const staticData: IDataObject = {};
			const { items, kql } = await poll(staticData);
			expect(items).toBeNull();
			expect(kql[1]).toBe(`itemid:"${SPACE}" AND mtime>"${at(-60 - 600)}"`);
			expect(staticData.cutoff).toBe(at(-60 - 600));
			expect(Object.keys(staticData.seen as IDataObject).sort()).toEqual(['a', 'b']);
		},
	);

	mockOnly.it('queries only activities after the cutoff', async () => {
		log();
		const { kql } = await poll(stateWith({}));
		expect(kql).toEqual([`itemid:"${SPACE}" AND mtime>"${at(-600)}"`]);
	});

	mockOnly.it('emits only activities not seen before', async () => {
		log(activity('a', ADDED, -120), activity('b', ADDED, -60), activity('c', ADDED, 10));
		const staticData = stateWith({ a: at(-120), b: at(-60) });
		const { items } = await poll(staticData);
		expect(ids(items)).toEqual(['c']);
		expect(items?.[0]).toMatchObject({ event: 'fileAdded', spaceId: SPACE, recordedTime: at(10) });
		expect(Object.keys(staticData.seen).sort()).toEqual(['a', 'b', 'c']);
	});

	mockOnly.it('emits both activities that share one recordedTime', async () => {
		log(activity('a', ADDED, -60), activity('x', ADDED, 5), activity('y', ADDED, 5));
		const { items } = await poll(stateWith({ a: at(-60) }));
		expect(ids(items).sort()).toEqual(['x', 'y']);
	});

	mockOnly.it('emits an activity that arrives late, older than the newest one seen', async () => {
		const fake = log(activity('new', ADDED, 60));
		const staticData = stateWith({ new: at(60) });
		fake.add(activity('late', ADDED, 30));
		const { items } = await poll(staticData);
		expect(ids(items)).toEqual(['late']);
	});

	mockOnly.it('does not re-emit an activity in the millisecond of the cutoff', async () => {
		// The server compares nanoseconds: 'edge' is after the cutoff although
		// its millisecond equals it.
		const edge = { id: 'edge', recordedTime: '2026-12-03T12:00:00.123456789Z', message: ADDED };
		const newest = { id: 'newest', recordedTime: '2026-12-03T12:10:00.123999999Z', message: ADDED };
		log(edge, newest);
		const staticData: IDataObject = {};
		expect((await poll(staticData)).items).toBeNull();
		expect(staticData.cutoff).toBe('2026-12-03T12:00:00.123Z');
		expect(Object.keys(staticData.seen as IDataObject).sort()).toEqual(['edge', 'newest']);
		expect((await poll(staticData)).items).toBeNull();
		expect((await poll(staticData)).items).toBeNull();
	});

	mockOnly.it('does not re-emit an activity that was missing from one response', async () => {
		const staticData = stateWith({ a: at(-60), b: at(-30) });
		log(activity('a', ADDED, -60));
		expect((await poll(staticData)).items).toBeNull();
		nock.cleanAll();
		log(activity('a', ADDED, -60), activity('b', ADDED, -30));
		expect((await poll(staticData)).items).toBeNull();
	});

	mockOnly.it(
		'forgets ids once the cutoff has passed them, and never moves the cutoff back',
		async () => {
			const fake = log(activity('old', ADDED, -300), activity('new', ADDED, 1200));
			const staticData = stateWith({ old: at(-300) });
			await poll(staticData);
			expect(staticData.cutoff).toBe(at(1200 - LOOKBACK_MS / 1000));
			expect(Object.keys(staticData.seen)).toEqual(['new']);

			fake.activities.length = 0;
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
			log(activity('h1', ADDED, -120), activity('h2', ADDED, -90));
			const staticData = stateWith({ a: at(-60) }, -600, OTHER_SPACE);
			const { items } = await poll(staticData);
			expect(items).toBeNull();
			expect(staticData.spaceId).toBe(SPACE);
			expect(Object.keys(staticData.seen).sort()).toEqual(['h1', 'h2']);
		},
	);

	mockOnly.it(
		'starts a new baseline when the workflow is activated again, then polls normally',
		async () => {
			const fake = log(activity('paused', ADDED, 60));
			const staticData = stateWith({});
			const f = pollFunctions(staticData, {}, { activationMode: 'activate' });
			expect(await runPoll(f.fns)).toBeNull();
			expect(Object.keys(staticData.seen)).toEqual(['paused']);

			fake.add(activity('after', ADDED, 120));
			expect(ids(await runPoll(f.fns))).toEqual(['after']);
		},
	);

	for (const activationMode of ['init', 'update', 'leadershipChange'] as const) {
		mockOnly.it(`catches up after activation mode "${activationMode}"`, async () => {
			log(activity('during', ADDED, 60));
			const { items } = await poll(stateWith({}), {}, { activationMode });
			expect(ids(items)).toEqual(['during']);
		});
	}

	mockOnly.it('filters by event type but still marks all fetched ids seen', async () => {
		log(activity('u1', UPDATED, 1), activity('a1', ADDED, 2));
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
				log(
					activity('u1', UPDATED, 1),
					activity('l1', LINK_REMOVED, 2),
					activity('n1', UNKNOWN, 3),
				);
				const { items } = await poll(stateWith({}), { events });
				expect(items?.map((i) => i.event)).toEqual(['fileUpdated', 'linkRemoved', 'other']);
			}
		},
	);

	mockOnly.it(
		'knows every activity template of the server and does not warn about them',
		async () => {
			log(activity('l', LINK_REMOVED, 1), activity('m', MEMBER_REMOVED, 2));
			const { items, logger } = await poll(stateWith({}));
			expect(items?.map((i) => i.event)).toEqual(['linkRemoved', 'spaceUnshared']);
			expect(logger.warn).not.toHaveBeenCalled();
		},
	);

	mockOnly.it(
		'warns about activities of an unknown template, also when the filter excludes them',
		async () => {
			log(activity('n1', UNKNOWN, 1));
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
			log(activity('u1', UPDATED, 1));
			const { items, logger } = await poll(stateWith({}), { events: ['fileAdded'] });
			expect(items).toBeNull();
			expect(logger.warn).not.toHaveBeenCalled();
		},
	);

	mockOnly.it(
		'manual mode returns the 20 newest activities in one request and leaves the state alone',
		async () => {
			log(...Array.from({ length: 30 }, (_, i) => activity(`a${i}`, ADDED, i)));
			const staticData = stateWith({ a0: at(0) });
			const before = structuredClone(staticData);
			const { items, kql } = await poll(staticData, {}, { mode: 'manual' });
			expect(ids(items)).toEqual(Array.from({ length: 20 }, (_, i) => `a${29 - i}`));
			expect(kql).toEqual([`itemid:"${SPACE}" AND sort:desc AND limit:20`]);
			expect(staticData).toEqual(before);
		},
	);

	mockOnly.it(
		'manual mode with a filter pages back, including the boundary millisecond',
		async () => {
			log(
				activity('u-old', UPDATED, 0),
				...Array.from({ length: 150 }, (_, i) => activity(`a${i}`, ADDED, 10 + i)),
			);
			const { items, kql } = await poll({}, { events: ['fileUpdated'] }, { mode: 'manual' });
			expect(ids(items)).toEqual(['u-old']);
			expect(kql).toEqual([
				`itemid:"${SPACE}" AND sort:desc AND limit:100`,
				`itemid:"${SPACE}" AND sort:desc AND limit:100 AND mtime<"${new Date(Date.parse(at(60)) + 1).toISOString()}"`,
			]);
		},
	);

	mockOnly.it('manual mode copes with the storage order: no duplicates, newest first', async () => {
		// 'late' was stored last but happened before the other activities on the
		// first page, so paging from the oldest time returns it again.
		log(
			activity('u-old', UPDATED, 1),
			...Array.from({ length: 120 }, (_, i) => activity(`a${i}`, ADDED, 10 + i)),
			activity('late', UPDATED, 5),
		);
		const { items, kql } = await poll({}, { events: ['fileUpdated'] }, { mode: 'manual' });
		expect(kql).toHaveLength(2);
		expect(ids(items)).toEqual(['late', 'u-old']);
	});

	mockOnly.it('sends Accept-Language: en and the url-encoded, quoted space id', async () => {
		log();
		const { requestSpy } = await poll({});
		const options = requestSpy.mock.calls[0][1];
		expect(options.url).toContain(encodeURIComponent(`itemid:"${SPACE}"`));
		expect((options.headers as Record<string, string>)['Accept-Language']).toBe('en');
	});

	mockOnly.it('unwraps a resourceLocator spaceId (production-shaped input)', async () => {
		log();
		const { kql } = await poll({}, { spaceId: { __rl: true, mode: 'list', value: ` ${SPACE} ` } });
		expect(kql[0]).toContain(`itemid:"${SPACE}"`);
	});

	mockOnly.it('rejects an empty space and a space id with a quote or a backslash', async () => {
		await expect(poll({}, { spaceId: { __rl: true, mode: 'list', value: '' } })).rejects.toThrow(
			"The 'Space' parameter is empty",
		);
		await expect(poll({}, { spaceId: 'a"b' })).rejects.toThrow(
			`The 'Space' parameter contains an invalid ID: a"b`,
		);
		await expect(poll({}, { spaceId: 'a\\b' })).rejects.toThrow(
			"The 'Space' parameter contains an invalid ID: a\\b",
		);
	});

	mockOnly.it('reports a 400 as a rejected query, without claiming more', async () => {
		// The node rejects the inputs a real server answers with 400 (an empty
		// itemid) before the request, so this guards against server changes.
		nock(fixtures.TEST_SERVER)
			.get('/graph/v1beta1/extensions/org.libregraph/activities')
			.query(true)
			.reply(400, {});
		await expect(poll({})).rejects.toThrow(
			`OpenCloud rejected the activity query for space ${SPACE}`,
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

	mockOnly.it(
		'the fake activity log rejects terms the server would treat differently',
		async () => {
			log();
			await expect(poll({}, {}, { spaceId: OTHER_SPACE })).rejects.toThrow(
				'may not read the activities',
			);
		},
	);
});

describe('OpenCloudTrigger.searchSpaces', () => {
	isolateNetwork();

	mockOnly.it('lists the drives, without the virtual Shares drive and mount points', async () => {
		nock(fixtures.TEST_SERVER)
			.get('/graph/v1.0/me/drives')
			.reply(200, {
				value: [
					{ id: SPACE, name: 'Personal', driveType: 'personal' },
					{ id: OTHER_SPACE, name: 'Marketing', driveType: 'project' },
					{ id: 'virtual-id', name: 'Shares', driveType: 'virtual' },
					{ id: 'mount-id', name: 'Shared folder', driveType: 'mountpoint' },
				],
			});
		const { fns } = makeLoadOptionsFunctions({});
		const res = await node.methods.listSearch.searchSpaces.call(fns, '');
		expect(res.results).toEqual([
			{ name: 'Personal (personal)', value: SPACE },
			{ name: 'Marketing (project)', value: OTHER_SPACE },
		]);
	});

	mockOnly.it('filters by name', async () => {
		nock(fixtures.TEST_SERVER)
			.get('/graph/v1.0/me/drives')
			.reply(200, {
				value: [
					{ id: SPACE, name: 'Personal', driveType: 'personal' },
					{ id: OTHER_SPACE, name: 'Marketing', driveType: 'project' },
				],
			});
		const { fns } = makeLoadOptionsFunctions({});
		const res = await node.methods.listSearch.searchSpaces.call(fns, 'mark');
		expect(res.results.map((r) => r.value)).toEqual([OTHER_SPACE]);
	});
});

describe('OpenCloudTrigger.description', () => {
	it('is marked as beta, with a notice as its first parameter', () => {
		expect(node.description.displayName).toBe('OpenCloud Trigger (Beta)');
		expect(node.description.properties[0]).toMatchObject({ type: 'notice' });
		expect(node.description.properties[0].displayName).toMatch(/^Beta: /);
	});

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
