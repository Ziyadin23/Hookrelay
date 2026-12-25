export class LivenessResponse {
  status: 'ok';
}

export class ReadinessChecksResponse {
  database: 'up' | 'down';
  redis: 'up' | 'down';
}

export class ReadinessResponse {
  /** `degraded`: Redis is unreachable. Events are still accepted. */
  status: 'ok' | 'degraded';
  checks: ReadinessChecksResponse;
}

/** The 503 of the readiness check. */
export class NotReadyResponse {
  status: 'error' | 'shutting_down';
  /** Absent while shutting down. */
  checks?: ReadinessChecksResponse;
}
