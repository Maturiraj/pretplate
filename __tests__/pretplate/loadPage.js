import { randomUUID } from 'node:crypto'
import { copyFileSync, rmSync } from 'node:fs'
import path from 'node:path'

/** Vitest ne čita JSX iz .js stranica, pa stranicu učitava preko privremene .jsx kopije. */
export async function loadPage(file) {
  const copy = path.resolve('__tests__/pretplate', `.stranica-${randomUUID()}.jsx`)
  copyFileSync(path.resolve(file), copy)
  try {
    return (await import(/* @vite-ignore */ copy)).default
  } finally {
    rmSync(copy, { force: true })
  }
}
