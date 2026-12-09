// K-1811 to K-1822: backups of Compose cards and of the Durable Object. Shared by the Worker, the map and the daemon.

/** K-1817: what the daemon reports at the end of a backup job. */
export interface BackupReport {
  readonly run: string;
  readonly bytes: number;
  readonly added: number;
  /** K-1820: the volumes and the data folder of the run, which a restore needs to find again. */
  readonly sources: ReadonlyArray<string>;
  /** K-1817: the runs that the repository holds after the retention; absent on the first step of a restore. */
  readonly kept?: ReadonlyArray<string>;
  /** K-1816: how long the app was paused, in milliseconds. */
  readonly pauseMs: number;
}

export const BACKUP_LIMIT_BYTES = 8 * 1000 ** 3;
/** K-1817 */
export const BACKUP_POLICY = ["--keep-daily", "7", "--keep-weekly", "4", "--keep-monthly", "3"] as const;

/** K-1813: restic writes packs of at most this many MiB, under the 100 MB request body limit. */
export const PACK_MIB = 32;
