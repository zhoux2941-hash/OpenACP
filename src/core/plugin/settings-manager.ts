import path from 'node:path'
import type { SettingsAPI } from './types.js'
import type { ZodSchema } from 'zod'
import { readJsonSync, writeAtomicSync } from '../utils/atomic-file.js'

/** Result of validating plugin settings against a Zod schema. */
export interface ValidationResult {
  valid: boolean
  errors?: string[]
}

/**
 * Manages per-plugin settings files.
 *
 * Each plugin's settings are stored at `<basePath>/<pluginName>/settings.json`.
 * The basePath is typically `~/.openacp/plugins/`.
 * Settings are distinct from plugin storage (kv.json) — settings are user-facing
 * configuration, while storage is internal plugin state.
 */
export class SettingsManager {
  constructor(private basePath: string) {}

  /** Returns the base path for all plugin settings directories. */
  getBasePath(): string {
    return this.basePath
  }

  /** Create a SettingsAPI instance scoped to a specific plugin. */
  createAPI(pluginName: string): SettingsAPI {
    const settingsPath = this.getSettingsPath(pluginName)
    return new SettingsAPIImpl(settingsPath)
  }

  /** Load a plugin's settings from disk. Backs up corrupt files and returns empty object. */
  async loadSettings(pluginName: string): Promise<Record<string, unknown>> {
    const settingsPath = this.getSettingsPath(pluginName)
    return readJsonSync(settingsPath, {} as Record<string, unknown>).data
  }

  /** Validate settings against a Zod schema. Returns valid if no schema is provided. */
  validateSettings(
    _pluginName: string,
    settings: unknown,
    schema?: ZodSchema,
  ): ValidationResult {
    if (!schema) return { valid: true }
    const result = schema.safeParse(settings)
    if (result.success) return { valid: true }
    return {
      valid: false,
      errors: result.error.errors.map(
        (e: { path: (string | number)[]; message: string }) =>
          `${e.path.join('.')}: ${e.message}`,
      ),
    }
  }

  /** Resolve the absolute path to a plugin's settings.json file. */
  getSettingsPath(pluginName: string): string {
    return path.join(this.basePath, pluginName, 'settings.json')
  }

  async getPluginSettings(pluginName: string): Promise<Record<string, unknown>> {
    return this.loadSettings(pluginName)
  }

  /** Merge updates into existing settings (shallow merge). */
  async updatePluginSettings(pluginName: string, updates: Record<string, unknown>): Promise<void> {
    const api = this.createAPI(pluginName)
    const current = await api.getAll()
    await api.setAll({ ...current, ...updates })
  }
}

/**
 * File-backed implementation of SettingsAPI for a single plugin.
 * Reads/writes JSON synchronously with an in-memory cache to avoid
 * redundant disk reads within the same lifecycle.
 */
class SettingsAPIImpl implements SettingsAPI {
  private cache: Record<string, unknown> | null = null

  constructor(private settingsPath: string) {}

  private readFile(): Record<string, unknown> {
    if (this.cache !== null) return this.cache
    this.cache = readJsonSync(this.settingsPath, {} as Record<string, unknown>).data
    return this.cache
  }

  private writeFile(data: Record<string, unknown>): void {
    writeAtomicSync(this.settingsPath, JSON.stringify(data, null, 2))
    this.cache = data
  }

  async get<T = unknown>(key: string): Promise<T | undefined> {
    const data = this.readFile()
    return data[key] as T | undefined
  }

  async set<T = unknown>(key: string, value: T): Promise<void> {
    const data = this.readFile()
    data[key] = value
    this.writeFile(data)
  }

  async getAll(): Promise<Record<string, unknown>> {
    return { ...this.readFile() }
  }

  async setAll(settings: Record<string, unknown>): Promise<void> {
    this.writeFile({ ...settings })
  }

  async delete(key: string): Promise<void> {
    const data = this.readFile()
    delete data[key]
    this.writeFile(data)
  }

  async clear(): Promise<void> {
    this.writeFile({})
  }

  async has(key: string): Promise<boolean> {
    const data = this.readFile()
    return key in data
  }
}
