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

import type { DrivesResponse, OpenCloudCollection } from '../OpenCloud/GenericFunctions';
import { driveLabel, extractHttpCode, openCloudApiRequest } from '../OpenCloud/GenericFunctions';

// The activitylog has no type field, so the event type is derived from the
// English message template (requested with Accept-Language: en). Source:
// opencloud services/activitylog/pkg/service/http/response.go.
const ACTIVITY_TYPES = [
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
] as const;

const ANY_EVENT = '*';
const OTHER_EVENT = 'other';

type ActivityEvent = (typeof ACTIVITY_TYPES)[number]['key'] | typeof OTHER_EVENT;

const MESSAGE_TO_EVENT = new Map<string, ActivityEvent>(
	ACTIVITY_TYPES.map((t) => [t.message, t.key]),
);

// The activitylog stores an activity some seconds after it happened (write
// buffer and event queue). Activities that arrive later than this are missed.
export const LOOKBACK_MS = 10 * 60 * 1000;

const MANUAL_LIMIT = 20;
const MANUAL_PAGE_SIZE = 100;
const MANUAL_MAX_PAGES = 5;

interface Activity {
	id: string;
	times: { recordedTime: string };
	template?: { message?: string; variables?: IDataObject };
}

type ActivitiesResponse = OpenCloudCollection<Partial<Activity>>;

interface PollState {
	spaceId?: string;
	activation?: string;
	cutoff?: string;
	seen?: Record<string, string>;
}

// n8n creates one IPollFunctions object per activation and reuses it for
// every poll of that activation, so the object identifies the activation.
// If n8n created one per poll, every poll would start a new baseline and the
// trigger would never fire: the active-workflow e2e test catches that.
const activationTokens = new WeakMap<IPollFunctions, string>();

function activationToken(fns: IPollFunctions): string {
	let token = activationTokens.get(fns);
	if (token === undefined) {
		token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
		activationTokens.set(fns, token);
	}
	return token;
}

function eventOf(activity: Activity): ActivityEvent {
	return MESSAGE_TO_EVENT.get(activity.template?.message ?? '') ?? OTHER_EVENT;
}

function toOutputItem(activity: Activity, spaceId: string): IDataObject {
	return {
		event: eventOf(activity),
		recordedTime: activity.times.recordedTime,
		id: activity.id,
		spaceId,
		message: activity.template?.message,
		variables: activity.template?.variables,
	};
}

function isoMillis(time: string | number): string {
	return new Date(typeof time === 'string' ? Date.parse(time) : time).toISOString();
}

const after = (cutoff: string) => `mtime>"${cutoff}"`;

async function fetchActivities(
	this: IPollFunctions,
	spaceId: string,
	terms: string[],
): Promise<Activity[]> {
	// Quoted, because the `$` in a drive id breaks the KQL tokenizer otherwise.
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
		const httpCode = extractHttpCode(error);
		if (httpCode === '403') {
			throw new NodeOperationError(
				this.getNode(),
				`The credential's user may not read the activities of space ${spaceId}, or the space does not exist`,
				{
					description:
						"Check that the space in 'Space' still exists, and use a credential whose user may list the space's members and shares, " +
						'for example a manager of the project space or the owner of the personal space. ' +
						'OpenCloud answers 403 in both cases.',
				},
			);
		}
		if (httpCode === '400') {
			throw new NodeOperationError(
				this.getNode(),
				`OpenCloud rejected the activity query for space ${spaceId}`,
				{
					description:
						"Check 'Space': pick the space from the list, or paste its ID (the drive ID, of the form storageId$spaceId).",
				},
			);
		}
		throw new NodeApiError(this.getNode(), error as JsonObject);
	}

	return (response.value ?? []).filter(
		(a): a is Activity =>
			typeof a.id === 'string' &&
			a.id !== '' &&
			!Number.isNaN(Date.parse(a.times?.recordedTime ?? '')),
	);
}

function advance(
	state: Required<Pick<PollState, 'cutoff' | 'seen'>>,
	activities: Activity[],
): void {
	const seen = { ...state.seen };
	let cutoff = Date.parse(state.cutoff);
	for (const activity of activities) {
		seen[activity.id] = activity.times.recordedTime;
		cutoff = Math.max(cutoff, Date.parse(activity.times.recordedTime) - LOOKBACK_MS);
	}
	// The cutoff has millisecond precision, recorded times have nanoseconds: an
	// activity in the cutoff's millisecond can still be after it on the server.
	for (const [id, recordedTime] of Object.entries(seen)) {
		if (Date.parse(recordedTime) < cutoff) delete seen[id];
	}
	state.cutoff = isoMillis(cutoff);
	state.seen = seen;
}

async function startBaseline(
	this: IPollFunctions,
	state: PollState,
	spaceId: string,
): Promise<void> {
	const [newest] = await fetchActivities.call(this, spaceId, ['sort:desc', 'limit:1']);
	const cutoff = newest
		? isoMillis(Date.parse(newest.times.recordedTime) - LOOKBACK_MS)
		: isoMillis(0);
	const present = newest ? await fetchActivities.call(this, spaceId, [after(cutoff)]) : [];
	const next = { cutoff, seen: {} };
	advance(next, present);
	state.spaceId = spaceId;
	state.cutoff = next.cutoff;
	state.seen = next.seen;
}

