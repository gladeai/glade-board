import {
  checkNonGrantableTarget,
  extractCanonicalOriginFromUrl,
  type DesktopMcpContentItem,
  type DesktopMcpToolDefinition,
  type DesktopMcpToolResult,
} from '@gladeai/glade-board-protocol/desktop'
import { DesktopBrokerError } from './errors.ts'

export const ALLOWED_BROWSER_TOOLS: readonly string[] = Object.freeze([
  'browser_navigate',
  'browser_navigate_back',
  'browser_snapshot',
  'browser_take_screenshot',
  'browser_click',
  'browser_hover',
  'browser_type',
  'browser_fill_form',
  'browser_select_option',
  'browser_drag',
  'browser_press_key',
  'browser_wait_for',
  'browser_handle_dialog',
  'browser_resize',
  'browser_tabs',
  'browser_find',
])

const ALLOWED_TOOL_SET = new Set<string>(ALLOWED_BROWSER_TOOLS)

const STRIPPED_SCHEMA_PROPERTIES: Readonly<Record<string, readonly string[]>> =
  Object.freeze({
    browser_snapshot: ['filename'],
    browser_take_screenshot: ['filename'],
    browser_find: ['filename'],
    browser_tabs: ['isolatedContext'],
  })

const GENERATION_REF_RE = /^(\d+):((?:f\d+)?e\d+)$/
const UPSTREAM_REF_TOKEN_RE = /\[ref=((?:f\d+)?e\d+)\]/g

const CLICK_BUTTONS = new Set(['left', 'right', 'middle'])
const CLICK_MODIFIERS = new Set([
  'Alt',
  'Control',
  'ControlOrMeta',
  'Meta',
  'Shift',
])
const FORM_FIELD_TYPES = new Set([
  'textbox',
  'checkbox',
  'radio',
  'combobox',
  'slider',
])
const SCREENSHOT_TYPES = new Set(['png', 'jpeg', 'webp'])
const SCREENSHOT_SCALES = new Set(['css', 'device'])

export interface ToolValidationContext {
  readonly epoch: number
  readonly allowedOrigins: ReadonlySet<string>
  readonly extraDeniedOrigins: readonly string[]
}

export interface ValidatedToolCall {
  readonly name: string
  readonly arguments: Record<string, unknown>
  readonly targetUrl?: string | undefined
}

function asPlainObject(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DesktopBrokerError('tool_denied', `${label} must be an object.`)
  }
  return value as Record<string, unknown>
}

function assertOnlyKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  toolName: string,
): void {
  const allowedSet = new Set(allowed)
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new DesktopBrokerError(
        'tool_denied',
        `Argument "${key}" is not allowed on tool "${toolName}".`,
        { tool: toolName, argument: key },
      )
    }
  }
}

function expectString(
  value: unknown,
  field: string,
  opts: { readonly minLen?: number; readonly maxLen?: number } = {},
): string {
  if (typeof value !== 'string') {
    throw new DesktopBrokerError(
      'tool_denied',
      `Argument "${field}" must be a string.`,
    )
  }
  const minLen = opts.minLen ?? 0
  const maxLen = opts.maxLen ?? 65_536
  if (value.length < minLen || value.length > maxLen) {
    throw new DesktopBrokerError(
      'tool_denied',
      `Argument "${field}" length must be between ${String(minLen)} and ${String(maxLen)}.`,
    )
  }
  return value
}

function expectBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    throw new DesktopBrokerError(
      'tool_denied',
      `Argument "${field}" must be a boolean.`,
    )
  }
  return value
}

function expectIntInRange(
  value: unknown,
  field: string,
  min: number,
  max: number,
): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new DesktopBrokerError(
      'tool_denied',
      `Argument "${field}" must be an integer between ${String(min)} and ${String(max)}.`,
    )
  }
  return value
}

function expectNumberInRange(
  value: unknown,
  field: string,
  min: number,
  max: number,
): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < min ||
    value > max
  ) {
    throw new DesktopBrokerError(
      'tool_denied',
      `Argument "${field}" must be a finite number between ${String(min)} and ${String(max)}.`,
    )
  }
  return value
}

