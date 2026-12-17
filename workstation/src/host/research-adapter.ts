/**
 * Pure boundary between the generic research host and the first adapter:
 * KV Cache layer sensitivity. The adapter reads the project-owned plan,
 * manifest and result files; it never writes into the research directory.
 *
 * Implemented by `research-kv.ts`. Kept separate so a new experiment can
 * register another adapter without changing the batch ledger, authorization,
 * reporting, or UI.
 */
import type { ResearchActionName, ResearchAnomaly, ResearchSubtaskName } from '../shared/research.ts'

export interface KvExpectedSubtask {
  readonly name: ResearchSubtaskName
  readonly action: 'stage1' | 'stage2'
  readonly kind: 'natural' | 'retrieval'
  readonly conditions: readonly string[]
  readonly variants: number
  readonly itemIds: readonly string[]
  readonly rowsPerItem: number
  readonly expectedRows: number
}

export interface KvTotals { readonly expectedItems: number; readonly expectedRows: number }

/** Plan-derived, deterministic subset of the scientific plan. Stored per batch. */
export interface KvDerived {
  readonly schemaVersion: 1
  readonly pilotItem: string
  readonly subtasks: Readonly<Record<ResearchSubtaskName, KvExpectedSubtask>>
  readonly totals: Readonly<Record<'pilot' | 'stage1' | 'stage2' | 'all', KvTotals>>
}

export interface KvExpectedIdentity {
  readonly model: string
  readonly revision: string
  readonly dtype: string
  readonly split: string
  readonly seed?: number
  readonly datasetSha256: string
  readonly implementation: Readonly<Record<string, string>>
}

export interface KvArtifact {
  readonly path: string
  readonly present: boolean
  readonly sha256?: string
  readonly size?: number
}

export interface KvMarker {
  readonly present: boolean
  readonly action?: string
  readonly attemptId?: string
  readonly status?: string
  readonly finishedAt?: string
  readonly exitCode?: number
  readonly itemCount?: number
  readonly rowCount?: number
  readonly sha256?: string
}

export interface KvSubtaskScan {
  readonly verifiedItems: number
  readonly verifiedRows: number
  readonly verifiedIds: readonly string[]
  readonly missingIds: readonly string[]
  readonly anomalies: readonly ResearchAnomaly[]
  readonly evidencePaths: readonly string[]
  readonly lastProgressAt?: string
  readonly artifacts: readonly KvArtifact[]
}

export interface KvScan {
  readonly subtasks: Readonly<Record<ResearchSubtaskName, KvSubtaskScan>>
  /** Cross-item anomalies (duplicate keys across files, unexpected files). */
  readonly crossAnomalies: readonly ResearchAnomaly[]
  readonly run: {
    readonly present: boolean
    readonly identity?: {
      readonly model?: string
      readonly revision?: string
      readonly dtype?: string
      readonly split?: string
      readonly dataset?: string
      readonly seed?: number
      readonly implementation?: Record<string, string>
    }
    readonly anomalies: readonly ResearchAnomaly[]
    readonly sha256?: string
  }
  readonly consistency: {
    readonly present: boolean
    readonly ok?: boolean
    readonly anomalies: readonly ResearchAnomaly[]
    readonly sha256?: string
  }
  readonly markers: Readonly<Record<ResearchActionName, KvMarker>>
}

/** Validate the plan/manifest pair. Throws an Error with a stable message on an unusable plan. */
export type DeriveKvPlan = (plan: unknown, manifest: unknown, manifestSha256: string) => KvDerived

/** Read-only scan. It must never write, rename, delete, or normalize source files. */
export type ScanKvResults = (runDir: string, derived: KvDerived, expected: KvExpectedIdentity) => KvScan
