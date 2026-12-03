import type {
	IDataObject,
	ILoadOptionsFunctions,
	INodeExecutionData,
	INodeListSearchResult,
	INodeType,
	INodeTypeDescription,
	IPollFunctions,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

import { openCloudApiRequest } from '../OpenCloud/GenericFunctions';

// Activity-type catalogue. The activitylog API returns a localized
// `template.message` (in the user's or the instance's language, for example
// German). The node requests `Accept-Language: en`, which the server prefers over
// the user's language setting, and matches the English template strings. Source
// of truth: opencloud services/activitylog/pkg/service/http/response.go
// (Message*). Every template of an activity the server records is listed, so
// that `other` only shows up when the server added or changed one. Not listed:
// MessageResourceDownloaded ("{resource} was downloaded via public link
// {token}"). The activitylog does not record downloads (disabled, see
// owncloud/ocis#10293), and when it did, any read through a public link counted,
// opening a file included.
const ACTIVITY_TYPES: ReadonlyArray<{ key: string; name: string; message: string }> = [
	{
		key: 'fileAdded',
		name: 'File or Folder Added',
		message: '{user} added {resource} to {folder}',
	},
	{ key: 'fileUpdated', name: 'File Updated', message: '{user} updated {resource} in {folder}' },
	{
		key: 'fileDeleted',
		name: 'File or Folder Deleted',
		message: '{user} deleted {resource} from {folder}',
	},
	{ key: 'itemMoved', name: 'Item Moved', message: '{user} moved {resource} to {folder}' },
	{
		key: 'itemRenamed',
		name: 'Item Renamed',
		message: '{user} renamed {oldResource} to {resource}',
	},
	{ key: 'shareCreated', name: 'Share Created', message: '{user} shared {resource} with {sharee}' },
	{
		key: 'shareUpdated',
		name: 'Share Updated',
		message: '{user} updated {field} for the {resource}',
	},
	{
		key: 'shareRemoved',
		name: 'Share Removed',
		message: '{user} removed {sharee} from {resource}',
	},
	{ key: 'linkCreated', name: 'Link Created', message: '{user} shared {resource} via link' },
	{
		key: 'linkUpdated',
		name: 'Link Updated',
		message: '{user} updated {field} for a link {token} on {resource}',
	},
	{ key: 'linkRemoved', name: 'Link Removed', message: '{user} removed link to {resource}' },
	{
		key: 'spaceShared',
		name: 'Member Added to Space',
		message: '{user} added {sharee} as member of {space}',
	},
	{
		key: 'spaceUnshared',
		name: 'Member Removed From Space',
		message: '{user} removed {sharee} from {space}',
	},
];

const MESSAGE_TO_EVENT = new Map(ACTIVITY_TYPES.map((t) => [t.message, t.key]));

// Event filter value that matches every activity, as in n8n's own triggers.
const ANY_EVENT = '*';

// How far back each scheduled poll looks before the newest activity it has
// seen. The activitylog stores an activity some time after it happened: it
// buffers writes (ACTIVITYLOG_WRITE_BUFFER_DURATION, 10s by default) and
// processes events from a queue. Activities that show up later than this are
// missed. Activities inside the window are de-duplicated by id.
const LOOKBACK_MS = 10 * 60 * 1000;

// A manual test run shows the newest activities only.
const MANUAL_LIMIT = 20;

interface Activity {
	id?: string;
	times?: { recordedTime?: string };
	template?: { message?: string; variables?: IDataObject };
}

interface ActivitiesResponse {
	value?: Activity[];
}

type IdentifiedActivity = Activity & { id: string };

// Kept in the workflow's static data between scheduled polls.
interface PollState {
	// The space the state belongs to. Another space starts a new baseline.
	spaceId?: string;
	// Lower bound (exclusive, ISO 8601) of the next query.
	cutoff?: string;
	// Ids of the activities after `cutoff` that were already seen, with their
	// recordedTime. Ids leave the set when the cutoff passes them, not when they
	// are missing from a response, because the server leaves out activities it
	// fails to resolve and returns them again later.
	seen?: Record<string, string>;
}

function eventOf(a: Activity): string {
	return MESSAGE_TO_EVENT.get(a.template?.message ?? '') ?? 'other';
}

function decorate(a: Activity, spaceId: string): IDataObject {
	return {
		event: eventOf(a),
		recordedTime: a.times?.recordedTime,
		id: a.id,
		spaceId,
		message: a.template?.message,
		variables: a.template?.variables,
	};
}

function timeOf(a: Activity): number {
	const t = Date.parse(a.times?.recordedTime ?? '');
	return Number.isNaN(t) ? NaN : t;
}

async function fetchActivities(
	this: IPollFunctions,
	spaceId: string,
	terms: string[],
): Promise<IdentifiedActivity[]> {
	// The id MUST be quoted: the literal `$` in {storageId}${spaceId} otherwise
	// breaks the KQL tokenizer.
	const kql = encodeURIComponent([`itemid:"${spaceId}"`, ...terms].join(' AND '));
	let response: ActivitiesResponse;
	try {
		response = (await openCloudApiRequest.call(
			this,
			'GET',
			`/graph/v1beta1/extensions/org.libregraph/activities?kql=${kql}`,
			'',
			{ 'Accept-Language': 'en' },
			true,
		)) as ActivitiesResponse;
	} catch (error) {
		const httpCode = String((error as { httpCode?: unknown }).httpCode ?? '');
		if (httpCode === '403') {
			throw new NodeOperationError(
				this.getNode(),
				`The credential's user may not read the activities of space ${spaceId}, or the space does not exist`,
				{
					description:
						'OpenCloud answers 403 both when the space was deleted and when the user lacks the permission. ' +
						'Check that the space still exists. OpenCloud shows the activities of a space only to users who may ' +
						'list its members and shares, for example the managers of a project space or the owner of a personal space.',
				},
			);
		}
		if (httpCode === '400') {
			throw new NodeOperationError(this.getNode(), `OpenCloud rejected the space ID "${spaceId}"`, {
				description:
					'Pick the space from the list, or paste its ID (the drive ID, of the form storageId$spaceId).',
			});
		}
		// Already a NodeApiError from openCloudApiRequest, which this returns unchanged.
		throw new NodeApiError(this.getNode(), error as JsonObject);
	}

	// An id is needed for de-duplication: several activities can share a recordedTime.
	return (response.value ?? []).filter(
		(a): a is IdentifiedActivity => typeof a.id === 'string' && a.id.length > 0,
	);
}

// Remembers `activities` as seen and moves the cutoff up to LOOKBACK_MS before
// the newest activity. Never moves the cutoff back.
function remember(
	state: PollState,
	spaceId: string,
	cutoff: string,
	activities: IdentifiedActivity[],
): void {
	const seen: Record<string, string> = { ...(state.spaceId === spaceId ? state.seen : undefined) };
	let newest = NaN;
	for (const a of activities) {
		seen[a.id] = a.times?.recordedTime ?? '';
		const t = timeOf(a);
		if (!Number.isNaN(t) && !(t <= newest)) newest = t;
	}

	let cutoffMs = Date.parse(cutoff);
	if (!Number.isNaN(newest)) cutoffMs = Math.max(cutoffMs, newest - LOOKBACK_MS);

	const current = new Set(activities.map((a) => a.id));
	for (const [id, recorded] of Object.entries(seen)) {
		const t = Date.parse(recorded);
		// At or before the cutoff: the next query does not return it any more.
		// Without a time: keep it only while the server still returns it.
		if (Number.isNaN(t) ? !current.has(id) : t <= cutoffMs) delete seen[id];
	}

	state.spaceId = spaceId;
	state.cutoff = new Date(cutoffMs).toISOString();
	state.seen = seen;
}

export class OpenCloudTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'OpenCloud Trigger',
		name: 'openCloudTrigger',
		icon: { light: 'file:../../icons/opencloud.svg', dark: 'file:../../icons/opencloud.dark.svg' },
		group: ['trigger'],
		version: 1,
		subtitle:
			'={{"Space: " + ($parameter["spaceId"].cachedResultName || $parameter["spaceId"].value)}}',
		description:
			'Starts the workflow when activity happens in an OpenCloud space (uploads, edits, shares, ...)',
		defaults: {
			name: 'OpenCloud Trigger',
		},
		polling: true,
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'openCloudApi',
				required: true,
			},
		],
		properties: [
			{
				displayName: 'Space',
				name: 'spaceId',
				type: 'resourceLocator',
				default: { mode: 'list', value: '' },
				required: true,
				description:
					'The space to watch, including all its folders. Pick from the list, or paste its ID (the drive ID, of the form storageId$spaceId). One trigger watches one space.',
				modes: [
					{
						displayName: 'From List',
						name: 'list',
						type: 'list',
						typeOptions: {
							searchListMethod: 'searchSpaces',
							searchable: true,
						},
					},
					{
						displayName: 'By ID',
						name: 'id',
						type: 'string',
						placeholder: '6075b3aa-...$7cb63fc5-...',
					},
				],
			},
			{
				displayName: 'Events',
				name: 'events',
				type: 'multiOptions',
				default: [ANY_EVENT],
				description:
					'Which activity types to emit. "Any Event" (or an empty list) emits every activity, including ones of unknown type (event "other").',
				// The first option also becomes "On Any Event" in n8n's node creator,
				// which lists one trigger per option.
				options: [
					{ name: 'Any Event', value: ANY_EVENT, description: 'Every activity in the space' },
					...ACTIVITY_TYPES.map((t) => ({ name: t.name, value: t.key })),
				],
			},
		],
		// Required by the community-nodes lint for every node, triggers included.
		usableAsTool: true,
	};

	methods = {
		listSearch: {
			// Populate the Space picker from the drives the credential can see.
			async searchSpaces(
				this: ILoadOptionsFunctions,
				filter?: string,
			): Promise<INodeListSearchResult> {
				const response = (await openCloudApiRequest.call(
					this,
					'GET',
					'/graph/v1.0/me/drives',
					'',
					{},
					true,
				)) as {
					value?: Array<{ id?: string; name?: string; driveType?: string }>;
				};
				const term = (filter ?? '').trim().toLowerCase();
				const results = (response.value ?? [])
					// The virtual "Shares" drive and mount points have no activity log of their own.
					.filter((d) => d.driveType !== 'virtual' && d.driveType !== 'mountpoint')
					.filter((d) => d.id && (term === '' || (d.name ?? '').toLowerCase().includes(term)))
					.map((d) => ({
						name: `${d.name ?? d.id} (${d.driveType ?? 'drive'})`,
						value: d.id as string,
					}));
				return { results };
			},
		},
	};

	async poll(this: IPollFunctions): Promise<INodeExecutionData[][] | null> {
		const spaceId = String(
			this.getNodeParameter('spaceId', '', { extractValue: true }) ?? '',
		).trim();
		if (spaceId === '') {
			throw new NodeOperationError(this.getNode(), 'No space selected');
		}
		const events = this.getNodeParameter('events', []) as string[];
		const matches = (a: Activity): boolean =>
			events.length === 0 || events.includes(ANY_EVENT) || events.includes(eventOf(a));

		// Manual test run: show the newest matching activities, without touching
		// the state of the scheduled polls.
		if (this.getMode() === 'manual') {
			const newest = await fetchActivities.call(this, spaceId, [
				'sort:desc',
				`limit:${MANUAL_LIMIT}`,
			]);
			const items = newest.filter(matches).map((a) => decorate(a, spaceId));
			return items.length ? [this.helpers.returnJsonArray(items)] : null;
		}

		const state = this.getWorkflowStaticData('node') as PollState & IDataObject;

		// First scheduled poll after activation, or the space changed: remember
		// what is there and emit nothing, so that activation does not replay history.
		if (state.spaceId !== spaceId || state.cutoff === undefined || state.seen === undefined) {
			const cutoff = new Date(Date.now() - LOOKBACK_MS).toISOString();
			const present = await fetchActivities.call(this, spaceId, [`mtime>"${cutoff}"`]);
			remember(state, spaceId, cutoff, present);
			return null;
		}

		// Only the activities after the cutoff, not the whole activity log (up to
		// ACTIVITYLOG_MAX_ACTIVITIES, 6000 by default, each resolved by the server).
		const recent = await fetchActivities.call(this, spaceId, [`mtime>"${state.cutoff}"`]);
		const seen = state.seen;
		const fresh = recent.filter((a) => !Object.prototype.hasOwnProperty.call(seen, a.id));
		remember(state, spaceId, state.cutoff, recent);

		const unknown = fresh.filter((a) => eventOf(a) === 'other');
		if (unknown.length > 0) {
			this.logger?.warn(
				`OpenCloud Trigger: ${unknown.length} new activities with an unknown message template. ` +
					'The activitylog templates may have changed upstream, or the server ignored Accept-Language: en.',
				{ messages: [...new Set(unknown.map((a) => a.template?.message ?? ''))] },
			);
		}

		const emit = fresh.filter(matches).map((a) => decorate(a, spaceId));
		return emit.length ? [this.helpers.returnJsonArray(emit)] : null;
	}
}
