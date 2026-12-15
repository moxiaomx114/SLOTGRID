import type {
  CampusProfileV2,
  CredentialKind,
  EventCategory,
  EventPriority,
  L3AtomicMemory,
} from './contracts.ts';
import { calibrateEstimationMinutes, isValidDeadline, type EstimatedEvent } from './planner-v2.ts';

export type EventEstimatorResponse = {
  nodeId?: string | null;
  title?: string;
  category?: EventCategory;
  durationMin?: number;
  priority?: EventPriority;
  placeName?: string;
  deadlineText?: string | null;
  deadlineIso?: string | null;
  fixedStartMin?: number | null;
  fixedEndMin?: number | null;
  credentialKind?: CredentialKind;
  credentialCode?: string | null;
  credentialNote?: string;
  tags?: string[];
};

function normalizeBuildingLabel(value: string): string {
  return value.replace(/[-\s]/g, '').toLocaleLowerCase();
}

export function mergeEstimatorResult(
  response: EventEstimatorResponse,
  localEvent: EstimatedEvent,
  campus: string | CampusProfileV2,
  memories: readonly L3AtomicMemory[],
): EstimatedEvent {
  const categories: EventCategory[] = ['cycle', 'ddl', 'fixed', 'habit', 'errand'];
  const priorities: EventPriority[] = ['HIGH', 'MID', 'LOW'];
  const category = categories.includes(response.category as EventCategory) ? response.category! : localEvent.category;
  const priority = priorities.includes(response.priority as EventPriority) ? response.priority! : localEvent.priority;
  const durationMin = Number.isFinite(response.durationMin)
    ? calibrateEstimationMinutes(response.durationMin!, category, memories) : localEvent.durationMin;
  const placeName = typeof response.placeName === 'string' ? response.placeName.trim() : localEvent.placeName;
  const nodes = typeof campus === 'string' ? [] : campus.nodes;
  const requestedNodeId = normalizeBuildingLabel(String(response.nodeId ?? ''));
  const requestedPlace = normalizeBuildingLabel(placeName);
  const matchedNode = nodes.find((node) => (requestedNodeId
    && [node.id, node.code].some((label) => normalizeBuildingLabel(label) === requestedNodeId))
    || (requestedPlace && normalizeBuildingLabel(node.code) === requestedPlace)
    || [node.name, ...node.aliases].some((label) => {
      const normalized = normalizeBuildingLabel(label);
      return Boolean(requestedPlace && normalized) && (
        normalized === requestedPlace
        || normalized.startsWith(requestedPlace)
        || requestedPlace.startsWith(normalized)
        || (requestedPlace.length >= 2 && normalized.includes(requestedPlace))
      );
    }));
  const tags = Array.isArray(response.tags) ? response.tags.filter((tag): tag is string => typeof tag === 'string')
    .map((tag) => tag.trim().slice(0, 40)).filter(Boolean).slice(0, 12) : localEvent.tags;
  const start = response.fixedStartMin;
  const end = response.fixedEndMin;
  const validWindow = typeof start === 'number' && typeof end === 'number'
    && Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end <= 1440 && end > start;
  return {
    ...localEvent,
    title: typeof response.title === 'string' && response.title.trim() ? response.title.trim().slice(0, 100) : localEvent.title,
    category,
    durationMin,
    priority,
    nodeId: matchedNode?.id ?? (placeName === localEvent.placeName ? localEvent.nodeId : null),
    placeName,
    deadlineText: typeof response.deadlineText === 'string' ? response.deadlineText : localEvent.deadlineText,
    deadlineIso: isValidDeadline(response.deadlineIso) ? response.deadlineIso : localEvent.deadlineIso,
    fixedStartMin: category === 'fixed' ? (validWindow ? start : localEvent.fixedStartMin) : null,
    fixedEndMin: category === 'fixed' ? (validWindow ? end : localEvent.fixedEndMin) : null,
    credential: localEvent.credential,
    tags: tags.length ? tags : localEvent.tags,
  };
}
