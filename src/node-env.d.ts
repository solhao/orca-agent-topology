declare module 'node:fs' {
  export interface FSWatcher {
    close(): void
    on(type: 'error', handler: () => void): void
  }
  export function existsSync(path: string): boolean
  export function readFileSync(path: string, encoding: 'utf8'): string
  export function watch(
    filename: string,
    listener?: (eventType: string, filename: string | null) => void
  ): FSWatcher
}

declare module 'node:os' {
  export function homedir(): string
  export function platform(): string
}

declare module 'node:path' {
  export function isAbsolute(path: string): boolean
  export function join(...paths: string[]): string
}

declare module 'node:sqlite' {
  export interface StatementSync {
    get(...params: unknown[]): Record<string, unknown> | undefined
    all(...params: unknown[]): Record<string, unknown>[]
  }
  export class DatabaseSync {
    constructor(location: string, options?: { readOnly?: boolean; timeout?: number })
    exec(sql: string): void
    prepare(sql: string): StatementSync
    close(): void
  }
}

declare const process: {
  env: Record<string, string | undefined>
}

declare module 'node:crypto' {
  export function createHash(algorithm: 'sha256'): {
    update(value: string): { digest(encoding: 'hex'): string }
  }
}