/**
 * Validate a generation-bound element reference (`<epoch>:<ref>`), rejecting
 * raw CSS/XPath selectors with `tool_denied` and stale generations with
 * `stale_ref`. Returns the stripped upstream ref (e.g. `e12` or `f0e3`).
 */
export function unwrapGenerationRef(
  raw: unknown,
  field: string,
  expectedEpoch: number,
): string {
  if (typeof raw !== 'string') {
    throw new DesktopBrokerError(
      'tool_denied',
      `Argument "${field}" must be a broker generation-bound ref ("<epoch>:<ref>").`,
    )
  }
  const match = GENERATION_REF_RE.exec(raw)
  if (!match) {
    throw new DesktopBrokerError(
      'tool_denied',
      `Argument "${field}" must be a generation-bound ref from browser_snapshot, not a raw selector.`,
    )
  }
  const generation = Number(match[1])
  if (!Number.isSafeInteger(generation) || generation !== expectedEpoch) {
    throw new DesktopBrokerError(
      'stale_ref',
      `Element ref "${raw}" belongs to generation ${String(generation)}, expected current generation ${String(expectedEpoch)}. Re-run browser_snapshot.`,
      { expectedEpoch, actualEpoch: generation },
    )
  }
  return match[2]!
}

function validateAllowedNavigationUrl(
  rawUrl: unknown,
  ctx: ToolValidationContext,
): string {
  const url = expectString(rawUrl, 'url', { minLen: 1, maxLen: 8192 })
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new DesktopBrokerError(
      'tool_denied',
      'Navigation URL must be a valid HTTP(S) URL.',
    )
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new DesktopBrokerError(
      'tool_denied',
      `Navigation scheme "${parsed.protocol}" is not permitted.`,
    )
  }
  const deny = checkNonGrantableTarget(url, ctx.extraDeniedOrigins)
  if (deny.denied) {
    throw new DesktopBrokerError('origin_denied', deny.reason, {
      urlScheme: parsed.protocol,
    })
  }
  if (!ctx.allowedOrigins.has(deny.origin)) {
    throw new DesktopBrokerError(
      'origin_denied',
      `Origin "${deny.origin}" is outside active allowedOrigins.`,
      { origin: deny.origin },
    )
  }
  return url
}

/**
 * Validate a browser MCP tool call against the broker's strict positive
 * tool + argument allowlist, stripping `_meta`, enforcing generation-bound
 * refs, and checking navigation URLs against `allowedOrigins` + denylist.
 */
