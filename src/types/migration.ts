/**
 * Shared types for the One-Click Postman Migration engine and wizard UI.
 */

import type {
  Collection,
  EnvVariable,
  Environment,
  HistoryEntry,
  StoredHistoryEntry,
} from "./models";

export type MigrationSourceKind = "local-auto" | "files" | "paste";
export type MigrationConflictStrategy = "skip" | "overwrite" | "keep-both";

export interface LocalPostmanBackupInfo {
  id: string;
  path: string;
  filename: string;
  sizeBytes: number;
  mtimeMs: number;
  directory: string;
}

export interface LocalPostmanDetectionResult {
  status: "found" | "not_found" | "unavailable";
  platform: string;
  searchedDirs: string[];
  backups: LocalPostmanBackupInfo[];
  message?: string;
}

export interface MigrationSourceInput {
  name: string;
  content: string | Uint8Array;
}

export interface ScannedCollectionItem {
  scanId: string;
  sourceName: string;
  format: "v2.1" | "v2.0" | "v1";
  collection: Collection;
  folderCount: number;
  requestCount: number;
  variableCount: number;
  hasScripts: boolean;
}

export interface ScannedEnvironmentItem {
  scanId: string;
  sourceName: string;
  environment: Environment;
  variableCount: number;
}

export interface MigrationWarning {
  sourceName: string;
  scope: "source" | "collection" | "environment" | "globals" | "history";
  message: string;
}

export interface PostmanMigrationScanResult {
  sourceLabels: string[];
  collections: ScannedCollectionItem[];
  environments: ScannedEnvironmentItem[];
  globals: EnvVariable[];
  history: HistoryEntry[];
  warnings: MigrationWarning[];
}

export interface MigrationSelection {
  collectionScanIds: string[];
  environmentScanIds: string[];
  includeGlobals: boolean;
  includeHistory: boolean;
}

export interface MigrationOptions {
  conflictStrategy: MigrationConflictStrategy;
  preserveFolderHierarchy: boolean;
  activateFirstImportedEnv: boolean;
}

export interface MigrationItemOutcome {
  kind: "collection" | "environment" | "globals" | "history";
  name: string;
  action: "imported" | "overwritten" | "renamed" | "skipped";
  detail?: string;
}

export interface MigrationReport {
  collections: {
    imported: number;
    overwritten: number;
    renamed: number;
    skipped: number;
  };
  environments: {
    imported: number;
    overwritten: number;
    renamed: number;
    skipped: number;
  };
  globals: {
    imported: number;
    overwritten: number;
    skipped: number;
  };
  history: {
    imported: number;
    skipped: number;
  };
  totalRequestsImported: number;
  totalFoldersImported: number;
  totalVariablesImported: number;
  activatedEnvName: string | null;
  warnings: MigrationWarning[];
  outcomes: MigrationItemOutcome[];
}

export interface MigrationExecutionResult {
  nextCollections: Collection[];
  nextEnvironments: Environment[];
  nextGlobals: EnvVariable[];
  /** Imported entries with their requests, then the existing ones as they came (summaries). */
  nextHistory: StoredHistoryEntry[];
  nextActiveEnvId: string | null;
  report: MigrationReport;
}
