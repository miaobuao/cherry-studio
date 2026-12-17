import { application } from '@application'
import { runManualBackup } from '@main/services/backupNotifications'
import { legacyBackupManager } from '@main/services/LegacyBackupManager'
import {
  getDirectoryContents,
  getNutstoreAccount,
  getNutstoreWebdavConfig,
  signInToNutstore,
  signOutOfNutstore
} from '@main/services/nutstore/NutstoreService'
import type { nutstoreRequestSchemas } from '@shared/ipc/schemas/nutstore'
import type { IpcHandlersFor } from '@shared/ipc/types'

export const nutstoreHandlers: IpcHandlersFor<typeof nutstoreRequestSchemas> = {
  'nutstore.sign_in': () => signInToNutstore(),
  'nutstore.sign_out': () => signOutOfNutstore(),
  'nutstore.get_account': async () => getNutstoreAccount(),
  'nutstore.check_connection': () =>
    legacyBackupManager.checkConnection(null, { ...getNutstoreWebdavConfig(), webdavPath: '/' }),
  'nutstore.back_up': async (fileName) => {
    const preferences = application.get('PreferenceService')
    const { result, cleanupError } = await runManualBackup(() =>
      legacyBackupManager.backupToWebdav(null, {
        ...getNutstoreWebdavConfig(),
        fileName,
        maxBackups: preferences.get('data.backup.nutstore.max_backups'),
        skipBackupFile: preferences.get('data.backup.nutstore.skip_backup_file')
      })
    )
    return { result, cleanupFailed: cleanupError !== null }
  },
  'nutstore.restore': (fileName) =>
    legacyBackupManager.restoreFromWebdav(null, { ...getNutstoreWebdavConfig(), fileName }),
  'nutstore.list_backups': () => legacyBackupManager.listWebdavFiles(null, getNutstoreWebdavConfig()),
  'nutstore.delete_backup': async (fileName) => {
    await legacyBackupManager.deleteWebdavFile(null, fileName, getNutstoreWebdavConfig())
  },
  'nutstore.create_directory': async (path) => {
    await legacyBackupManager.createDirectory(null, getNutstoreWebdavConfig(), path)
  },
  'nutstore.get_directory_contents': async (path) => {
    const { webdavUser, webdavPass } = getNutstoreWebdavConfig()
    return getDirectoryContents(Buffer.from(`${webdavUser}:${webdavPass}`).toString('base64'), path)
  }
}
