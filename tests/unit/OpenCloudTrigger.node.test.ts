/* eslint-disable @n8n/community-nodes/no-restricted-imports */
import { describe, expect, beforeEach, afterEach, vi } from 'vitest';
import type { IDataObject } from 'n8n-workflow';
import { OpenCloudTrigger } from '../../nodes/OpenCloudTrigger/OpenCloudTrigger.node';
import {
	makePollFunctions,
	makeLoadOptionsFunctions,
	fixtures,
	nock,
	isolateNetwork,
	mockOnly,
} from './helpers';

// English activity templates (the node requests Accept-Language: en).
const ADDED = '{user} added {resource} to {folder}';
const UPDATED = '{user} updated {resource} in {folder}';
const LINK_REMOVED = '{user} removed link to {resource}';
const MEMBER_REMOVED = '{user} removed {sharee} from {space}';
const SPACE = fixtures.MOCK_DRIVE;
const OTHER_SPACE = 'storage-users-1$00000000-0000-0000-0000-000000000002';

// Fixed "now" for the node's first-poll cutoff. Only Date is faked, so nock and
// axios timers keep working.
const NOW = Date.parse('2026-12-03T12:00:00.000Z');
const LOOKBACK_MS = 10 * 60 * 1000;
const at = (offsetSeconds: number) => new Date(NOW + offsetSeconds * 1000).toISOString();

function activity(
	id: string,
	message: string,
	recordedTime: string,
	name = 'file.txt',
): IDataObject {
	return {
		id,
		times: { recordedTime },
		template: {
			message,
			variables: {
				resource: { name },
				folder: { name: 'TestSpace' },
				user: { displayName: 'Tester' },
			},
		},
	};
}

function nockActivities(items: IDataObject[], status = 200): void {
	nock(fixtures.TEST_SERVER)
		.get('/graph/v1beta1/extensions/org.libregraph/activities')
		.query(true)
		.reply(status, status === 200 ? { value: items } : {});
}

const node = new OpenCloudTrigger();

async function poll(
	staticData: IDataObject,
	parameters: Record<string, unknown> = {},
	mode?: 'manual' | 'trigger',
) {
	const { fns, requestSpy } = makePollFunctions({
		parameters: { spaceId: SPACE, events: [], ...parameters },
		mode,
		staticData,
	});
	const result = (await node.poll.call(fns as never)) as Array<Array<{ json: IDataObject }>> | null;
	const kql = requestSpy.mock.calls.map((c) =>
		decodeURIComponent(new URL(c[1].url as string).searchParams.get('kql') ?? ''),
	);
	return { items: result ? result[0].map((i) => i.json) : null, kql, fns, requestSpy };
}

const ids = (items: IDataObject[] | null) => (items ?? []).map((i) => i.id);

/** State as left by a baseline over `seen` (id -> recordedTime). */
function stateAfter(seen: Record<string, string>, spaceId = SPACE): IDataObject {
	return { spaceId, cutoff: new Date(NOW - LOOKBACK_MS).toISOString(), seen: { ...seen } };
}

