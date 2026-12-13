// Debug log switch: .odd/config.yml `debug: true` enables it; ODD_DEBUG env wins both ways.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseConfig } from '../../src/core/config'
import { debugEnabled, debugLog } from '../../src/host/pi/debug'

const savedEnv = { ODD_DEBUG: process.env.ODD_DEBUG, ODD_DEBUG_FILE: process.env.ODD_DEBUG_FILE }
let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'odddbg-'))
  mkdirSync(join(dir, '.odd'), { recursive: true })
  delete process.env.ODD_DEBUG; delete process.env.ODD_DEBUG_FILE
})
afterEach(() => {
  if (savedEnv.ODD_DEBUG === undefined) delete process.env.ODD_DEBUG; else process.env.ODD_DEBUG = savedEnv.ODD_DEBUG
  if (savedEnv.ODD_DEBUG_FILE === undefined) delete process.env.ODD_DEBUG_FILE; else process.env.ODD_DEBUG_FILE = savedEnv.ODD_DEBUG_FILE
  rmSync(dir, { recursive: true, force: true })
})

describe('debug flag', () => {
  it('is off by default, on via config, env overrides both ways', () => {
    expect(parseConfig('').debug).toBe(false)
    expect(parseConfig('debug: true\n').debug).toBe(true)
    expect(() => parseConfig('debug: yes\n')).toThrow(/debug must be true or false/)

    expect(debugEnabled(dir)).toBe(false)
    writeFileSync(join(dir, '.odd', 'config.yml'), 'debug: true\n')
    expect(debugEnabled(dir)).toBe(true)
    process.env.ODD_DEBUG = '0'
    expect(debugEnabled(dir)).toBe(false)
    process.env.ODD_DEBUG = '1'
    writeFileSync(join(dir, '.odd', 'config.yml'), 'debug: false\n')
    expect(debugEnabled(dir)).toBe(true)
  })
  it('writes .odd/debug.log only when enabled', () => {
    debugLog(dir, 'hello off')
    expect(existsSync(join(dir, '.odd', 'debug.log'))).toBe(false)
    writeFileSync(join(dir, '.odd', 'config.yml'), 'debug: true\n')
    debugLog(dir, 'hello on')
    expect(readFileSync(join(dir, '.odd', 'debug.log'), 'utf8')).toContain('hello on')
  })
})
