import type { InstallerPackageType } from '@ergosphere-it/protocol'
import type { AppUpdater, CancellationToken, ProgressInfo } from 'electron-updater'

import type { ElectronUpdaterInstaller } from './installer'

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { platform, resourcesPath } from 'node:process'

export type { ElectronUpdaterInstaller, InstallerFile, InstallerProgress } from './installer'

/**
 * Wraps electron-updater as the installer of the app.
 *
 * Without an argument, it creates its own electron-updater instance, so the `autoUpdater` of the app keeps its own
 * feed and settings. It sets the feed to the generic feed of each installer release, and turns off automatic download
 * and install, because the launcher decides when to download and when to install.
 *
 * The launcher also decides which installer is newer, by the release ID of the signed manifest. So electron-updater
 * takes an installer with a lower version too, for example `0.13.1-dev.900` after `0.13.1-nightly.20`. electron-updater
 * still skips an installer with the same version as the app, so each installer release needs a version of its own.
 */
export async function createElectronUpdaterInstaller(updater?: AppUpdater): Promise<ElectronUpdaterInstaller> {
  const instance = updater ?? await createUpdaterInstance()
  // The launcher owns the schedule, so electron-updater never downloads or installs by itself.
  instance.autoDownload = false
  instance.autoInstallOnAppQuit = false
  // The release ID of the signed manifest orders installers, not the version.
  instance.allowDowngrade = true

  return {
    discard() {
      instance.autoInstallOnAppQuit = false
    },
    async download(update, onProgress, signal) {
      signal?.throwIfAborted()
      instance.autoInstallOnAppQuit = false
      instance.setFeedURL({ provider: 'generic', url: update.updaterFeedUrl })

      let cancellationToken: CancellationToken | undefined
      const onAbort = () => cancellationToken?.cancel()
      signal?.addEventListener('abort', onAbort, { once: true })

      const listener = (info: ProgressInfo) => {
        if (!signal?.aborted)
          onProgress({ phase: 'download', totalBytes: info.total, transferredBytes: info.transferred })
      }
      instance.on('download-progress', listener)
      try {
        const result = await instance.checkForUpdates()
        signal?.throwIfAborted()
        if (!result?.isUpdateAvailable)
          throw new Error(`electron-updater finds no update at ${update.updaterFeedUrl}. The installer version must not be the version of this app.`)
        if (result.updateInfo.version !== update.version)
          throw new Error(`The feed at ${update.updaterFeedUrl} offers ${result.updateInfo.version}, and the installer manifest says ${update.version}.`)

        cancellationToken = result.cancellationToken
        if (signal?.aborted) {
          cancellationToken?.cancel()
          signal.throwIfAborted()
        }

        const [file] = await instance.downloadUpdate(cancellationToken)
        signal?.throwIfAborted()
        if (!file)
          throw new Error(`electron-updater downloaded no file from ${update.updaterFeedUrl}.`)

        return file
      }
      finally {
        signal?.removeEventListener('abort', onAbort)
        instance.removeListener('download-progress', listener)
      }
    },
    format: 'electron-updater',
    install() {
      instance.quitAndInstall()
    },
    installOnQuit() {
      // The launcher calls it only after the file matched the signed manifest.
      instance.autoInstallOnAppQuit = true
    },
    packageType: linuxPackageType(),
  }
}

/**
 * The Linux package that the app came in, as `autoUpdater` of electron-updater tells it: electron-builder writes
 * `package-type` into the resources of deb, rpm, and pacman packages, and an app without it is an AppImage. Undefined
 * on macOS and Windows.
 */
export function linuxPackageType(): InstallerPackageType | undefined {
  if (platform !== 'linux')
    return undefined

  const identity = join(resourcesPath ?? '', 'package-type')
  const type = existsSync(identity) ? readFileSync(identity, 'utf8').trim() : undefined

  return type === 'deb' || type === 'rpm' || type === 'pacman' ? type : 'appimage'
}

/** Creates the electron-updater instance for this platform, as `autoUpdater` of electron-updater does. */
async function createUpdaterInstance(): Promise<AppUpdater> {
  const updaters = await import('electron-updater')
  if (platform === 'win32')
    return new updaters.NsisUpdater()
  if (platform === 'darwin')
    return new updaters.MacUpdater()

  switch (linuxPackageType()) {
    case 'deb':
      return new updaters.DebUpdater()
    case 'pacman':
      return new updaters.PacmanUpdater()
    case 'rpm':
      return new updaters.RpmUpdater()
    default:
      return new updaters.AppImageUpdater()
  }
}
