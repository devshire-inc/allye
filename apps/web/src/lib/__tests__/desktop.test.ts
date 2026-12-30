import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { isElectron, isDesktop, getPlatform, isMacOS } from '../desktop'

// ---------------------------------------------------------------------------
// Desktop detection utilities
// ---------------------------------------------------------------------------

describe('isElectron', () => {
  afterEach(() => {
    // Clean up: remove electronAPI from window
    // biome-ignore lint: test cleanup
    delete window.electronAPI
  })

  it('should return false when electronAPI is not on window', () => {
    expect(isElectron()).toBe(false)
  })

  it('should return true when electronAPI is on window', () => {
    window.electronAPI = { platform: 'linux' } as Window['electronAPI']
    expect(isElectron()).toBe(true)
  })
})

describe('isDesktop', () => {
  afterEach(() => {
    // biome-ignore lint: test cleanup
    delete window.electronAPI
  })

  it('should return false in browser', () => {
    expect(isDesktop()).toBe(false)
  })

  it('should return true when Electron is present', () => {
    window.electronAPI = { platform: 'darwin' } as Window['electronAPI']
    expect(isDesktop()).toBe(true)
  })
})

describe('getPlatform', () => {
  afterEach(() => {
    // biome-ignore lint: test cleanup
    delete window.electronAPI
  })

  it('should return "web" when not in Electron', () => {
    expect(getPlatform()).toBe('web')
  })

  it('should return "macos" for darwin', () => {
    window.electronAPI = { platform: 'darwin' } as Window['electronAPI']
    expect(getPlatform()).toBe('macos')
  })

  it('should return "windows" for win32', () => {
    window.electronAPI = { platform: 'win32' } as Window['electronAPI']
    expect(getPlatform()).toBe('windows')
  })

  it('should return "linux" for other platforms', () => {
    window.electronAPI = { platform: 'linux' } as Window['electronAPI']
    expect(getPlatform()).toBe('linux')
  })
})

describe('isMacOS', () => {
  afterEach(() => {
    // biome-ignore lint: test cleanup
    delete window.electronAPI
  })

  it('should return false when not in Electron', () => {
    expect(isMacOS()).toBe(false)
  })

  it('should return true for darwin', () => {
    window.electronAPI = { platform: 'darwin' } as Window['electronAPI']
    expect(isMacOS()).toBe(true)
  })

  it('should return false for non-darwin', () => {
    window.electronAPI = { platform: 'win32' } as Window['electronAPI']
    expect(isMacOS()).toBe(false)
  })
})
