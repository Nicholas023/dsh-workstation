import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BackupService } from '../src/host/backup.ts'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('workstation backups', () => {
  it('backs up task books and attachments from sandbox metadata', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ws-backup-'))
    roots.push(root)
    const dataDir = join(root, 'data', 'workstation')
    const metadataDir = join(root, 'sandbox', '.dsh-workstation')
    const taskDir = join(metadataDir, 'tasks')
    const attachments = join(taskDir, 'attachments', 'TASK-0001')
    mkdirSync(dataDir, { recursive: true })
    mkdirSync(attachments, { recursive: true })
    writeFileSync(join(taskDir, 'TASK-0001-plan.md'), '# Plan\n')
    writeFileSync(join(attachments, 'evidence.txt'), 'evidence\n')
    writeFileSync(join(dataDir, 'settings.json'), '{}')
    const db = new DatabaseSync(join(dataDir, 'workstation.sqlite'))
    db.exec("CREATE TABLE marker (value TEXT); INSERT INTO marker VALUES ('backup')")
    db.close()

    const result = await new BackupService(dataDir, metadataDir).create()

    expect(readFileSync(join(result.path, 'tasks', 'TASK-0001-plan.md'), 'utf8')).toBe('# Plan\n')
    expect(readFileSync(join(result.path, 'tasks', 'attachments', 'TASK-0001', 'evidence.txt'), 'utf8')).toBe('evidence\n')
    expect(result.files).toContain('workstation.sqlite')
    expect(result.files).toContain('settings.json')
  })
})
