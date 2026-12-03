/* eslint-disable @n8n/community-nodes/no-restricted-imports */
// Mock mode: a stand-in for the activitylog endpoint of one space. It mirrors
// what the server does (services/activitylog/pkg/service/http/service.go):
// activities come in storage order, `sort:desc` reverses that order (it does
// not sort by time), `mtime>` and `mtime<` are exclusive and compare with
// nanosecond precision, and `limit` cuts after sorting. Other spaces get a
// 403 and unknown KQL terms a 400, so the fake cannot silently accept a query
// the server would treat differently.
import nock from 'nock';
import { fixtures } from './helpers';

export interface FakeActivity {
	id: string;
	/** ISO 8601, with up to nine fractional digits like the server. */
	recordedTime: string;
	message: string;
	resourceName?: string;
}

/** Nanoseconds since the epoch of an ISO 8601 UTC time with up to nine fractional digits. */
export function nanos(iso: string): bigint {
	const m = /^(.+T\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z$/.exec(iso);
	if (!m) throw new Error(`unsupported time ${iso}`);
	return BigInt(Date.parse(`${m[1]}Z`)) * BigInt(1_000_000) + BigInt((m[2] ?? '').padEnd(9, '0'));
}

/** Register in each test: isolateNetwork() removes all interceptors after a test. */
export function fakeActivityLog(spaceId: string, activities: FakeActivity[] = []) {
	nock(fixtures.TEST_SERVER)
		.persist()
		.get('/graph/v1beta1/extensions/org.libregraph/activities')
		.query(true)
		.reply((request: { url: string }) => {
			const kql = new URL(request.url).searchParams.get('kql') ?? '';
			let result = [...activities];
			let limit = 0;
			let reverse = false;
			for (const term of kql.split(' AND ')) {
				const item = /^itemid:"(.*)"$/.exec(term);
				const time = /^mtime([<>])"(.+)"$/.exec(term);
				const limitTerm = /^limit:(\d+)$/.exec(term);
				if (item) {
					if (item[1] !== spaceId) return [403, {}];
				} else if (time) {
					const bound = nanos(time[2]);
					result = result.filter((a) =>
						time[1] === '>' ? nanos(a.recordedTime) > bound : nanos(a.recordedTime) < bound,
					);
				} else if (term === 'sort:desc') {
					reverse = true;
				} else if (term === 'sort:asc') {
					reverse = false;
				} else if (limitTerm) {
					limit = Number(limitTerm[1]);
				} else {
					return [400, { error: { message: `fake activity log: unsupported term ${term}` } }];
				}
			}
			if (reverse) result.reverse();
			if (limit > 0) result = result.slice(0, limit);
			return [
				200,
				{
					value: result.map((a) => ({
						id: a.id,
						times: { recordedTime: a.recordedTime },
						template: {
							message: a.message,
							variables: { resource: { name: a.resourceName ?? '' } },
						},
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
