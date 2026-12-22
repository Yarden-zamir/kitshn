// K-1811 to K-1822: backups of Compose cards and of the Durable Object. Shared by the Worker, the map and the daemon.

export const BACKUP_LIMIT_BYTES = 8 * 1000 ** 3;
/** K-1817 */
export const BACKUP_POLICY = ["--keep-daily", "7", "--keep-weekly", "4", "--keep-monthly", "3"] as const;

/** K-1813: restic writes packs of at most this many MiB, under the 100 MB request body limit. */
export const PACK_MIB = 32;