async function newestMatching(
	this: IPollFunctions,
	spaceId: string,
	matches: (activity: Activity) => boolean,
	filtered: boolean,
): Promise<Activity[]> {
	const pageSize = filtered ? MANUAL_PAGE_SIZE : MANUAL_LIMIT;
	const found = new Map<string, Activity>();
	let before: string | undefined;
	for (let page = 0; page < MANUAL_MAX_PAGES; page++) {
		const batch = await fetchActivities.call(this, spaceId, [
			'sort:desc',
			`limit:${pageSize}`,
			...(before ? [`mtime<"${before}"`] : []),
		]);
		for (const activity of batch.filter(matches)) found.set(activity.id, activity);
		if (batch.length < pageSize || found.size >= MANUAL_LIMIT) break;
		// The server orders by storage, not by time, and `mtime<` is exclusive
		// and has millisecond precision: page from the oldest time of the batch,
		// including its millisecond, and drop what was already found.
		const oldest = Math.min(...batch.map((a) => Date.parse(a.times.recordedTime)));
		const next = isoMillis(oldest + 1);
		if (next === before) break;
		before = next;
	}
	return [...found.values()]
		.sort((a, b) => Date.parse(b.times.recordedTime) - Date.parse(a.times.recordedTime))
		.slice(0, MANUAL_LIMIT);
}

export class OpenCloudTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'OpenCloud Trigger (Beta)',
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
				displayName:
					"Beta: this trigger polls the space's activity log, which OpenCloud builds for display, not for automation. It tells event types apart by the English wording of each activity, and relies on what OpenCloud records and how it pages the log. Any OpenCloud version may change these, and events may then be missed or get the wrong type. Don't build critical workflows on it.",
				name: 'betaNotice',
				type: 'notice',
				default: '',
			},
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
						placeholder: 'e.g. 6075b3aa-...$7cb63fc5-...',
					},
				],
			},
			{
				displayName: 'Events',
				name: 'events',
				type: 'multiOptions',
				default: [ANY_EVENT],
				description:
					"Which activity types to emit. 'Any Event' (or an empty list) emits every activity, including ones of unknown type (event 'other').",
				options: [
					{ name: 'Any Event', value: ANY_EVENT, description: 'Every activity in the space' },
					...ACTIVITY_TYPES.map((t) => ({ name: t.name, value: t.key })),
				],
			},
		],
		usableAsTool: true,
	};

	methods = {
		listSearch: {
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
				)) as DrivesResponse;
				const term = (filter ?? '').trim().toLowerCase();
				const results = (response.value ?? [])
					.filter((d) => d.driveType !== 'virtual' && d.driveType !== 'mountpoint')
					.filter((d) => d.id && (term === '' || (d.name ?? '').toLowerCase().includes(term)))
					.map((d) => ({ name: driveLabel(d), value: d.id as string }));
				return { results };
			},
		},
	};

	async poll(this: IPollFunctions): Promise<INodeExecutionData[][] | null> {
		const spaceId = String(
			this.getNodeParameter('spaceId', '', { extractValue: true }) ?? '',
		).trim();
		if (spaceId === '') {
			throw new NodeOperationError(this.getNode(), "The 'Space' parameter is empty", {
				description:
					'Pick a space from the list, or paste its ID (the drive ID, of the form storageId$spaceId).',
			});
		}
		if (/["\\]/.test(spaceId)) {
			throw new NodeOperationError(
				this.getNode(),
				`The 'Space' parameter contains an invalid ID: ${spaceId}`,
				{
					description:
						'A space ID (drive ID) has the form storageId$spaceId and contains no quotes or backslashes. Pick the space from the list, or paste its ID.',
				},
			);
		}
		const events = this.getNodeParameter('events', []) as Array<ActivityEvent | typeof ANY_EVENT>;
		const anyEvent = events.length === 0 || events.includes(ANY_EVENT);
		const matches = (activity: Activity): boolean => anyEvent || events.includes(eventOf(activity));

		if (this.getMode() === 'manual') {
			const newest = await newestMatching.call(this, spaceId, matches, !anyEvent);
			const items = newest.map((a) => toOutputItem(a, spaceId));
			return items.length ? [this.helpers.returnJsonArray(items)] : null;
		}

		const state = this.getWorkflowStaticData('node') as PollState & IDataObject;
		const activation = activationToken(this);
		const reactivated = this.getActivationMode() === 'activate' && state.activation !== activation;
		state.activation = activation;

		if (
			reactivated ||
			state.spaceId !== spaceId ||
			state.cutoff === undefined ||
			state.seen === undefined
		) {
			await startBaseline.call(this, state, spaceId);
			return null;
		}

		const recent = await fetchActivities.call(this, spaceId, [after(state.cutoff)]);
		const seen = state.seen;
		const fresh = recent.filter((a) => !Object.prototype.hasOwnProperty.call(seen, a.id));
		advance(state as Required<Pick<PollState, 'cutoff' | 'seen'>>, recent);

		const unknown = fresh.filter((a) => eventOf(a) === OTHER_EVENT);
		if (unknown.length > 0) {
			this.logger?.warn(
				`OpenCloud Trigger: ${unknown.length} new activities with an unknown message template. ` +
					'The activitylog templates may have changed upstream, or the server ignored Accept-Language: en.',
				{ messages: [...new Set(unknown.map((a) => a.template?.message ?? ''))] },
			);
		}

		const emit = fresh.filter(matches).map((a) => toOutputItem(a, spaceId));
		return emit.length ? [this.helpers.returnJsonArray(emit)] : null;
	}
}