export function validateBrowserToolCall(
  name: string,
  rawArgs: Readonly<Record<string, unknown>> | undefined,
  ctx: ToolValidationContext,
): ValidatedToolCall {
  if (!ALLOWED_TOOL_SET.has(name)) {
    throw new DesktopBrokerError(
      'tool_denied',
      `Tool "${name}" is not permitted by the desktop broker allowlist.`,
      { tool: name },
    )
  }

  const input =
    rawArgs === undefined ? {} : asPlainObject(rawArgs, `${name} arguments`)
  // Strip protocol-level `_meta` so it is never forwarded upstream.
  const args: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(input)) {
    if (k === '_meta' || v === undefined) continue
    args[k] = v
  }

  switch (name) {
    case 'browser_navigate': {
      assertOnlyKeys(args, ['url'], name)
      const url = validateAllowedNavigationUrl(args.url, ctx)
      return { name, arguments: { url }, targetUrl: url }
    }

    case 'browser_navigate_back': {
      assertOnlyKeys(args, [], name)
      return { name, arguments: {} }
    }

    case 'browser_snapshot': {
      assertOnlyKeys(args, ['target', 'depth', 'boxes'], name)
      const out: Record<string, unknown> = {}
      if (args.target !== undefined) {
        out.target = unwrapGenerationRef(args.target, 'target', ctx.epoch)
      }
      if (args.depth !== undefined) {
        out.depth = expectIntInRange(args.depth, 'depth', 1, 64)
      }
      if (args.boxes !== undefined) {
        out.boxes = expectBoolean(args.boxes, 'boxes')
      }
      return { name, arguments: out }
    }

    case 'browser_take_screenshot': {
      assertOnlyKeys(
        args,
        ['element', 'target', 'type', 'fullPage', 'scale', 'omitBackground'],
        name,
      )
      const out: Record<string, unknown> = {}
      if (args.element !== undefined) {
        out.element = expectString(args.element, 'element', { maxLen: 512 })
      }
      if (args.target !== undefined) {
        out.target = unwrapGenerationRef(args.target, 'target', ctx.epoch)
      }
      if (args.type !== undefined) {
        const t = expectString(args.type, 'type', { minLen: 1, maxLen: 16 })
        if (!SCREENSHOT_TYPES.has(t)) {
          throw new DesktopBrokerError(
            'tool_denied',
            `Unsupported screenshot type "${t}".`,
          )
        }
        out.type = t
      }
      if (args.fullPage !== undefined) {
        out.fullPage = expectBoolean(args.fullPage, 'fullPage')
      }
      if (out.fullPage === true && out.target !== undefined) {
        throw new DesktopBrokerError(
          'tool_denied',
          'browser_take_screenshot cannot combine fullPage with an element target.',
        )
      }
      if (args.scale !== undefined) {
        const s = expectString(args.scale, 'scale', { minLen: 1, maxLen: 16 })
        if (!SCREENSHOT_SCALES.has(s)) {
          throw new DesktopBrokerError(
            'tool_denied',
            `Unsupported screenshot scale "${s}".`,
          )
        }
        out.scale = s
      } else {
        out.scale = 'css'
      }
      if (args.omitBackground !== undefined) {
        out.omitBackground = expectBoolean(
          args.omitBackground,
          'omitBackground',
        )
      }
      return { name, arguments: out }
    }

    case 'browser_click': {
      assertOnlyKeys(
        args,
        ['element', 'target', 'doubleClick', 'button', 'modifiers'],
        name,
      )
      const out: Record<string, unknown> = {
        target: unwrapGenerationRef(args.target, 'target', ctx.epoch),
      }
      if (args.element !== undefined) {
        out.element = expectString(args.element, 'element', { maxLen: 512 })
      }
      if (args.doubleClick !== undefined) {
        out.doubleClick = expectBoolean(args.doubleClick, 'doubleClick')
      }
      if (args.button !== undefined) {
        const b = expectString(args.button, 'button', { minLen: 1, maxLen: 16 })
        if (!CLICK_BUTTONS.has(b)) {
          throw new DesktopBrokerError(
            'tool_denied',
            `Unsupported click button "${b}".`,
          )
        }
        out.button = b
      }
      if (args.modifiers !== undefined) {
        if (!Array.isArray(args.modifiers) || args.modifiers.length > 5) {
          throw new DesktopBrokerError(
            'tool_denied',
            'modifiers must be an array of at most 5 valid modifier keys.',
          )
        }
        const mods: string[] = []
        for (const m of args.modifiers) {
          if (typeof m !== 'string' || !CLICK_MODIFIERS.has(m)) {
            throw new DesktopBrokerError(
              'tool_denied',
              `Unsupported modifier key "${String(m)}".`,
            )
          }
          mods.push(m)
        }
        out.modifiers = mods
      }
      return { name, arguments: out }
    }

    case 'browser_hover': {
      assertOnlyKeys(args, ['element', 'target'], name)
      const out: Record<string, unknown> = {
        target: unwrapGenerationRef(args.target, 'target', ctx.epoch),
      }
      if (args.element !== undefined) {
        out.element = expectString(args.element, 'element', { maxLen: 512 })
      }
      return { name, arguments: out }
    }

    case 'browser_type': {
      assertOnlyKeys(
        args,
        ['element', 'target', 'text', 'submit', 'slowly'],
        name,
      )
      const out: Record<string, unknown> = {
        target: unwrapGenerationRef(args.target, 'target', ctx.epoch),
        text: expectString(args.text, 'text', { maxLen: 65_536 }),
      }
      if (args.element !== undefined) {
        out.element = expectString(args.element, 'element', { maxLen: 512 })
      }
      if (args.submit !== undefined) {
        out.submit = expectBoolean(args.submit, 'submit')
      }
      if (args.slowly !== undefined) {
        out.slowly = expectBoolean(args.slowly, 'slowly')
      }
      return { name, arguments: out }
    }

    case 'browser_fill_form': {
      assertOnlyKeys(args, ['fields'], name)
      if (
        !Array.isArray(args.fields) ||
        args.fields.length === 0 ||
        args.fields.length > 64
      ) {
        throw new DesktopBrokerError(
          'tool_denied',
          'browser_fill_form requires between 1 and 64 fields.',
        )
      }
      const fields = args.fields.map((rawField, index) => {
        const f = asPlainObject(rawField, `fields[${String(index)}]`)
        assertOnlyKeys(
          f,
          ['element', 'target', 'name', 'type', 'value'],
          `${name}.fields[${String(index)}]`,
        )
        const fieldType = expectString(f.type, 'type', {
          minLen: 1,
          maxLen: 32,
        })
        if (!FORM_FIELD_TYPES.has(fieldType)) {
          throw new DesktopBrokerError(
            'tool_denied',
            `Unsupported form field type "${fieldType}".`,
          )
        }
        const normalized: Record<string, unknown> = {
          target: unwrapGenerationRef(
            f.target,
            `fields[${String(index)}].target`,
            ctx.epoch,
          ),
          name: expectString(f.name, 'name', { minLen: 1, maxLen: 256 }),
          type: fieldType,
          value: expectString(f.value, 'value', { maxLen: 65_536 }),
        }
        if (f.element !== undefined) {
          normalized.element = expectString(f.element, 'element', {
            maxLen: 512,
          })
        }
        return normalized
      })
      return { name, arguments: { fields } }
    }

    case 'browser_select_option': {
      assertOnlyKeys(args, ['element', 'target', 'values'], name)
      if (
        !Array.isArray(args.values) ||
        args.values.length === 0 ||
        args.values.length > 64
      ) {
        throw new DesktopBrokerError(
          'tool_denied',
          'browser_select_option requires 1..64 string values.',
        )
      }
      const values = args.values.map((v, i) =>
        expectString(v, `values[${String(i)}]`, { maxLen: 1024 }),
      )
      const out: Record<string, unknown> = {
        target: unwrapGenerationRef(args.target, 'target', ctx.epoch),
        values,
      }
      if (args.element !== undefined) {
        out.element = expectString(args.element, 'element', { maxLen: 512 })
      }
      return { name, arguments: out }
    }

    case 'browser_drag': {
      assertOnlyKeys(
        args,
        ['startElement', 'startTarget', 'endElement', 'endTarget'],
        name,
      )
      const out: Record<string, unknown> = {
        startTarget: unwrapGenerationRef(
          args.startTarget,
          'startTarget',
          ctx.epoch,
        ),
        endTarget: unwrapGenerationRef(args.endTarget, 'endTarget', ctx.epoch),
      }
      if (args.startElement !== undefined) {
        out.startElement = expectString(args.startElement, 'startElement', {
          maxLen: 512,
        })
      }
      if (args.endElement !== undefined) {
        out.endElement = expectString(args.endElement, 'endElement', {
          maxLen: 512,
        })
      }
      return { name, arguments: out }
    }

    case 'browser_press_key': {
      assertOnlyKeys(args, ['key'], name)
      return {
        name,
        arguments: {
          key: expectString(args.key, 'key', { minLen: 1, maxLen: 64 }),
        },
      }
    }

    case 'browser_wait_for': {
      assertOnlyKeys(args, ['time', 'text', 'textGone'], name)
      const out: Record<string, unknown> = {}
      if (args.time !== undefined) {
        out.time = expectNumberInRange(args.time, 'time', 0, 30)
      }
      if (args.text !== undefined) {
        out.text = expectString(args.text, 'text', { minLen: 1, maxLen: 1024 })
      }
      if (args.textGone !== undefined) {
        out.textGone = expectString(args.textGone, 'textGone', {
          minLen: 1,
          maxLen: 1024,
        })
      }
      if (Object.keys(out).length === 0) {
        throw new DesktopBrokerError(
          'tool_denied',
          'browser_wait_for requires at least one of time, text, or textGone.',
        )
      }
      return { name, arguments: out }
    }

    case 'browser_handle_dialog': {
      assertOnlyKeys(args, ['accept', 'promptText'], name)
      const out: Record<string, unknown> = {
        accept: expectBoolean(args.accept, 'accept'),
      }
      if (args.promptText !== undefined) {
        out.promptText = expectString(args.promptText, 'promptText', {
          maxLen: 4096,
        })
      }
      return { name, arguments: out }
    }

    case 'browser_resize': {
      assertOnlyKeys(args, ['width', 'height'], name)
      return {
        name,
        arguments: {
          width: expectIntInRange(args.width, 'width', 200, 4096),
          height: expectIntInRange(args.height, 'height', 200, 4096),
        },
      }
    }

    case 'browser_tabs': {
      // Strictly forbid `isolatedContext` (creates an unfenced BrowserContext).
      assertOnlyKeys(args, ['action', 'index', 'url'], name)
      const action = expectString(args.action, 'action', {
        minLen: 1,
        maxLen: 16,
      })
      if (action === 'list') {
        assertOnlyKeys(args, ['action'], name)
        return { name, arguments: { action: 'list' } }
      }
      if (action === 'select') {
        assertOnlyKeys(args, ['action', 'index'], name)
        return {
          name,
          arguments: {
            action: 'select',
            index: expectIntInRange(args.index, 'index', 0, 100),
          },
        }
      }
      if (action === 'close') {
        assertOnlyKeys(args, ['action', 'index'], name)
        const out: Record<string, unknown> = { action: 'close' }
        if (args.index !== undefined) {
          out.index = expectIntInRange(args.index, 'index', 0, 100)
        }
        return { name, arguments: out }
      }
      if (action === 'new') {
        assertOnlyKeys(args, ['action', 'url'], name)
        if (args.url !== undefined) {
          const url = validateAllowedNavigationUrl(args.url, ctx)
          return { name, arguments: { action: 'new', url }, targetUrl: url }
        }
        return { name, arguments: { action: 'new' } }
      }
      throw new DesktopBrokerError(
        'tool_denied',
        `Unsupported browser_tabs action "${action}".`,
      )
    }

    case 'browser_find': {
      assertOnlyKeys(args, ['text', 'regex', 'maxResults'], name)
      const hasText = args.text !== undefined
      const hasRegex = args.regex !== undefined
      if (hasText === hasRegex) {
        throw new DesktopBrokerError(
          'tool_denied',
          'browser_find requires exactly one of "text" or "regex".',
        )
      }
      const out: Record<string, unknown> = {}
      if (hasText) {
        out.text = expectString(args.text, 'text', { minLen: 1, maxLen: 1024 })
      } else {
        out.regex = expectString(args.regex, 'regex', {
          minLen: 1,
          maxLen: 512,
        })
      }
      if (args.maxResults !== undefined) {
        out.maxResults = expectIntInRange(args.maxResults, 'maxResults', 1, 500)
      }
      return { name, arguments: out }
    }

    default:
      throw new DesktopBrokerError(
        'tool_denied',
        `Tool "${name}" is not permitted.`,
      )
  }
}