describe('OpenCloudTrigger.poll', () => {
	isolateNetwork();
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(NOW);
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	mockOnly.it('first scheduled poll baselines the last minutes and emits nothing', async () => {
		const staticData: IDataObject = {};
		nockActivities([activity('a', ADDED, at(-120)), activity('b', ADDED, at(-60))]);
		const { items, kql } = await poll(staticData);
		expect(items).toBeNull();
		expect(kql[0]).toBe(
			`itemid:"${SPACE}" AND mtime>"${new Date(NOW - LOOKBACK_MS).toISOString()}"`,
		);
		expect(staticData.spaceId).toBe(SPACE);
		expect(Object.keys(staticData.seen as IDataObject).sort()).toEqual(['a', 'b']);
		// The cutoff never moves before the first poll's cutoff.
		expect(staticData.cutoff).toBe(new Date(NOW - LOOKBACK_MS).toISOString());
	});

	mockOnly.it('queries only activities after the cutoff', async () => {
		const staticData = stateAfter({});
		nockActivities([]);
		const { kql } = await poll(staticData);
		expect(kql[0]).toBe(`itemid:"${SPACE}" AND mtime>"${staticData.cutoff as string}"`);
	});

	mockOnly.it('emits only activities not seen before', async () => {
		const staticData = stateAfter({ a: at(-120), b: at(-60) });
		nockActivities([
			activity('a', ADDED, at(-120)),
			activity('b', ADDED, at(-60)),
			activity('c', ADDED, at(10), 'new.txt'),
		]);
		const { items } = await poll(staticData);
		expect(ids(items)).toEqual(['c']);
		expect(items?.[0]).toMatchObject({ event: 'fileAdded', spaceId: SPACE, recordedTime: at(10) });
		expect(Object.keys(staticData.seen as IDataObject).sort()).toEqual(['a', 'b', 'c']);
	});

	mockOnly.it('emits both activities that share one recordedTime', async () => {
		const staticData = stateAfter({ a: at(-60) });
		nockActivities([
			activity('a', ADDED, at(-60)),
			activity('x', ADDED, at(5), 'x.txt'),
			activity('y', ADDED, at(5), 'y.txt'),
		]);
		const { items } = await poll(staticData);
		expect(ids(items).sort()).toEqual(['x', 'y']);
	});

	mockOnly.it('does not re-emit an activity that was missing from one response', async () => {
		// The server leaves out activities it fails to resolve, and returns them later.
		const staticData = stateAfter({ a: at(-60), b: at(-30) });
		nockActivities([activity('a', ADDED, at(-60))]);
		expect((await poll(staticData)).items).toBeNull();
		nockActivities([activity('a', ADDED, at(-60)), activity('b', ADDED, at(-30))]);
		expect((await poll(staticData)).items).toBeNull();
	});

	mockOnly.it(
		'forgets ids once the cutoff has passed them, and never moves the cutoff back',
		async () => {
			const staticData = stateAfter({ old: at(-300) });
			// Newest activity 20 minutes later: the cutoff moves to 10 minutes before it.
			nockActivities([activity('old', ADDED, at(-300)), activity('new', ADDED, at(1200))]);
			await poll(staticData);
			expect(staticData.cutoff).toBe(at(1200 - LOOKBACK_MS / 1000));
			expect(Object.keys(staticData.seen as IDataObject)).toEqual(['new']);

			// An empty response keeps the cutoff where it is.
			nockActivities([]);
			await poll(staticData);
			expect(staticData.cutoff).toBe(at(1200 - LOOKBACK_MS / 1000));
			expect(Object.keys(staticData.seen as IDataObject)).toEqual(['new']);
		},
	);

	mockOnly.it(
		'starts a new baseline when the space changes, instead of replaying its history',
		async () => {
			const staticData = stateAfter({ a: at(-60) }, OTHER_SPACE);
			nockActivities([activity('h1', ADDED, at(-120)), activity('h2', ADDED, at(-90))]);
			const { items } = await poll(staticData);
			expect(items).toBeNull();
			expect(staticData.spaceId).toBe(SPACE);
			expect(Object.keys(staticData.seen as IDataObject).sort()).toEqual(['h1', 'h2']);
		},
	);

	mockOnly.it('filters by event type but still marks all fetched ids seen', async () => {
		const staticData = stateAfter({});
		nockActivities([activity('u1', UPDATED, at(1)), activity('a1', ADDED, at(2), 'added.txt')]);
		const { items } = await poll(staticData, { events: ['fileAdded'] });
		expect(ids(items)).toEqual(['a1']);
		expect(Object.keys(staticData.seen as IDataObject).sort()).toEqual(['a1', 'u1']);
	});

	mockOnly.it('does not re-emit when nothing new arrived', async () => {
		const staticData = stateAfter({ a: at(-60), b: at(-30) });
		nockActivities([activity('a', ADDED, at(-60)), activity('b', ADDED, at(-30))]);
		expect((await poll(staticData)).items).toBeNull();
	});

	mockOnly.it('knows every activity template of the server', async () => {
		const staticData = stateAfter({});
		nockActivities([activity('l', LINK_REMOVED, at(1)), activity('m', MEMBER_REMOVED, at(2))]);
		const { items, fns } = await poll(staticData);
		expect(items?.map((i) => i.event)).toEqual(['linkRemoved', 'spaceUnshared']);
		expect(fns.logger.warn).not.toHaveBeenCalled();
	});

	mockOnly.it('maps unknown templates to "other" and warns about them', async () => {
		const UNKNOWN = '{user} did something new with {resource}';
		let staticData = stateAfter({});
		nockActivities([activity('n1', UNKNOWN, at(1))]);
		let res = await poll(staticData, { events: [] });
		expect(res.items?.[0].event).toBe('other');
		expect(res.fns.logger.warn).toHaveBeenCalledOnce();

		// With a filter, excluded, but still recorded as seen.
		staticData = stateAfter({});
		nockActivities([activity('n2', UNKNOWN, at(1))]);
		res = await poll(staticData, { events: ['fileAdded'] });
		expect(res.items).toBeNull();
		expect(Object.keys(staticData.seen as IDataObject)).toEqual(['n2']);
	});

	mockOnly.it(
		'does not warn when new activities are only of other known types than selected',
		async () => {
			const staticData = stateAfter({});
			nockActivities([activity('u1', UPDATED, at(1))]);
			const { items, fns } = await poll(staticData, { events: ['fileAdded'] });
			expect(items).toBeNull();
			expect(fns.logger.warn).not.toHaveBeenCalled();
		},
	);

	mockOnly.it(
		'"Any Event" emits every activity, unknown ones included, also next to other events',
		async () => {
			const UNKNOWN = '{user} did something new with {resource}';
			for (const events of [['*'], ['fileAdded', '*']]) {
				const staticData = stateAfter({});
				nockActivities([
					activity('u1', UPDATED, at(1)),
					activity('l1', LINK_REMOVED, at(2)),
					activity('n1', UNKNOWN, at(3)),
				]);
				const { items } = await poll(staticData, { events });
				expect(items?.map((i) => i.event)).toEqual(['fileUpdated', 'linkRemoved', 'other']);
			}
		},
	);

	mockOnly.it('offers "Any Event" first and by default', () => {
		const events = node.description.properties.find((p) => p.name === 'events');
		expect(events?.default).toEqual(['*']);
		expect(events?.options?.[0]).toMatchObject({ name: 'Any Event', value: '*' });
		expect(events?.options).toHaveLength(14);
	});

	mockOnly.it(
		'manual mode returns the newest matching activities and leaves the state alone',
		async () => {
			const staticData = stateAfter({ a: at(-60), b: at(-30) });
			const before = structuredClone(staticData);
			nockActivities([activity('b', ADDED, at(-30)), activity('a', ADDED, at(-60))]);
			const { items, kql } = await poll(staticData, {}, 'manual');
			expect(ids(items)).toEqual(['b', 'a']);
			expect(kql[0]).toBe(`itemid:"${SPACE}" AND sort:desc AND limit:20`);
			expect(staticData).toEqual(before);
		},
	);

	mockOnly.it('sends Accept-Language: en and the url-encoded, quoted space id', async () => {
		nockActivities([]);
		const { requestSpy } = await poll({});
		const options = requestSpy.mock.calls[0][1];
		expect(options.url).toContain(encodeURIComponent(`itemid:"${SPACE}"`));
		expect((options.headers as Record<string, string>)['Accept-Language']).toBe('en');
	});

	mockOnly.it('unwraps a resourceLocator spaceId (production-shaped input)', async () => {
		nockActivities([]);
		const { kql } = await poll({}, { spaceId: { __rl: true, mode: 'list', value: ` ${SPACE} ` } });
		expect(kql[0]).toContain(`itemid:"${SPACE}"`);
	});

	mockOnly.it('rejects an empty space', async () => {
		await expect(poll({}, { spaceId: { __rl: true, mode: 'list', value: '' } })).rejects.toThrow(
			'No space selected',
		);
	});

	mockOnly.it('explains a 403 (no permission to read the activities)', async () => {
		nockActivities([], 403);
		await expect(poll({})).rejects.toThrow(`may not read the activities of space ${SPACE}`);
	});

	mockOnly.it('explains a 400 (invalid space id)', async () => {
		nockActivities([], 400);
		await expect(poll({}, { spaceId: 'nonsense' })).rejects.toThrow(
			'OpenCloud rejected the space ID "nonsense"',
		);
	});
});

describe('OpenCloudTrigger.searchSpaces', () => {
	isolateNetwork();

	mockOnly.it(
		'lists the drives as resource-locator results, without the virtual Shares drive',
		async () => {
			nock(fixtures.TEST_SERVER)
				.get('/graph/v1.0/me/drives')
				.reply(200, {
					value: [
						{ id: SPACE, name: 'Personal', driveType: 'personal' },
						{ id: OTHER_SPACE, name: 'Marketing', driveType: 'project' },
						{ id: 'virtual-id', name: 'Shares', driveType: 'virtual' },
					],
				});
			const { fns } = makeLoadOptionsFunctions({});
			const res = await node.methods.listSearch.searchSpaces.call(fns as never, '');
			expect(res.results).toEqual([
				{ name: 'Personal (personal)', value: SPACE },
				{ name: 'Marketing (project)', value: OTHER_SPACE },
			]);
		},
	);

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
		const res = await node.methods.listSearch.searchSpaces.call(fns as never, 'mark');
		expect(res.results.map((r) => r.value)).toEqual([OTHER_SPACE]);
	});
});
