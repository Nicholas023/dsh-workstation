/**
 * Backup of the workbench data directory.
 *
 * One backup captures the three artifacts a restore needs — `tasks/`,
 * `settings.json`, and `workstation.sqlite` — into
 * `<dataDir>/backups/<yyyyMMdd-HHmmss>/`. The database is never copied as a
 * file: the ledger runs in WAL mode, so a plain file copy can miss
 * transactions that still live in the write-ahead log. `VACUUM INTO` writes one
 * consistent, checkpointed database file instead.
 *
 * @module dsh-workstation/host/backup
 */
import { existsSync } from 'node:fs'
import { copyFile, cp, mkdir, readdir, rename, rm } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** Directory holding every backup, relative to the data directory. */
const BACKUP_DIR = 'backups'

/** Task book directory (recursive copy). */
const TASKS_DIR = 'tasks'

/** Settings document (single-file copy). */
const SETTINGS_FILE = 'settings.json'

/** Ledger database (snapshot copy). */
const DATABASE_FILE = 'workstation.sqlite'

/** One completed backup, as `POST /workstation/api/backup` answers it. */
export interface BackupResult {
  /** Marks a completed backup; a failure is a thrown error instead. */
  readonly ok: true
  /** Absolute path of the timestamped directory the backup was written to. */
  readonly path: string
  /**
   * Every written file, relative to {@link BackupResult.path}, with `/`
   * separators. Sources that do not exist yet (a fresh data directory has no
   * settings document) are not part of the backup and are not listed.
   */
  readonly files: readonly string[]
}

/**
 * Writer of timestamped data-directory backups.
 *
 * The copy is built in a staging directory and renamed into place at the end,
 * so a directory that carries a timestamp is always complete: a failure leaves
 * no half-written backup that looks restorable.
 */
export class BackupService {
  private readonly dataDir: string
  private readonly metadataDir: string
  /** True while one backup runs; a second VACUUM over the same ledger is refused. */
  private running = false

  /**
   * @param dataDir - absolute data directory holding `settings.json`,
   * and `workstation.sqlite`.
   * @param metadataDir - sandbox metadata directory; defaults to `dataDir` in legacy layouts.
   */
  constructor(dataDir: string, metadataDir = dataDir) {
    this.dataDir = dataDir
    this.metadataDir = metadataDir
  }

  /**
   * Create one backup.
   *
   * @returns the completed backup directory and its files.
   * @throws when a backup is already running, when the ledger cannot be
   * snapshotted, or when a copy or rename fails. The staging directory is
   * removed before the error leaves this method.
   */
  async create(): Promise<BackupResult> {
    if (this.running) throw new Error('备份正在进行中，请稍后再试')
    this.running = true
    const stamp = timestampOf(new Date())
    const root = join(this.dataDir, BACKUP_DIR)
    const staging = join(root, `.partial-${stamp}-${String(process.pid)}`)
    try {
      await mkdir(staging, { recursive: true })
      await this.copyTasks(staging)
      await this.copySettings(staging)
      this.copyDatabase(staging)
      const target = this.allocate(root, stamp)
      await rename(staging, target)
      return { ok: true, path: target, files: await listFiles(target) }
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => {
        // 清理失败不改变失败结论：暂存目录不会被当成可用备份，也不会被下一次备份复用。
      })
      throw error
    } finally {
      this.running = false
    }
  }

  /**
   * Copy the task books, attachments, and other task files recursively.
   *
   * A data directory that has never held a task has no `tasks/` tree, which is
   * an empty backup of that artifact rather than a failure.
   * @param staging - directory the backup is being assembled in.
   */
  private async copyTasks(staging: string): Promise<void> {
    const source = join(this.metadataDir, TASKS_DIR)
    if (!existsSync(source)) return
    await cp(source, join(staging, TASKS_DIR), { recursive: true, force: true })
  }

  /**
   * Copy the settings document.
   *
   * The file only exists once the user has saved settings; until then the
   * workbench runs on code defaults, and the backup simply has no document.
   * @param staging - directory the backup is being assembled in.
   */
  private async copySettings(staging: string): Promise<void> {
    const source = join(this.dataDir, SETTINGS_FILE)
    if (!existsSync(source)) return
    await copyFile(source, join(staging, SETTINGS_FILE))
  }

  /**
   * Snapshot the ledger with `VACUUM INTO`.
   *
   * The ledger is open in WAL mode by the live process, so copying
   * `workstation.sqlite` alone can drop committed transactions that have not
   * been checkpointed. `VACUUM INTO` opens its own read transaction and writes
   * one self-contained database file, which is also the only way to get a
   * consistent copy while the workbench keeps serving requests.
   * @param staging - directory the backup is being assembled in.
   */
  private copyDatabase(staging: string): void {
    const source = join(this.dataDir, DATABASE_FILE)
    if (!existsSync(source)) return
    const target = join(staging, DATABASE_FILE)
    const db = new DatabaseSync(source)
    try {
      // A checkpoint or another writer can hold the database briefly; waiting a
      // few seconds is preferred over failing a backup the user asked for.
      db.exec('PRAGMA busy_timeout = 5000')
      db.exec(`VACUUM INTO ${sqlString(target)}`)
    } finally {
      db.close()
    }
  }

  /**
   * Pick the directory name a finished backup is renamed to.
   *
   * One backup per second is the normal case; the numeric suffix covers a
   * second backup requested inside the same second.
   * @param root - directory holding every backup.
   * @param stamp - `yyyyMMdd-HHmmss` of this backup.
   * @returns an absolute path that does not exist yet.
   */
  private allocate(root: string, stamp: string): string {
    for (let suffix = 1; suffix <= 1000; suffix += 1) {
      const candidate = join(root, suffix === 1 ? stamp : `${stamp}-${String(suffix)}`)
      if (!existsSync(candidate)) return candidate
    }
    throw new Error(`无法分配备份目录：${root}`)
  }
}

/**
 * List every file below `root`, relative to it and with `/` separators.
 * @param root - completed backup directory.
 * @returns file paths, sorted for a stable response.
 */
async function listFiles(root: string): Promise<readonly string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  const files: string[] = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    files.push(relative(root, join(entry.parentPath, entry.name)).split(sep).join('/'))
  }
  return files.sort()
}

/**
 * Format one instant as a local `yyyyMMdd-HHmmss` stamp.
 *
 * Local time is deliberate: the directory name is what a human reads when
 * restoring, so it must match the clock on the machine.
 * @param at - instant to format.
 * @returns the timestamp directory name.
 */
function timestampOf(at: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  const date = `${String(at.getFullYear())}${pad(at.getMonth() + 1)}${pad(at.getDate())}`
  const time = `${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`
  return `${date}-${time}`
}

/**
 * Quote a path as a SQLite string literal.
 *
 * `VACUUM INTO` takes a literal, not a bound parameter, so the path is embedded
 * in the statement; doubling single quotes is SQLite's own escape rule.
 * @param value - path to embed.
 * @returns the value as a quoted literal.
 */
function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}