/**
 * Filter upstream `@playwright/mcp` `tools/list` output to only allowlisted
 * tools and strip forbidden arguments (`filename`, `isolatedContext`) from the
 * advertised JSON Schema.
 */
export function filterUpstreamToolDefinitions(
  tools: readonly DesktopMcpToolDefinition[],
): readonly DesktopMcpToolDefinition[] {
  const filtered: DesktopMcpToolDefinition[] = []
  for (const tool of tools) {
    if (!ALLOWED_TOOL_SET.has(tool.name)) continue
    const stripped = STRIPPED_SCHEMA_PROPERTIES[tool.name]
    if (!stripped || stripped.length === 0) {
      filtered.push(tool)
      continue
    }
    const schema = { ...tool.inputSchema }
    const props = schema.properties
    if (typeof props === 'object' && props !== null && !Array.isArray(props)) {
      const nextProps: Record<string, unknown> = {}
      const strippedSet = new Set(stripped)
      for (const [k, v] of Object.entries(props as Record<string, unknown>)) {
        if (!strippedSet.has(k)) {
          nextProps[k] = v
        }
      }
      schema.properties = nextProps
    }
    if (Array.isArray(schema.required)) {
      const strippedSet = new Set(stripped)
      schema.required = schema.required.filter(
        (k) => typeof k === 'string' && !strippedSet.has(k),
      )
    }
    filtered.push({
      name: tool.name,
      ...(tool.description !== undefined
        ? { description: tool.description }
        : {}),
      inputSchema: schema,
    })
  }
  return filtered
}

