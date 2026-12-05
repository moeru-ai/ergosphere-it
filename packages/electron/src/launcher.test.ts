import type { Fetch } from '@ergosphere-it/client'
import type { SigningKey, TrustedKey } from '@ergosphere-it/protocol'

import type { ElectronUpdaterInstaller } from './installer'
import type { UpdaterStatus } from './status'

import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { createKeyPair } from '@ergosphere-it/protocol'
import { buildBundleRelease, buildChannelFile, buildInstallerRelease } from '@ergosphere-it/publish'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    exit: vi.fn(),
    getName: () => 'TestApp',
    getPath: () => tmpdir(),
    getVersion: () => '0.1.0',
    isReady: () => false,
    relaunch: vi.fn(),
    releaseSingleInstanceLock: vi.fn(),
    requestSingleInstanceLock: () => true,
    // Keep automatic checks dormant so unit tests drive checks directly.
    whenReady: () => new Promise<void>(() => {}),
  },
  BrowserWindow: {
    getAllWindows: () => [],
  },
}))

const { readRuntime } = await import('./global')
const { startLauncher } = await import('./launcher')

interface FeedFixture {
  fetch: Fetch
  files: Map<string, Uint8Array>
  publishBundle: (channel: string, releaseId: number, version: string, content: string) => Promise<void>
  publishChannel: (channel: string, input: { bundle?: { releaseId: number }, installer?: { releaseId: number } }) => Promise<void>
  publishInstaller: (channel: string, releaseId: number, version: string, fileBytes: Uint8Array) => Promise<void>
  signingKey: SigningKey
  trustedKey: TrustedKey
}

async function createFeed(): Promise<FeedFixture> {
  const { signingKey, trustedKey } = await createKeyPair()
  const files = new Map<string, Uint8Array>()
  const encoder = new TextEncoder()
  const feedUrl = 'https://updates.test'

  const publishChannel: FeedFixture['publishChannel'] = async (channel, input) => {
    const channelFile = await buildChannelFile({
      bundle: input.bundle,
      channel,
      installer: input.installer,
      product: 'airi',
      signingKey,
    })
    for (const file of channelFile.files)
      files.set(`/${file.key}`, file.bytes)
  }

  const publishBundle: FeedFixture['publishBundle'] = async (channel, releaseId, version, content) => {
    const release = await buildBundleRelease({
      components: [
        { dir: 'main', entry: 'main/index.mjs', type: 'electron-main' },
        { dir: 'renderer', type: 'web' },
      ],
      files: [
        { bytes: encoder.encode('export {}\n'), path: 'main/index.mjs' },
        { bytes: encoder.encode(content), path: 'renderer/app.js' },
      ],
      host: 'electron',
      nativeVersion: { max: 3, min: 1 },
      platform: 'darwin-arm64',
      product: 'airi',
      releaseId,
      signingKey,
      version,
    })
    for (const file of [...release.objectFiles, ...release.manifestFiles])
      files.set(`/${file.key}`, file.bytes)
    await publishChannel(channel, { bundle: { releaseId } })
  }

  const publishInstaller: FeedFixture['publishInstaller'] = async (channel, releaseId, version, fileBytes) => {
    const sha512 = createHash('sha512').update(fileBytes).digest('base64')
    const release = await buildInstallerRelease({
      artifacts: [{
        format: 'electron-updater',
        platform: 'darwin-arm64',
        sha512,
        size: fileBytes.byteLength,
        url: `${feedUrl}/downloads/${releaseId}.zip`,
      }],
      bundleReleaseId: releaseId,
      host: 'electron',
      nativeVersion: 3,
      product: 'airi',
      releaseId,
      signingKey,
      version,
    })
    for (const file of [...release.manifestFiles, ...release.feedFiles])
      files.set(`/${file.key}`, file.bytes)
    await publishChannel(channel, { installer: { releaseId } })
  }

  const fetch: Fetch = async (url) => {
    const pathname = new URL(url).pathname
    const bytes = files.get(pathname)
    if (!bytes)
      return new Response('not found', { status: 404 })

    return new Response(new Uint8Array(bytes), { status: 200 })
  }

  return { fetch, files, publishBundle, publishChannel, publishInstaller, signingKey, trustedKey }
}

