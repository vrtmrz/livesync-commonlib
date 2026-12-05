import { readCouchDBMetadataChunkReferences } from "../replication/couchdb/GC/deviceAgreementAuthority.ts";
import { inspectChunkCandidates as inspectCandidates, type ChunkCandidateOptions } from "./chunkCandidates.ts";

export { analyseDatabaseUsage } from "./usage.ts";
export type {
    DatabaseUsageSource,
    DatabaseUsageResult,
    DatabaseUsageRow,
    DatabaseUsageProgress,
    DatabaseUsageError,
} from "./usage.ts";
export { analyseDatabaseIntegrity } from "./integrity.ts";
/** Inspect candidates recognising the shared CouchDB control document in either replica. */
export function inspectChunkCandidates(options: ChunkCandidateOptions) {
    return inspectCandidates(options, readCouchDBMetadataChunkReferences);
}
export type {
    ChunkCandidateOptions,
    ChunkCandidateResult,
    ChunkCandidateIssue,
    ChunkCandidateParticipant,
    ChunkCandidateFileEvidence,
} from "./chunkCandidates.ts";
export { createLocalDiagnosticSource } from "./local.ts";
export { createCouchDBDiagnosticSource } from "./couchdb.ts";
export type { CouchDBDiagnosticSourceOptions } from "./couchdb.ts";
export {
    createDiagnosticNameMapper,
    parseDiagnosticPathToken,
    projectIntegrityReport,
    projectUsageReport,
    formatDiagnosticJSON,
    formatIntegrityMarkdown,
    formatUsageTSV,
} from "./reports.ts";
export type {
    DiagnosticNameMapper,
    DiagnosticReportVersions,
    ProjectedDiagnosticReport,
    ProjectedDatabaseIntegrityReport,
    ProjectedDatabaseUsageReport,
} from "./reports.ts";
export { DiagnosticReadError } from "./types.ts";
export type {
    DiagnosticStatus,
    DiagnosticNameMode,
    DiagnosticSourceName,
    DiagnosticReason,
    DiagnosticReadOptions,
    DiagnosticDocumentReadResult,
    DiagnosticRevisionRequest,
    DiagnosticRevisionReadResult,
    DiagnosticDatabaseSource,
    DiagnosticDocumentLeaves,
    DiagnosticError,
    DiagnosticContent,
    DiagnosticCoverage,
    DiagnosticObservation,
    DiagnosticPathEquivalenceGroup,
    DiagnosticIdentitySettings,
    DatabaseIntegrityResult,
    DatabaseIntegrityOptions,
    DatabaseIntegrityProgress,
    DatabaseIntegrityLog,
} from "./types.ts";