function sanitizeTabListLines(
  text: string,
  allowedOrigins: ReadonlySet<string>,
  extraDeniedOrigins: readonly string[],
): string {
  const lines = text.split('\n')
  let inOpenTabsSection = false
  const out: string[] = []
  for (const line of lines) {
    if (/^#{1,6}\s+Open tabs\b/i.test(line)) {
      inOpenTabsSection = true
      out.push(line)
      continue
    }
    if (inOpenTabsSection && /^#{1,6}\s+/.test(line)) {
      inOpenTabsSection = false
      out.push(line)
      continue
    }
    if (inOpenTabsSection) {
      const urlMatch = /\((https?:\/\/[^)\s]+)\)/.exec(line)
      if (urlMatch) {
        const rawUrl = urlMatch[1]!
        const deny = checkNonGrantableTarget(rawUrl, extraDeniedOrigins)
        const origin = extractCanonicalOriginFromUrl(rawUrl)
        if (deny.denied || origin === null || !allowedOrigins.has(origin)) {
          out.push('- [redacted out-of-scope tab]')
          continue
        }
      }
    }
    out.push(line)
  }
  return out.join('\n')
}

/**
 * Rewrite element references to generation-bound `[ref=<epoch>:<ref>]` tokens
 * and scrub out-of-scope tab listings and broker filesystem paths from tool
 * responses.
 */