describe('launcher download cancellation and channel switch', () => {
  const dirs: string[] = []

  afterEach(() => {
    for (const dir of dirs.splice(0))
      rmSync(dir, { force: true, recursive: true })
  })

  async function bootLauncher(options: {
    channel?: string
    fetch: Fetch
    installer?: ElectronUpdaterInstaller | false
    trustedKey: TrustedKey
  }) {
    const root = mkdtempSync(join(tmpdir(), 'ergosphere-launcher-'))
    dirs.push(root)
    const outDir = join(root, 'out')
    const bundleDir = join(outDir, 'bundle')
    mkdirSync(join(outDir, 'launcher'), { recursive: true })
    mkdirSync(join(bundleDir, 'main'), { recursive: true })
    writeFileSync(join(bundleDir, 'main', 'index.mjs'), 'export {}\n')
    writeFileSync(join(outDir, 'bundle.json'), JSON.stringify({
      components: [{ dir: 'main', entry: 'main/index.mjs', files: [], type: 'electron-main' }],
      installerReleaseId: 1,
      nativeVersion: 3,
      product: 'airi',
      releaseId: 1,
      version: '0.1.0',
    }))

    await startLauncher({
      applyMode: 'prompt',
      channel: options.channel ?? 'dev',
      checkIntervalMs: 3_600_000,
      dataDir: join(root, 'data'),
      disabled: false,
      feedUrl: 'https://updates.test',
      fetch: options.fetch,
      installer: options.installer ?? false,
      installers: { darwin: false, linux: false, win32: false },
      launcherUrl: pathToFileURL(join(outDir, 'launcher', 'index.mjs')).href,
      launchHealthTimeoutMs: 30_000,
      maxLaunchAttempts: 3,
      nativeVersion: 3,
      platform: 'darwin-arm64',
      product: 'airi',
      reloadHealthTimeoutMs: 30_000,
      singleInstance: false,
      trustedKeys: [options.trustedKey],
    })

    return { root, updater: readRuntime()!.updater }
  }

  it('cancels a running bundle download, leaves it available, and resumes on downloadUpdate()', async () => {
    const feed = await createFeed()
    await feed.publishBundle('dev', 10, '0.2.0-dev.1', 'bundle-payload-'.repeat(400))

    let holdObject = true
    let objectStarted!: () => void
    const waitForObject = new Promise<void>((resolve) => {
      objectStarted = resolve
    })

    const fetch: Fetch = async (url, init) => {
      const pathname = new URL(url).pathname
      if (holdObject && pathname.startsWith('/objects/')) {
        objectStarted()
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(64))
            init?.signal?.addEventListener('abort', () => controller.error(init.signal!.reason), { once: true })
          },
        })

        return new Response(body, { status: 200 })
      }

      return feed.fetch(url, init)
    }

    const { updater } = await bootLauncher({ fetch, trustedKey: feed.trustedKey })
    const statuses: UpdaterStatus['status'][] = []
    updater.onStatus(status => statuses.push(status.status))

    const checking = updater.checkForUpdates()
    await waitForObject
    await vi.waitFor(() => expect(updater.status.status).toBe('downloading'))

    const afterCancel = await updater.cancelDownload()
    await checking

    expect(afterCancel).toMatchObject({ status: 'available', update: { releaseId: 10, version: '0.2.0-dev.1' } })
    expect(statuses).not.toContain('download-failed')
    expect(statuses).not.toContain('error')

    // Canceling when idle or available is a no-op.
    expect(await updater.cancelDownload()).toEqual(afterCancel)

    holdObject = false
    const downloaded = await updater.downloadUpdate()
    expect(downloaded).toMatchObject({ status: 'ready', update: { releaseId: 10, version: '0.2.0-dev.1' } })
  })

  it('cancels an installer download without failure backoff and allows switching channels mid-download', async () => {
    const feed = await createFeed()
    const installerBytes = new TextEncoder().encode('installer-binary')
    await feed.publishInstaller('dev', 20, '0.16.0', installerBytes)
    await feed.publishChannel('stable', {})

    const rootDir = mkdtempSync(join(tmpdir(), 'ergosphere-installer-file-'))
    dirs.push(rootDir)
    const installerFilePath = join(rootDir, 'installer.zip')
    writeFileSync(installerFilePath, installerBytes)

    let downloadStarted!: () => void
    let waitForDownload = new Promise<void>((resolve) => {
      downloadStarted = resolve
    })
    let abortCount = 0
    let completeNext = false

    const installer: ElectronUpdaterInstaller = {
      discard: vi.fn(),
      async download(_file, onProgress, signal) {
        onProgress({ phase: 'download', totalBytes: installerBytes.byteLength, transferredBytes: 4 })
        downloadStarted()
        if (completeNext)
          return installerFilePath

        return await new Promise<string>((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            abortCount++
            reject(signal.reason ?? new Error('aborted'))
          }, { once: true })
        })
      },
      format: 'electron-updater',
      install: vi.fn(),
      installOnQuit: vi.fn(),
    }

    const { updater } = await bootLauncher({ fetch: feed.fetch, installer, trustedKey: feed.trustedKey })

    // 1. Explicit cancelDownload() leaves the installer available and resumes cleanly.
    const firstCheck = updater.checkForUpdates()
    await waitForDownload
    expect(updater.status.status).toBe('downloading')

    const canceled = await updater.cancelDownload()
    await firstCheck
    expect(abortCount).toBe(1)
    expect(canceled).toMatchObject({ status: 'available', update: { releaseId: 20, version: '0.16.0' } })

    // 2. Start downloading again, then switch channel mid-download and check immediately.
    waitForDownload = new Promise<void>((resolve) => {
      downloadStarted = resolve
    })
    const secondDownload = updater.downloadUpdate()
    await waitForDownload
    expect(updater.status.status).toBe('downloading')

    updater.channel = 'stable'
    const switched = await updater.checkForUpdates()
    await secondDownload

    expect(abortCount).toBe(2)
    expect(switched).toMatchObject({ detail: 'nothing-published', status: 'up-to-date' })

    // 3. Switching back to dev and downloading completes cleanly with no failure backoff.
    completeNext = true
    updater.channel = 'dev'
    const ready = await updater.checkForUpdates()
    expect(ready).toMatchObject({ status: 'ready', update: { releaseId: 20, version: '0.16.0' } })
  })

  it('cancels a running bundle download when switching channels and checks the new channel', async () => {
    const feed = await createFeed()
    await feed.publishBundle('dev', 10, '0.2.0-dev.1', 'dev-payload-'.repeat(400))
    await feed.publishBundle('stable', 11, '0.2.0', 'stable-payload')

    let holdDevObject = true
    let devObjectStarted!: () => void
    const waitForDevObject = new Promise<void>((resolve) => {
      devObjectStarted = resolve
    })

    const fetch: Fetch = async (url, init) => {
      const pathname = new URL(url).pathname
      if (holdDevObject && pathname.startsWith('/objects/')) {
        devObjectStarted()
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(64))
            init?.signal?.addEventListener('abort', () => controller.error(init.signal!.reason), { once: true })
          },
        })

        return new Response(body, { status: 200 })
      }

      return feed.fetch(url, init)
    }

    const { updater } = await bootLauncher({ fetch, trustedKey: feed.trustedKey })

    const devCheck = updater.checkForUpdates()
    await waitForDevObject
    await vi.waitFor(() => expect(updater.status.status).toBe('downloading'))

    holdDevObject = false
    updater.channel = 'stable'
    const stableResult = await updater.checkForUpdates()
    await devCheck

    expect(stableResult).toMatchObject({ status: 'ready', update: { releaseId: 11, version: '0.2.0' } })
  })
})
