import type {
  AppUpdate,
  ShellInfo,
  UpdateCheckOptions,
  UpdateProgress,
} from "nsh/updater";
import type { StoreAdapter } from "../types/contracts";

export type UpdateChannel = "stable" | "beta";

export type UpdateStatus =
  | "idle"
  | "checking"
  | "up-to-date"
  | "dev-mode"
  | "available"
  | "downloading"
  | "downloaded"
  | "scheduled-on-quit"
  | "installing"
  | "error";

export interface UpdatePreferences {
  channel: UpdateChannel;
  autoCheckOnStartup: boolean;
  skippedVersion: string | null;
}

export interface DownloadProgressState {
  received: number;
  total: number | null;
  percent: number | null;
}

export interface UpdaterBridge {
  checkForUpdate(options?: UpdateCheckOptions | null): Promise<AppUpdate | null>;
  downloadUpdate(
    onProgress?: ((progress: UpdateProgress) => void) | null,
  ): Promise<void>;
  installAndRestart(): Promise<void>;
  installOnQuit(): Promise<void>;
  shellInfo(): ShellInfo;
  openUrl(url: string): Promise<void>;
}

export interface UpdaterStoreOptions {
  bridge?: UpdaterBridge;
  storeAdapter?: StoreAdapter;
  /** Delay in ms before executing startup quiet check (default: 2500). */
  startupDelayMs?: number;
  /** Skip async preference hydration on startup (default: false). */
  skipHydration?: boolean;
  /** Optional notification callback (e.g., workspace toast banner). */
  onNotify?: (text: string, kind?: "info" | "success" | "error") => void;
}

export interface UpdaterStore {
  // Reactive state accessors
  ready(): boolean;
  modalOpen(): boolean;
  channel(): UpdateChannel;
  autoCheckOnStartup(): boolean;
  skippedVersion(): string | null;
  status(): UpdateStatus;
  availableUpdate(): AppUpdate | null;
  downloadProgress(): DownloadProgressState | null;
  errorMessage(): string | null;
  lastCheckedAt(): number | null;
  shell(): ShellInfo;
  isPackaged(): boolean;
  currentVersionLabel(): string;
  hasActionableUpdate(): boolean;
  busy(): boolean;

  // Actions
  openModal(): void;
  closeModal(): void;
  setChannel(channel: UpdateChannel): void;
  setAutoCheckOnStartup(enabled: boolean): void;
  checkForUpdates(options?: { quiet?: boolean }): Promise<AppUpdate | null>;
  downloadAvailableUpdate(): Promise<boolean>;
  installAndRestartNow(): Promise<boolean>;
  scheduleInstallOnQuit(): Promise<boolean>;
  skipAvailableVersion(): void;
  openDownloadUrl(): Promise<void>;
  openReleasesPage(): Promise<void>;
  runStartupCheck(): Promise<void>;
  waitUntilReady(): Promise<void>;
}
