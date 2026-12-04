import { describe, expect, test } from "bun:test"
import { Effect, Either } from "effect"
import { resolveRetainFlags } from "./retainOptions.ts"

const resolve = (retain: boolean, noRetain: boolean) =>
  Effect.runSync(Effect.either(resolveRetainFlags({ retain, noRetain })))

describe("resolveRetainFlags", () => {
  test("neither flag defers to the project setting", () => {
    expect(resolve(false, false)).toEqual(Either.right(undefined))
  })

  test("--retain forces retention", () => {
    expect(resolve(true, false)).toEqual(Either.right(true))
  })

  test("--no-retain overrides a project default", () => {
    expect(resolve(false, true)).toEqual(Either.right(false))
  })

  test("both flags are refused", () => {
    expect(Either.isLeft(resolve(true, true))).toBe(true)
  })
})
