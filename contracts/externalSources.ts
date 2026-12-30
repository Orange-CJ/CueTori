import type { OperatorDiagnostics } from './diagnostics'

// Operator HTTP diagnostics only. Each row represents a configured external input. Adapter connectivity is unknown.
export const maxExternalSources = 32
export const externalRejections = [400, 403, 413, 415, 422, 429, 503] as const
export type ExternalRejection = typeof externalRejections[number]
export interface ExternalSourceStatus {
  source: string
  lastAcceptedAt: number | null
  lastRejected: { status: ExternalRejection; at: number } | null
}

export type HttpDiagnostics = OperatorDiagnostics & { externalSources?: ExternalSourceStatus[] }