export function sanitizeToolResult(
  result: DesktopMcpToolResult,
  options: {
    readonly epoch: number
    readonly allowedOrigins: ReadonlySet<string>
    readonly extraDeniedOrigins: readonly string[]
    readonly redactPaths?: readonly string[] | undefined
  },
): DesktopMcpToolResult {
  const redactPaths = (options.redactPaths ?? []).filter((p) => p.length > 0)
  const content: DesktopMcpContentItem[] = result.content.map((item) => {
    if (item.type !== 'text' || typeof item.text !== 'string') {
      return item
    }
    let text = item.text.replace(
      UPSTREAM_REF_TOKEN_RE,
      `[ref=${String(options.epoch)}:$1]`,
    )
    text = sanitizeTabListLines(
      text,
      options.allowedOrigins,
      options.extraDeniedOrigins,
    )
    for (const secretPath of redactPaths) {
      if (text.includes(secretPath)) {
        text = text.replaceAll(secretPath, '<broker-path>')
      }
      const normalized = secretPath.replaceAll('\\', '/')
      if (normalized !== secretPath && text.includes(normalized)) {
        text = text.replaceAll(normalized, '<broker-path>')
      }
    }
    text = text.replace(
      /(?:\.\.[/\\])*\.\.(?:[/\\])?<broker-path>/g,
      '<broker-path>',
    )
    return { ...item, text }
  })

  return {
    content,
    ...(result.isError !== undefined ? { isError: result.isError } : {}),
  }
}
