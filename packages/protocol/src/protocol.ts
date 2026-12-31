import type {
  StandardJSONSchemaV1,
  StandardSchemaV1,
} from '@standard-schema/spec'
import {
  formatBoardBlock,
  type BoardAuthor,
  type BoardThread,
} from './board.ts'

export type ProtocolSchema<T = unknown> = StandardSchemaV1<unknown, T> &
  StandardJSONSchemaV1<unknown, T>

export interface ProtocolFrameSpec<
  Role extends string = string,
  Schema extends ProtocolSchema = ProtocolSchema,
> {
  readonly schema: Schema
  readonly description?: string | undefined
  readonly by?: readonly Role[] | undefined
  readonly noSync?: boolean | undefined
  /**
   * Optional allowlist of block versions accepted when reducing threads
   * (defaults to `[protocol.version]`). Used when a frame evolves to `@2`
   * because Board schema registrations are immutable while `@1` remains live.
   */
  readonly acceptedVersions?: readonly number[] | undefined
}

export type FramePayload<Spec> =
  Spec extends ProtocolFrameSpec<string, ProtocolSchema<infer T>> ? T : never

export type EmittedProtocolFrame<
  Frames extends Readonly<Record<string, ProtocolFrameSpec<string>>>,
> = {
  readonly [Kind in keyof Frames & string]: {
    readonly kind: Kind
    readonly messageId: string
    readonly by: BoardAuthor
    readonly noSync: boolean
    readonly data: FramePayload<Frames[Kind]>
  }
}[keyof Frames & string]

export interface ProtocolDefinition<
  Name extends string = string,
  Role extends string = string,
  Frames extends Readonly<Record<string, ProtocolFrameSpec<Role>>> = Readonly<
    Record<string, ProtocolFrameSpec<Role>>
  >,
  State = unknown,
> {
  readonly name: Name
  readonly version: number
  readonly frames: Frames
  initial(): State
  reduce(state: State, frame: EmittedProtocolFrame<Frames>): State
}

export interface ProtocolBoardSchemaRegistration {
  readonly schema: `${string}@${number}`
  readonly description: string
  readonly jsonSchema: Readonly<Record<string, unknown>>
}

export type ProtocolDiagnosticCode =
  | 'unknown_frame'
  | 'unsupported_version'
  | 'invalid_frame'
  | 'unauthorized_role'

export interface ProtocolDiagnostic {
  readonly messageId: string
  readonly code: ProtocolDiagnosticCode
  readonly detail: string
}

export type RoleMatcher = (author: BoardAuthor) => boolean

export interface ReduceProtocolOptions<Role extends string = string> {
  readonly roleBindings?: Partial<Record<Role, RoleMatcher>> | undefined
}

export interface ReducedProtocolThread<
  Frames extends Readonly<Record<string, ProtocolFrameSpec<string>>>,
  State,
> {
  readonly threadId: string
  readonly taskState: BoardThread['task']
  readonly state: State
  readonly frames: readonly EmittedProtocolFrame<Frames>[]
  readonly diagnostics: readonly ProtocolDiagnostic[]
}

const VALID_IDENTIFIER = /^[a-z][a-z0-9-]*$/

/**
 * Declare a portable, versioned Board protocol: lowercase kebab-case frame
 * names backed by `StandardSchemaV1 & StandardJSONSchemaV1`, plus a pure
 * thread reducer over author-immutable blocks.
 *
 * Construction validates names synchronously and performs no I/O.
 */
export function defineProtocol<
  const Name extends string,
  const Role extends string,
  const Frames extends Readonly<Record<string, ProtocolFrameSpec<Role>>>,
  State,
>(
  definition: ProtocolDefinition<Name, Role, Frames, State>,
): ProtocolDefinition<Name, Role, Frames, State> {
  if (!VALID_IDENTIFIER.test(definition.name)) {
    throw new Error(
      `Protocol name "${definition.name}" must be lowercase kebab-case (matching /^[a-z][a-z0-9-]*$/).`,
    )
  }
  if (!Number.isInteger(definition.version) || definition.version < 1) {
    throw new Error(
      `Protocol "${definition.name}" version must be a positive integer (got ${String(definition.version)}).`,
    )
  }
  const frameNames = Object.keys(definition.frames)
  if (frameNames.length === 0) {
    throw new Error(
      `Protocol "${definition.name}" must declare at least one frame.`,
    )
  }
  for (const frameName of frameNames) {
    if (!VALID_IDENTIFIER.test(frameName)) {
      throw new Error(
        `Protocol frame "${frameName}" must be lowercase kebab-case (matching /^[a-z][a-z0-9-]*$/).`,
      )
    }
  }
  return Object.freeze({
    ...definition,
    frames: Object.freeze({ ...definition.frames }),
  })
}

/**
 * Generate `@vercel/board` JSON Schema registrations (`<protocol>.<frame>@<version>`)
 * from a protocol's `StandardJSONSchemaV1` frame schemas.
 */
export function protocolBoardSchemas<
  Name extends string,
  Role extends string,
  Frames extends Readonly<Record<string, ProtocolFrameSpec<Role>>>,
  State,
