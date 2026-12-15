export type CampusTask = {
  id: string;
  label: string;
  place: string;
  service: number;
  opens: number;
  closes: number;
  queue: number;
  queueBuckets?: { normal: number; lunch: number; evening: number };
  required: boolean;
  priority: number;
  kind?: 'errand' | 'learning';
};

export type CampusSnapshot = {
  start: string;
  goal: string;
  now: number;
  deadline: number;
  class_time?: number;
  buffer?: number;
  edges: [string, string, number][];
  base_edges?: [string, string, number][];
  tasks: CampusTask[];
};

export type PlannedStop = {
  id: string;
  place: string;
  arrival: number;
  begin: number;
  end: number;
};

export type RoutePlan = {
  status: 'ok' | 'handoff';
  reason: string;
  stops: PlannedStop[];
  arrival: number | null;
  skipped: string[];
  advice: string[];
};

export type RouteSegment = {
  kind: 'walk' | 'wait' | 'queue' | 'learning' | 'errand' | 'buffer';
  title: string;
  place: string;
  start: number;
  end: number;
  minutes: number;
};

export type RouteMetrics = {
  estimated_arrival: number | null;
  latest_arrival: number;
  adjustable_minutes: number | null;
  actual_class_early_minutes: number | null;
  required_lead_minutes: number;
};