>(
  protocol: ProtocolDefinition<Name, Role, Frames, State>,
): readonly ProtocolBoardSchemaRegistration[] {
  const registrations: ProtocolBoardSchemaRegistration[] = []
  for (const [kind, spec] of Object.entries(protocol.frames)) {
    const rawJsonSchema = spec.schema['~standard'].jsonSchema.input({
      target: 'draft-2020-12',
    })
    registrations.push(
      Object.freeze({
        schema:
          `${protocol.name}.${kind}@${protocol.version}` as `${string}@${number}`,
        description:
          spec.description ?? `${protocol.name}.${kind}@${protocol.version}`,
        jsonSchema: Object.freeze({ ...rawJsonSchema }),
      }),
    )
  }
  return Object.freeze(registrations)
}

/**
 * Synchronously validate `data` against a protocol frame schema and return the
 * fenced `json#<protocol>.<kind>@<version>` block ready for a Board message.
 */
export function formatProtocolFrame<
  Name extends string,
  Role extends string,
  Frames extends Readonly<Record<string, ProtocolFrameSpec<Role>>>,
  State,
  Kind extends keyof Frames & string,
>(
  protocol: ProtocolDefinition<Name, Role, Frames, State>,
  kind: Kind,
  data: FramePayload<Frames[Kind]>,
): string {
  const spec = protocol.frames[kind]
  if (!spec) {
    throw new Error(`Unknown frame "${kind}" for protocol "${protocol.name}".`)
  }
  const res = spec.schema['~standard'].validate(data)
  if ('then' in res) {
    throw new Error(
      `Frame "${protocol.name}.${kind}" validator must be synchronous.`,
    )
  }
  if (res.issues !== undefined) {
    const details = res.issues.map((i) => i.message).join('; ')
    throw new Error(`Invalid ${protocol.name}.${kind}: ${details}`)
  }
  return formatBoardBlock(
    `${protocol.name}.${kind}@${protocol.version}`,
    res.value,
  )
}

/**
 * Fold a Board thread's author-immutable blocks through a protocol's pure
 * reducer, surfacing unknown frames, version skew, unauthorized roles, and
 * invalid payloads as explicit diagnostics rather than silently dropping them.
 */
export function reduceProtocolThread<
  Name extends string,
  Role extends string,
  Frames extends Readonly<Record<string, ProtocolFrameSpec<Role>>>,
  State,
>(
  protocol: ProtocolDefinition<Name, Role, Frames, State>,
  thread: BoardThread,
  options: ReduceProtocolOptions<Role> = {},
): ReducedProtocolThread<Frames, State> {
  const prefix = `${protocol.name}.`
  const frames: EmittedProtocolFrame<Frames>[] = []
  const diagnostics: ProtocolDiagnostic[] = []
  let state = protocol.initial()

  const allMessages = [thread.root, ...thread.replies]
  for (const msg of allMessages) {
    for (const blk of msg.blocks) {
      if (!blk.schema.startsWith(prefix)) continue
      const kind = blk.schema.slice(prefix.length)
      const spec = protocol.frames[kind]
      if (!spec) {
        diagnostics.push({
          messageId: msg.id,
          code: 'unknown_frame',
          detail: `Unknown frame "${blk.schema}@${blk.version}" for protocol "${protocol.name}".`,
        })
        continue
      }
      const versionAccepted =
        blk.version === protocol.version ||
        (spec.acceptedVersions?.includes(blk.version) ?? false)
      if (!versionAccepted) {
        diagnostics.push({
          messageId: msg.id,
          code: 'unsupported_version',
          detail: `Unsupported ${blk.schema}@${blk.version} (expected version ${protocol.version}).`,
        })
        continue
      }
      if (options.roleBindings && spec.by && spec.by.length > 0) {
        const authorized = spec.by.some((role) => {
          const matcher = options.roleBindings?.[role]
          return matcher ? matcher(msg.by) : false
        })
        if (!authorized) {
          diagnostics.push({
            messageId: msg.id,
            code: 'unauthorized_role',
            detail: `Actor "${msg.by.actor}" is not authorized for ${blk.schema}@${blk.version} (allowed roles: ${spec.by.join(', ')}).`,
          })
          continue
        }
      }
      const res = spec.schema['~standard'].validate(blk.data)
      if ('then' in res) {
        diagnostics.push({
          messageId: msg.id,
          code: 'invalid_frame',
          detail: `${blk.schema}@${blk.version} validator must be synchronous.`,
        })
        continue
      }
      if (res.issues !== undefined) {
        diagnostics.push({
          messageId: msg.id,
          code: 'invalid_frame',
          detail: `${blk.schema}@${blk.version} failed validation: ${res.issues.map((i) => i.message).join('; ')}`,
        })
        continue
      }
      const emitted = {
        kind,
        messageId: msg.id,
        by: msg.by,
        noSync: msg.noSync,
        data: res.value,
      } as EmittedProtocolFrame<Frames>
      frames.push(emitted)
      state = protocol.reduce(state, emitted)
    }
  }

  return {
    threadId: thread.root.id,
    taskState: thread.task,
    state,
    frames,
    diagnostics,
  }
}
