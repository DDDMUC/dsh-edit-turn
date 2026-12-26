// Behavioural tests for the browser half, against a small DOM implementation.
//
// The static checker proves the bundle is shaped correctly; it cannot see what
// happens when a button is clicked. Two shipped defects lived exactly there:
// the notice banner printed `error.undefined`, and the editor's re-render marker
// only tracked the target seq, so the save button never advanced to the
// confirmation step and the editor became a dead end.
//
// This file drives the real `OverlayEntry` component - the real controller, the
// real DOM code - against a DOM stub, and asserts what a user would see and what
// the network would receive. No browser, no React, no DSH server, no tokens.
//
//   node --test "test/*.test.js"
import assert from 'node:assert/strict'
import { test } from 'node:test'

// --- a DOM small enough to read, complete enough to run the plugin ----------

/** `dshetRevisionFor` -> `data-dshet-revision-for`: what the DOM does to a dataset key. */
function attributeName(key) {
  return `data-${String(key).replace(/[A-Z]/g, (char) => `-${char.toLowerCase()}`)}`
}

class StubElement {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase()
    this.children = []
    this.parentElement = null
    // `dataset.x` and `data-x` are the same thing in the DOM, and the plugin
    // relies on that: it marks a pencil through dataset and finds it again with
    // an attribute selector. Two detached objects here would hide that contract.
    // Deletion is part of that contract too: `delete el.dataset.x` removes the
    // attribute, so a sweep that selects by attribute cannot still see a node
    // the plugin has already given up.
    this.dataset = new Proxy(
      {},
      {
        set: (target, key, value) => {
          target[key] = value
          this.attributes[attributeName(key)] = String(value)
          return true
        },
        deleteProperty: (target, key) => {
          delete target[key]
          delete this.attributes[attributeName(key)]
          return true
        },
      },
    )
    this.style = {}
    this.attributes = {}
    this.listeners = new Map()
    this._classes = new Set()
    this._text = ''
    this.value = ''
    this.disabled = false
    this.innerHTML = ''
  }

  get classList() {
    const set = this._classes
    return {
      add: (...names) => names.forEach((name) => set.add(name)),
      remove: (...names) => names.forEach((name) => set.delete(name)),
      contains: (name) => set.has(name),
    }
  }

  get className() {
    return [...this._classes].join(' ')
  }

  set className(value) {
    this._classes = new Set(String(value).split(/\s+/).filter(Boolean))
  }

  get textContent() {
    // The browser aggregates descendants; the stub has to as well, or a
    // container with a paragraph child looks empty to code that matches rows by
    // their rendered text.
    if (this.children.length > 0) return this._text + this.children.map((child) => child.textContent).join('')
    return this._text
  }

  set textContent(value) {
    this._text = String(value)
    this.children = []
  }

  appendChild(child) {
    // The DOM moves an attached node; a stub that leaves it in its old parent
    // makes the same object appear twice in the tree and hides real bugs.
    if (child.parentElement !== null && child.parentElement !== this) {
      const siblings = child.parentElement.children
      const index = siblings.indexOf(child)
      if (index !== -1) siblings.splice(index, 1)
    }
    child.parentElement = this
    this.children.push(child)
    return child
  }

  /** DOM semantics: moves an existing child, and appends when the reference is null. */
  insertBefore(child, reference) {
    if (child.parentElement !== null) {
      const index = child.parentElement.children.indexOf(child)
      if (index !== -1) child.parentElement.children.splice(index, 1)
    }
    const at = reference === null || reference === undefined ? this.children.length : this.children.indexOf(reference)
    child.parentElement = this
    this.children.splice(at === -1 ? this.children.length : at, 0, child)
    return child
  }

  /** Same, for the revision bubble the plugin plants right after a rewritten row. */
  get nextElementSibling() {
    if (this.parentElement === null) return null
    const siblings = this.parentElement.children
    const index = siblings.indexOf(this)
    return index === -1 || index === siblings.length - 1 ? null : siblings[index + 1]
  }

  /**
   * The mirror of the above, for the bubble planted *before* a rewritten row:
   * that is where it goes when the row has no action bar to keep alive, so
   * displaying the row away cannot take the message with it.
   */
  get previousElementSibling() {
    if (this.parentElement === null) return null
    const siblings = this.parentElement.children
    const index = siblings.indexOf(this)
    return index <= 0 ? null : siblings[index - 1]
  }

  /** Insert a sibling right after this node: how the revision bubble is planted. */
  after(sibling) {
    if (this.parentElement === null) return
    const siblings = this.parentElement.children
    const index = siblings.indexOf(this)
    if (index === -1) return
    const existing = siblings.indexOf(sibling)
    if (existing !== -1) siblings.splice(existing, 1)
    sibling.parentElement = this.parentElement
    this.parentElement.children.splice(index + 1, 0, sibling)
  }

  /** The plugin positions its action relative to a sibling, so this has to exist. */
  get nextSibling() {
    if (this.parentElement === null) return null
    const siblings = this.parentElement.children
    const index = siblings.indexOf(this)
    return index === -1 || index === siblings.length - 1 ? null : siblings[index + 1]
  }

  remove() {
    if (this.parentElement === null) return
    const index = this.parentElement.children.indexOf(this)
    if (index !== -1) this.parentElement.children.splice(index, 1)
    this.parentElement = null
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value)
    // The DOM reflects a `data-*` attribute into `dataset` as well, and this
    // plugin reads those markers both ways (it writes through `dataset` and
    // finds the node again by attribute). A stub that only reflected one way
    // would make a fixture built with `setAttribute('data-dsrr-action', ...)`
    // invisible to a `dataset.dsrrAction` lookup - which is a difference no
    // browser has.
    if (name.startsWith('data-')) {
      const key = name.slice(5).replace(/-([a-z0-9])/g, (_match, char) => char.toUpperCase())
      this.dataset[key] = String(value)
    }
  }

  getAttribute(name) {
    return name in this.attributes ? this.attributes[name] : null
  }

  removeAttribute(name) {
    delete this.attributes[name]
    if (name.startsWith('data-')) {
      const key = name.slice(5).replace(/-([a-z0-9])/g, (_match, char) => char.toUpperCase())
      delete this.dataset[key]
    }
  }

  /** Attribute presence: what a hide-attribution guard asks the DOM. */
  hasAttribute(name) {
    return name in this.attributes
  }

  addEventListener(type, handler, options) {
    const list = this.listeners.get(type) ?? []
    const capture = options === true || (options !== null && options !== undefined && options.capture === true)
    list.push({ handler, capture })
    this.listeners.set(type, list)
  }

  /**
   * Dispatch on this element.
   *
   * The real DOM runs a capture phase from the root down and a bubble phase back
   * up, and React listens for clicks at the root, in the bubble phase. That split
   * is what the plugin relies on when it answers a platform button's press (its
   * listener is registered with `capture: true` and calls `stopPropagation()`),
   * so the two phases are modelled: capture listeners run first, bubble listeners
   * after, and a stopped event reaches neither the later ones nor the element's
   * own `onclick`.
   */
  fire(type, extra = {}) {
    let stopped = false
    const event = {
      type,
      preventDefault() {},
      stopPropagation() {
        stopped = true
      },
      ...extra,
    }
    const handlers = this.listeners.get(type) ?? []
    const run = (item) => {
      if (!stopped) item.handler(event)
    }
    for (const item of handlers) if (item.capture === true) run(item)
    // Both wiring styles are in use: `el.onclick = fn` on the injected actions,
    // `addEventListener` on the editor's textarea.
    const property = this[`on${type}`]
    if (typeof property === 'function' && !stopped) property(event)
    for (const item of handlers) if (item.capture !== true) run(item)
    return event
  }

  getBoundingClientRect() {
    return this.rect ?? { x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20 }
  }

  get isConnected() {
    let node = this
    while (node !== null && node !== undefined) {
      if (node === globalThis.document.body) return true
      node = node.parentElement
    }
    return false
  }

  focus() {
    this.focusCalls = (this.focusCalls ?? 0) + 1
  }

  setSelectionRange(start, end) {
    this.selectionStart = start
    this.selectionEnd = end
  }

  /** Every selector form the plugin uses on an element, lists included. */
  querySelector(selector) {
    const hits = walk(this).filter((node) => matchesAny(node, selector))
    return hits[0] ?? null
  }

  /** Same matcher, every hit: the fallback path counts the pencils in a bar. */
  querySelectorAll(selector) {
    return walk(this).filter((node) => matchesAny(node, selector))
  }

  /** Nearest ancestor (or self) matching the selector. */
  /** Node.childNodes: the plugin walks a row's own nodes to read the host's text. */
  get childNodes() {
    return this.children
  }

  closest(selector) {
    let node = this
    while (node !== null && node !== undefined) {
      if (matchesAny(node, selector)) return node
      node = node.parentElement
    }
    return null
  }

  /** Element.matches, so the plugin can test the row element itself. */
  matches(selector) {
    return matchesAny(this, selector)
  }

  /**
   * Node.contains. A plugin asks it to tell its own subtree from a stranger's
   * ("is this sibling mine to hide?"), and a double without it would answer
   * `undefined` - silently disabling the very guard under test.
   */
  contains(other) {
    if (other === null || other === undefined) return false
    if (other === this) return true
    return walk(this).includes(other)
  }
}

/** Pre-order (document order) traversal: a stack would reverse every sibling list. */
function walk(root) {
  const out = []
  const visit = (node) => {
    for (const child of node.children) {
      out.push(child)
      visit(child)
    }
  }
  visit(root)
  return out
}

/**
 * A selector list is the union of its parts.
 *
 * The plugin namespaces its injected nodes with `[data-dshet-action-host="1"]`
 * and probes for them with an exact-value selector, plus a class fallback a
 * bundle older than this one left behind - one comma-separated query in the
 * browser, and therefore one here.
 */
function matchesAny(node, selector) {
  const parts = String(selector)
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
  return parts.some((part) => matches(node, part))
}

function matches(node, selector) {
  if (selector === '*') return true
  const tag = /^([a-z][a-z0-9-]*)$/.exec(selector)
  if (tag !== null) return node.tagName === tag[1].toUpperCase()
  // `.class:not([attr])` - a class plus the absence of an attribute. The
  // fallback path uses it to tell its own pencil apart from the strip's.
  const negated = /^\.([\w-]+):not\(\[([\w-]+)\]\)$/.exec(selector)
  if (negated !== null) {
    const [, name, attr] = negated
    return node._classes.has(name) && !(attr in node.attributes)
  }
  if (selector.startsWith('.') && !selector.includes('[')) return node._classes.has(selector.slice(1))
  const contains = /^\[([a-z-]+)\*="([^"]+)"\]$/.exec(selector)
  if (contains !== null) {
    const [, attr, needle] = contains
    const value = attr === 'class' ? node.className : node.attributes[attr]
    return typeof value === 'string' && value.includes(needle)
  }
  // `[data-x="1"]` - the namespace attribute of an injected node.
  const valued = /^\[([a-z-]+)="([^"]*)"\]$/.exec(selector)
  if (valued !== null) return node.attributes[valued[1]] === valued[2]
  const exact = /^\[([a-z-]+)\]$/.exec(selector)
  if (exact !== null) return exact[1] in node.attributes
  return false
}

// --- harness ----------------------------------------------------------------

const SESSION_ID = 'session-11111111-2222-4333-8444-555555555555'
const ROW_KEY = 'row-1'

/**
 * The bundle registers its factory through `window.__ModuleLoader__` exactly
 * once per process, and ESM caching means a second `import()` never re-runs it.
 * Caching the factory is also what gives each test its own instance: calling it
 * builds fresh closures over the current stubs.
 */
let bundleFactory = null

/**
 * Load the bundle and return the registered overlay component plus its deps.
 *
 * `shared.document` reuses the page an earlier call built. That is the reload
 * case: the factory runs again - a genuinely new module instance with its own
 * closures, its own WeakMap and its own layer - over the DOM the previous
 * instance had already injected into, which is where the pencils used to stack.
 */
async function loadBundle(shared = null) {
  const reused = shared !== null && shared !== undefined && shared.document !== undefined
  const rows = []
  const documentListeners = new Map()
  const document = reused ? shared.document : {
    body: new StubElement('body'),
    head: new StubElement('head'),
    createElement: (tag) => new StubElement(tag),
    // The plugin watches document-level pointerdown to learn "the user pressed
    // outside the editor"; tests fire it through `fireDocument`.
    addEventListener(type, handler) {
      const list = documentListeners.get(type) ?? []
      list.push(handler)
      documentListeners.set(type, list)
    },
    removeEventListener(type, handler) {
      const list = documentListeners.get(type) ?? []
      documentListeners.set(type, list.filter((item) => item !== handler))
    },
    fireDocument(type, event) {
      for (const handler of documentListeners.get(type) ?? []) handler(event)
    },
    querySelector: (selector) => walk(document.body).find((node) => matchesAny(node, selector)) ?? null,
    querySelectorAll(selector) {
      const all = walk(document.body)
      if (selector === '[data-chat-flow-key]') return all.filter((node) => 'data-chat-flow-key' in node.attributes)
      return all.filter((node) => matchesAny(node, selector))
    },
  }
  globalThis.document = document
  // Where the platform's own clipboard writer lands, so a test can read back
  // what a press would have pasted. It hangs off the document because a reload
  // reuses the page, and both instances write into the same record.
  if (document.clipboard === undefined) document.clipboard = []
  const clipboard = document.clipboard
  // The platform's clipboard object. Its writer is what every copy goes through -
  // the host's own button included - so the plugin wraps THIS, and a test can call
  // it directly to model a host that copies without the plugin's button handover.
  // Node has a `navigator` global of its own (userAgent and friends), so the
  // clipboard is added to whatever is there rather than to a fresh object.
  // `navigator` is Node's own global and outlives a harness, so the writer is
  // re-pointed at THIS page's record every time: a write must land in the array the
  // test that caused it reads back.
  if (globalThis.navigator === undefined) globalThis.navigator = {}
  globalThis.navigator.clipboard = {
    writeText: (value) => {
      clipboard.push(String(value))
      return Promise.resolve(true)
    },
  }
  const windowListeners = new Map()
  globalThis.window = {
    __ModuleLoader__: { load: ({ factory }) => { bundleFactory = factory } },
    setTimeout: (fn) => setTimeout(fn, 0),
    clearTimeout: (id) => clearTimeout(id),
    addEventListener(type, handler) {
      const list = windowListeners.get(type) ?? []
      list.push(handler)
      windowListeners.set(type, list)
    },
    removeEventListener(type, handler) {
      const list = windowListeners.get(type) ?? []
      windowListeners.set(type, list.filter((item) => item !== handler))
    },
  }
  globalThis.HTMLElement = StubElement
  let chatObserver
  globalThis.MutationObserver = class {
    constructor(callback) { this.callback = callback }
    observe(target, options) {
      if (target === document.body && options.childList && options.subtree) {
        this.options = options
        chatObserver = this
      }
    }
    disconnect() { if (chatObserver === this) chatObserver = undefined }
  }
  globalThis.requestAnimationFrame = (fn) => fn()

  // A React whose effects actually run, so the component's DOM pass happens.
  const react = {
    useEffect: (fn) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    // Read through the initialiser on every render: the component under test
    // subscribes to its own controller, and a fresh render must see the state
    // the test just published.
    useState: (init) => {
      const slot = { value: typeof init === 'function' ? init() : init }
      return [slot.value, (next) => { slot.value = next }]
    },
    // The plugin is otherwise DOM-only; this is used by the markdown bubble
    // mount, which is the one React component it renders itself.
    createElement: (type, props) => ({ type, props: props ?? {} }),
  }
  const cleanups = []
  // The runtime the host ships reads `config.key` without a null check, so a
  // `jsx(Type, null)` that a tolerant stub waved through threw in the browser,
  // the slot boundary caught it and the entry was abdicated for the whole page -
  // the pencil simply never appeared, with nothing in the console the user saw.
  // Fail here instead, on the same call the runtime would have made.
  const assertConfig = (type, props) => {
    if (props === null || props === undefined) {
      throw new TypeError(`Cannot read properties of ${props} (reading 'key')`)
    }
    return { type, props }
  }
  const jsx = assertConfig
  const jsxs = assertConfig
  // Mounted markdown occurrences, so a test can see that the bubble went through
  // the host renderer instead of the plain text node.
  const mountedMarkdown = []
  const requireStub = (id) => {
    if (id === 'react') return react
    if (id === 'react/jsx-runtime') return { jsx, jsxs, Fragment: 'Fragment' }
    if (id === 'react-dom/client') {
      return {
        createRoot: (host) => {
          const record = { host, unmounted: false }
          mountedMarkdown.push(record)
          return {
            render: (element) => {
              record.element = element
              // React manages the container's CHILDREN, not its class: the host
              // element keeps the class the plugin gave it.
              const rendered = host.ownerDocument === undefined ? null : null
              const child = new StubElement('div')
              child.className = 'markdown-rendered'
              child.textContent = String(element?.props?.text ?? '')
              host.textContent = ''
              host.appendChild(child)
            },
            unmount: () => {
              record.unmounted = true
              host.textContent = ''
            },
          }
        },
      }
    }
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return {
      MarkdownText: function MarkdownText() {},
      // The platform's own clipboard write, which its copy button (and now this
      // plugin, on a rewritten row) calls. Same shape - a promise for "accepted" -
      // and it records the text where the real one would put it.
      writeClipboard: (text) => {
        clipboard.push(text)
        return Promise.resolve(true)
      },
    }
    throw new Error(`unexpected require(${id})`)
  }

  if (bundleFactory === null) await import(new URL('../lib/client.js', import.meta.url).href)
  const exports = bundleFactory(requireStub)

  const dictionaries = []
  const registrations = []
  // What the plugin asked to be cleaned up when it goes away. The host keeps
  // these and runs them when the fiber is disposed (a reload, a toggle), and the
  // harness does the same, so a test can play that unload.
  const effectDisposers = []
  const ctx = {
    effect: (fn) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') effectDisposers.push(cleanup)
      return () => {}
    },
    locale: { register: (namespace, dict) => dictionaries.push({ namespace, dict }) },
    slots: {
      inject: (_name, callback) => callback(),
      register: (definition, component) => registrations.push({ definition, component }),
    },
  }
  exports.apply(ctx)

  // Picked by name, not by index: this plugin registers more than one entry, and
  // the order they were added in is not part of any contract.
  const overlay = registrations.find((entry) => entry.definition.name === 'conversation.input.overlay')
  if (overlay === undefined) throw new Error('the overlay entry was never registered')
  const { definition, component } = overlay
  const props = definition.inject(SESSION_ID)
  const dict = dictionaries[0].dict.zh
  // A key an entry's own namespace does not define resolves against the SHARED
  // `common` dictionary in the host (dsh-client-locale's `translate` does the
  // fallback). The platform's own copy button is labelled from there, so a
  // harness that stopped at the plugin's dictionary would read the key itself.
  const common = { copy: '复制', copied: '复制成功' }
  const t = (key) => (key in dict ? dict[key] : key in common ? common[key] : key)
  return {
    component,
    // The module namespace the bundle built: what a composing bundle reads
    // (ConfigCard) is visible here.
    exports,
    controller: props.controller,
    t,
    document,
    mutate: (...records) => chatObserver.callback(records.filter(({ type, attributeName }) =>
      type !== 'attributes' || (chatObserver.options.attributes && chatObserver.options.attributeFilter.includes(attributeName)))),
    clipboard,
    cleanups,
    rows,
    fresh: () => cleanups.splice(0).forEach((fn) => fn()),
    // The plugin fiber going away: every disposer it registered runs, newest
    // first, the way the host disposes a fiber.
    dispose: () => effectDisposers.splice(0).reverse().forEach((fn) => fn()),
    registrations,
    // Every markdown occurrence mounted into a rewritten-prompt bubble.
    mountedMarkdown,
  }
}

/** One user row whose only editable target is seq 2. */
function mountRow(document, key = ROW_KEY) {
  const row = document.createElement('div')
  // `row.dataset` is left as the element's own (proxied) dataset: the plugin
  // marks a row it hides through `dataset`, and the sweep that takes that hide
  // back selects the row by the attribute that write produces. A fixture with a
  // plain object for a dataset would make that marker invisible to the query and
  // hide exactly the behaviour under test.
  row.setAttribute('data-chat-flow-key', key)
  const actions = document.createElement('span')
  actions.className = 'message_actions'
  row.appendChild(actions)
  document.body.appendChild(row)
  return row
}

/**
 * A user row shaped the way the platform actually ships one: a slot container,
 * a layout row, the message stack and the action bar as siblings of it.
 *
 * The class names are CSS-module hashes exactly as the browser sees them, which
 * is the point: the plugin may only rely on the stable `_actions` suffix, and a
 * fixture built out of plugin class names would prove nothing about that. The
 * idealised single-child row above cannot express "the message and the bar are
 * separate branches", which is what hiding a row has to get right.
 */
function mountHostUserRow(document, key = ROW_KEY) {
  const row = document.createElement('div')
  row.setAttribute('data-chat-flow-key', key)
  row.setAttribute('data-chat-flow-kind', 'user')

  const slot = document.createElement('div')
  slot.setAttribute('data-slot', 'conversation.chat.node')

  const layout = document.createElement('div')
  layout.className = 'Sixlwa_userRow'

  const stack = document.createElement('div')
  stack.className = 'Sixlwa_userStack'
  const bubble = document.createElement('div')
  bubble.className = 'Sixlwa_bubble'
  stack.appendChild(bubble)

  const bar = document.createElement('div')
  bar.className = 'xzv4MW_actions'
  const time = document.createElement('span')
  time.className = 'xzv4MW_timeStart'
  time.textContent = '9月25日 19:19'
  const copy = document.createElement('button')
  copy.className = 'xzv4MW_action'
  copy.setAttribute('aria-label', '复制')
  bar.appendChild(time)
  bar.appendChild(copy)

  layout.appendChild(stack)
  layout.appendChild(bar)
  slot.appendChild(layout)
  row.appendChild(slot)
  document.body.appendChild(row)
  return { row, stack, bubble, bar, time, copy }
}

const snapshotFor = (seq) => ({ nodes: new Map([[ROW_KEY, { kind: 'user', data: { seq }, anchorSeq: seq }]]) })

/** Render the component the way the slot runtime does, then return the DOM. */
function render(harness, controller, snapshot) {
  harness.fresh()
  harness.component({
    useChat: () => snapshot,
    useEditTurn: () => controller.getSnapshot(),
    controller,
    t: harness.t,
  })
}

const byClass = (root, className) => walk(root).filter((node) => node._classes.has(className))

/**
 * The bubble standing in for a rewritten prompt, wherever the plugin planted it.
 *
 * Normally it sits inside the row it replaced, ahead of the action bar; a row
 * with no bar to keep is displayed away entirely, so the bubble is then parked
 * before the row where hiding the row cannot take it.
 */
function revisionBubble(row) {
  const inside = row.querySelector('.dshet-revision')
  if (inside !== null) return inside
  const previous = row.previousElementSibling
  return previous !== null && previous.classList.contains('dshet-revision') ? previous : null
}

// The editor is hosted on a layer of its own (outside the message row, where
// the host's re-renders cannot reach it), so tests look it up in the document.
const editorIn = (harness) => harness.document.body.querySelector('.dshet-editor')

const editorText = (harness) => {
  const box = editorIn(harness)
  if (box === null) return null
  const buttons = byClass(box, 'dshet-btn')
  return { button: buttons[0] ? buttons[0].textContent : null, buttons: buttons.map((b) => b.textContent) }
}

async function readyController() {
  const harness = await loadBundle()
  mountRow(harness.document)
  const snapshot = snapshotFor(2)
  // The controller loads `/state` first; answer it with one editable turn.
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, hidden: [], turns: [{ seq: 2, turn: 1, messageId: 'm-u1', text: 'original', attachments: 0 }], config: { confirm: true } }),
  })
  await harness.controller.load()
  render(harness, harness.controller, snapshot)
  // The first DOM pass sees a changed row count and refreshes; let it settle so
  // a later explicit load(true) is not answered by a stale in-flight request.
  await harness.controller.load()
  return { harness, controller: harness.controller, snapshot, row: harness.document.body.children[0] }
}

// --- tests ------------------------------------------------------------------

test('the edit action is injected onto the user row', async () => {
  const { row, harness } = await readyController()
  const actions = byClass(row, 'dshet-action')
  assert.equal(actions.length, 1, 'one edit action')
  assert.equal(actions[0].getAttribute('aria-label'), '编辑这条消息')
  // It is placed in the row's own action bar when the host UI has one.
  assert.equal(actions[0].parentElement.className, 'dshet-action-host')
  assert.equal(actions[0].parentElement.parentElement.className, 'message_actions')
  assert.equal(harness.document.body.children.length, 1)
})

test('the edit observer ignores unrelated and injected mutations, including on a blank page', async (t) => {
  const { harness, row, controller } = await readyController()
  const { document, mutate } = harness
  const scans = t.mock.method(document, 'querySelectorAll')
  const lookup = t.mock.method(document, 'querySelector')
  const sidebar = document.createElement('aside')
  document.body.appendChild(sidebar)
  sidebar.appendChild(document.createElement('button'))
  const noise = { target: document.body, addedNodes: [sidebar], removedNodes: [] }
  const host = row.querySelector('.dshet-action-host')
  const revision = document.createElement('div')
  revision.className = 'dshet-revision'
  row.appendChild(revision)
  mutate(noise, { target: sidebar, addedNodes: [{ nodeType: 3 }], removedNodes: [] })
  mutate({ target: host.parentElement, addedNodes: [host], removedNodes: [] },
    { target: row, addedNodes: [revision], removedNodes: [] },
    { target: revision, addedNodes: [document.createElement('p')], removedNodes: [] })
  assert.equal(scans.mock.callCount() + lookup.mock.callCount(), 0)
  row.remove()
  mutate({ target: document.body, addedNodes: [], removedNodes: [row] })
  assert.equal(controller.rowCount, 0)
  const before = scans.mock.callCount() + lookup.mock.callCount()
  mutate(noise)
  assert.equal(scans.mock.callCount() + lookup.mock.callCount(), before)
  const wrapper = document.createElement('section')
  const replacement = mountRow(document)
  wrapper.appendChild(replacement)
  document.body.appendChild(wrapper)
  mutate(noise, { target: document.body, addedNodes: [wrapper], removedNodes: [] })
  assert.equal(byClass(replacement, 'dshet-action').length, 1, 'first flow after an empty view')
  const next = mountRow(document)
  wrapper.remove()
  mutate({ target: document.body, addedNodes: [next], removedNodes: [wrapper] })
  assert.equal(byClass(next, 'dshet-action').length, 1, 'same-size flow replacement')
})

test('the edit observer repairs a lost bar immediately and drops stale scheduled passes', async (t) => {
  const { harness, row } = await readyController()
  const { document, mutate } = harness
  const frames = []
  t.mock.method(globalThis, 'requestAnimationFrame', (fn) => frames.push(fn))
  const content = { target: row, addedNodes: [document.createElement('p')], removedNodes: [] }
  mutate(content)
  mutate(content)
  assert.equal(frames.length, 1, 'coalesces row changes')
  const old = row.querySelector('[class*="_actions"]')
  old.remove()
  const bar = document.createElement('div')
  bar.className = 'message_actions'
  row.appendChild(bar)
  mutate(content, { target: row, addedNodes: [bar], removedNodes: [old] })
  assert.equal(byClass(bar, 'dshet-action').length, 1, 'later records can request urgent repair')
  const scans = t.mock.method(document, 'querySelectorAll')
  frames.shift()()
  assert.equal(scans.mock.callCount(), 0, 'repair superseded the pending pass')
  mutate(content)
  harness.fresh()
  frames.shift()()
  assert.equal(scans.mock.callCount(), 0, 'old conversation cannot run after cleanup')
})

test('the edit observer catches a recycled flow key without child changes', async () => {
  const { harness, row } = await readyController()
  row.remove()
  const recycled = mountRow(harness.document, 'not-loaded')
  harness.mutate({ target: harness.document.body, addedNodes: [recycled], removedNodes: [row] })
  assert.equal(byClass(recycled, 'dshet-action').length, 0)
  recycled.setAttribute('data-chat-flow-key', ROW_KEY)
  harness.mutate({ type: 'attributes', target: recycled, attributeName: 'data-chat-flow-key' })
  assert.equal(byClass(recycled, 'dshet-action').length, 1)
})

test('no notice banner is rendered while nothing has failed', async () => {
  const { harness, controller, snapshot } = await readyController()
  const tree = harness.component({ useChat: () => snapshot, useEditTurn: () => controller.getSnapshot(), controller, t: harness.t })
  const found = JSON.stringify([tree], (key, value) => value).includes('dshet-notice')
  assert.equal(found, false, 'the notice div must not exist when notice is null')
})

test('clicking the action opens a prefilled in-place editor', async () => {
  const { harness, controller, snapshot, row } = await readyController()
  byClass(row, 'dshet-action')[0].fire('click')
  render(harness, controller, snapshot)
  assert.ok(editorIn(harness), 'the editor appears on the row')
  assert.deepEqual(editorText(harness).buttons, ['取消', '保存'])
  const area = walk(editorIn(harness)).find((node) => node.tagName === 'TEXTAREA')
  assert.equal(area.value, 'original', 'the original text is pre-filled')
  assert.equal(area.disabled, false)
})

test('a pointer press opens the pencil even if the host rebuilds the row under it', async () => {
  const { harness, controller, snapshot, row } = await readyController()
  const pencil = byClass(row, 'dshet-action')[0]
  // The press is the action, not the click that follows it: when the host
  // re-renders the row between mousedown and mouseup, the click never fires,
  // and from outside the button simply "does nothing".
  pencil.fire('pointerdown')
  render(harness, controller, snapshot)
  assert.ok(editorIn(harness), 'the editor appeared on the press')
  // The pass re-ran above (as it does on every snapshot) but the button keeps
  // its press guard, so the release-click on the same node must not open again
  // and reset the draft.
  const area = walk(editorIn(harness)).find((node) => node.tagName === 'TEXTAREA')
  area.value = 'already typing'
  area.fire('input')
  pencil.fire('click')
  render(harness, controller, snapshot)
  const again = walk(editorIn(harness)).find((node) => node.tagName === 'TEXTAREA')
  assert.equal(again.value, 'already typing', 'the swallowed click did not re-open the editor')
})

test('Enter acts, Shift+Enter breaks the line, Escape leaves', async () => {
  const { harness, controller, snapshot, row } = await readyController()
  byClass(row, 'dshet-action')[0].fire('pointerdown')
  render(harness, controller, snapshot)

  const area = walk(editorIn(harness)).find((node) => node.tagName === 'TEXTAREA')
  area.value = 'typed instead'
  area.fire('input')
  area.fire('keydown', { key: 'Enter', shiftKey: true })
  render(harness, controller, snapshot)
  assert.deepEqual(editorText(harness).buttons, ['取消', '保存'], 'Shift+Enter writes a newline, it does not save')
  // A composition in progress owns its Enter: committing Chinese/Japanese text
  // must never count as saving. Two shapes arrive - the conventional
  // `isComposing` one and the legacy `keyCode 229` one the platform also guards.
  area.fire('keydown', { key: 'Enter', isComposing: true })
  render(harness, controller, snapshot)
  assert.deepEqual(editorText(harness).buttons, ['取消', '保存'], 'a composing Enter does not save')
  area.fire('keydown', { key: 'Enter', keyCode: 229 })
  render(harness, controller, snapshot)
  assert.deepEqual(editorText(harness).buttons, ['取消', '保存'], 'the commit-Enter of an IME does not save either')

  area.fire('keydown', { key: 'Enter' })
  render(harness, controller, snapshot)
  assert.deepEqual(editorText(harness).buttons, ['取消', '确认执行'], 'Enter advances like the save button')

  const frozen = walk(editorIn(harness)).find((node) => node.tagName === 'TEXTAREA')
  frozen.fire('keydown', { key: 'Escape' })
  render(harness, controller, snapshot)
  assert.deepEqual(editorText(harness).buttons, ['取消', '保存'], 'Escape steps back out of the confirmation')

  const back = walk(editorIn(harness)).find((node) => node.tagName === 'TEXTAREA')
  back.fire('keydown', { key: 'Escape' })
  render(harness, controller, snapshot)
  assert.equal(editorIn(harness), null, 'Escape again closes the editor')
})

test('an in-place editor keeps the bubble height and lets the textarea scroll', async () => {
  const { harness, controller, snapshot, row } = await readyController()
  byClass(row, 'dshet-action')[0].fire('pointerdown')
  render(harness, controller, snapshot)
  const area = walk(editorIn(harness)).find((node) => node.tagName === 'TEXTAREA')
  area.scrollHeight = 120
  area.fire('input')
  assert.equal(area.style.height, '120px', 'the textarea hugs its content')
  const promptFooter = byClass(editorIn(harness), 'dshet-footer')[0]
  assert.equal(promptFooter.children[promptFooter.children.length - 1].className, 'dshet-footer-actions', 'the user side puts the function keys on the right')
})

test('the center style renders a centred panel with an auto-growing textarea', async () => {
  const { harness, controller, snapshot, row } = await readyController()
  const previous = { height: globalThis.window.innerHeight, width: globalThis.window.innerWidth }
  try {
    globalThis.window.innerHeight = 700
    globalThis.window.innerWidth = 1000
    controller.editorStyle = 'center'
    byClass(row, 'dshet-action')[0].fire('pointerdown')
    render(harness, controller, snapshot)
    const box = editorIn(harness)
    assert.equal(box.style.width, '984px', 'the panel takes the viewport width')
    assert.equal(box.style.left, '8px', 'and is centred')
    assert.equal(box.dataset.dshetInplace, undefined, 'center is not an in-place box')
    const area = walk(box).find((node) => node.tagName === 'TEXTAREA')
    area.scrollHeight = 120
    area.fire('input')
    assert.equal(area.style.height, '122px', 'the textarea grows with its content')
    const footer = byClass(box, 'dshet-footer')[0]
    assert.equal(footer.style.position, 'static', 'the controls get a flow row, not an overlay')
  } finally {
    if (previous.height === undefined) delete globalThis.window.innerHeight
    else globalThis.window.innerHeight = previous.height
    if (previous.width === undefined) delete globalThis.window.innerWidth
    else globalThis.window.innerWidth = previous.width
  }
})

test('a window resize re-places the editor instead of keeping the old geometry', async () => {
  const { harness, controller, snapshot, row } = await readyController()
  const previous = { height: globalThis.window.innerHeight, width: globalThis.window.innerWidth }
  try {
    globalThis.window.innerHeight = 700
    globalThis.window.innerWidth = 1000
    controller.editorStyle = 'center'
    byClass(row, 'dshet-action')[0].fire('pointerdown')
    render(harness, controller, snapshot)
    assert.equal(editorIn(harness).style.width, '984px', 'the panel starts at the first viewport width')

    globalThis.window.innerWidth = 700
    harness.document.fireDocument('scroll')
    assert.equal(editorIn(harness).style.width, '684px', 'a resize re-measures the viewport, not only the row')
  } finally {
    if (previous.height === undefined) delete globalThis.window.innerHeight
    else globalThis.window.innerHeight = previous.height
    if (previous.width === undefined) delete globalThis.window.innerWidth
    else globalThis.window.innerWidth = previous.width
  }
})

test('the bubble style is exactly the message block', async () => {
  const { harness, controller, snapshot, row } = await readyController()
  const previous = { height: globalThis.window.innerHeight, width: globalThis.window.innerWidth }
  try {
    globalThis.window.innerHeight = 700
    globalThis.window.innerWidth = 1000
    controller.editorStyle = 'bubble'
    const bubble = harness.document.createElement('div')
    bubble.className = 'fake_bubble'
    bubble.rect = { x: 557, y: 420, left: 557, top: 420, right: 865, bottom: 463, width: 308, height: 43 }
    row.appendChild(bubble)
    byClass(row, 'dshet-action')[0].fire('pointerdown')
    render(harness, controller, snapshot)
    const box = editorIn(harness)
    assert.equal(box.style.width, '308px', 'bubble width')
    assert.equal(box.style.left, '557px', 'bubble left')
    assert.equal(box.style.top, '420px', 'bubble top')
    assert.equal(box.style.height, '150px', 'minimum height for the buttons')
    const frame = walk(box).find((node) => node.className === 'dshet-frame')
    assert.equal(frame.style.display, 'none', 'the row frame is off in bubble mode')
    const area = walk(box).find((node) => node.tagName === 'TEXTAREA')
    assert.match(String(area.style.background), /dshet-panel|rgb|#/, 'the textarea is opaque so the original text cannot show through')
  } finally {
    if (previous.height === undefined) delete globalThis.window.innerHeight
    else globalThis.window.innerHeight = previous.height
    if (previous.width === undefined) delete globalThis.window.innerWidth
    else globalThis.window.innerWidth = previous.width
  }
})

test('the editor does not embed the style switcher; the settings page owns it', async () => {
  const { harness, controller, snapshot, row } = await readyController()
  byClass(row, 'dshet-action')[0].fire('pointerdown')
  render(harness, controller, snapshot)
  assert.equal(byClass(editorIn(harness), 'dshet-style').length, 0, 'no style picker inside the dialog')
})

test('a rebuilt editor never steals focus from what the user is typing in', async () => {
  const { harness, controller, snapshot, row } = await readyController()
  byClass(row, 'dshet-action')[0].fire('pointerdown')
  render(harness, controller, snapshot)
  const first = walk(editorIn(harness)).find((node) => node.tagName === 'TEXTAREA')
  assert.equal(first.focusCalls, 1, 'opening the editor focuses it')

  // The user moves to the composer and the host re-renders the row: the box is
  // rebuilt, and it must not pull the caret back out of the composer.
  controller.editorFocus = false
  controller.publish({ failure: 'generic' })
  render(harness, controller, snapshot)
  const second = walk(editorIn(harness)).find((node) => node.tagName === 'TEXTAREA')
  assert.notEqual(second, first, 'the host re-render rebuilt the box')
  assert.equal(second.focusCalls ?? 0, 0, 'and the rebuild left the focus alone')
})

test('a rebuild mid-typing hands the focus back, at the caret', async () => {
  const { harness, controller, snapshot, row } = await readyController()
  byClass(row, 'dshet-action')[0].fire('pointerdown')
  render(harness, controller, snapshot)
  const first = walk(editorIn(harness)).find((node) => node.tagName === 'TEXTAREA')
  controller.editorFocus = true
  first.selectionStart = 1
  first.selectionEnd = 1

  controller.publish({ failure: 'generic' })
  render(harness, controller, snapshot)
  const second = walk(editorIn(harness)).find((node) => node.tagName === 'TEXTAREA')
  assert.equal(second.focusCalls, 1, 'the user was typing here, so the rebuild refocuses')
  assert.equal(second.selectionStart, 1, 'and the caret is where it was')
})

test('pressing the pencil again keeps what was typed', async () => {
  const { harness, controller, snapshot, row } = await readyController()
  const pencil = byClass(row, 'dshet-action')[0]
  pencil.fire('pointerdown')
  render(harness, controller, snapshot)
  const area = walk(editorIn(harness)).find((node) => node.tagName === 'TEXTAREA')
  area.value = 'half-written'
  area.fire('input')

  pencil.fire('pointerdown')
  render(harness, controller, snapshot)
  const again = walk(editorIn(harness)).find((node) => node.tagName === 'TEXTAREA')
  assert.equal(again.value, 'half-written', 're-opening the same edit must not reset the draft')
})

test('the editor leaves when the conversation view does', async () => {
  const { harness, controller, snapshot, row } = await readyController()
  byClass(row, 'dshet-action')[0].fire('pointerdown')
  render(harness, controller, snapshot)
  assert.ok(editorIn(harness), 'the editor is open')

  // The composer card - and this entry with it - unmounts: the user switched
  // to Settings. Nothing re-adds the editor afterwards, so it must clear up
  // after itself; left behind it floated over whatever came next.
  harness.fresh()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(editorIn(harness), null, 'the editor did not stay behind')
  assert.equal(byClass(harness.document.body, 'dshet-layer').length, 0, 'and neither did its layer')
})

test('a strayed revision bubble is reused, not duplicated', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const host = mountHostUserRow(harness.document, 'row-stray')
  // A bubble for this row parked where the old lookup could not see it: not a
  // child of the row, and not its immediate previous sibling. The next pass
  // used to plant a second bubble next to it - two identical bubbles on screen.
  const stray = harness.document.createElement('div')
  stray.className = 'dshet-revision'
  stray.dataset.dshetRevisionFor = 'row-stray'
  harness.document.body.appendChild(stray)
  const spacer = harness.document.createElement('div')
  harness.document.body.appendChild(spacer)

  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => revisedState() })
  await controller.load(true)
  render(harness, controller, { nodes: new Map([['row-stray', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]) })

  const bubbles = byClass(harness.document.body, 'dshet-revision')
  assert.equal(bubbles.length, 1, 'exactly one bubble for the row')
  assert.equal(bubbles[0], stray, 'the stray one was adopted rather than a second one planted')
  assert.equal(bubbles[0].textContent, 'revised prompt', 'and it carries the current wording')
})

test('a rewritten prompt is rendered as markdown when the markdown bubble plugin is installed', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const row = mountRow(harness.document)
  const save = globalThis.__DSH_MARKDOWN_BUBBLE__
  globalThis.__DSH_MARKDOWN_BUBBLE__ = { version: '0.1.5', seats: ['user', 'steering'] }
  try {
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => revisedState() })
    await controller.load(true)
    render(harness, controller, { nodes: new Map([[ROW_KEY, { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]) })

    const bubble = byClass(harness.document.body, 'dshet-revision')[0]
    assert.ok(bubble, 'the rewritten prompt bubble is drawn')
    const textNode = byClass(bubble, 'dshet-revision-text')[0]
    assert.ok(textNode, 'the text lives in the revision text node')
    assert.ok(byClass(textNode, 'markdown-rendered')[0], 'it went through the host markdown renderer')
    assert.equal(textNode.textContent, 'revised prompt', 'and carries the rewritten wording')
    assert.equal(harness.mountedMarkdown.length, 1, 'one markdown occurrence was mounted')
    assert.equal(harness.mountedMarkdown[0].element.props.text, 'revised prompt', 'with the rewritten text')
  } finally {
    if (save === undefined) delete globalThis.__DSH_MARKDOWN_BUBBLE__
    else globalThis.__DSH_MARKDOWN_BUBBLE__ = save
  }
})

test('without the markdown bubble plugin the rewritten prompt stays plain text', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  mountRow(harness.document)
  const save = globalThis.__DSH_MARKDOWN_BUBBLE__
  delete globalThis.__DSH_MARKDOWN_BUBBLE__
  try {
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => revisedState() })
    await controller.load(true)
    render(harness, controller, { nodes: new Map([[ROW_KEY, { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]) })

    const bubble = byClass(harness.document.body, 'dshet-revision')[0]
    assert.ok(bubble, 'the rewritten prompt bubble is drawn')
    // Plain, because every OTHER user bubble on this page is plain: the host
    // draws them with `white-space: pre-wrap`.
    assert.equal(bubble.textContent, 'revised prompt', 'the wording is there')
    assert.equal(harness.mountedMarkdown.length, 0, 'and nothing was mounted')
  } finally {
    if (save !== undefined) globalThis.__DSH_MARKDOWN_BUBBLE__ = save
  }
})

test('rewriting the same prompt twice keeps the bubble and the pencil', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const host = mountHostUserRow(harness.document, 'row-chain')
  // Two rewrites of one message: 2 -> 7, then 7 -> 9. The row stands for 2, so
  // a single hop lands on 7 - shadowed, no entry left - and the bubble and the
  // pencil used to disappear after the second save.
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      hidden: [{ seq: 2, turn: 1, replacement: 7 }, { seq: 7, turn: 1, replacement: 9 }],
      turns: [{ seq: 9, turn: 1, messageId: 'm-u1', text: '改了两遍', attachments: 0 }],
      replies: [],
      config: { confirm: false },
    }),
  })
  await controller.load(true)
  const snapshot = { nodes: new Map([['row-chain', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]) }
  render(harness, controller, snapshot)

  const bubbles = byClass(harness.document.body, 'dshet-revision')
  assert.equal(bubbles.length, 1, 'the bubble is still drawn')
  assert.equal(bubbles[0].textContent, '改了两遍', 'showing the wording of the LAST rewrite')
  const pencil = byClass(host.row, 'dshet-action')[0]
  assert.ok(pencil, 'and the pencil is still there')

  pencil.fire('pointerdown')
  render(harness, controller, snapshot)
  const area = walk(editorIn(harness)).find((node) => node.tagName === 'TEXTAREA')
  assert.equal(area.value, '改了两遍', 'editing the head of the chain, not the shadowed one')
})

test('the pencil on a rewritten prompt still opens its editor', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const host = mountHostUserRow(harness.document, 'row-rev')
  // revisedState: the prompt is rewritten, so the row is collapsed and its
  // pencil points at the revision - a replacement event, which no row covers.
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => revisedState() })
  await controller.load(true)
  render(harness, controller, { nodes: new Map([['row-rev', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]) })

  const pencil = byClass(host.row, 'dshet-action')[0]
  assert.ok(pencil, 'the collapsed row still carries the pencil')
  pencil.fire('pointerdown')
  render(harness, controller, { nodes: new Map([['row-rev', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]) })

  const box = editorIn(harness)
  assert.ok(box, 'pressing it opens the editor')
  const area = walk(box).find((node) => node.tagName === 'TEXTAREA')
  assert.equal(area.value, 'revised prompt', 'prefilled with the wording that stands in for it')
  assert.equal(box.parentElement.className, 'dshet-layer', 'and it is hosted on the layer')
})

test('a rolled-back turn tail disappears instead of stacking an empty strip', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const host = mountHostUserRow(harness.document, 'row-keep')
  const tail = mountTurnTailRow(harness.document, 'row-tail')
  tail.row.setAttribute('data-chat-flow-kind', 'turn-tail')
  // The same state the keep-the-bar rule was pinned with: a rewritten prompt
  // stands in for the message, so the row may collapse.
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => revisedState() })
  await controller.load(true)
  const snapshot = {
    nodes: new Map([
      ['row-keep', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }],
      ['row-tail', { kind: 'turn-tail', anchorSeq: 2, data: { closing: { finalNode: { seq: 2 } } } }],
    ]),
  }
  render(harness, controller, snapshot)

  // The message row keeps its action bar: that is what the earlier fix pinned.
  assert.equal(host.row.dataset.dshetHidden, '1')
  assert.equal(host.row.dataset.dshetKeepActions, '1')
  assert.notEqual(host.row.style.display, 'none')
  // The turn tail has no message left to act on, so it goes away entirely.
  // Keeping it stacked one empty strip per edit and pushed the conversation
  // down the page on every save.
  assert.equal(tail.row.dataset.dshetHidden, '1')
  assert.equal(tail.row.dataset.dshetKeepActions, undefined, 'a tail must not keep its strip')
  assert.equal(tail.row.style.display, 'none', 'the whole tail row is hidden')
})

test('hiding a row leaves another plugin\'s nodes alone (issue #1)', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const host = mountHostUserRow(harness.document, 'row-third')
  // dsh-rewind-pro and friends inject their own controls into the same user row:
  // one beside the action bar, one beside the slot. Neither carries this
  // plugin's class names, so the old "hide every sibling that is not ours" walk
  // swallowed them - present and clickable in the DOM, display:none on screen,
  // and no console error to notice (DDDMUC/dsh-edit-turn#1).
  const besideBar = harness.document.createElement('button')
  besideBar.className = 'rewind_pro_button'
  besideBar.textContent = '回溯'
  host.bar.parentElement.appendChild(besideBar)
  const besideSlot = harness.document.createElement('div')
  besideSlot.className = 'rewind_pro_portal'
  host.row.appendChild(besideSlot)
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => revisedState() })
  await controller.load(true)
  render(harness, controller, { nodes: new Map([['row-third', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]) })

  assert.equal(host.row.dataset.dshetHidden, '1', 'the rewritten prompt hides its row')
  assert.equal(host.stack.style.display, 'none', 'the message content is what gets hidden')
  assert.notEqual(besideBar.style.display, 'none', "another plugin's button beside the bar stays visible")
  assert.notEqual(besideSlot.style.display, 'none', "another plugin's node beside the slot stays visible")
  assert.equal(besideBar.dataset.dshetCollapsed, undefined, 'and is not marked as collapsed by us')
  assert.equal(besideSlot.dataset.dshetCollapsed, undefined, 'same for the one beside the slot')
})

test('a host re-render of the row cannot take the editor with it', async () => {
  const { harness, controller, snapshot, row } = await readyController()
  byClass(row, 'dshet-action')[0].fire('pointerdown')
  render(harness, controller, snapshot)

  const box = editorIn(harness)
  assert.ok(box, 'the editor is open')
  assert.equal(box.parentElement.className, 'dshet-layer', 'it is hosted on its own layer')
  assert.equal(row.querySelector('.dshet-editor'), null, 'and not inside the row the host owns')
  const area = walk(box).find((node) => node.tagName === 'TEXTAREA')
  area.value = 'half-written'
  area.fire('input')
  controller.editorFocus = true

  // The host replaces the row's DOM wholesale - this used to wipe the editor
  // mid-gesture, which is what killed drag selection, IME and clicks.
  for (const child of [...row.children]) child.remove()
  render(harness, controller, snapshot)

  assert.equal(editorIn(harness), box, 'the same box is still there')
  assert.equal(area.value, 'half-written', 'with everything that was typed')
  assert.equal(area.focusCalls, 1, 'and it never had to be rebuilt')
})

test('a refused save gives the focus back to the rebuilt box', async () => {
  const { harness, controller, snapshot, row } = await readyController()
  byClass(row, 'dshet-action')[0].fire('pointerdown')
  render(harness, controller, snapshot)
  assert.equal(walk(editorIn(harness)).find((n) => n.tagName === 'TEXTAREA').focusCalls, 1)

  // In flight: the box is rebuilt disabled, so it cannot hold the focus.
  controller.publish({ pending: true })
  render(harness, controller, snapshot)
  // The host refuses the save: rebuilt again, enabled - the caret belongs here.
  controller.publish({ pending: false, failure: 'generic' })
  render(harness, controller, snapshot)
  const third = walk(editorIn(harness)).find((node) => node.tagName === 'TEXTAREA')
  assert.equal(third.focusCalls, 1, 'the rebuild after a refused save takes the focus back')
})

test('pressing outside the editor releases the caret', async () => {
  const { harness, controller, snapshot, row } = await readyController()
  byClass(row, 'dshet-action')[0].fire('pointerdown')
  render(harness, controller, snapshot)
  // The user presses somewhere else (the composer, a rename field, anywhere).
  harness.document.fireDocument('pointerdown', { target: harness.document.body })
  controller.publish({ failure: 'generic' })
  render(harness, controller, snapshot)
  const next = walk(editorIn(harness)).find((node) => node.tagName === 'TEXTAREA')
  assert.equal(next.focusCalls ?? 0, 0, 'the rebuild leaves the focus where the user put it')
})

test('the save button acts on the press, not only on a completed click', async () => {
  const { harness, controller, snapshot, row } = await readyController()
  byClass(row, 'dshet-action')[0].fire('pointerdown')
  render(harness, controller, snapshot)
  const submit = byClass(editorIn(harness), 'dshet-btn-primary')[0]
  submit.fire('pointerdown')
  render(harness, controller, snapshot)
  assert.deepEqual(editorText(harness).buttons, ['取消', '确认执行'], 'the press advanced to the confirmation step')
})

test('the opt-in confirmation step advances instead of doing nothing', async () => {
  const { harness, controller, snapshot, row } = await readyController()
  byClass(row, 'dshet-action')[0].fire('click')
  render(harness, controller, snapshot)

  const submit = byClass(editorIn(harness), 'dshet-btn-primary')[0]
  assert.equal(submit.textContent, '保存')
  submit.fire('click')
  render(harness, controller, snapshot)

  // This is the regression: the editor must be rebuilt for the new state.
  assert.deepEqual(editorText(harness).buttons, ['取消', '确认执行'])
  const area = walk(editorIn(harness)).find((node) => node.tagName === 'TEXTAREA')
  assert.equal(area.disabled, true, 'the draft is frozen during confirmation')
})

test('the confirmation click posts the revised text and closes on success', async () => {
  const { harness, controller, snapshot, row } = await readyController()
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init })
    return { ok: true, status: 200, json: async () => ({ ok: true, shadowed: [2, 3], promptAccepted: true, replacementSeq: 9 }) }
  }

  byClass(row, 'dshet-action')[0].fire('click')
  render(harness, controller, snapshot)
  byClass(editorIn(harness), 'dshet-btn-primary')[0].fire('click')
  render(harness, controller, snapshot)
  byClass(editorIn(harness), 'dshet-btn-primary')[0].fire('click') // 确认回退
  await new Promise((resolve) => setTimeout(resolve, 0))
  render(harness, controller, snapshot)

  const applies = calls.filter((call) => call.url.includes('/apply'))
  const states = calls.filter((call) => call.url.includes('/state'))
  assert.equal(applies.length, 1, 'one save')
  assert.equal(states.length >= 1, true, 'and the save re-reads the host state')
  assert.equal(applies[0].url, '/dsh-edit-turn/apply')
  assert.equal(applies[0].init.method, 'POST')
  const body = JSON.parse(applies[0].init.body)
  assert.equal(body.sessionId, SESSION_ID)
  assert.equal(body.seq, 2)
  assert.equal(body.messageId, 'm-u1')
  assert.equal(body.text, 'original')
  assert.equal(editorIn(harness), null, 'the editor closes on success')
  assert.equal(controller.getSnapshot().pending, false)
})

test('a revised draft is what gets posted', async () => {
  const { harness, controller, snapshot, row } = await readyController()
  const bodies = []
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/state')) {
      // Keep the turn editable so the editor can open; only confirm is off.
      return { ok: true, status: 200, json: async () => ({ ok: true, hidden: [], turns: [{ seq: 2, turn: 1, messageId: 'm-u1', text: 'original', attachments: 0 }], config: { confirm: false } }) }
    }
    bodies.push(JSON.parse(init.body))
    return { ok: true, status: 200, json: async () => ({ ok: true, shadowed: [2], promptAccepted: true }) }
  }
  await controller.load(true)

  byClass(row, 'dshet-action')[0].fire('click')
  render(harness, controller, snapshot)
  const area = walk(editorIn(harness)).find((node) => node.tagName === 'TEXTAREA')
  area.value = 'revised text'
  area.fire('input')
  byClass(editorIn(harness), 'dshet-btn-primary')[0].fire('click')
  await new Promise((resolve) => setTimeout(resolve, 0))
  render(harness, controller, snapshot)

  assert.equal(bodies.length, 1)
  assert.equal(bodies[0].text, 'revised text')
})

test('one click applies directly on the default configuration', async () => {
  const { harness, controller, snapshot, row } = await readyController()
  const bodies = []
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/state')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, hidden: [], turns: [{ seq: 2, turn: 1, messageId: 'm-u1', text: 'original', attachments: 0 }], config: { confirm: false } }) }
    }
    bodies.push(JSON.parse(init.body))
    return { ok: true, status: 200, json: async () => ({ ok: true, shadowed: [2], promptAccepted: true }) }
  }
  await controller.load(true)
  byClass(row, 'dshet-action')[0].fire('click')
  render(harness, controller, snapshot)
  byClass(editorIn(harness), 'dshet-btn-primary')[0].fire('click')
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(bodies.length, 1, 'no confirmation step was configured')
})

test('an empty draft is refused with a message, not silently', async () => {
  const { harness, controller, snapshot, row } = await readyController()
  let posted = 0
  globalThis.fetch = async (url) => {
    if (String(url).includes('/dsh-edit-turn/apply')) posted += 1
    // The sibling probe must answer 404: no re-run button, and it is not a save.
    return { ok: false, status: 404, json: async () => ({ ok: false }) }
  }
  byClass(row, 'dshet-action')[0].fire('click')
  render(harness, controller, snapshot)
  const area = walk(editorIn(harness)).find((node) => node.tagName === 'TEXTAREA')
  area.value = '   '
  area.fire('input')
  byClass(editorIn(harness), 'dshet-btn-primary')[0].fire('click')
  render(harness, controller, snapshot)

  assert.equal(posted, 0, 'nothing is posted')
  const errors = byClass(editorIn(harness), 'dshet-error')
  assert.equal(errors.length, 1)
  assert.equal(errors[0].textContent, '改写后的内容不能为空。')
})

test('a busy session blocks the save up front and says why', async () => {
  const { harness, controller, snapshot, row } = await readyController()
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      hidden: [],
      turns: [{ seq: 2, turn: 1, messageId: 'm-u1', text: 'original', attachments: 0 }],
      replies: [],
      patches: [],
      mode: 'patch',
      config: { confirm: false },
      busy: true,
    }),
  })
  await controller.load(true)
  byClass(row, 'dshet-action')[0].fire('pointerdown')
  render(harness, controller, snapshot)

  const box = editorIn(harness)
  const submit = byClass(box, 'dshet-btn-primary')[0]
  assert.equal(submit.disabled, true, 'no dead click: the button is disabled while the turn runs')
  const errors = byClass(box, 'dshet-error')
  assert.equal(errors.length, 1)
  assert.equal(errors[0].textContent, '该会话正在回复中，请等回复结束后再编辑。')
})

test('a reply edit saves while the turn is still running', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const { snapshot, row } = mountAssistantRow(harness.document)
  row.rect = { x: 0, y: 0, left: 0, top: 0, right: 800, bottom: 1200, width: 800, height: 1200 }
  const conversation = harness.document.createElement('div')
  conversation.setAttribute('data-slot', 'main.conversation')
  conversation.rect = { x: 0, y: 60, left: 0, top: 60, right: 800, bottom: 900, width: 800, height: 840 }
  harness.document.body.appendChild(conversation)
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ...patchState(), busy: true, config: { confirm: false } }),
  })
  await controller.load(true)
  controller.open({
    seq: 5, mode: 'reply', turn: 1, messageId: 'm-a1',
    text: 'the original answer', attachments: 0, blocks: patchState().replies[0].blocks,
  })
  render(harness, controller, snapshot)

  const box = editorIn(harness)
  assert.ok(box, 'the editor is open')
  assert.equal(byClass(box, 'dshet-error').length, 0, 'no waiting banner for an in-place reply edit')
  const submit = byClass(box, 'dshet-btn-primary')[0]
  assert.equal(submit.disabled, false, 'the in-place record lands while the agent is writing')
})

test('a host failure is shown in the editor and the button recovers', async () => {
  const { harness, controller, snapshot, row } = await readyController()
  globalThis.fetch = async () => ({ ok: false, status: 409, json: async () => ({ ok: false, code: 'busy', error: 'the session is still working' }) })
  byClass(row, 'dshet-action')[0].fire('click')
  render(harness, controller, snapshot)
  byClass(editorIn(harness), 'dshet-btn-primary')[0].fire('click')
  render(harness, controller, snapshot)
  byClass(editorIn(harness), 'dshet-btn-primary')[0].fire('click')
  await new Promise((resolve) => setTimeout(resolve, 0))
  render(harness, controller, snapshot)

  const errors = byClass(editorIn(harness), 'dshet-error')
  assert.equal(errors.length, 1)
  assert.equal(errors[0].textContent, '该会话正在回复中，请等回复结束后再编辑。（the session is still working）')
  const submit = byClass(editorIn(harness), 'dshet-btn-primary')[0]
  assert.equal(submit.disabled, false, 'the user can retry')
  assert.equal(controller.getSnapshot().pending, false)
})

test('an unknown host code falls back instead of printing the raw key', async () => {
  const { harness, controller, snapshot, row } = await readyController()
  globalThis.fetch = async () => ({ ok: false, status: 500, json: async () => ({ ok: false, code: 'something-new' }) })
  byClass(row, 'dshet-action')[0].fire('click')
  render(harness, controller, snapshot)
  byClass(editorIn(harness), 'dshet-btn-primary')[0].fire('click')
  render(harness, controller, snapshot)
  byClass(editorIn(harness), 'dshet-btn-primary')[0].fire('click')
  await new Promise((resolve) => setTimeout(resolve, 0))
  render(harness, controller, snapshot)

  const errors = byClass(editorIn(harness), 'dshet-error')
  assert.equal(errors[0].textContent, '编辑失败，请重试。')
  assert.ok(!errors[0].textContent.includes('error.'))
})

test('a rollback whose re-run did not start reaches the user', async () => {
  const { harness, controller, snapshot, row } = await readyController()
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, shadowed: [2], applied: false, applyError: 'the revised prompt was refused' }) })
  byClass(row, 'dshet-action')[0].fire('click')
  render(harness, controller, snapshot)
  byClass(editorIn(harness), 'dshet-btn-primary')[0].fire('click')
  render(harness, controller, snapshot)
  byClass(editorIn(harness), 'dshet-btn-primary')[0].fire('click')
  await new Promise((resolve) => setTimeout(resolve, 0))

  const tree = harness.component({ useChat: () => snapshot, useEditTurn: () => controller.getSnapshot(), controller, t: harness.t })
  const notice = JSON.stringify(tree).includes('dshet-notice')
  assert.equal(notice, true, 'the editor is gone, so the failure needs the banner')
  const snapshotNow = controller.getSnapshot()
  assert.equal(snapshotNow.notice, 'prompt')
  assert.equal(snapshotNow.editing, null)
  assert.equal(editorIn(harness), null)
})

test('a prompt created by a re-run becomes editable without a page reload', async () => {
  const { harness, controller, snapshot, row } = await readyController()
  const asked = []
  // The host now reports the revised prompt as editable and the old one hidden.
  globalThis.fetch = async (url) => {
    asked.push(String(url))
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        hidden: [{ seq: 2, turn: 1 }],
        turns: [{ seq: 20, turn: 3, messageId: 'm-u3', text: 'revised prompt', attachments: 0 }],
        config: { confirm: true },
      }),
    }
  }
  // The re-run added a row to the transcript; that is the refresh signal.
  const second = mountRow(harness.document, 'row-2')
  const widened = {
    nodes: new Map([
      [ROW_KEY, { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }],
      ['row-2', { kind: 'user', data: { seq: 20 }, anchorSeq: 20 }],
    ]),
  }
  render(harness, controller, widened)
  await new Promise((resolve) => setTimeout(resolve, 0))
  render(harness, controller, widened)

  assert.ok(asked.some((url) => url.includes('/state')), 'the client asked the host again')
  assert.equal(byClass(second, 'dshet-action').length, 1, 'the revised prompt offers an edit action')
  assert.equal(byClass(row, 'dshet-action').length, 0, 'the rolled-back prompt does not')
  assert.equal(row.dataset.dshetHidden, '1', 'the rolled-back row stays hidden')
  void snapshot
})

test('an unchanged row count does not re-ask the host', async () => {
  const { harness, controller, snapshot } = await readyController()
  const asked = []
  globalThis.fetch = async (url) => {
    asked.push(String(url))
    return { ok: true, status: 200, json: async () => ({ ok: true, hidden: [], turns: [], config: {} }) }
  }
  render(harness, controller, snapshot)
  render(harness, controller, snapshot)
  assert.equal(asked.length, 0, 'no redundant /state traffic while nothing changed')
})

// --- the fallback strip, for a turn the host draws no action row for ---------

const TAIL_SLOT = 'conversation.chat.turnTail'

/** Load a state with the given replies into the harness controller. */
async function tailController(harness, replies) {
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, hidden: [], turns: [], replies, patches: [], config: { confirm: false } }),
  })
  await harness.controller.load(true)
}

/** Render the tail entry for one turn. */
function renderTail(harness, turn, lastTurn) {
  const entry = harness.registrations.find((item) => item.definition && item.definition.name === TAIL_SLOT)
  const props = entry.definition.inject(SESSION_ID)
  // The host hands the last turn in the timeline; that is what decides whether
  // the strip is always visible or only on hover.
  const useChat = (select) => select({ timeline: { turnOrder: [1, 2, lastTurn] } })
  return entry.component({ ...props, turn, seq: 4, openFile: () => {}, useChat, t: harness.t })
}

/** Every button in a rendered tree, flattened. */
function buttonsOf(tree) {
  const out = []
  const visit = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return
    if (node.type === 'button') out.push(node)
    const kids = node.props && node.props.children
    if (Array.isArray(kids)) kids.forEach(visit)
    else visit(kids)
  }
  visit(tree)
  return out
}

test('the fallback strip is registered in the slot the broken branch still renders', async () => {
  const harness = await loadBundle()
  const entry = harness.registrations.find((item) => item.definition && item.definition.name === TAIL_SLOT)
  assert.ok(entry, 'a turnTail entry is registered')
  assert.equal(entry.definition.id, 'edit-turn-tail', 'an id of its own, never a shipped one')
  assert.equal(typeof entry.definition.order, 'number')
  const props = entry.definition.inject(SESSION_ID)
  assert.equal(typeof props.controller, 'object', 'the entry gets the session controller')
})

test('the fallback strip draws a pencil and a copy button for a reply with no body', async () => {
  const harness = await loadBundle()
  // The case this exists for: the whole answer went into reasoning, so the turn
  // has no closing text block.
  await tailController(harness, [
    { seq: 7, turn: 2, messageId: undefined, text: '', attachments: 0, blocks: [{ kind: 'reasoning', seq: 7, text: 'thinking it through' }] },
  ])
  const tree = renderTail(harness, 2, 2)
  const buttons = buttonsOf(tree)
  assert.equal(buttons.length, 2, 'exactly a pencil and a copy')
  assert.equal(buttons[0].props['aria-label'], harness.t('action.edit-reply'))
  assert.equal(buttons[1].props['aria-label'], harness.t('action.copy'))
  assert.equal(tree.props.className, 'dshet-tail')
})

test('the fallback strip acts on the LAST reply of the turn', async () => {
  const harness = await loadBundle()
  await tailController(harness, [
    { seq: 5, turn: 2, text: 'first step', attachments: 0, blocks: [{ kind: 'text', seq: 5, text: 'first step' }] },
    { seq: 9, turn: 2, text: '', attachments: 0, blocks: [{ kind: 'reasoning', seq: 9, text: 'last step' }] },
  ])
  const opened = []
  harness.controller.open = (payload) => opened.push(payload)
  renderTail(harness, 2, 2)
  const buttons = buttonsOf(renderTail(harness, 2, 2))
  buttons[0].props.onClick({ preventDefault() {}, stopPropagation() {}, currentTarget: null })
  assert.equal(opened.length, 1)
  assert.equal(opened[0].seq, 9, 'the end of the turn, where the host would hang its own strip')
  assert.equal(opened[0].mode, 'reply')
})

test('the fallback copy writes the answer, and the reasoning when there is none', async () => {
  const harness = await loadBundle()
  await tailController(harness, [
    { seq: 9, turn: 2, text: '', attachments: 0, blocks: [{ kind: 'reasoning', seq: 9, text: 'the thinking' }] },
  ])
  harness.clipboard.length = 0
  const buttons = buttonsOf(renderTail(harness, 2, 2))
  buttons[1].props.onClick({ preventDefault() {}, stopPropagation() {} })
  await Promise.resolve()
  await Promise.resolve()
  assert.deepEqual(harness.clipboard, ['the thinking'], 'no body: the reasoning is what the turn said')

  await tailController(harness, [
    { seq: 9, turn: 2, text: 'the answer', attachments: 0, blocks: [{ kind: 'text', seq: 9, text: 'the answer' }, { kind: 'reasoning', seq: 9, text: 'the thinking' }] },
  ])
  harness.clipboard.length = 0
  const withBody = buttonsOf(renderTail(harness, 2, 2))
  withBody[1].props.onClick({ preventDefault() {}, stopPropagation() {} })
  await Promise.resolve()
  await Promise.resolve()
  assert.deepEqual(harness.clipboard, ['the answer'], 'a body wins over the reasoning')
})

test('the fallback strip follows the host reveal rule: latest always, older on hover', async () => {
  const harness = await loadBundle()
  await tailController(harness, [
    { seq: 9, turn: 2, text: 'the answer', attachments: 0, blocks: [{ kind: 'text', seq: 9, text: 'the answer' }] },
  ])
  assert.equal(renderTail(harness, 2, 2).props['data-reveal'], 'always', 'the latest turn is always visible')
  assert.equal(renderTail(harness, 2, 3).props['data-reveal'], 'hover', 'an older turn reveals on hover')
})

test('the fallback strip draws nothing for a turn this plugin cannot act on', async () => {
  const harness = await loadBundle()
  await tailController(harness, [
    { seq: 9, turn: 2, text: 'the answer', attachments: 0, blocks: [{ kind: 'text', seq: 9, text: 'the answer' }] },
  ])
  assert.equal(renderTail(harness, 5, 5), null, 'no reply in that turn: no empty row')
})

test('one CSS rule keeps the fallback strip off every turn the host already drew a row for', async () => {
  const harness = await loadBundle()
  const tag = harness.document.head.children.find((child) => child.dataset && child.dataset.plugin === 'dsh-edit-turn')
  assert.ok(tag, 'the stylesheet is injected')
  // The gate is the host's own marker: `data-actions-reveal` is rendered on the
  // tail container exactly on the branch that also renders the official strip.
  assert.match(tag.textContent, /\[data-turn-tail\]\[data-actions-reveal\] \.dshet-tail\{display:none\}/)
})

// --- the reply entry, which lives in the official action strip ---------------

test('the reply edit entry is registered in the assistant-actions strip', async () => {
  const harness = await loadBundle()
  const entry = harness.registrations.find((item) => item.definition.name === 'conversation.chat.assistant-actions')
  assert.ok(entry, 'an assistant-actions entry is registered')
  assert.equal(entry.definition.id, 'edit-turn-reply')
  assert.equal(typeof entry.definition.order, 'number', 'order decides where it sits among the host buttons')
  // What the inject returns is what the component receives, plus the messageId
  // the host adds. It has to give the component its controller.
  const props = entry.definition.inject(SESSION_ID)
  assert.equal(typeof props.controller, 'object')
  assert.equal(typeof props.hooks.editTurn, 'object')
})

test('the reply entry draws a pencil only for an editable reply', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const entry = harness.registrations.find((item) => item.definition.name === 'conversation.chat.assistant-actions')
  const props = entry.definition.inject(SESSION_ID)
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      hidden: [],
      turns: [],
      replies: [{ seq: 5, turn: 1, messageId: 'm-a1', text: 'the original answer', attachments: 0 }],
      config: { confirm: false },
    }),
  })
  await controller.load(true)
  const useEditTurn = (select) => select(controller.getSnapshot())

  const unknown = entry.component({ ...props, messageId: 'm-other', useEditTurn, t: harness.t })
  assert.equal(unknown, null, 'a reply the host did not report renders nothing')

  const button = entry.component({ ...props, messageId: 'm-a1', useEditTurn, t: harness.t })
  assert.equal(button.type, 'button')
  assert.match(button.props.className, /dshet-action/)
  assert.match(button.props.className, /dshet-reply-action/,
    'the class whose flex order pulls the pencil ahead of the copy button')
  assert.equal(button.props['aria-label'], '编辑这条回答')

  // 打开前会按需取正文（/state 只发身份），所以 onClick 是异步的。
  await button.props.onClick({ preventDefault() {}, stopPropagation() {} })
  const editing = controller.getSnapshot().editing
  assert.equal(editing.seq, 5, 'it opens the reply the host named')
  assert.equal(editing.mode, 'reply')
})

test('the editor still anchors under the reply, not under its action strip', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const row = mountRow(harness.document, 'row-r')
  const snapshot = { nodes: new Map([['row-r', { kind: 'assistant-step', anchorSeq: 5, data: { finalNode: { seq: 5 } } }]]) }
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      hidden: [],
      turns: [],
      replies: [{ seq: 5, turn: 1, messageId: 'm-a1', text: 'the original answer', attachments: 0 }],
      config: { confirm: false },
    }),
  })
  await controller.load(true)
  controller.open({ seq: 5, mode: 'reply', turn: 1, messageId: 'm-a1', text: 'the original answer', attachments: 0 })
  render(harness, controller, snapshot)

  const box = editorIn(harness)
  assert.ok(box, 'the editor appears in the row holding the reply text')
  const area = walk(box).find((node) => node.tagName === 'TEXTAREA')
  assert.equal(area.getAttribute('aria-label'), '编辑这条回答', 'the box names itself for assistive tech')
  assert.equal(area.value, 'the original answer')
  assert.deepEqual(editorText(harness).buttons, ['取消', '保存'])
})

test('a reply that carries tool calls warns before being replaced', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const row = mountRow(harness.document, 'row-r')
  const snapshot = { nodes: new Map([['row-r', { kind: 'assistant-step', anchorSeq: 5, data: { finalNode: { seq: 5 } } }]]) }
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      hidden: [],
      turns: [],
      replies: [{ seq: 5, turn: 1, messageId: 'm-a1', text: '我来查一下', attachments: 1 }],
      config: { confirm: false },
    }),
  })
  await controller.load(true)
  controller.open({ seq: 5, mode: 'reply', turn: 1, messageId: 'm-a1', text: '我来查一下', attachments: 1 })
  render(harness, controller, snapshot)
  assert.match(byClass(editorIn(harness), 'dshet-warn')[0].textContent, /工具调用或思考过程/)
})

test('a row the host does not report as editable gets no action', async () => {
  const harness = await loadBundle()
  const strayRow = mountRow(harness.document, 'row-stray')
  const controller = harness.controller
  const snapshot = { nodes: new Map([['row-stray', { kind: 'assistant-step', anchorSeq: 5, data: { finalNode: { seq: 5 } } }]]) }
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, hidden: [], turns: [], replies: [], config: { confirm: false } }),
  })
  await controller.load(true)
  render(harness, controller, snapshot)
  assert.equal(byClass(strayRow, 'dshet-action').length, 0, 'no action without an editable entry')
})

// --- the fallback for a reply whose strip entry never renders ---------------

const turnTailSnapshot = (seq) => ({
  nodes: new Map([
    [
      ROW_KEY,
      { kind: 'turn-tail', anchorSeq: seq, data: { closing: { finalNode: { seq } } } },
    ],
  ]),
})

/** A turn-tail row shaped like the host's: marker element, strip as its child. */
function mountTurnTailRow(document, key = ROW_KEY) {
  const row = mountRow(document, key)
  const tailRoot = document.createElement('div')
  tailRoot.setAttribute('data-turn-tail', '1')
  const bar = document.createElement('span')
  bar.className = 'turn_tail_actions'
  tailRoot.appendChild(bar)
  row.appendChild(tailRoot)
  return { row, bar, tailRoot }
}

const replyState = () => ({
  ok: true,
  hidden: [],
  turns: [],
  replies: [{ seq: 5, turn: 1, messageId: 'm-a1', text: 'the original answer', attachments: 0 }],
  config: { confirm: false },
})

// --- the re-run button (owned by dsh-rerun-turn) -----------------------------

const pluginState = () => ({
  ok: true,
  status: 200,
  json: async () => ({
    ok: true,
    hidden: [],
    turns: [{ seq: 2, turn: 1, messageId: 'm-u1', text: 'original', attachments: 0 }],
    replies: [],
    config: { confirm: false },
  }),
})

test('the re-run button appears only when dsh-rerun-turn is mounted', async () => {
  const { harness, controller, snapshot, row } = await readyController()
  let sibling = { ok: false, status: 404, json: async () => ({ ok: false }) }
  globalThis.fetch = async (url) => (String(url) === '/dsh-rerun-turn/state' ? sibling : pluginState())
  byClass(row, 'dshet-action')[0].fire('pointerdown')
  await new Promise((resolve) => setTimeout(resolve, 0))
  render(harness, controller, snapshot)
  assert.deepEqual(editorText(harness).buttons, ['取消', '保存'], 'no sibling, no re-run button')

  // Mounted: its state route answers 400 without a sessionId, the way our own
  // loader probe does. The button shows up on the next pass.
  sibling = { ok: false, status: 400, json: async () => ({ ok: false }) }
  await controller.probeSiblingRerun()
  render(harness, controller, snapshot)
  assert.deepEqual(editorText(harness).buttons, ['取消', '重跑', '保存'])
})

test('re-run saves first, then re-runs that turn through the sibling', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const host = mountHostUserRow(harness.document, 'row-rerun')
  const snapshot = { nodes: new Map([['row-rerun', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]) }
  const calls = []
  globalThis.fetch = async (url, init) => {
    const target = String(url)
    calls.push({ url: target, body: init && init.body })
    if (target === '/dsh-rerun-turn/state') return { ok: false, status: 400, json: async () => ({ ok: false }) }
    if (target.startsWith('/dsh-rerun-turn/state?sessionId=')) {
      // Two replies belong to the edited turn; the newest one is the target.
      return { ok: true, status: 200, json: async () => ({ ok: true, replies: [{ seq: 3, turn: 1 }, { seq: 9, turn: 1 }, { seq: 4, turn: 2 }] }) }
    }
    if (target === '/dsh-rerun-turn/apply') return { ok: true, status: 200, json: async () => ({ ok: true, started: true }) }
    if (target.includes('/dsh-edit-turn/apply')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, kind: 'prompt', replacementSeq: 7, shadowed: [2], applied: true }) }
    }
    return pluginState()
  }
  await controller.load(true)
  render(harness, controller, snapshot)
  byClass(host.row, 'dshet-action')[0].fire('pointerdown')
  await new Promise((resolve) => setTimeout(resolve, 0))
  render(harness, controller, snapshot)
  const rerun = byClass(editorIn(harness), 'dshet-btn').find((button) => button.textContent === '重跑')
  assert.ok(rerun, 'the re-run button is there')

  rerun.fire('pointerdown')
  for (let attempt = 0; attempt < 20 && !calls.some((call) => call.url === '/dsh-rerun-turn/apply'); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }

  const applies = calls.filter((call) => call.url.includes('/apply')).map((call) => call.url)
  assert.deepEqual(applies, ['/dsh-edit-turn/apply', '/dsh-rerun-turn/apply'], 'save first, re-run second')
  const chained = calls.find((call) => call.url === '/dsh-rerun-turn/apply')
  assert.equal(JSON.parse(chained.body).seq, 9, "the turn's newest reply is the target the sibling reruns")
  assert.equal(JSON.parse(chained.body).sessionId, SESSION_ID)
})

test('a turn with no reply to re-run is saved with a notice, nothing else', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const host = mountHostUserRow(harness.document, 'row-norerun')
  const snapshot = { nodes: new Map([['row-norerun', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]) }
  const calls = []
  globalThis.fetch = async (url, init) => {
    const target = String(url)
    calls.push(target)
    if (target === '/dsh-rerun-turn/state') return { ok: false, status: 400, json: async () => ({ ok: false }) }
    if (target.startsWith('/dsh-rerun-turn/state?sessionId=')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, replies: [{ seq: 4, turn: 2 }] }) }
    }
    if (target === '/dsh-rerun-turn/apply') return { ok: true, status: 200, json: async () => ({ ok: true }) }
    if (target.includes('/dsh-edit-turn/apply')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, kind: 'prompt', replacementSeq: 7, shadowed: [2], applied: true }) }
    }
    return pluginState()
  }
  await controller.load(true)
  render(harness, controller, snapshot)
  byClass(host.row, 'dshet-action')[0].fire('pointerdown')
  await new Promise((resolve) => setTimeout(resolve, 0))
  render(harness, controller, snapshot)
  byClass(editorIn(harness), 'dshet-btn').find((button) => button.textContent === '重跑').fire('pointerdown')
  for (let attempt = 0; attempt < 20 && controller.getSnapshot().notice === null; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  assert.equal(controller.getSnapshot().notice, 'rerun-nothing', 'the save landed, the re-run did not')
  assert.equal(calls.includes('/dsh-rerun-turn/apply'), false, 'the sibling is never asked')
})

test('a failed save never asks the sibling to re-run', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const host = mountHostUserRow(harness.document, 'row-failsave')
  const snapshot = { nodes: new Map([['row-failsave', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]) }
  const calls = []
  globalThis.fetch = async (url, init) => {
    const target = String(url)
    calls.push(target)
    if (target === '/dsh-rerun-turn/state') return { ok: false, status: 400, json: async () => ({ ok: false }) }
    if (target.includes('/dsh-edit-turn/apply')) {
      return { ok: false, status: 409, json: async () => ({ ok: false, code: 'stale' }) }
    }
    return pluginState()
  }
  await controller.load(true)
  render(harness, controller, snapshot)
  byClass(host.row, 'dshet-action')[0].fire('pointerdown')
  await new Promise((resolve) => setTimeout(resolve, 0))
  render(harness, controller, snapshot)
  byClass(editorIn(harness), 'dshet-btn').find((button) => button.textContent === '重跑').fire('pointerdown')
  for (let attempt = 0; attempt < 10; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(calls.some((target) => target.startsWith('/dsh-rerun-turn/state?sessionId=')), false,
    'the chain starts from a landed save only')
  assert.equal(controller.getSnapshot().failure, 'stale', 'and the refusal is shown as usual')
})

test('a reply edit offers no re-run button', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const row = mountRow(harness.document, 'row-reply-rerun')
  const snapshot = { nodes: new Map([['row-reply-rerun', { kind: 'assistant-step', anchorSeq: 5, data: { finalNode: { seq: 5 } } }]]) }
  globalThis.fetch = async (url) => {
    if (String(url) === '/dsh-rerun-turn/state') return { ok: false, status: 400, json: async () => ({ ok: false }) }
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, hidden: [], turns: [], replies: [{ seq: 5, turn: 1, messageId: 'm-a1', text: 'the original answer', attachments: 0 }], config: { confirm: false } }),
    }
  }
  await controller.load(true)
  controller.open({ seq: 5, mode: 'reply', turn: 1, messageId: 'm-a1', text: 'the original answer', attachments: 0 })
  await new Promise((resolve) => setTimeout(resolve, 0))
  render(harness, controller, snapshot)
  assert.deepEqual(editorText(harness).buttons, ['取消', '保存'],
    'the reply bar already carries the sibling’s own button')
})

test('cancel closes the editor without posting', async () => {
  const { harness, controller, snapshot, row } = await readyController()
  let posted = 0
  globalThis.fetch = async (url) => {
    // Count our own saves only; the sibling probe is neither a save nor ours.
    if (String(url).includes('/dsh-edit-turn/apply')) posted += 1
    return { ok: false, status: 404, json: async () => ({ ok: false }) }
  }
  byClass(row, 'dshet-action')[0].fire('click')
  render(harness, controller, snapshot)
  byClass(editorIn(harness), 'dshet-btn')[0].fire('click') // 取消
  render(harness, controller, snapshot)
  assert.equal(editorIn(harness), null)
  assert.equal(controller.getSnapshot().editing, null)
  assert.equal(posted, 0)
})

// --- what the platform's own row looks like ----------------------------------

/** The /state a rolled-back prompt answers with: seq 2 hidden, seq 7 in its place. */
const revisedState = () => ({
  ok: true,
  hidden: [{ seq: 2, turn: 1, replacement: 7 }],
  turns: [{ seq: 7, turn: 1, messageId: 'm-u1', text: 'revised prompt', attachments: 0 }],
  replies: [],
  config: { confirm: false },
})

const plainState = () => ({
  ok: true,
  hidden: [],
  turns: [{ seq: 2, turn: 1, messageId: 'm-u1', text: 'original', attachments: 0 }],
  replies: [],
  config: { confirm: false },
})

test('the pencil joins the platform action bar and leaves its buttons alone', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const host = mountHostUserRow(harness.document, 'row-host')
  const snapshot = { nodes: new Map([['row-host', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]) }
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => plainState() })
  await controller.load(true)
  render(harness, controller, snapshot)

  assert.equal(host.bar.children.length, 3, 'time, copy, pencil - nothing displaced')
  assert.equal(host.time.parentElement, host.bar, 'the timestamp stays in the bar')
  assert.equal(host.copy.parentElement, host.bar, 'the copy button stays in the bar')
  assert.equal(host.bar.children[2].className, 'dshet-action-host', 'the pencil sits after the last platform action')
  assert.ok(byClass(host.bar, 'dshet-action').length === 1, 'and it is inside the bar, not floating over the row')
  assert.equal(host.row._classes.has('dshet-row'), false, 'no floating overlay fallback was used')
})

test('a rolled-back row loses its message but keeps its action bar', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const host = mountHostUserRow(harness.document, 'row-revised')
  const snapshot = { nodes: new Map([['row-revised', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]) }
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => revisedState() })
  await controller.load(true)
  render(harness, controller, snapshot)

  assert.equal(host.row.dataset.dshetHidden, '1', 'the original row is marked hidden')
  assert.equal(host.row.dataset.dshetKeepActions, '1', 'and told the stylesheet its bar survives')
  assert.notEqual(host.row.style.display, 'none', 'the row itself is not displayed away')
  assert.equal(host.stack.style.display, 'none', 'the superseded message is gone')
  assert.notEqual(host.bar.style.display, 'none', 'time / copy / delete stay reachable')
  assert.equal(host.copy.parentElement, host.bar, 'the platform buttons never move')

  // The rewrite goes back: the row has to come back with it. Let the refresh the
  // first render asked for finish first, or `load` short-circuits onto it.
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => plainState() })
  await new Promise((resolve) => setTimeout(resolve, 0))
  await controller.load(true)
  render(harness, controller, snapshot)
  assert.equal(host.row.dataset.dshetHidden, undefined, 'the marker is cleared')
  assert.equal(host.stack.style.display, '', 'the message is shown again')
  assert.equal(byClass(harness.document.body, 'dshet-revision').length, 0,
    'the revision bubble is gone with it')
})

// The collapsed row keeps its bar, so the rewrite stays editable from exactly
// where the user reads "this message's actions": after the clock and the copy
// button. Parking the pencil inside the bubble instead hid it behind a hover
// and put an action on top of the message text.
test('the revision pencil joins the bar that survived, at its right end', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const host = mountHostUserRow(harness.document, 'row-gutter')
  const snapshot = { nodes: new Map([['row-gutter', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]) }
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => revisedState() })
  await controller.load(true)
  render(harness, controller, snapshot)

  const bubble = revisionBubble(host.row)
  assert.ok(bubble, 'the rewritten prompt renders in its own bubble')
  assert.equal(bubble.textContent, 'revised prompt', 'the text is intact')
  assert.equal(byClass(bubble, 'dshet-floating').length, 0,
    'no floating overlay inside the bubble - that is what covered the text')
  assert.equal(byClass(bubble, 'dshet-action').length, 0, 'the bubble carries the text, not the action')
  assert.equal(bubble._classes.has('dshet-revision-action'), false, 'so it reserves no gutter')

  assert.equal(host.bar.children.length, 3, 'time, copy, pencil')
  assert.equal(host.time.parentElement, host.bar, 'the timestamp stays where it was')
  assert.equal(host.copy.parentElement, host.bar, 'and so does the copy button')
  assert.equal(host.bar.children[2].className, 'dshet-action-host', 'the pencil sits after them, at the right end')
  assert.equal(byClass(host.bar, 'dshet-action').length, 1, 'one pencil, and it is in the bar')

  // Order, as the platform draws a message: text above, time and copy below it.
  // Planting the bubble after the row put the bar on top of the message, which
  // read as though the timestamp belonged to the next line.
  assert.equal(bubble.parentElement, host.row, 'the rewritten prompt stands inside the row it replaced')
  assert.equal(host.row.children[0], bubble, 'and ahead of the bar, not under it')
  assert.equal(bubble.dataset.dshetCollapsed, undefined, 'the collapse did not collapse the bubble itself')
  assert.notEqual(host.bar.style.display, 'none', 'while the bar it sits above still shows')
})

// The row is displayed away entirely when it has no action bar to keep, so a
// bubble planted inside it would go with it - the same hole the collapse fix
// closed for the bar, one layer down. The bubble then stands before the row.
test('a row with no bar to keep still shows the rewritten prompt', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const row = harness.document.createElement('div')
  row.setAttribute('data-chat-flow-key', 'row-nobar')
  row.setAttribute('data-chat-flow-kind', 'user')
  const slot = harness.document.createElement('div')
  const stack = harness.document.createElement('div')
  stack.className = 'Sixlwa_userStack'
  slot.appendChild(stack)
  row.appendChild(slot)
  harness.document.body.appendChild(row)

  const snapshot = { nodes: new Map([['row-nobar', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]) }
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => revisedState() })
  await controller.load(true)
  render(harness, controller, snapshot)

  assert.equal(row.style.display, 'none', 'with no bar to keep, the whole row goes away')
  const bubble = revisionBubble(row)
  assert.ok(bubble, 'the rewritten prompt is still there, outside the row')
  assert.equal(bubble.textContent, 'revised prompt')
  assert.equal(bubble.dataset.dshetCollapsed, undefined, 'and hiding the row did not take it')
  assert.equal(bubble.parentElement, harness.document.body, 'it is planted before the row')
  assert.equal(bubble.nextElementSibling, row, 'so it stays on screen above where the row was')
  // No bar to join, so the pencil falls back to the bubble's own gutter - the
  // one place left where it can sit without covering the text.
  assert.equal(byClass(bubble, 'dshet-action').length, 1, 'the rewrite is still editable')
  assert.equal(bubble._classes.has('dshet-revision-action'), true, 'and the bubble reserves its gutter')
})

// --- the rewritten row's own copy --------------------------------------------
//
// The platform's copy action hands over the text of the message it DREW the row
// for. A prompt this plugin rewrote in place gets no row of its own - the host
// draws rows for append-origin surface events only - so the row that stands for
// it is the ORIGINAL one, still carrying the wording the user replaced: rewrite
// 回复1 into 回复2, press copy on that row, paste 回复1.
//
// The button is the host's and stays exactly where it is; this half answers the
// press before the host's own handler sees it, with the text the row shows.

test('copying from a rewritten row hands over the rewritten text, not the old one', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const host = mountHostUserRow(harness.document, 'row-copy')
  const snapshot = { nodes: new Map([['row-copy', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]) }
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => revisedState() })
  await controller.load(true)
  render(harness, controller, snapshot)

  assert.equal(revisionBubble(host.row).textContent, 'revised prompt', 'the row shows the rewritten text')
  assert.equal(host.copy.dataset.dshetCopyText, 'revised prompt', 'and its copy button hands that text over')

  // The host's own handler is still on the button - modelled both ways a host
  // owns a press (its own handler on the element, and a listener the plugin did
  // not plant) - and it writes the message the row was drawn for. The plugin
  // answers first, so it never gets the press.
  const hostWrites = []
  host.copy.addEventListener('click', () => hostWrites.push('original'))
  host.copy.onclick = () => hostWrites.push('original')
  host.copy.fire('click')
  assert.deepEqual(hostWrites, [], 'the host handler never saw the press')

  await Promise.resolve()
  assert.deepEqual(harness.clipboard, ['revised prompt'], 'the rewritten text is what landed')
  assert.equal(host.copy.dataset.dshetCopyFlash, '1', 'and the button shows the host’s own "copied" moment')
  assert.equal(host.copy.getAttribute('aria-label'), '复制成功', 'labelled the way the host labels its own')

  // The check is this half's own draw, and it goes back by itself.
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(host.copy.dataset.dshetCopyFlash, undefined, 'the check is taken back')
  assert.equal(host.copy.getAttribute('aria-label'), '复制', 'and the host’s own label with it')

  // Nothing about the button itself was touched.
  assert.equal(host.copy.parentElement, host.bar, 'the host’s button never moved')
  assert.equal(host.copy.disabled, false, 'and is not disabled')
  assert.equal(host.copy.style.display, undefined, 'and is not hidden')
  assert.equal(host.copy.dataset.dshetCopyOwn, '1', 'the one write on it is this half’s own marker')
})

test('a copy button the host re-rendered is still answered, by row', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const host = mountHostUserRow(harness.document, 'row-copy-rerender')
  const snapshot = { nodes: new Map([['row-copy-rerender', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]) }
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => revisedState() })
  await controller.load(true)
  render(harness, controller, snapshot)
  assert.equal(revisionBubble(host.row).textContent, 'revised prompt', 'the row shows the rewritten text')

  // The host re-renders its action bar and draws a NEW button: whatever a
  // listener planted on the old node would have answered is gone with it. This
  // is why the press is answered from the document, by row.
  const fresh = harness.document.createElement('button')
  fresh.className = 'xzv4MW_action'
  fresh.setAttribute('aria-label', '复制')
  // (The old node is left where it is: this stands for "the bar now holds a
  // button this half never marked", which is what a host re-render leaves.)
  host.bar.appendChild(fresh)
  const hostWrites = []
  fresh.addEventListener('click', () => hostWrites.push('original'))
  fresh.onclick = () => hostWrites.push('original')

  harness.document.fireDocument('click', {
    target: fresh,
    preventDefault() {},
    stopPropagation() {},
    stopImmediatePropagation() {},
  })
  await Promise.resolve()

  assert.deepEqual(hostWrites, [], 'the host handler never saw the press')
  assert.deepEqual(harness.clipboard, ['revised prompt'], 'the rewritten text is what landed')
})

test('a copy the platform writes itself still lands the rewritten text', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const host = mountHostUserRow(harness.document, 'row-copy-clipboard')
  // The row's own bubble still holds the wording the host would copy: this plugin
  // hides it and stands its revision in front, it does not remove it.
  host.bubble.textContent = 'the old prompt'
  const snapshot = { nodes: new Map([['row-copy-clipboard', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]) }
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => revisedState() })
  await controller.load(true)
  render(harness, controller, snapshot)
  assert.equal(revisionBubble(host.row).textContent, 'revised prompt', 'the row shows the rewritten text')

  // The host copies on its own - no press this half answered, no button of ours in
  // the path - and the wording it writes is the pre-edit one.
  await globalThis.navigator.clipboard.writeText('the old prompt')
  assert.deepEqual(harness.clipboard.slice(-1), ['revised prompt'], 'the write itself is corrected')

  // A copy that has nothing to do with a rewritten row is left exactly as it is.
  await globalThis.navigator.clipboard.writeText('something else entirely')
  assert.deepEqual(harness.clipboard.slice(-1), ['something else entirely'], 'and every other copy is untouched')
})

test('a row that was never rewritten is left to the host', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const host = mountHostUserRow(harness.document, 'row-plain-copy')
  const snapshot = { nodes: new Map([['row-plain-copy', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]) }
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => plainState() })
  await controller.load(true)
  render(harness, controller, snapshot)

  assert.equal(host.copy.dataset.dshetCopyText, undefined, 'no text is handed over from here')
  assert.equal(host.copy.dataset.dshetCopyOwn, undefined, 'and no listener was planted on a row that needs none')
  host.copy.addEventListener('click', () => harness.clipboard.push('original'))
  host.copy.fire('click')
  assert.deepEqual(harness.clipboard, ['original'], 'the press reaches the host’s own handler')
})

test('a sibling plugin’s button in the bar is not mistaken for the host’s copy', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const host = mountHostUserRow(harness.document, 'row-copy-foreign')
  const snapshot = { nodes: new Map([['row-copy-foreign', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]) }
  const foreign = harness.document.createElement('button')
  foreign.className = 'xzv4MW_action dsrr-turn-action'
  foreign.setAttribute('data-dsrr-action', '1')
  // In front of the host's own button, which is where a bar rebuilt by a sibling
  // would put it: the bar's first button is not automatically the host's.
  host.bar.insertBefore(foreign, host.copy)

  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => revisedState() })
  await controller.load(true)
  render(harness, controller, snapshot)

  assert.equal(host.copy.dataset.dshetCopyText, 'revised prompt', 'the host’s own copy button answers')
  assert.equal(foreign.dataset.dshetCopyText, undefined, 'the sibling’s button is left alone')
  assert.equal(foreign.dataset.dshetCopyOwn, undefined, 'no listener of ours on it either')
  assert.equal(foreign.attributes['data-dsrr-action'], '1', 'nor is its own marker touched')
})

// The host's own wording is what names its copy button, and a host that cannot
// resolve it must not cost the row its handover: the structural rule behind it
// still answers - the first button in the bar no plugin claims.
test('a host whose copy wording this plugin cannot resolve still gets the handover', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const host = mountHostUserRow(harness.document, 'row-copy-unlabelled')
  const snapshot = { nodes: new Map([['row-copy-unlabelled', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]) }
  // A wording the plugin's own dictionary does not carry (say, a locale this
  // build predates), and a sibling's button sitting in front of it.
  host.copy.setAttribute('aria-label', 'Kopieren')
  const foreign = harness.document.createElement('button')
  foreign.className = 'xzv4MW_action dsrr-turn-action'
  foreign.setAttribute('data-dsrr-action', '1')
  host.bar.insertBefore(foreign, host.copy)

  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => revisedState() })
  await controller.load(true)
  render(harness, controller, snapshot)

  assert.equal(host.copy.dataset.dshetCopyText, 'revised prompt', 'the unlabelled host button is recognised anyway')
  assert.equal(foreign.dataset.dshetCopyText, undefined, 'and the sibling’s is still not')
})

test('a marked button is found again after the bar has grown around it (I3)', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const host = mountHostUserRow(harness.document, 'row-copy-i3')
  const snapshot = { nodes: new Map([['row-copy-i3', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]) }
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => revisedState() })
  // A wording the label rule cannot resolve, so the only way back to this button
  // is the marker this half wrote on it.
  host.copy.setAttribute('aria-label', 'Kopieren')
  await controller.load(true)
  render(harness, controller, snapshot)
  assert.equal(host.copy.dataset.dshetCopyText, 'revised prompt', 'the first pass handed the press over')

  // A button that marks nothing lands in FRONT of it, and the row is rewritten
  // again: the handover has to follow the button this half marked, not whatever
  // happens to be first now.
  const stray = harness.document.createElement('button')
  stray.className = 'xzv4MW_action'
  host.bar.insertBefore(stray, host.copy)
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ...revisedState(), turns: [{ seq: 7, turn: 1, messageId: 'm-u1', text: 'second wording', attachments: 0 }] }),
  })
  await controller.load(true)
  render(harness, controller, snapshot)

  assert.equal(host.copy.dataset.dshetCopyText, 'second wording', 'the marked button took the new wording')
  assert.equal(stray.dataset.dshetCopyText, undefined, 'and the stray in front of it got nothing')
})

test('the copy handover goes back when the row stops being rewritten', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const host = mountHostUserRow(harness.document, 'row-copy-release')
  const snapshot = { nodes: new Map([['row-copy-release', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]) }
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => revisedState() })
  await controller.load(true)
  render(harness, controller, snapshot)
  assert.equal(host.copy.dataset.dshetCopyText, 'revised prompt', 'the row’s copy answers for the rewrite')

  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => plainState() })
  await new Promise((resolve) => setTimeout(resolve, 0))
  await controller.load(true)
  render(harness, controller, snapshot)

  assert.equal(host.copy.dataset.dshetCopyText, undefined, 'the rewrite is over, so the handover is too')
  assert.equal(host.copy.dataset.dshetCopyLabel, undefined, 'nothing of ours is left written on the button')
  host.copy.addEventListener('click', () => harness.clipboard.push('original'))
  host.copy.fire('click')
  assert.deepEqual(harness.clipboard, ['original'], 'the host’s own handler answers again')
})

test('unloading gives the host’s copy button back, still working', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const host = mountHostUserRow(harness.document, 'row-copy-unload')
  const snapshot = { nodes: new Map([['row-copy-unload', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]) }
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => revisedState() })
  await controller.load(true)
  render(harness, controller, snapshot)
  assert.equal(host.copy.dataset.dshetCopyText, 'revised prompt', 'the live row answers with the rewrite')

  harness.dispose()

  assert.equal(host.copy.dataset.dshetCopyText, undefined, 'the handover was taken back')
  assert.equal(host.copy.dataset.dshetCopyLabel, undefined, 'and so was every marker of ours on it')
  assert.equal(host.copy.parentElement, host.bar, 'the button stays where the host owns it')
  // A bundle that goes away has to leave a WORKING button behind, not a dead
  // one: the listener it planted is inert without the text marker, so the press
  // reaches the host’s own handler again.
  host.copy.addEventListener('click', () => harness.clipboard.push('original'))
  host.copy.fire('click')
  assert.deepEqual(harness.clipboard, ['original'], 'the host’s handler answers on its own again')
})

test('a reloaded bundle reuses the host’s copy button and plants no second listener', async () => {
  const first = await loadBundle()
  const host = mountHostUserRow(first.document, 'row-copy-reload')
  const snapshot = { nodes: new Map([['row-copy-reload', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]) }
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => revisedState() })
  await first.controller.load(true)
  render(first, first.controller, snapshot)
  assert.equal(host.copy.dataset.dshetCopyText, 'revised prompt', 'the first apply handed the press over')

  // The reload, in its worst ordering: a new module instance over the same DOM
  // while the previous one has not been disposed yet.
  const second = await loadBundle({ document: first.document })
  await second.controller.load(true)
  render(second, second.controller, snapshot)

  assert.equal(globalThis.document.clipboard.length, 0, 'nothing was copied by merely rendering')
  host.copy.fire('click')
  await Promise.resolve()
  assert.deepEqual(second.clipboard, ['revised prompt'],
    'the live instance’s text is written once - two listeners would write twice')
})

/** Open the pencil on `host`, type `text` and save it in one click. */
async function editAndSave(harness, controller, host, snapshot, text) {
  byClass(host.row, 'dshet-action')[0].fire('click')
  render(harness, controller, snapshot)
  const area = walk(editorIn(harness)).find((node) => node.tagName === 'TEXTAREA')
  area.value = text
  area.fire('input')
  byClass(editorIn(harness), 'dshet-btn-primary')[0].fire('click')
  await new Promise((resolve) => setTimeout(resolve, 0))
  render(harness, controller, snapshot)
}

// Saving has to leave the rewritten text on screen in the same pass that takes
// the old one down. It did not: the optimistic view recorded the rollback but
// never the message standing in for it, so the row collapsed with nothing to
// show - the transcript simply lost the message the user had just edited.
test('a save shows the rewritten prompt at once, before the host answers', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const host = mountHostUserRow(harness.document, 'row-immediate')
  const snapshot = { nodes: new Map([['row-immediate', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]) }
  let stateCalls = 0
  let posted = null
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/apply')) {
      posted = JSON.parse(init.body)
      return { ok: true, status: 200, json: async () => ({ ok: true, kind: 'prompt', replacementSeq: 7, shadowed: [2], applied: true }) }
    }
    stateCalls += 1
    // The refresh the save asks for never comes back inside this test: the
    // message has to be readable on the strength of the save response alone.
    if (stateCalls > 1) return new Promise(() => {})
    return { ok: true, status: 200, json: async () => plainState() }
  }
  await controller.load(true)
  render(harness, controller, snapshot)

  await editAndSave(harness, controller, host, snapshot, 'revised text')

  assert.equal(posted.text, 'revised text', 'the draft was posted')
  assert.equal(host.stack.style.display, 'none', 'the superseded message is gone')
  const bubble = revisionBubble(host.row)
  assert.ok(bubble, 'the rewritten prompt stands in for it')
  assert.equal(bubble.textContent, 'revised text', 'with the text that was saved')
  assert.equal(bubble.parentElement, host.row, 'inside the row, so the bar does not sit on top of it')
  assert.equal(host.row.children[0], bubble, 'above the time and the copy, in reading order')
  assert.notEqual(host.bar.style.display, 'none', 'the platform buttons stay')
  assert.equal(host.copy.parentElement, host.bar, 'and they are still in the bar')
})

test('a save re-reads the state it just changed', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const host = mountHostUserRow(harness.document, 'row-refresh')
  const snapshot = { nodes: new Map([['row-refresh', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]) }
  const asked = []
  globalThis.fetch = async (url) => {
    const isState = String(url).includes('/dsh-edit-turn/state')
    if (isState) asked.push(String(url))
    return {
      ok: true,
      status: 200,
      json: async () => (isState ? plainState() : { ok: true, kind: 'prompt', replacementSeq: 7, shadowed: [2], applied: true }),
    }
  }
  await controller.load(true)
  render(harness, controller, snapshot)
  const before = asked.length

  await editAndSave(harness, controller, host, snapshot, 'revised text')

  assert.equal(asked.length, before + 1,
    'only the host knows how many rows the platform drew for the new text')
})

// A rollback and the carrier that stands in for it are two events, and a view
// can hold one without the other. Hiding the row in that window is what turned
// the defect into a message the user could not read at all.
test('a replacement that has not arrived yet leaves the message on screen', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const host = mountHostUserRow(harness.document, 'row-lagging')
  const snapshot = { nodes: new Map([['row-lagging', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]) }
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      hidden: [{ seq: 2, turn: 1, replacement: 7 }],
      turns: [],
      replies: [],
      config: { confirm: false },
    }),
  })
  await controller.load(true)
  render(harness, controller, snapshot)

  assert.equal(host.row.dataset.dshetHidden, undefined, 'the row is not marked as collapsed')
  assert.notEqual(host.stack.style.display, 'none', 'the message stays readable')
  assert.equal(byClass(harness.document.body, 'dshet-revision').length, 0,
    'nothing stands in for it yet')
})

test('the reply entry cannot take the assistant-actions strip down with it', async () => {
  const harness = await loadBundle()
  const entry = harness.registrations.find((item) => item.definition.name === 'conversation.chat.assistant-actions')
  assert.ok(entry, 'an assistant-actions entry is registered')
  const t = harness.t

  // Every way the runtime could under-supply the component. An entry that
  // throws is retired for the life of the page - the cell renders an empty
  // placeholder and the pencil never comes back - so none of these may throw.
  const cases = [
    undefined,
    null,
    {},
    { messageId: 'm-a1' },
    { messageId: 'm-a1', controller: {} },
    { messageId: 'm-a1', controller: null, t },
    { messageId: 'm-a1', controller: { getSnapshot: () => null }, t },
    { messageId: 'm-a1', controller: { getSnapshot: () => ({}) }, t },
    { messageId: 'm-a1', controller: { getSnapshot: () => ({ repliesByMessage: new Map() }) }, t },
    { messageId: 'm-a1', controller: { getSnapshot: () => ({ repliesByMessage: null, hidden: new Map() }) }, t },
    { messageId: 'm-a1', controller: { getSnapshot: () => { throw new Error('boom') } }, t },
  ]
  for (const props of cases) {
    // 新语义：有 messageId 但状态未到时，先画一个置灰的按钮；没有任何
    // messageId 时才什么都不画。两种情况都绝不能抛。
    const out = entry.component(props)
    const messageId = props !== null && typeof props === 'object' ? props.messageId : undefined
    if (messageId === undefined) assert.equal(out, null, `renders nothing: ${JSON.stringify(props)}`)
    else assert.ok(out !== null && out.props && out.props.disabled === true, `renders a disabled button: ${JSON.stringify(props)}`)
  }

  // And the happy path still draws the pencil - with a config object, because
  // this runtime reads `config.key` without a null check.
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      hidden: [],
      turns: [],
      replies: [{ seq: 5, turn: 1, messageId: 'm-a1', text: 'the original answer', attachments: 0 }],
      config: { confirm: false },
    }),
  })
  await harness.controller.load(true)
  const button = entry.component({ ...entry.definition.inject(SESSION_ID), messageId: 'm-a1', t })
  assert.equal(button.type, 'button')
  assert.equal(typeof button.props.children.type, 'function', 'the icon is rendered with a config object, not null')
})
// --- the sibling probe is allowed to say "I do not know yet" (contract §3) ---

/** A promise the test settles when it decides the network answered. */
function deferredAnswer() {
  let settle = null
  const promise = new Promise((resolve) => {
    settle = resolve
  })
  return { promise, resolve: settle }
}

test('a probe that cannot reach the sibling is absent, and logs nothing', async () => {
  const { harness, controller, snapshot, row } = await readyController()
  const logged = []
  const original = console.error
  console.error = (...args) => {
    logged.push(args)
  }
  try {
    globalThis.fetch = async (url) => {
      if (String(url) === '/dsh-rerun-turn/state') throw new TypeError('Failed to fetch')
      return pluginState()
    }
    byClass(row, 'dshet-action')[0].fire('pointerdown')
    await new Promise((resolve) => setTimeout(resolve, 0))
    render(harness, controller, snapshot)
    assert.equal(controller.getSnapshot().siblingRerun, 'absent', 'a thrown fetch is an absent sibling')
    assert.deepEqual(editorText(harness).buttons, ['取消', '保存'], 'and no button is offered')
  } finally {
    console.error = original
  }
  assert.deepEqual(logged, [], 'an absent sibling is not an error (I5)')
})

test('no sibling button is drawn while the probe is still in the air', async () => {
  const { harness, controller, snapshot, row } = await readyController()
  const answer = deferredAnswer()
  globalThis.fetch = async (url) => {
    if (String(url) === '/dsh-rerun-turn/state') return answer.promise
    return pluginState()
  }
  byClass(row, 'dshet-action')[0].fire('pointerdown')
  await new Promise((resolve) => setTimeout(resolve, 0))
  render(harness, controller, snapshot)
  assert.equal(controller.getSnapshot().siblingRerun, 'unknown', 'the probe has not answered yet')
  assert.deepEqual(editorText(harness).buttons, ['取消', '保存'],
    'unknown is not present: the button would only flash once and leave')

  // The answer lands: it has to be published, or a redraw would never come.
  let published = 0
  const unsubscribe = controller.subscribe(() => {
    published += 1
  })
  answer.resolve({ ok: false, status: 400, json: async () => ({ ok: false }) })
  await new Promise((resolve) => setTimeout(resolve, 0))
  unsubscribe()
  assert.equal(controller.getSnapshot().siblingRerun, 'present')
  assert.ok(published >= 1, 'the probe publishes its answer, which is what redraws the editor')
  render(harness, controller, snapshot)
  assert.deepEqual(editorText(harness).buttons, ['取消', '重跑', '保存'], 'and the button is there now')
})

test('an older probe that answers late cannot take the sibling button back out', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const first = deferredAnswer()
  const second = deferredAnswer()
  const queue = [first.promise, second.promise]
  let asked = 0
  globalThis.fetch = async (url) => {
    if (String(url) === '/dsh-rerun-turn/state') {
      asked += 1
      return queue.shift()
    }
    return pluginState()
  }
  const slow = controller.probeSiblingRerun()
  const fresh = controller.probeSiblingRerun()
  assert.equal(asked, 2, 'both probes are in flight')
  second.resolve({ ok: false, status: 400, json: async () => ({ ok: false }) })
  await fresh
  assert.equal(controller.getSnapshot().siblingRerun, 'present', 'the newest answer wins')
  first.resolve({ ok: false, status: 404, json: async () => ({ ok: false }) })
  await slow
  assert.equal(controller.getSnapshot().siblingRerun, 'present', 'the stale 404 is ignored')
})

// --- hiding is attributed, never assumed (contract I4) -----------------------

test('a row another plugin is keeping away stays away when this plugin restores it', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const byDataset = mountHostUserRow(harness.document, 'row-foreign-dataset')
  const byAttribute = mountHostUserRow(harness.document, 'row-foreign-attr')
  // delete-turn and rerun-turn mark a row they displayed away with their own
  // attribute and their own `display:none` (contract §4). One writes through
  // dataset, the other through the raw attribute - both have to be seen.
  byDataset.row.dataset.dshdtHidden = '1'
  byDataset.row.style.display = 'none'
  byAttribute.row.attributes['data-dsrr-hidden'] = '1'
  byAttribute.row.style.display = 'none'
  const snapshot = {
    nodes: new Map([
      ['row-foreign-dataset', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }],
      ['row-foreign-attr', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }],
    ]),
  }
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => revisedState() })
  await controller.load(true)
  render(harness, controller, snapshot)
  assert.equal(byDataset.row.dataset.dshetHidden, '1', 'this plugin marked its own hide')
  assert.equal(byAttribute.row.dataset.dshetHidden, '1')

  // The rewrite goes back: this plugin may drop its own hide, nothing else.
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => plainState() })
  await new Promise((resolve) => setTimeout(resolve, 0))
  await controller.load(true)
  render(harness, controller, snapshot)

  assert.equal(byDataset.row.dataset.dshetHidden, undefined, 'our marker is gone')
  assert.equal(byAttribute.row.dataset.dshetHidden, undefined)
  assert.equal(byDataset.row.style.display, 'none', "delete-turn's hide still stands")
  assert.equal(byAttribute.row.style.display, 'none', "rerun-turn's hide still stands")
  assert.equal(byAttribute.row.attributes['data-dsrr-hidden'], '1', 'and their marker was left alone')
  assert.equal(byDataset.row.attributes['data-dshet-hidden'], undefined, 'ours was the only one removed')
})

test('a child another plugin had already displayed away is not shown again', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const host = mountHostUserRow(harness.document, 'row-foreign-child')
  const snapshot = { nodes: new Map([['row-foreign-child', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]) }
  // The message stack was already `display:none` when this plugin's pass first
  // ran - another plugin's doing, with no marker of ours to prove otherwise.
  host.stack.style.display = 'none'
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => revisedState() })
  await controller.load(true)
  render(harness, controller, snapshot)
  assert.equal(host.row.dataset.dshetHidden, '1', 'our own collapse landed')
  assert.equal(host.stack.dataset.dshetCollapsed, undefined,
    'a `none` this plugin did not write is not claimed as its own')
  assert.equal(host.stack.style.display, 'none', 'and it is left exactly as it was found')

  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => plainState() })
  await new Promise((resolve) => setTimeout(resolve, 0))
  await controller.load(true)
  render(harness, controller, snapshot)
  assert.equal(host.row.dataset.dshetHidden, undefined, 'this plugin gave its own hide up')
  assert.equal(host.stack.style.display, 'none', "the other plugin's hide was not lifted with it")
})

// --- injection is idempotent and touches nobody else's nodes (contract I3) ---

test('another plugin’s button in the bar survives every pass, and the pencil reuses its node', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const host = mountHostUserRow(harness.document, 'row-foreign-button')
  const foreign = harness.document.createElement('button')
  foreign.className = 'xzv4MW_action dsrr-turn-action'
  foreign.setAttribute('data-dsrr-action', '1')
  foreign.textContent = '↻'
  host.bar.appendChild(foreign)
  const snapshot = { nodes: new Map([['row-foreign-button', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]) }

  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => revisedState() })
  await controller.load(true)
  render(harness, controller, snapshot)
  const injected = byClass(host.bar, 'dshet-action-host')[0]
  assert.ok(injected, 'the pencil joined the bar')
  assert.equal(foreign.parentElement, host.bar, "the other plugin's button was not removed or moved")
  assert.equal(foreign.attributes['data-dsrr-action'], '1', 'and it kept its own marker')
  assert.equal(injected.previousElementSibling, foreign, 'the pencil sits after the last platform action')
  assert.equal(host.copy.parentElement, host.bar, 'the host’s own buttons never move')
  assert.equal(host.time.parentElement, host.bar)

  // Every later pass works on the nodes that are already there.
  render(harness, controller, snapshot)
  render(harness, controller, snapshot)
  assert.equal(byClass(host.bar, 'dshet-action-host').length, 1, 'no second pencil was planted')
  assert.equal(byClass(host.bar, 'dshet-action-host')[0], injected, 'the same node is reused, not replaced')
  assert.equal(foreign.parentElement, host.bar, 'and the foreign button is still where it was')

  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => plainState() })
  await new Promise((resolve) => setTimeout(resolve, 0))
  await controller.load(true)
  render(harness, controller, snapshot)
  assert.equal(foreign.parentElement, host.bar, 'the restore pass leaves it alone too')
  assert.equal(byClass(host.bar, 'dshet-action-host').length, 1)
  assert.equal(host.bar.children.length, 4, 'time, copy, the sibling’s button, the pencil - nothing else')
})

test('opening and closing the editor repeatedly leaves one pencil and one box', async () => {
  const { harness, controller, snapshot, row } = await readyController()
  globalThis.fetch = async () => pluginState()
  const pencil = byClass(row, 'dshet-action')[0]
  assert.ok(pencil, 'the row carries its pencil')

  for (let cycle = 0; cycle < 3; cycle += 1) {
    pencil.fire('pointerdown')
    await new Promise((resolve) => setTimeout(resolve, 0))
    render(harness, controller, snapshot)
    assert.equal(byClass(harness.document.body, 'dshet-editor').length, 1, `one box on cycle ${cycle}`)
    assert.deepEqual(editorText(harness).buttons, ['取消', '保存'])
    byClass(editorIn(harness), 'dshet-btn')[0].fire('click') // 取消
    await new Promise((resolve) => setTimeout(resolve, 0))
    render(harness, controller, snapshot)
    assert.equal(byClass(harness.document.body, 'dshet-editor').length, 0, `no box left on cycle ${cycle}`)
  }

  assert.equal(byClass(harness.document.body, 'dshet-layer').length, 0, 'the empty overlay went with it')
  assert.equal(byClass(row, 'dshet-action-host').length, 1, 'exactly one pencil')
  assert.equal(byClass(row, 'dshet-action')[0], pencil, 'the same node, so a host re-render cannot flicker it')
  assert.equal(byClass(harness.document.body, 'dshet-notice').length, 0, 'and no ghost banner was left behind')
})

// --- a reload neither stacks nor forgets (contract I3, §5) --------------------
//
// The host applies this bundle more than once over the same page: an HMR
// reload, a plugin toggle, a bundle-group swap. Every apply is a NEW module
// instance - fresh closures, fresh WeakMap, fresh layer - and the DOM it finds
// was left behind by the one before it. Node identities cannot bridge that, so
// the namespace attributes have to: an injected host is found again and reused,
// and an unload takes everything of ours out. Without both halves the bar keeps
// collecting hosts - the probe counted seven of them and seventeen children in
// a single strip, and the user sees "three re-run buttons on one row".

test('unloading the plugin takes out everything it injected and gives the row back', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const host = mountHostUserRow(harness.document, 'row-unload')
  const snapshot = { nodes: new Map([['row-unload', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]) }
  // A sibling plugin's button shares the bar: it belongs to that plugin and has
  // to survive this one's unload untouched (I3).
  const foreign = harness.document.createElement('button')
  foreign.className = 'xzv4MW_action dsrr-turn-action'
  foreign.setAttribute('data-dsrr-action', '1')
  host.bar.appendChild(foreign)

  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => revisedState() })
  await controller.load(true)
  render(harness, controller, snapshot)
  assert.ok(byClass(host.bar, 'dshet-action-host')[0], 'the pencil was injected')
  assert.equal(byClass(host.row, 'dshet-revision').length, 1, 'so was the bubble for the rewritten prompt')
  assert.equal(host.stack.style.display, 'none', 'the message this plugin rolled back is collapsed')

  byClass(host.row, 'dshet-action')[0].fire('pointerdown')
  render(harness, controller, snapshot)
  assert.ok(editorIn(harness), 'the editor is open')
  assert.equal(byClass(harness.document.body, 'dshet-layer').length, 1, 'on a layer of its own')

  // The plugin is unloaded: the host disposes the fiber and runs every cleanup
  // it registered.
  harness.dispose()

  assert.equal(byClass(host.row, 'dshet-action-host').length, 0, 'the injected host is gone')
  assert.equal(byClass(harness.document.body, 'dshet-layer').length, 0, 'and the layer it was hosted on')
  assert.equal(byClass(harness.document.body, 'dshet-editor').length, 0, 'and the open editor')
  assert.equal(byClass(harness.document.body, 'dshet-revision').length, 0, 'and its revision bubble')
  assert.equal(host.row.dataset.dshetHidden, undefined, 'the hide this plugin wrote is given back')
  assert.equal(host.row.dataset.dshetKeepActions, undefined, 'and the marker that kept the bar')
  assert.equal(host.stack.dataset.dshetCollapsed, undefined, 'and the collapse marker')
  assert.equal(host.stack.style.display, '', 'so the message it had collapsed is readable again')
  assert.equal(foreign.parentElement, host.bar, "the sibling's button was not removed or moved")
  assert.equal(foreign.attributes['data-dsrr-action'], '1', 'nor changed')
  assert.equal(host.copy.parentElement, host.bar, "nor the host's own copy button")
  assert.equal(host.time.parentElement, host.bar, 'nor its timestamp')
  assert.equal(host.bar.children.length, 3, 'time, copy, the sibling button - nothing of ours left')
})

test('an apply over the same page adopts the host a previous apply injected', async () => {
  const first = await loadBundle()
  const host = mountHostUserRow(first.document, 'row-adopt')
  const snapshot = { nodes: new Map([['row-adopt', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]) }
  const foreign = first.document.createElement('button')
  foreign.className = 'xzv4MW_action dsrr-turn-action'
  foreign.setAttribute('data-dsrr-action', '1')
  host.bar.appendChild(foreign)

  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => revisedState() })
  await first.controller.load(true)
  render(first, first.controller, snapshot)
  const injected = byClass(host.bar, 'dshet-action-host')[0]
  assert.ok(injected, 'the first apply injected its host')
  assert.equal(injected.attributes['data-dshet-action-host'], '1', 'and namespaced it (I3)')

  // The reload, in its worst ordering: a new module instance over the same DOM
  // while the previous one has not been disposed yet.
  const second = await loadBundle({ document: first.document })
  await second.controller.load(true)
  render(second, second.controller, snapshot)

  assert.equal(byClass(host.bar, 'dshet-action-host').length, 1, 'one host in the bar, not two')
  assert.equal(byClass(first.document.body, 'dshet-action-host').length, 1, 'and one on the whole page')
  assert.equal(byClass(host.bar, 'dshet-action-host')[0], injected, 'the very node the first apply injected')
  assert.equal(byClass(first.document.body, 'dshet-action').length, 1, 'one pencil, not a pile of them')
  assert.equal(byClass(first.document.body, 'dshet-revision').length, 1, 'and one bubble, not a second one')
  assert.equal(host.bar.children.length, 4, 'time, copy, the sibling button, one pencil - nothing else')
  assert.equal(foreign.parentElement, host.bar, "the sibling's button is still where it was")
  assert.equal(host.copy.parentElement, host.bar, "and so is the host's own")

  // The reused button must open the editor of the instance that is mounted NOW:
  // the one that wired it first is retired, and a captured closure would leave
  // the user with a pencil that does nothing at all.
  const reusedButton = byClass(injected, 'dshet-action')[0]
  assert.ok(reusedButton, 'the reused host still carries its button')
  reusedButton.fire('pointerdown')
  render(second, second.controller, snapshot)
  assert.ok(editorIn(second), 'the adopted pencil opened the editor of the live instance')
  assert.deepEqual(editorText(second).buttons, ['取消', '保存'])
})

test('apply, dispose, apply again leaves exactly one pencil on the row', async () => {
  const first = await loadBundle()
  const host = mountHostUserRow(first.document, 'row-cycle')
  const snapshot = { nodes: new Map([['row-cycle', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]) }
  const foreign = first.document.createElement('button')
  foreign.className = 'xzv4MW_action dsrr-turn-action'
  foreign.setAttribute('data-dsrr-action', '1')
  host.bar.appendChild(foreign)

  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => revisedState() })
  await first.controller.load(true)
  render(first, first.controller, snapshot)
  assert.equal(byClass(host.bar, 'dshet-action-host').length, 1, 'the first apply injected one host')

  first.dispose()
  assert.equal(byClass(host.bar, 'dshet-action-host').length, 0, 'the unload took its host out')
  assert.equal(byClass(first.document.body, 'dshet-revision').length, 0, 'and its bubble')

  const second = await loadBundle({ document: first.document })
  await second.controller.load(true)
  render(second, second.controller, snapshot)
  // The pass runs again on the next snapshot, as it does in the browser.
  render(second, second.controller, snapshot)

  assert.equal(byClass(host.bar, 'dshet-action-host').length, 1, 'exactly one pencil after the reload')
  assert.equal(byClass(first.document.body, 'dshet-action-host').length, 1, 'and exactly one on the page')
  assert.equal(byClass(first.document.body, 'dshet-revision').length, 1, 'with exactly one bubble for the row')
  assert.equal(host.bar.children.length, 4, 'time, copy, the sibling button, one pencil')
  assert.equal(foreign.parentElement, host.bar, "the sibling's button was never touched")
  assert.equal(host.copy.parentElement, host.bar, "nor the host's own")
  assert.deepEqual(
    byClass(host.bar, 'dshet-action-host').map((node) => node.children.length),
    [1],
    'the reused host carries one button, not a second one stacked inside it',
  )

  byClass(host.bar, 'dshet-action')[0].fire('pointerdown')
  render(second, second.controller, snapshot)
  assert.ok(editorIn(second), 'and the pencil still opens the editor')
})

test('the pile-up the probe found: stray hosts of earlier applies are swept', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const host = mountHostUserRow(harness.document, 'row-ghosts')
  const snapshot = { nodes: new Map([['row-ghosts', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]) }
  // What the CDP probe counted on the live page: several action hosts in one
  // strip, left by applies that are gone. The oldest predate the namespace
  // attribute, so they carry the class alone.
  const ghosts = []
  for (let index = 0; index < 6; index += 1) {
    const ghost = harness.document.createElement('span')
    ghost.className = 'dshet-action-host'
    if (index > 0) ghost.dataset.dshetActionHost = '1'
    const ghostButton = harness.document.createElement('button')
    ghostButton.className = 'dshet-action dshet-row-action'
    ghost.appendChild(ghostButton)
    host.bar.appendChild(ghost)
    ghosts.push(ghost)
  }

  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => revisedState() })
  await controller.load(true)
  render(harness, controller, snapshot)

  assert.equal(byClass(host.bar, 'dshet-action-host').length, 1, 'the bar is down to one host')
  assert.equal(byClass(host.bar, 'dshet-action').length, 1, 'and to one pencil')
  assert.equal(host.bar.children.length, 3, 'time, copy, the one pencil that was adopted')
  assert.equal(ghosts.filter((ghost) => ghost.parentElement !== null).length, 1,
    'every stray host but the reused one is out of the document')
  const kept = ghosts.find((ghost) => ghost.parentElement !== null)
  assert.equal(kept, byClass(host.bar, 'dshet-action-host')[0], 'and the one kept is the one that was adopted')
  // Adopted means usable: it carries the current wording and the live action.
  kept.children[0].fire('pointerdown')
  render(harness, controller, snapshot)
  assert.ok(editorIn(harness), 'the adopted pencil opens the editor')
})

test('a late dispose from the replaced instance does not leave the row without a pencil', async () => {
  const first = await loadBundle()
  const host = mountHostUserRow(first.document, 'row-late')
  const snapshot = { nodes: new Map([['row-late', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]) }
  const foreign = first.document.createElement('button')
  foreign.className = 'xzv4MW_action dsrr-turn-action'
  foreign.setAttribute('data-dsrr-action', '1')
  host.bar.appendChild(foreign)

  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => revisedState() })
  await first.controller.load(true)
  render(first, first.controller, snapshot)
  assert.equal(byClass(host.bar, 'dshet-action-host').length, 1)

  // The other ordering a reload can take: the new instance is already running
  // (and has adopted the host) when the old fiber is finally disposed.
  const second = await loadBundle({ document: first.document })
  await second.controller.load(true)
  render(second, second.controller, snapshot)
  assert.equal(byClass(host.bar, 'dshet-action-host').length, 1, 'the new instance reused the host')

  first.dispose()
  assert.equal(byClass(host.bar, 'dshet-action-host').length, 0,
    'the sweep works by namespace, so it takes out the adopted node too')

  // The sweep itself is a DOM change, so the observer runs the pass again - and
  // that pass must put a working pencil back instead of repositioning a node
  // that is no longer in the document.
  render(second, second.controller, snapshot)
  assert.equal(byClass(host.bar, 'dshet-action-host').length, 1, 'the live instance rebuilt its pencil')
  assert.equal(byClass(first.document.body, 'dshet-action-host').length, 1, 'exactly one, not two')
  assert.equal(host.bar.children.length, 4, 'time, copy, the sibling button, one pencil')
  assert.equal(foreign.parentElement, host.bar, "the sibling's button is untouched")
  byClass(host.bar, 'dshet-action')[0].fire('pointerdown')
  render(second, second.controller, snapshot)
  assert.ok(editorIn(second), 'and the rebuilt pencil opens the editor')
})

// --- a save that changes nothing ---------------------------------------------
//
// The host writes nothing when the draft IS the live text, and says so with
// `unchanged`. This half has to read that flag for what it is: not a failure (the
// old `applied === false` wording would tell the user the rollback failed), not a
// change (no row was shadowed, so none may be hidden), NOT a reason to skip the
// re-run the user asked for, and - since 0.2.20 - not something to announce: the
// save was simply not an edit, so the editor closes in silence.

const unchangedApply = (kind) => ({
  ok: true,
  status: 200,
  json: async () => ({ ok: true, kind, applied: false, unchanged: true, shadowed: [], original: 'original' }),
})

test('a save with no change keeps the message, announces nothing, and asks no re-run', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const host = mountHostUserRow(harness.document, 'row-noop')
  const snapshot = { nodes: new Map([['row-noop', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]) }
  const calls = []
  globalThis.fetch = async (url, init) => {
    const target = String(url)
    calls.push({ url: target, body: init && init.body })
    if (target === '/dsh-rerun-turn/state') return { ok: false, status: 400, json: async () => ({ ok: false }) }
    if (target.includes('/dsh-edit-turn/apply')) return unchangedApply('prompt')
    return pluginState()
  }
  await controller.load(true)
  render(harness, controller, snapshot)
  byClass(host.row, 'dshet-action')[0].fire('pointerdown')
  await new Promise((resolve) => setTimeout(resolve, 0))
  render(harness, controller, snapshot)

  byClass(editorIn(harness), 'dshet-btn').find((button) => button.textContent === '保存').fire('pointerdown')
  await new Promise((resolve) => setTimeout(resolve, 0))
  // Read the notice immediately: the harness's `window.setTimeout` is a 0ms
  // timer, so a banner published here would be dismissed on the very next tick -
  // and a banner is exactly what this save must not publish any more.
  const notice = controller.getSnapshot().notice
  for (let attempt = 0; attempt < 10 && editorIn(harness) !== null; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  render(harness, controller, snapshot)
  const tree = harness.component({ useChat: () => snapshot, useEditTurn: () => controller.getSnapshot(), controller, t: harness.t })

  assert.equal(JSON.parse(calls.find((call) => call.url.includes('/dsh-edit-turn/apply')).body).text, 'original',
    'the prefilled text was posted as it was')
  assert.equal(notice, null, 'a save that changed nothing announces nothing at all')
  assert.equal(JSON.stringify([tree]).includes('dshet-notice'), false, 'and the component draws no banner for it')
  assert.equal(byClass(harness.document.body, 'dshet-notice').length, 0, 'so nothing is laid over the composer')
  assert.equal(editorIn(harness), null, 'the editor closes like any save')
  assert.equal(controller.getSnapshot().hidden.size, 0, 'no row was shadowed')
  assert.equal(host.row.dataset.dshetHidden, undefined, 'so the message stays on screen')
  assert.equal(host.row.style.display, undefined, 'and its row is not displayed away')
  assert.equal(byClass(host.row, 'dshet-action').length, 1, 'the message keeps its pencil')
  assert.equal(calls.some((call) => call.url === '/dsh-rerun-turn/apply'), false, 'a plain save re-runs nothing')
})

test('a re-run with no change still re-runs the turn', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const host = mountHostUserRow(harness.document, 'row-noop-rerun')
  const snapshot = { nodes: new Map([['row-noop-rerun', { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]) }
  const calls = []
  globalThis.fetch = async (url, init) => {
    const target = String(url)
    calls.push({ url: target, body: init && init.body })
    if (target === '/dsh-rerun-turn/state') return { ok: false, status: 400, json: async () => ({ ok: false }) }
    if (target.startsWith('/dsh-rerun-turn/state?sessionId=')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, replies: [{ seq: 3, turn: 1 }, { seq: 9, turn: 1 }, { seq: 4, turn: 2 }] }) }
    }
    if (target === '/dsh-rerun-turn/apply') return { ok: true, status: 200, json: async () => ({ ok: true, started: true }) }
    if (target.includes('/dsh-edit-turn/apply')) return unchangedApply('prompt')
    return pluginState()
  }
  await controller.load(true)
  render(harness, controller, snapshot)
  byClass(host.row, 'dshet-action')[0].fire('pointerdown')
  await new Promise((resolve) => setTimeout(resolve, 0))
  render(harness, controller, snapshot)
  const rerun = byClass(editorIn(harness), 'dshet-btn').find((button) => button.textContent === '重跑')
  assert.ok(rerun, 'the re-run button is there')

  rerun.fire('pointerdown')
  await new Promise((resolve) => setTimeout(resolve, 0))
  // Captured before the chain runs: a notice published during the save would
  // already be up by now (and, in this harness, dismissed on the next tick).
  const notice = controller.getSnapshot().notice
  for (let attempt = 0; attempt < 20 && !calls.some((call) => call.url === '/dsh-rerun-turn/apply'); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }

  const applies = calls.map((call) => call.url).filter((url) => url.includes('/apply'))
  assert.deepEqual(applies, ['/dsh-edit-turn/apply', '/dsh-rerun-turn/apply'],
    'the save wrote nothing and the re-run still started')
  const chained = calls.find((call) => call.url === '/dsh-rerun-turn/apply')
  assert.equal(JSON.parse(chained.body).seq, 9, "the turn's newest reply is still the target")
  assert.equal(notice, null, 'a re-run is its own feedback: no "nothing changed" banner')
  assert.equal(host.row.dataset.dshetHidden, undefined, 'the message is still on screen')
  assert.equal(controller.getSnapshot().hidden.size, 0)
})


// --- chips: a revised message keeps what it carries --------------------------
//
// The editor used to say "rewriting drops your attachments" and mean it. It now
// draws one chip per block the message carries, lets the user remove one, and
// posts the surviving list with the save - while a host that cannot admit a
// block gets the old warning instead, because there the old behaviour is the
// honest one.

const BLOCKS = [
  { index: 1, type: 'image', name: 'shot.png', mediaType: 'image/png', bytes: 1234, width: 4, height: 3, preview: false },
  { index: 2, type: 'file', name: 'notes.pdf', bytes: 5678, preview: false },
  { index: 3, type: 'quote-card', preview: false },
]

const blockyState = (options = {}) => ({
  ok: true,
  status: 200,
  json: async () => ({
    ok: true,
    hidden: [],
    turns: [{
      seq: 2,
      turn: 1,
      messageId: 'm-u1',
      text: '看图',
      attachments: BLOCKS.length,
      blocks: options.blocks === undefined ? BLOCKS : options.blocks,
    }],
    capabilities: { attachments: options.attachments !== false, preview: true },
    config: { confirm: false },
  }),
})

/** Open the editor on the one user row, with /state answered by the state above. */
async function openEditor(harness, snapshot, requests) {
  globalThis.fetch = async (url, init) => {
    const target = String(url)
    if (requests !== undefined) requests.push({ url: target, body: init && init.body })
    if (target.includes('/dsh-edit-turn/state')) return blockyState(harness.stateOptions)
    if (target === '/dsh-rerun-turn/state') return { ok: false, status: 404, json: async () => ({ ok: false }) }
    if (target.includes('/dsh-edit-turn/apply')) return harness.applyAnswer
    return { ok: false, status: 404, json: async () => ({ ok: false }) }
  }
  await harness.controller.load(true)
  render(harness, harness.controller, snapshot)
  const pencil = byClass(snapshot.row, 'dshet-action')[0]
  pencil.fire('pointerdown')
  await new Promise((resolve) => setTimeout(resolve, 0))
  render(harness, harness.controller, snapshot)
  return editorIn(harness)
}

const chipLabels = (box) => byClass(box, 'dshet-chip').map((chip) => {
  const label = byClass(chip, 'dshet-chip-label')[0]
  return label === undefined ? null : label.textContent
})

const simpleRow = (harness) => {
  const host = mountHostUserRow(harness.document)
  return { nodes: new Map([[ROW_KEY, { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]), row: host.row }
}

test('a message that carries blocks shows one chip per block, and no warning', async () => {
  const harness = await loadBundle()
  const snapshot = simpleRow(harness)
  const box = await openEditor(harness, snapshot)
  assert.deepEqual(chipLabels(box), ['shot.png', 'notes.pdf', 'quote-card'], 'one chip per block, named from the block itself')
  const sizes = byClass(box, 'dshet-chip').map((chip) => {
    const size = byClass(chip, 'dshet-chip-size')[0]
    return size === undefined ? null : size.textContent
  })
  assert.deepEqual(sizes, ['1.2 KB', '5.5 KB', null], 'and its size, when the block reports one')
  assert.equal(byClass(box, 'dshet-chip-remove').length, 3, 'every chip can be removed')
  assert.equal(byClass(box, 'dshet-warn').length, 0, 'nothing is going to be dropped, so nothing warns')
  assert.equal(byClass(box, 'dshet-attach').length, 1, 'and there is somewhere to add one')
})

test('a host that cannot carry blocks keeps the old warning, and offers no picker', async () => {
  const harness = await loadBundle()
  harness.stateOptions = { attachments: false }
  const snapshot = simpleRow(harness)
  const box = await openEditor(harness, snapshot)
  assert.equal(byClass(box, 'dshet-chip').length, 0, 'no chip may promise a block this host cannot keep')
  assert.equal(byClass(box, 'dshet-attach').length, 0)
  const warn = byClass(box, 'dshet-warn')[0]
  assert.ok(warn, 'the warning this editor always had')
  assert.equal(warn.textContent, harness.t('editor.warn.attachments'))
})


test('removing a chip takes the block off the list that is saved', async () => {
  const harness = await loadBundle()
  const snapshot = simpleRow(harness)
  const requests = []
  const box = await openEditor(harness, snapshot, requests)
  assert.equal(chipLabels(box).length, 3)
  const removed = byClass(byClass(box, 'dshet-chip')[1], 'dshet-chip-remove')[0]
  removed.fire('pointerdown')
  await new Promise((resolve) => setTimeout(resolve, 0))
  render(harness, harness.controller, snapshot)
  const after = editorIn(harness)
  assert.deepEqual(chipLabels(after), ['shot.png', 'quote-card'], 'the chip is gone from the strip')

  harness.applyAnswer = {
    ok: true,
    status: 200,
    json: async () => ({ ok: true, kind: 'prompt', applied: true, shadowed: [2], replacementSeq: 99, dropped: false, blocks: [] }),
  }
  const save = byClass(after, 'dshet-btn').find((button) => button.textContent === '保存')
  save.fire('pointerdown')
  for (let attempt = 0; attempt < 10 && !requests.some((call) => call.url.includes('/dsh-edit-turn/apply')); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  const sent = JSON.parse(requests.find((call) => call.url.includes('/dsh-edit-turn/apply')).body)
  assert.deepEqual(sent.parts, [{ keep: 1 }, { keep: 3 }], 'the block the user removed is not in the list')
  assert.equal(sent.text, '看图', 'and the text travelled unchanged')
})

test('a file the user picks becomes a chip and travels with the save', async () => {
  const harness = await loadBundle()
  const snapshot = simpleRow(harness)
  const requests = []
  const box = await openEditor(harness, snapshot, requests)
  globalThis.FileReader = class {
    readAsDataURL() {
      this.result = 'data:application/pdf;base64,UERG'
      this.onload()
    }
  }
  try {
    const picker = byClass(box, 'dshet-attach-input')[0]
    picker.files = [{ name: 'new.pdf', type: 'application/pdf', size: 3 }]
    picker.fire('change')
    await new Promise((resolve) => setTimeout(resolve, 0))
    render(harness, harness.controller, snapshot)
    const grown = editorIn(harness)
    assert.deepEqual(chipLabels(grown), ['shot.png', 'notes.pdf', 'quote-card', 'new.pdf'], 'the picked file is a chip of its own')
    const picked = byClass(grown, 'dshet-chip').at(-1)
    const ownBytes = byClass(picked, 'dshet-thumb')[0]
    assert.ok(ownBytes, 'a picked payload draws itself from the bytes it is already carrying')
    assert.equal(ownBytes.src.startsWith('data:application/pdf;base64,'), true)

    harness.applyAnswer = {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, kind: 'prompt', applied: true, shadowed: [2], replacementSeq: 99, dropped: false, blocks: [] }),
    }
    const save = byClass(grown, 'dshet-btn').find((button) => button.textContent === '保存')
    save.fire('pointerdown')
    for (let attempt = 0; attempt < 10 && !requests.some((call) => call.url.includes('/dsh-edit-turn/apply')); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    const sent = JSON.parse(requests.find((call) => call.url.includes('/dsh-edit-turn/apply')).body)
    assert.deepEqual(sent.parts.at(-1), { add: { data: 'UERG', mediaType: 'application/pdf', name: 'new.pdf' } },
      'the bytes travel with the revision, in the canonical base64 the host wants')
  } finally {
    delete globalThis.FileReader
  }
})


test('pasting a screenshot or dropping files joins the same chip list', async () => {
  const harness = await loadBundle()
  const snapshot = simpleRow(harness)
  const box = await openEditor(harness, snapshot)
  globalThis.FileReader = class {
    readAsDataURL() {
      this.result = 'data:image/png;base64,UERG'
      this.onload()
    }
  }
  try {
    const area = walk(box).find((node) => node.tagName === 'TEXTAREA')
    area.fire('paste', { clipboardData: { files: [{ name: 'paste.png', type: 'image/png', size: 4 }] } })
    await new Promise((resolve) => setTimeout(resolve, 0))
    render(harness, harness.controller, snapshot)
    const pasted = editorIn(harness)
    assert.deepEqual(chipLabels(pasted), ['shot.png', 'notes.pdf', 'quote-card', 'paste.png'],
      'a pasted screenshot becomes a chip')

    pasted.fire('drop', { dataTransfer: { files: [{ name: 'drop.pdf', type: 'application/pdf', size: 3 }] } })
    await new Promise((resolve) => setTimeout(resolve, 0))
    render(harness, harness.controller, snapshot)
    const dropped = editorIn(harness)
    assert.deepEqual(chipLabels(dropped), ['shot.png', 'notes.pdf', 'quote-card', 'paste.png', 'drop.pdf'],
      'a dropped file joins too')
    assert.equal(dropped.dataset.dshetDrop, undefined, 'the drop highlight is cleared')
  } finally {
    delete globalThis.FileReader
  }
})

test('a chip draws its thumbnail from the attachment route, and gives up when it cannot', async () => {
  const harness = await loadBundle()
  harness.stateOptions = { blocks: [{ ...BLOCKS[0], preview: true }, BLOCKS[1]] }
  const snapshot = simpleRow(harness)
  const box = await openEditor(harness, snapshot)
  const image = byClass(box, 'dshet-thumb')[0]
  assert.ok(image, 'a block whose bytes are reachable is drawn from them')
  assert.equal(image.src, '/dsh-edit-turn/attachment?sessionId=' + encodeURIComponent(SESSION_ID) + '&seq=2&index=1')
  assert.equal(byClass(box, 'dshet-thumb').length, 1, 'a block with nothing to read gets no thumbnail')

  // The browser is what decides whether those bytes are a picture: a block type
  // list here would make the next block kind invisible.
  image.fire('error')
  assert.equal(byClass(editorIn(harness), 'dshet-thumb').length, 0, 'the chip keeps its label instead')
  assert.deepEqual(chipLabels(editorIn(harness)), ['shot.png', 'notes.pdf'])
})

test('a save that could not keep the blocks says so', async () => {
  const harness = await loadBundle()
  const snapshot = simpleRow(harness)
  const box = await openEditor(harness, snapshot)
  harness.applyAnswer = {
    ok: true,
    status: 200,
    json: async () => ({ ok: true, kind: 'prompt', applied: true, shadowed: [2], replacementSeq: 99, dropped: true, blocks: [] }),
  }
  const save = byClass(box, 'dshet-btn').find((button) => button.textContent === '保存')
  save.fire('pointerdown')
  await new Promise((resolve) => setTimeout(resolve, 0))
  const notice = harness.controller.getSnapshot().notice
  assert.equal(notice, 'attachments-dropped', 'the editor is gone by now: the banner is the only thing that can say it')
  const tree = harness.component({ useChat: () => snapshot, useEditTurn: () => harness.controller.getSnapshot(), controller: harness.controller, t: harness.t })
  assert.equal(JSON.stringify(tree).includes('没能保留'), true, 'and it says so in the language on screen')
  harness.controller.dismissNotice()
})

test('an unchanged save keeps the message and posts the same block list', async () => {
  const harness = await loadBundle()
  const host = mountHostUserRow(harness.document)
  const snapshot = { nodes: new Map([[ROW_KEY, { kind: 'user', data: { seq: 2 }, anchorSeq: 2 }]]), row: host.row }
  const requests = []
  const box = await openEditor(harness, snapshot, requests)
  harness.applyAnswer = {
    ok: true,
    status: 200,
    json: async () => ({ ok: true, kind: 'prompt', applied: false, unchanged: true, shadowed: [], dropped: false, blocks: BLOCKS }),
  }
  const save = byClass(box, 'dshet-btn').find((button) => button.textContent === '保存')
  save.fire('pointerdown')
  for (let attempt = 0; attempt < 10 && !requests.some((call) => call.url.includes('/dsh-edit-turn/apply')); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  const sent = JSON.parse(requests.find((call) => call.url.includes('/dsh-edit-turn/apply')).body)
  assert.deepEqual(sent.parts, [{ keep: 1 }, { keep: 2 }, { keep: 3 }], 'opening the editor and pressing save sends every block back untouched')
  assert.equal(host.row.dataset.dshetHidden, undefined, 'and nothing was hidden, because nothing was written')
})


// --- in-place reply patches -------------------------------------------------

function patchState(overrides = {}) {
  return {
    ok: true,
    hidden: [],
    turns: [],
    replies: [{
      seq: 5,
      turn: 1,
      messageId: 'm-a1',
      text: 'the original answer',
      attachments: 0,
      patched: false,
      blocks: [
        { index: 0, kind: 'reasoning', text: 'the silent thought', original: 'the silent thought', patched: false },
        { index: 1, kind: 'text', text: 'the original answer', original: 'the original answer', patched: false },
      ],
    }],
    patches: [],
    mode: 'patch',
    config: { confirm: false },
    ...overrides,
  }
}

function mountAssistantRow(document, key = 'row-r') {
  const row = mountRow(document, key)
  const snapshot = { nodes: new Map([[key, { kind: 'assistant-step', anchorSeq: 5, data: { finalNode: { seq: 5 } } }]]) }
  return { row, snapshot }
}

test('every fixed placement stays between the conversation top and the composer', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const { snapshot, row } = mountAssistantRow(harness.document)
  row.rect = { x: 0, y: 0, left: 0, top: 0, right: 800, bottom: 1200, width: 800, height: 1200 }
  const conversation = harness.document.createElement('div')
  conversation.setAttribute('data-slot', 'main.conversation')
  conversation.rect = { x: 0, y: 60, left: 0, top: 60, right: 800, bottom: 900, width: 800, height: 840 }
  harness.document.body.appendChild(conversation)
  const composer = harness.document.createElement('div')
  composer.className = 'composerSeat'
  composer.rect = { x: 0, y: 500, left: 0, top: 500, right: 800, bottom: 560, width: 800, height: 60 }
  harness.document.body.appendChild(composer)
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => patchState() })
  await controller.load(true)
  controller.open({
    seq: 5, mode: 'reply', turn: 1, messageId: 'm-a1',
    text: 'the original answer', attachments: 0, blocks: patchState().replies[0].blocks,
  })
  render(harness, controller, snapshot)
  const box = editorIn(harness)
  const top = Number.parseInt(box.style.top, 10)
  const height = Number.parseInt(box.style.height, 10)
  assert.equal(top, 68, 'not above the conversation top plus the margin')
  assert.ok(top + height <= 492, `the bottom (${top + height}) never passes the composer top`)
})

test('the editor follows the draft while typing: it grows with the text and shrinks back only to where the edit started', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const { snapshot, row } = mountAssistantRow(harness.document)
  row.rect = { x: 0, y: 0, left: 0, top: 0, right: 800, bottom: 1200, width: 800, height: 1200 }
  const create = harness.document.createElement.bind(harness.document)
  harness.document.createElement = (tag) => {
    const element = create(tag)
    if (tag === 'textarea') {
      Object.defineProperty(element, 'scrollHeight', {
        configurable: true,
        get() { return String(this.value ?? '').length * 2 + 20 },
      })
    }
    return element
  }
  const blocks = [{ seq: 41, index: 1, kind: 'text', text: 'x'.repeat(40), original: 'x'.repeat(40), patched: false }]
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => patchState({ replies: [{ ...patchState().replies[0], text: 'x'.repeat(40), blocks }] }) })
  await controller.load(true)
  try {
    controller.open({
      seq: 5, mode: 'reply', turn: 1, messageId: 'm-a1',
      text: 'x'.repeat(40), attachments: 0, blocks,
    })
    render(harness, controller, snapshot)
    const area = walk(editorIn(harness)).find((node) => node.tagName === 'TEXTAREA')
    const opened = Number.parseInt(editorIn(harness).style.height, 10)
    assert.equal(opened, 184, 'the box opens sized for its own content')

    // More lines: the box grows with them.
    area.value = 'x'.repeat(200)
    area.fire('input')
    render(harness, controller, snapshot)
    const grown = Number.parseInt(editorIn(harness).style.height, 10)
    assert.ok(grown > opened, `more lines grow the box (${opened} -> ${grown})`)

    // Fewer lines: it shrinks back - but not below the height the edit opened at.
    const smaller = walk(editorIn(harness)).find((node) => node.tagName === 'TEXTAREA')
    smaller.value = 'x'.repeat(10)
    smaller.fire('input')
    render(harness, controller, snapshot)
    assert.equal(
      Number.parseInt(editorIn(harness).style.height, 10),
      opened,
      'deleting shrinks it back to where the edit started, never below',
    )
  } finally {
    harness.document.createElement = create
  }
})

test('a box with no room below grows upward instead of covering the composer', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const { snapshot, row } = mountAssistantRow(harness.document)
  // The row sits low in the conversation: only 192px of room before the composer.
  row.rect = { x: 0, y: 0, left: 0, top: 300, right: 800, bottom: 1200, width: 800, height: 1200 }
  const conversation = harness.document.createElement('div')
  conversation.setAttribute('data-slot', 'main.conversation')
  conversation.rect = { x: 0, y: 60, left: 0, top: 60, right: 800, bottom: 900, width: 800, height: 840 }
  harness.document.body.appendChild(conversation)
  const composer = harness.document.createElement('div')
  composer.className = 'composerSeat'
  composer.rect = { x: 0, y: 500, left: 0, top: 500, right: 800, bottom: 560, width: 800, height: 60 }
  harness.document.body.appendChild(composer)
  const create = harness.document.createElement.bind(harness.document)
  harness.document.createElement = (tag) => {
    const element = create(tag)
    if (tag === 'textarea') {
      Object.defineProperty(element, 'scrollHeight', {
        configurable: true,
        get() { return String(this.value ?? '').length * 2 + 20 },
      })
    }
    return element
  }
  const blocks = [{ seq: 41, index: 1, kind: 'text', text: 'x'.repeat(73), original: 'x'.repeat(73), patched: false }]
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => patchState({ replies: [{ ...patchState().replies[0], text: 'x'.repeat(73), blocks }] }) })
  await controller.load(true)
  try {
    controller.open({
      seq: 5, mode: 'reply', turn: 1, messageId: 'm-a1',
      text: 'x'.repeat(73), attachments: 0, blocks,
    })
    render(harness, controller, snapshot)
    const box = editorIn(harness)
    const top = Number.parseInt(box.style.top, 10)
    const height = Number.parseInt(box.style.height, 10)
    assert.equal(height, 250, 'the box is as tall as its content')
    assert.equal(top, 242, 'the top moved up instead of the bottom crossing the composer')
    assert.equal(top + height, 492, 'and the bottom sits exactly on the composer edge')
    assert.ok(top >= 68, 'never above the conversation top plus the margin')
  } finally {
    harness.document.createElement = create
  }
})

test('the inline placement uses page coordinates and skips the viewport height cap', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const { snapshot, row } = mountAssistantRow(harness.document)
  row.rect = { x: 0, y: 0, left: 0, top: 0, right: 800, bottom: 1200, width: 800, height: 1200 }
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => patchState() })
  await controller.load(true)
  const previous = globalThis.localStorage
  globalThis.localStorage = {
    getItem(key) { return key === 'dsh-edit-turn/editorPlacement' ? 'inline' : null },
    setItem() {},
  }
  try {
    controller.open({
      seq: 5, mode: 'reply', turn: 1, messageId: 'm-a1',
      text: 'the original answer', attachments: 0, blocks: patchState().replies[0].blocks,
    })
    render(harness, controller, snapshot)
    const box = editorIn(harness)
    assert.equal(box.style.height, '1284px', 'the editor grows with the block plus the control band')
    assert.equal(harness.document.querySelector('.dshet-layer').dataset.dshetInline, '1',
      'the layer switches to page coordinates')
  } finally {
    if (previous === undefined) delete globalThis.localStorage
    else globalThis.localStorage = previous
  }
})

test('the legacy placement frames the whole row and still hugs the content', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const { snapshot, row } = mountAssistantRow(harness.document)
  row.rect = { x: 180, y: 100, left: 180, top: 100, right: 980, bottom: 700, width: 800, height: 600 }
  const body = harness.document.createElement('div')
  body.className = 'fake_markdown'
  body.rect = { x: 200, y: 150, left: 200, top: 150, right: 900, bottom: 450, width: 700, height: 300 }
  row.appendChild(body)
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => patchState() })
  await controller.load(true)
  const previous = globalThis.localStorage
  globalThis.localStorage = { getItem(key) { return key === 'dsh-edit-turn/editorPlacement' ? 'legacy' : null }, setItem() {} }
  try {
    controller.open({
      seq: 5, mode: 'reply', turn: 1, messageId: 'm-a1',
      text: 'the original answer', attachments: 0, blocks: patchState().replies[0].blocks,
    })
    render(harness, controller, snapshot)
    const box = editorIn(harness)
    assert.equal(box.style.width, '800px', 'the legacy frame is the whole row width')
    assert.equal(box.style.height, '696px', 'the content plus the header offset and control band')
    const area = walk(box).find((node) => node.tagName === 'TEXTAREA')
    assert.equal(area.style.height, '600px', 'the textarea is the content height')
    const footer = byClass(box, 'dshet-footer')[0]
    assert.ok(footer, 'the controls are inside the covered band')
  } finally {
    if (previous === undefined) delete globalThis.localStorage
    else globalThis.localStorage = previous
  }
})

test('a reply edit frames the selected block, not the whole assistant row', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const { snapshot, row } = mountAssistantRow(harness.document)
  row.rect = { x: 180, y: 100, left: 180, top: 100, right: 980, bottom: 700, width: 800, height: 600 }
  const body = harness.document.createElement('div')
  body.className = 'fake_markdown'
  body.rect = { x: 200, y: 150, left: 200, top: 150, right: 900, bottom: 450, width: 700, height: 300 }
  row.appendChild(body)
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => patchState() })
  await controller.load(true)
  controller.open({
    seq: 5,
    mode: 'reply',
    turn: 1,
    messageId: 'm-a1',
    text: 'the original answer',
    attachments: 0,
    blocks: patchState().replies[0].blocks,
  })
  render(harness, controller, snapshot)
  const box = editorIn(harness)
  assert.equal(box.style.width, '800px', 'the frame widens to the conversation row')
  assert.equal(box.style.left, '200px', 'at the block position')
  assert.equal(box.style.top, '150px', 'at the block top')
  assert.equal(box.style.height, '384px', 'the box ends right after the block plus the control band')
  const area = walk(box).find((node) => node.tagName === 'TEXTAREA')
  assert.equal(area.style.top, '38px', 'the text starts right under the top edge')
  assert.equal(area.style.height, '300px', 'the textarea is exactly the content height')
})

test('a clamped editor keeps its field above the control band', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const { snapshot, row } = mountAssistantRow(harness.document)
  row.rect = { x: 0, y: 300, left: 0, top: 300, right: 800, bottom: 1500, width: 800, height: 1200 }
  const conversation = harness.document.createElement('div')
  conversation.setAttribute('data-slot', 'main.conversation')
  conversation.rect = { x: 0, y: 60, left: 0, top: 60, right: 800, bottom: 900, width: 800, height: 840 }
  harness.document.body.appendChild(conversation)
  const composer = harness.document.createElement('div')
  composer.className = 'composerSeat'
  composer.rect = { x: 120, y: 500, left: 120, top: 500, right: 720, bottom: 560, width: 600, height: 60 }
  harness.document.body.appendChild(composer)
  // A block far taller than the band: the box is clamped and the field has to
  // scroll inside it - above the control band, never under it.
  const long = Array.from({ length: 60 }, (_, index) => `line ${index + 1}`).join('\n')
  const blocks = [{ seq: 41, index: 1, kind: 'text', text: long, original: long, patched: false }]
  globalThis.fetch = async (url) => {
    if (String(url).includes('/state')) {
      return { ok: true, status: 200, json: async () => patchState({ replies: [{ ...patchState().replies[0], text: long, blocks }] }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }
  await controller.load(true)
  controller.open({ seq: 5, mode: 'reply', turn: 1, messageId: 'm-a1', text: long, attachments: 0, blocks })
  render(harness, controller, snapshot)

  const box = editorIn(harness)
  const area = walk(box).find((node) => node.tagName === 'TEXTAREA')
  const boxHeight = Number.parseInt(box.style.height, 10)
  const areaTop = Number.parseInt(area.style.top, 10)
  const areaHeight = Number.parseInt(area.style.height, 10)
  assert.ok(boxHeight >= 150, 'the box has the editor height')
  assert.equal(areaTop + areaHeight, boxHeight - 46, 'the field ends where the control band starts, never under it')
})

test('the all-blocks page fills the whole conversation band, touching both edges', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const { snapshot, row } = mountAssistantRow(harness.document)
  row.rect = { x: 0, y: 300, left: 0, top: 300, right: 800, bottom: 1500, width: 800, height: 1200 }
  const conversation = harness.document.createElement('div')
  conversation.setAttribute('data-slot', 'main.conversation')
  conversation.rect = { x: 0, y: 60, left: 0, top: 60, right: 800, bottom: 900, width: 800, height: 840 }
  harness.document.body.appendChild(conversation)
  const composer = harness.document.createElement('div')
  composer.className = 'composerSeat'
  composer.rect = { x: 120, y: 500, left: 120, top: 500, right: 720, bottom: 560, width: 600, height: 60 }
  harness.document.body.appendChild(composer)
  const blocks = [
    { seq: 41, index: 0, kind: 'reasoning', text: 'thought', original: 'thought', patched: false },
    { seq: 41, index: 1, kind: 'text', text: 'answer', original: 'answer', patched: false },
  ]
  globalThis.fetch = async (url) => {
    if (String(url).includes('/state')) {
      return { ok: true, status: 200, json: async () => patchState({ replies: [{ ...patchState().replies[0], text: 'answer', blocks }] }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }
  await controller.load(true)
  controller.open({ seq: 5, mode: 'reply', turn: 1, messageId: 'm-a1', text: 'answer', attachments: 0, blocks })
  render(harness, controller, snapshot)
  const select = walk(editorIn(harness)).find((node) => node.tagName === 'SELECT')
  select.value = 'all'
  select.fire('change')
  render(harness, controller, snapshot)
  const box = editorIn(harness)
  assert.equal(Number.parseInt(box.style.top, 10), 68, 'the top touches the conversation edge')
  assert.equal(Number.parseInt(box.style.height, 10), 424, 'the bottom touches the composer edge')
  assert.equal(Number.parseInt(box.style.left, 10), 120, 'the left edge lines up with the composer card')
  assert.equal(Number.parseInt(box.style.width, 10), 600, 'and so does the width')
  const allBox = byClass(box, 'dshet-all')[0]
  assert.equal(allBox.style.overflowY, 'auto', 'and the one scrollbar lives on the container')
})

test('leaving the all-blocks view through the picker restores the single editor', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const { snapshot } = mountAssistantRow(harness.document)
  const blocks = [
    { seq: 41, index: 0, kind: 'reasoning', text: 'thought text', original: 'thought text', patched: false },
    { seq: 41, index: 1, kind: 'text', text: 'answer text', original: 'answer text', patched: false },
  ]
  globalThis.fetch = async (url) => {
    if (String(url).includes('/state')) {
      return { ok: true, status: 200, json: async () => patchState({ replies: [{ ...patchState().replies[0], text: 'answer text', blocks }] }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }
  await controller.load(true)
  controller.open({ seq: 5, mode: 'reply', turn: 1, messageId: 'm-a1', text: 'answer text', attachments: 0, blocks })
  render(harness, controller, snapshot)

  const all = walk(editorIn(harness)).find((node) => node.tagName === 'SELECT')
  all.value = 'all'
  all.fire('change')
  render(harness, controller, snapshot)
  assert.ok(byClass(editorIn(harness), 'dshet-all')[0], 'the all-blocks view is up')

  // Back to one block through the same picker, the way the user does it.
  const select = walk(editorIn(harness)).find((node) => node.tagName === 'SELECT')
  select.value = '41:1'
  select.fire('change')
  render(harness, controller, snapshot)

  const box = editorIn(harness)
  assert.equal(byClass(box, 'dshet-all').length, 0, 'the all-blocks container is gone')
  assert.equal(walk(box).filter((node) => node.tagName === 'TEXTAREA').length, 1, 'exactly one field is left')
  const area = walk(box).find((node) => node.tagName === 'TEXTAREA')
  assert.equal(area.value, 'answer text', 'and it holds the block that was picked')
  assert.equal(controller.getSnapshot().allBlocks, false, 'the mode is single again')
})

test('the all-blocks view lists every block and saves them in one request', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const { snapshot } = mountAssistantRow(harness.document)
  const blocks = [
    { seq: 41, index: 0, kind: 'reasoning', text: 'thought text', original: 'thought text', patched: false },
    { seq: 41, index: 1, kind: 'text', text: 'answer text', original: 'answer text', patched: false },
  ]
  const requests = []
  globalThis.fetch = async (url, options) => {
    requests.push({ url: String(url), body: options && options.body ? String(options.body) : '' })
    if (String(url).includes('/state')) {
      return { ok: true, status: 200, json: async () => patchState({ replies: [{ ...patchState().replies[0], text: 'answer text', blocks }] }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, applied: true, mode: 'patch', patch: true, recordSeq: 9, shadowed: [], targets: [] }) }
  }
  await controller.load(true)
  controller.open({ seq: 5, mode: 'reply', turn: 1, messageId: 'm-a1', text: 'answer text', attachments: 0, blocks })
  render(harness, controller, snapshot)
  const select = walk(editorIn(harness)).find((node) => node.tagName === 'SELECT')
  assert.deepEqual(select.children.map((option) => option.textContent), ['思维链', '正文', '全部'], 'the all-blocks entry is selectable from the start')
  select.value = 'all'
  select.fire('change')
  render(harness, controller, snapshot)

  const box = editorIn(harness)
  const allBox = byClass(box, 'dshet-all')[0]
  assert.ok(allBox, 'the all-blocks container is drawn')
  const areas = walk(allBox).filter((node) => node.className === 'dshet-all-area')
  assert.deepEqual(areas.map((area) => area.value), ['thought text', 'answer text'], 'every block has its own textarea')
  assert.equal(byClass(allBox, 'dshet-all-line').length, 2, 'each block carries a light divider')
  assert.equal(allBox.style.overflowY, 'auto', 'one scrollbar owns the whole page')
  assert.equal(allBox.style.top, '6px', 'no 38px header band is wasted above the outline')
  const nav = byClass(allBox, 'dshet-all-nav')[0]
  assert.ok(nav, 'a sticky outline rides along with the scroll')
  assert.deepEqual(walk(nav).filter((node) => node.tagName === 'BUTTON').map((button) => button.textContent), ['思维链', '正文'])
  assert.deepEqual(areas.map((area) => area.style.overflow), ['hidden', 'hidden'], 'the block textareas never scroll themselves')
  assert.deepEqual(areas.map((area) => area.style.position), ['static', 'static'], 'they stay in the flow under their label, not absolutely over it')

  areas[1].value = 'answer edited'
  areas[1].fire('input')
  const save = byClass(box, 'dshet-btn').find((button) => button.textContent === '保存')
  save.fire('pointerdown')
  for (let attempt = 0; attempt < 10 && !requests.some((call) => call.url.includes('/apply')); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  const apply = requests.find((call) => call.url.includes('/apply'))
  const body = JSON.parse(apply.body)
  assert.deepEqual(body.targets, [{ seq: 41, blockIndex: 1, kind: 'text', text: 'answer edited' }],
    'only the edited block travels, named by its own message')
})

test('turn-max height keeps the frame still while switching blocks, content mode follows it', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const { snapshot } = mountAssistantRow(harness.document)
  const blocks = [
    { seq: 41, index: 0, kind: 'reasoning', text: 'x'.repeat(100), original: 'x'.repeat(100), patched: false },
    { seq: 41, index: 1, kind: 'text', text: 'short', original: 'short', patched: false },
  ]
  const create = harness.document.createElement.bind(harness.document)
  harness.document.createElement = (tag) => {
    const element = create(tag)
    if (tag === 'textarea') {
      Object.defineProperty(element, 'scrollHeight', {
        configurable: true,
        get() { return String(this.value ?? '').length * 2 + 20 },
      })
    }
    return element
  }
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => patchState({ replies: [{ ...patchState().replies[0], text: 'short', blocks }] }) })
  await controller.load(true)
  try {
    controller.open({ seq: 5, mode: 'reply', turn: 1, messageId: 'm-a1', text: 'short', attachments: 0, blocks })
    render(harness, controller, snapshot)
    let box = editorIn(harness)
    assert.equal(box.style.height, '304px', 'the tallest block of the turn sets the box height')
    const select = walk(box).find((node) => node.tagName === 'SELECT')
    select.value = '41:0'
    select.fire('change')
    render(harness, controller, snapshot)
    box = editorIn(harness)
    assert.equal(box.style.height, '304px', 'switching to the long thought does not resize the box')

    const previous = globalThis.localStorage
    globalThis.localStorage = { getItem(key) { return key === 'dsh-edit-turn/editorHeight' ? 'content' : null }, setItem() {} }
    try {
      select.fire('change')
      render(harness, controller, snapshot)
      const short = editorIn(harness)
      const shortSelect = walk(short).find((node) => node.tagName === 'SELECT')
      shortSelect.value = '41:1'
      shortSelect.fire('change')
      render(harness, controller, snapshot)
      // Content mode follows the block - but not below the height the editor
      // OPENED at: that is the floor for the whole edit (save or cancel ends it),
      // which is what "删到 5 行就变矮，但不会比最初那 3 行更矮" asks for.
      assert.equal(
        editorIn(harness).style.height,
        '304px',
        'content mode never shrinks below the height the edit opened at',
      )
    } finally {
      if (previous === undefined) delete globalThis.localStorage
      else globalThis.localStorage = previous
    }
  } finally {
    harness.document.createElement = create
  }
})

test('several reasoning and text blocks are all listed and numbered', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const { snapshot } = mountAssistantRow(harness.document)
  const blocks = [
    { seq: 41, index: 0, kind: 'reasoning', text: 'think one', original: 'think one', patched: false },
    { seq: 41, index: 1, kind: 'text', text: 'answer one', original: 'answer one', patched: false },
    { seq: 42, index: 2, kind: 'reasoning', text: 'think two', original: 'think two', patched: false },
    { seq: 42, index: 3, kind: 'text', text: 'answer two', original: 'answer two', patched: false },
  ]
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => patchState({ replies: [{ ...patchState().replies[0], text: 'answer one', blocks }] }) })
  await controller.load(true)
  controller.open({ seq: 5, mode: 'reply', turn: 1, messageId: 'm-a1', text: 'answer one', attachments: 0, blocks })
  render(harness, controller, snapshot)
  assert.equal(controller.getSnapshot().blockKind, 'text', 'a fresh open lands on the answer text, not a thought')
  assert.equal(controller.getSnapshot().targetSeq, 42, 'on the answer message of the turn')
  const select = walk(editorIn(harness)).find((node) => node.tagName === 'SELECT')
  assert.deepEqual(select.children.map((option) => option.textContent), ['思维链 1', '正文 1', '思维链 2', '正文 2', '全部'])
  assert.deepEqual(select.children.map((option) => option.value), ['41:0', '41:1', '42:2', '42:3', 'all'], 'each option names its own message and block, plus the all view')
  select.value = '42:2'
  select.fire('change')
  assert.equal(controller.getSnapshot().blockKind, 'reasoning')
  assert.equal(controller.getSnapshot().targetSeq, 42, 'the selected block keeps the message it lives in')
})

test('a single-block reply still shows the block picker in the control band', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const { snapshot } = mountAssistantRow(harness.document)
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => patchState({
      replies: [{
        ...patchState().replies[0],
        text: 'only text',
        blocks: [{ index: 0, kind: 'text', text: 'only text', original: 'only text', patched: false }],
      }],
    }),
  })
  await controller.load(true)
  controller.open({
    seq: 5, mode: 'reply', turn: 1, messageId: 'm-a1',
    text: 'only text', attachments: 0,
    blocks: [{ index: 0, kind: 'text', text: 'only text', original: 'only text', patched: false }],
  })
  render(harness, controller, snapshot)
  const box = editorIn(harness)
  const picker = byClass(box, 'dshet-pick')[0]
  assert.ok(picker, 'the picker is there even with one block')
  assert.equal(picker.parentElement.className, 'dshet-footer', 'inside the control band')
  const select = walk(picker).find((node) => node.tagName === 'SELECT')
  assert.deepEqual(select.children.map((option) => option.textContent), ['正文'])
})

test('the reply editor offers reasoning and answer blocks and switches between them', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const { snapshot } = mountAssistantRow(harness.document)
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => patchState() })
  await controller.load(true)
  controller.open({
    seq: 5,
    mode: 'reply',
    turn: 1,
    messageId: 'm-a1',
    text: 'the original answer',
    attachments: 0,
    blocks: patchState().replies[0].blocks,
  })
  render(harness, controller, snapshot)

  const box = editorIn(harness)
  assert.ok(box, 'the editor opens')
  const select = walk(box).find((node) => node.tagName === 'SELECT')
  assert.ok(select, 'a reply with several blocks gets a picker')
  assert.equal(box.style.height, '150px', 'the picker no longer takes a top row')
  let pickerArea = walk(box).find((node) => node.tagName === 'TEXTAREA')
  assert.equal(pickerArea.style.top, '38px', 'the text starts right under the top edge')
  const pickerWrap = select.parentElement
  assert.equal(pickerWrap.className, 'dshet-pick', 'the picker keeps its wrapper')
  assert.equal(pickerWrap.parentElement.className, 'dshet-footer', 'the picker moved into the control band')
  assert.equal(pickerWrap.style.marginLeft, 'auto', 'and is pushed to its far right')
  const replyFooter = pickerWrap.parentElement
  assert.equal(replyFooter.children[0].className, 'dshet-footer-actions', 'the model side puts its keys on the left')
  assert.equal(replyFooter.children[replyFooter.children.length - 1], pickerWrap, 'with the picker on the right')
  assert.deepEqual(select.children.map((option) => option.textContent), ['思维链', '正文', '全部'])
  assert.equal(select.value, '1', 'the answer is the default block')
  let area = walk(box).find((node) => node.tagName === 'TEXTAREA')
  assert.equal(area.value, 'the original answer')

  select.value = '0'
  select.fire('change')
  render(harness, controller, snapshot)
  area = walk(editorIn(harness)).find((node) => node.tagName === 'TEXTAREA')
  assert.equal(area.value, 'the silent thought', 'switching loads that block, not the reply text')
  assert.equal(controller.getSnapshot().blockIndex, 0)
  assert.equal(controller.getSnapshot().blockKind, 'reasoning')

  // Pressing the same pencil again must not silently jump back to the answer
  // block and leave the reasoning draft targeting it.
  controller.open({
    seq: 5,
    mode: 'reply',
    turn: 1,
    messageId: 'm-a1',
    text: 'the original answer',
    attachments: 0,
    blocks: patchState().replies[0].blocks,
  })
  render(harness, controller, snapshot)
  assert.equal(controller.getSnapshot().blockIndex, 0, 'the chosen block survives a re-open')
  assert.equal(controller.getSnapshot().draft, 'the silent thought')
})

test('saving a reply block posts the block target, not a whole-message replacement', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const { snapshot } = mountAssistantRow(harness.document)
  const calls = []
  let applied = false
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init })
    if (String(url).includes('/apply')) {
      applied = true
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          kind: 'reply',
          mode: 'patch',
          applied: true,
          shadowed: [],
          recordSeq: 12,
          target: { seq: 5, blockIndex: 1, kind: 'text', text: 'patched answer', original: 'the original answer' },
        }),
      }
    }
    if (applied) {
      const blocks = patchState().replies[0].blocks.map((block) =>
        block.index === 1 ? { ...block, text: 'patched answer', patched: true } : block)
      return {
        ok: true,
        status: 200,
        json: async () => patchState({
          patches: [{ seq: 5, blockIndex: 1, kind: 'text', text: 'patched answer' }],
          replies: [{ ...patchState().replies[0], blocks, text: 'patched answer', patched: true }],
        }),
      }
    }
    return { ok: true, status: 200, json: async () => patchState() }
  }
  await controller.load(true)
  controller.open({
    seq: 5,
    mode: 'reply',
    turn: 1,
    messageId: 'm-a1',
    text: 'the original answer',
    attachments: 0,
    blocks: patchState().replies[0].blocks,
  })
  render(harness, controller, snapshot)
  controller.setDraft('patched answer')
  await controller.confirm()

  const applies = calls.filter((call) => String(call.url).includes('/apply'))
  assert.equal(applies.length, 1)
  const body = JSON.parse(applies[0].init.body)
  assert.equal(body.seq, 5)
  assert.equal(body.blockIndex, 1)
  assert.equal(body.kind, 'text')
  assert.equal(body.text, 'patched answer')
  assert.equal(body.parts, undefined, 'a reply patch is not a prompt carrier')
  assert.equal(controller.getSnapshot().patches.length, 1)
  assert.equal(controller.getSnapshot().patches[0].text, 'patched answer')
  const reply = controller.getSnapshot().replies.get(5)
  assert.equal(reply.blocks[1].text, 'patched answer')
  assert.equal(reply.patched, true)
})

test('a landed text patch is drawn in place over the recorded reply text', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const root = harness.document.createElement('div')
  root.setAttribute('data-slot', 'main.conversation')
  const node = harness.document.createElement('div')
  node.setAttribute('data-slot', 'conversation.chat.node')
  const body = harness.document.createElement('div')
  const paragraph = harness.document.createElement('p')
  paragraph.textContent = 'the original answer'
  body.appendChild(paragraph)
  node.appendChild(body)
  root.appendChild(node)
  const { row, snapshot } = mountAssistantRow(harness.document)
  row.appendChild(root)
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => patchState({
      patches: [{ seq: 5, blockIndex: 1, kind: 'text', text: 'patched answer' }],
    }),
  })
  await controller.load(true)
  render(harness, controller, snapshot)

  assert.equal(body.textContent, 'patched answer', 'the reader sees the projected text')
  assert.equal(body.getAttribute('data-dshet-patch'), '5:1')

  // React can re-render the assistant container and reset the attributes/style
  // we set, while the text node we replaced stays. A later edit must still find
  // that element and update it, not leave the previous projection on screen.
  body.removeAttribute('data-dshet-patch')
  body.style.whiteSpace = ''
  const reply = patchState().replies[0]
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => patchState({
      replies: [{
        ...reply,
        text: 'second answer',
        patched: true,
        blocks: [{
          index: 1,
          kind: 'text',
          text: 'second answer',
          original: 'the original answer',
          patched: true,
        }],
      }],
      patches: [{ seq: 5, blockIndex: 1, kind: 'text', text: 'second answer' }],
    }),
  })
  await controller.load(true)
  render(harness, controller, snapshot)
  assert.equal(body.textContent, 'second answer', 'a later edit updates the remembered element')
  assert.equal(body.getAttribute('data-dshet-patch'), '5:1')

  // The patch is gone (a prompt rollback, or the plugin was disabled): the
  // host's recorded text is what the row must show again.
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => patchState() })
  await controller.load(true)
  render(harness, controller, snapshot)
  assert.equal(body.getAttribute('data-dshet-patch'), null)
  assert.equal(body.textContent, 'the original answer')
})

test('a reasoning patch with no rendered body leaves no card behind', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const root = harness.document.createElement('div')
  root.setAttribute('data-slot', 'main.conversation')
  const node = harness.document.createElement('div')
  node.setAttribute('data-slot', 'conversation.chat.node')
  const paragraph = harness.document.createElement('p')
  paragraph.textContent = 'the original answer'
  node.appendChild(paragraph)
  root.appendChild(node)
  const { row, snapshot } = mountAssistantRow(harness.document)
  row.appendChild(root)
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => patchState({
      patches: [{ seq: 5, blockIndex: 0, kind: 'reasoning', text: 'the rewritten thought' }],
    }),
  })
  await controller.load(true)
  render(harness, controller, snapshot)

  assert.equal(harness.document.body.querySelector('.dshet-patch-note'), null,
    'the old "reasoning patched" card is gone')
  assert.equal(harness.document.body.textContent.includes('思维链已改写'), false,
    'and no text stands in for it')
})

test('an opaque skin lends the editor its own surfaces', async () => {
  const previous = globalThis.getComputedStyle
  const palette = new Map([
    ['--dsw-alias-bg-layer-1', 'rgb(255, 255, 255)'],
    ['--dsw-alias-bg-layer-2', 'rgb(250, 250, 250)'],
    ['--dsw-alias-button-primary-fill', 'rgb(15, 17, 21)'],
  ])
  globalThis.getComputedStyle = (element) => ({
    color: palette.get(String(element.style.color).replace(/^var\(/, '').replace(/\)$/, '')) ?? 'rgba(0, 0, 0, 0)',
  })
  try {
    const harness = await loadBundle()
    const style = harness.document.body.style
    assert.equal(style['--dshet-panel'], 'rgba(255,255,255,1)', 'the skin surface is adopted')
    assert.equal(style['--dshet-field'], 'rgba(250,250,250,1)', 'layer 2 becomes the field')
    assert.equal(style['--dshet-on-accent'], '#fff', 'a dark accent fill takes light text')
  } finally {
    globalThis.getComputedStyle = previous
  }
})

test('a translucent skin keeps its own hue at full opacity', async () => {
  const previous = globalThis.getComputedStyle
  const palette = new Map([
    ['--dsw-alias-bg-layer-1', 'rgba(20, 20, 25, 0.52)'],
    ['--dsw-alias-bg-layer-2', 'rgba(31, 31, 38, 0.58)'],
    ['--dsw-alias-button-primary-fill', 'rgb(231, 180, 78)'],
  ])
  globalThis.getComputedStyle = (element) => ({
    color: palette.get(String(element.style.color).replace(/^var\(/, '').replace(/\)$/, '')) ?? 'rgba(0, 0, 0, 0)',
  })
  try {
    const harness = await loadBundle()
    const style = harness.document.body.style
    assert.equal(style['--dshet-panel'], 'rgba(20,20,25,1)', 'the skin hue is kept, its transparency is not')
    assert.equal(style['--dshet-field'], 'rgba(31,31,38,1)')
    assert.equal(style['--dshet-on-accent'], '#0f1115', 'a light accent fill takes dark text')
  } finally {
    globalThis.getComputedStyle = previous
  }
})

test('switching pages keeps an unsaved edit', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const { snapshot, row } = mountAssistantRow(harness.document)
  row.rect = { x: 0, y: 0, left: 0, top: 0, right: 800, bottom: 1200, width: 800, height: 1200 }
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => patchState() })
  await controller.load(true)
  const blocks = patchState().replies[0].blocks
  controller.open({
    seq: 5, mode: 'reply', turn: 1, messageId: 'm-a1',
    text: 'the original answer', attachments: 0, blocks,
  })
  render(harness, controller, snapshot)

  const picker = () => byClass(editorIn(harness), 'dshet-select')[0]
  const area = () => walk(editorIn(harness)).find((node) => node.tagName === 'TEXTAREA' && !String(node.className).includes('dshet-all-area'))
  const allAreaFor = (kind) => {
    const sections = byClass(editorIn(harness), 'dshet-all-block')
    for (const section of sections) {
      const head = byClass(section, 'dshet-all-head')[0]
      if (head !== undefined && String(head.textContent).includes(kind)) return byClass(section, 'dshet-all-area')[0]
    }
    return undefined
  }

  // The answer block is open by default (index 1); type into it.
  assert.equal(area().value, 'the original answer')
  area().value = '1'
  area().fire('input')

  // 正文 → 全部: the sub-page for 正文 shows what was typed.
  picker().value = 'all'
  picker().fire('change')
  render(harness, controller, snapshot)
  const allBody = allAreaFor('正文')
  assert.ok(allBody, 'the 全部 page renders a 正文 sub-page')
  assert.equal(allBody.value, '1', 'the 正文 sub-page carries the unsaved edit')

  // Edit the 思维链 sub-page there, then go back to the 正文 page.
  const allThought = allAreaFor('思维链')
  allThought.value = 'thought draft'
  allThought.fire('input')
  picker().value = '5:1'
  picker().fire('change')
  render(harness, controller, snapshot)
  assert.equal(area().value, '1', 'the 正文 page still carries its own draft')

  // 正文 → 思维链 → 正文: both drafts survive the round trip.
  picker().value = '5:0'
  picker().fire('change')
  render(harness, controller, snapshot)
  assert.equal(area().value, 'thought draft', 'the 思维链 page carries the draft typed in 全部')
  picker().value = '5:1'
  picker().fire('change')
  render(harness, controller, snapshot)
  assert.equal(area().value, '1', 'and switching back does not wipe the 正文 draft')

  // And a save sends the draft, not the recorded text.
  const calls = []
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/apply')) calls.push(JSON.parse(init.body))
    return { ok: true, status: 200, json: async () => ({ ok: true, kind: 'reply', applied: true, patch: true, shadowed: [] }) }
  }
  byClass(editorIn(harness), 'dshet-btn-primary')[0].fire('click')
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(calls.length, 1, 'one save request')
  assert.equal(calls[0].text, '1', 'the save sends the draft typed before the page switches')
})

test('a measuring pass cannot scroll the reader back to the top', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const { snapshot, row } = mountAssistantRow(harness.document)
  row.rect = { x: 0, y: 0, left: 0, top: 0, right: 800, bottom: 1200, width: 800, height: 1200 }
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => patchState() })
  await controller.load(true)
  controller.open({
    seq: 5, mode: 'reply', turn: 1, messageId: 'm-a1',
    text: 'the original answer', attachments: 0, blocks: patchState().replies[0].blocks,
  })
  render(harness, controller, snapshot)
  const select = byClass(editorIn(harness), 'dshet-select')[0]
  select.value = 'all'
  select.fire('change')
  render(harness, controller, snapshot)

  const allBox = byClass(editorIn(harness), 'dshet-all')[0]
  assert.ok(allBox, 'the all-blocks page is rendered')
  let scrollTop = 420
  Object.defineProperty(allBox, 'scrollTop', {
    configurable: true,
    get: () => scrollTop,
    set: (value) => {
      scrollTop = value
    },
  })

  // A browser clamps a scroller when the document under it collapses: measuring
  // a textarea (height: auto) is exactly that. Model it here, so a pass that
  // forgets to put the position back fails the test.
  const areas = byClass(allBox, 'dshet-all-area')
  for (const area of areas) {
    Object.defineProperty(area, 'scrollHeight', {
      configurable: true,
      get() {
        if (area.style.height === 'auto') scrollTop = 0
        return 300
      },
    })
  }
  for (const area of byClass(allBox, 'dshet-all-area')) area.fire('input')
  assert.equal(allBox.scrollTop, 420, 'the measuring pass leaves the scroll position where it was')
})

test('a block textarea is sized to its settled height, not one line short', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const { snapshot, row } = mountAssistantRow(harness.document)
  row.rect = { x: 0, y: 0, left: 0, top: 0, right: 800, bottom: 1200, width: 800, height: 1200 }
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => patchState() })
  await controller.load(true)
  controller.open({
    seq: 5, mode: 'reply', turn: 1, messageId: 'm-a1',
    text: 'the original answer', attachments: 0, blocks: patchState().replies[0].blocks,
  })
  render(harness, controller, snapshot)
  // Switch to the all-blocks page, where every block gets its own textarea.
  const select = byClass(editorIn(harness), 'dshet-select')[0]
  select.value = 'all'
  select.fire('change')
  render(harness, controller, snapshot)

  const box = editorIn(harness)
  const areas = byClass(box, 'dshet-all-area')
  assert.ok(areas.length > 0, 'the all-blocks page renders one textarea per block')

  // A real textarea answers the first read after `height: auto` exactly one
  // line short (the wrap lands after the style write); the second read is the
  // truth. Without the second pass the element is pinned a line short with
  // `overflow: hidden`, and the scroller around it cannot reveal that line.
  const LINE = 23
  for (const area of areas) {
    let height = area.style.height === 'auto' ? 0 : Number.parseInt(area.style.height, 10) || 0
    let readsAfterReset = 0
    Object.defineProperty(area, 'scrollHeight', {
      configurable: true,
      get() {
        if (area.style.height === 'auto') {
          readsAfterReset += 1
          return 300 - LINE // one line short on the first pass
        }
        if (readsAfterReset === 1) {
          readsAfterReset = 2
          return 300 // the settled height
        }
        return Math.max(300, Number.parseInt(area.style.height, 10) || 0)
      },
    })
  }
  const grown = byClass(box, 'dshet-all-area')
  for (const area of grown) area.fire('input')
  render(harness, controller, snapshot)
  const settled = byClass(editorIn(harness), 'dshet-all-area')
  for (const area of settled) {
    assert.equal(area.style.height, '300px', 'the textarea is as tall as its content, not a line short')
  }
})

test('the reasoning body is patched even when the host draws it in its own row', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  // The answer row carries the seq (rank 0); the reasoning part is a second row
  // whose flow key adds the `,reasoning` group part, exactly as the host ships
  // it. Scoping the search to the answer row missed it entirely.
  const answerRow = mountRow(harness.document, 'row-answer')
  const answerSlot = harness.document.createElement('div')
  answerSlot.setAttribute('data-slot', 'conversation.chat.node')
  const answer = harness.document.createElement('p')
  answer.textContent = 'the original answer'
  answerSlot.appendChild(answer)
  answerRow.appendChild(answerSlot)

  const reasonRow = mountRow(harness.document, '["row-answer","reasoning"]')
  const reasonSlot = harness.document.createElement('div')
  reasonSlot.setAttribute('data-slot', 'conversation.chat.node')
  const thought = harness.document.createElement('span')
  thought.className = '_text_hash'
  thought.textContent = 'the silent thought'
  reasonSlot.appendChild(thought)
  reasonRow.appendChild(reasonSlot)

  const snapshot = {
    nodes: new Map([
      ['row-answer', { kind: 'assistant-step', anchorSeq: 5, data: { finalNode: { seq: 5 } } }],
      ['["row-answer","reasoning"]', { kind: 'turn-process', data: { answerAnchorSeq: 5 } }],
    ]),
  }
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => patchState({
      patches: [{ seq: 5, blockIndex: 0, kind: 'reasoning', text: 'the rewritten thought' }],
    }),
  })
  await controller.load(true)
  render(harness, controller, snapshot)

  assert.equal(thought.textContent, 'the rewritten thought', 'the reasoning row shows the model-visible text')
  assert.equal(thought.getAttribute('data-dshet-patch'), '5:0', 'and is tracked like any other patch')
})

test('saving another step\'s reasoning repaints it without a reload', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const { snapshot, row } = mountAssistantRow(harness.document)
  row.rect = { x: 0, y: 0, left: 0, top: 0, right: 800, bottom: 1200, width: 800, height: 1200 }

  // The reasoning of a LATER step: same block index as the reply's own, a
  // different seq, and the host draws it in its own row.
  const laterThought = harness.document.createElement('span')
  laterThought.className = '_text_later'
  laterThought.textContent = 'the later step thought'
  const laterRow = mountRow(harness.document, '["row-answer","reasoning","later"]')
  laterRow.appendChild(laterThought)

  const state = patchState({
    replies: [
      {
        seq: 5,
        turn: 1,
        messageId: 'm-a1',
        text: 'the original answer',
        attachments: 0,
        patched: false,
        blocks: [
          { index: 0, kind: 'reasoning', seq: 5, text: 'the silent thought', original: 'the silent thought', patched: false },
          { index: 1, kind: 'text', seq: 5, text: 'the original answer', original: 'the original answer', patched: false },
          { index: 0, kind: 'reasoning', seq: 9, text: 'the later step thought', original: 'the later step thought', patched: false },
        ],
      },
    ],
    patches: [],
  })
  const calls = []
  // The state the host serves AFTER the write: the same reply list with the
  // block marked patched, plus the new patch entry (this is what a refresh
  // would have shown, and the whole point is that no refresh is needed).
  const afterWrite = () =>
    patchState({
      replies: [
        {
          seq: 5,
          turn: 1,
          messageId: 'm-a1',
          text: 'the original answer',
          attachments: 0,
          patched: true,
          blocks: [
            { index: 0, kind: 'reasoning', seq: 5, text: 'the silent thought', original: 'the silent thought', patched: false },
            { index: 1, kind: 'text', seq: 5, text: 'the original answer', original: 'the original answer', patched: false },
            { index: 0, kind: 'reasoning', seq: 9, text: 'the later step, rewritten', original: 'the later step thought', patched: true },
          ],
        },
      ],
      patches: [{ seq: 9, blockIndex: 0, kind: 'reasoning', text: 'the later step, rewritten' }],
    })
  let written = false
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/apply')) {
      written = true
      calls.push(JSON.parse(init.body))
      // The host answers with the BLOCK's own seq, which is what the optimistic
      // update has to key by.
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          kind: 'reply',
          applied: true,
          mode: 'patch',
          patch: true,
          target: { seq: 9, blockIndex: 0, kind: 'reasoning', text: 'the later step, rewritten', original: 'the later step thought' },
          shadowed: [],
        }),
      }
    }
    return { ok: true, status: 200, json: async () => (written ? afterWrite() : state) }
  }
  await controller.load(true)
  const nodes = new Map(snapshot.nodes)
  nodes.set('["row-answer","reasoning","later"]', { kind: 'turn-process', data: { answerAnchorSeq: 5 } })
  render(harness, controller, { nodes })

  controller.open({
    seq: 5, mode: 'reply', turn: 1, messageId: 'm-a1',
    text: 'the original answer', attachments: 0, blocks: state.replies[0].blocks,
  })
  render(harness, controller, { nodes })

  const picker = byClass(editorIn(harness), 'dshet-select')[0]
  assert.ok(picker, 'the reply editor offers the page picker')
  picker.value = '9:0'
  picker.fire('change')
  render(harness, controller, { nodes })
  const area = walk(editorIn(harness)).find((node) => node.tagName === 'TEXTAREA' && !String(node.className).includes('dshet-all-area'))
  assert.equal(area.value, 'the later step thought', 'the later step is the page being edited')
  area.value = 'the later step, rewritten'
  area.fire('input')
  byClass(editorIn(harness), 'dshet-btn-primary')[0].fire('click')
  await new Promise((resolve) => setTimeout(resolve, 0))
  render(harness, controller, { nodes })

  assert.equal(calls.length, 1, 'one save request')
  assert.equal(calls[0].targetSeq, 9, 'the request names the block\'s own seq')
  assert.equal(
    laterThought.textContent,
    'the later step, rewritten',
    'the reasoning body shows the edit immediately, with no page reload',
  )
  assert.equal(laterThought.getAttribute('data-dshet-patch'), '9:0', 'and is tracked under its own key')
})

test('a measuring pass cannot scroll the textarea back to the top', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const { snapshot, row } = mountAssistantRow(harness.document)
  row.rect = { x: 0, y: 0, left: 0, top: 0, right: 800, bottom: 1200, width: 800, height: 1200 }
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => patchState() })
  await controller.load(true)
  controller.open({
    seq: 5, mode: 'reply', turn: 1, messageId: 'm-a1',
    text: 'the original answer', attachments: 0, blocks: patchState().replies[0].blocks,
  })
  render(harness, controller, snapshot)

  const box = editorIn(harness)
  const area = walk(box).find((node) => node.tagName === 'TEXTAREA')
  assert.ok(area, 'the editor renders a textarea')

  // Chromium drops a textarea's scroll position when `value` is assigned, even
  // when the assignment is only a measuring detour ("turn max" writes every
  // other block's text into the field). Model that, so a pass that forgets to
  // put the position back fails here.
  let scrollTop = 300
  Object.defineProperty(area, 'scrollTop', {
    configurable: true,
    get: () => scrollTop,
    set: (value) => {
      scrollTop = value
    },
  })
  let value = area._text ?? ''
  Object.defineProperty(area, 'value', {
    configurable: true,
    get: () => value,
    set: (next) => {
      if (next !== value) scrollTop = 0
      value = next
    },
  })

  // Force the next layout to re-measure the whole turn (the cache key carries
  // the field width and the block texts).
  area.clientWidth = (area.clientWidth || 0) + 37
  area.fire('input')
  render(harness, controller, snapshot)
  assert.equal(scrollTop, 300, 'the textarea keeps the reader\'s place across a measuring pass')
})

test('opening the thinking panel later still shows the edit: every copy of the reasoning is patched', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const { snapshot } = mountAssistantRow(harness.document)
  // The host keeps the collapsed process row in the DOM with `display: none` and
  // renders a SECOND body when the panel is opened. Patching only the remembered
  // element left the copy the user was looking at showing the recorded text until
  // a reload.
  const collapsedRow = mountRow(harness.document, '["row-answer","reasoning"]')
  const collapsed = harness.document.createElement('span')
  collapsed.className = '_text_collapsed'
  collapsed.textContent = 'the silent thought'
  collapsedRow.appendChild(collapsed)

  const snapshotWithReasoning = {
    nodes: new Map([
      ...snapshot.nodes,
      ['["row-answer","reasoning"]', { kind: 'turn-process', data: { answerAnchorSeq: 5 } }],
    ]),
  }
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () =>
      patchState({
        patches: [{ seq: 5, blockIndex: 0, kind: 'reasoning', text: 'the rewritten thought' }],
      }),
  })
  await controller.load(true)
  render(harness, controller, snapshotWithReasoning)
  assert.equal(collapsed.textContent, 'the rewritten thought', 'the collapsed copy is patched')

  // The panel opens: the host renders a fresh body with the RECORDED text, in a
  // row of its own, while the collapsed one stays connected.
  const openedRow = mountRow(harness.document, '["row-answer","reasoning","opened"]')
  const opened = harness.document.createElement('span')
  opened.className = '_text_opened'
  opened.textContent = 'the silent thought'
  openedRow.appendChild(opened)
  const withOpened = {
    nodes: new Map([
      ...snapshotWithReasoning.nodes,
      ['["row-answer","reasoning","opened"]', { kind: 'turn-process', data: { answerAnchorSeq: 5 } }],
    ]),
  }
  render(harness, controller, withOpened)

  assert.equal(opened.textContent, 'the rewritten thought', 'the freshly opened panel shows the edit too')
  assert.equal(opened.getAttribute('data-dshet-patch'), '5:0', 'and carries the patch marker')
  assert.equal(collapsed.textContent, 'the rewritten thought', 'the collapsed copy keeps it as well')
})

test('a patch for another step\'s reasoning lands on THAT block, not on the first one with the same index', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  // One reply entry carries its whole TURN: the answer row's own step, then two
  // later steps whose reasoning is also "index 0". `find(index === 0)` used to
  // hand the pass the first one, whose text is not what the patch recorded, so
  // the patch matched nothing and the edit only appeared after a reload.
  const answerRow = mountRow(harness.document, 'row-answer')
  const answerSlot = harness.document.createElement('div')
  answerSlot.setAttribute('data-slot', 'conversation.chat.node')
  const answer = harness.document.createElement('p')
  answer.textContent = 'the original answer'
  answerSlot.appendChild(answer)
  answerRow.appendChild(answerSlot)

  const firstThought = harness.document.createElement('span')
  firstThought.className = '_text_first'
  firstThought.textContent = 'the first step thought'
  const firstRow = mountRow(harness.document, '["row-answer","reasoning"]')
  firstRow.appendChild(firstThought)

  const laterThought = harness.document.createElement('span')
  laterThought.className = '_text_later'
  laterThought.textContent = 'the later step thought'
  const laterRow = mountRow(harness.document, '["row-answer","reasoning","later"]')
  laterRow.appendChild(laterThought)

  const snapshot = {
    nodes: new Map([
      ['row-answer', { kind: 'assistant-step', anchorSeq: 5, data: { finalNode: { seq: 5 } } }],
      ['["row-answer","reasoning"]', { kind: 'turn-process', data: { answerAnchorSeq: 5 } }],
      ['["row-answer","reasoning","later"]', { kind: 'turn-process', data: { answerAnchorSeq: 5 } }],
    ]),
  }
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () =>
      patchState({
        replies: [
          {
            seq: 5,
            turn: 1,
            messageId: 'm-a1',
            text: 'the original answer',
            attachments: 0,
            patched: false,
            blocks: [
              { index: 0, kind: 'reasoning', seq: 5, text: 'the first step thought', original: 'the first step thought', patched: false },
              { index: 1, kind: 'text', seq: 5, text: 'the original answer', original: 'the original answer', patched: false },
              { index: 0, kind: 'reasoning', seq: 9, text: 'the later step thought', original: 'the later step thought', patched: false },
            ],
          },
        ],
        // The patch targets the LATER step's reasoning (seq 9), which shares its
        // block index with the first step's.
        patches: [{ seq: 9, blockIndex: 0, kind: 'reasoning', text: 'the later step, rewritten' }],
      }),
  })
  await controller.load(true)
  render(harness, controller, snapshot)

  assert.equal(laterThought.textContent, 'the later step, rewritten', 'the later step shows the edit')
  assert.equal(laterThought.getAttribute('data-dshet-patch'), '9:0', 'and is tracked under its own key')
  assert.equal(firstThought.textContent, 'the first step thought', 'the first step is untouched')
  assert.equal(firstThought.getAttribute('data-dshet-patch'), null)
})

test('a closed reasoning panel shows the edit in its own header snippet', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const root = harness.document.createElement('div')
  root.setAttribute('data-slot', 'main.conversation')
  const node = harness.document.createElement('div')
  node.setAttribute('data-slot', 'conversation.chat.node')
  const summary = harness.document.createElement('span')
  summary.className = 'reasoning-summary'
  // What the host renders while the panel is closed: a truncation of the
  // recorded text plus its own ellipsis. The body is not in the DOM at all.
  summary.textContent = '思考 · the silent thought that goes on and on…'
  const answer = harness.document.createElement('p')
  answer.textContent = 'the original answer'
  node.appendChild(summary)
  node.appendChild(answer)
  root.appendChild(node)
  const { row, snapshot } = mountAssistantRow(harness.document)
  row.appendChild(root)
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => patchState({
      replies: [{ ...patchState().replies[0], text: 'the original answer', blocks: [
        { index: 0, kind: 'reasoning', text: 'the silent thought that goes on and on and further still', original: 'the silent thought that goes on and on', patched: true },
        { index: 1, kind: 'text', text: 'the original answer', original: 'the original answer', patched: false },
      ] }],
      patches: [{ seq: 5, blockIndex: 0, kind: 'reasoning', text: 'the silent thought that goes on and on and further still' }],
    }),
  })
  await controller.load(true)
  render(harness, controller, snapshot)

  assert.ok(summary.textContent.includes('the silent thought that goes on and on'), 'the snippet now carries the model-visible text')
  assert.ok(summary.textContent.endsWith('…'), 'and the host ellipsis is kept')
  assert.ok(summary.textContent.startsWith('思考 · '), 'the label the host owns is untouched')
})

test('the same block can be edited again and again, each time in place', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const root = harness.document.createElement('div')
  root.setAttribute('data-slot', 'main.conversation')
  const node = harness.document.createElement('div')
  node.setAttribute('data-slot', 'conversation.chat.node')
  const body = harness.document.createElement('div')
  body.textContent = 'the original answer'
  node.appendChild(body)
  root.appendChild(node)
  const { row, snapshot } = mountAssistantRow(harness.document)
  row.appendChild(root)
  const state = (text) => patchState({
    replies: [{ ...patchState().replies[0], text: 'the original answer', patched: true, blocks: [
      { index: 0, kind: 'reasoning', text: 'the silent thought', original: 'the silent thought', patched: false },
      { index: 1, kind: 'text', text, original: 'the original answer', patched: true },
    ] }],
    patches: [{ seq: 5, blockIndex: 1, kind: 'text', text }],
  })
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => state('first revision') })
  await controller.load(true)
  render(harness, controller, snapshot)
  assert.equal(body.textContent, 'first revision')

  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => state('second revision') })
  await controller.load(true)
  render(harness, controller, snapshot)
  assert.equal(body.textContent, 'second revision', 'the second edit finds the element the first one rewrote')

  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => state('third revision') })
  await controller.load(true)
  render(harness, controller, snapshot)
  assert.equal(body.textContent, 'third revision', 'and a third one still does')
})

test('a reply rendered as bare text (no block element) is still patched in place', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const { row, snapshot } = mountAssistantRow(harness.document)
  const root = harness.document.createElement('div')
  root.setAttribute('data-slot', 'main.conversation')
  const node = harness.document.createElement('div')
  node.setAttribute('data-slot', 'conversation.chat.node')
  const bare = harness.document.createElement('div')
  bare.textContent = 'plain answer'
  node.appendChild(bare)
  root.appendChild(node)
  row.appendChild(root)
  // A button carrying the same text must be left alone: only the reply body is
  // in scope, and our own chrome is excluded even when it shares the text.
  const decoy = harness.document.createElement('button')
  decoy.textContent = 'plain answer'
  row.appendChild(decoy)

  const reply = patchState().replies[0]
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => patchState({
      replies: [{
        ...reply,
        text: 'plain answer',
        blocks: [{ index: 0, kind: 'text', text: 'plain answer', original: 'plain answer', patched: false }],
      }],
      patches: [{ seq: 5, blockIndex: 0, kind: 'text', text: 'patched answer' }],
    }),
  })
  await controller.load(true)
  render(harness, controller, snapshot)

  assert.equal(bare.textContent, 'patched answer')
  assert.equal(bare.getAttribute('data-dshet-patch'), '5:0')
  assert.equal(decoy.textContent, 'plain answer')
})

test('the process row that also covers the seq does not steal the patch from the assistant row', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  // The turn-process row is mounted first and its node reports the same seq
  // through seqsFor; the old first-win map pointed the patch there.
  const processRow = mountRow(harness.document, 'row-process')
  processRow.setAttribute('data-chat-flow-kind', 'turn-process')
  const { row, snapshot } = mountAssistantRow(harness.document)
  snapshot.nodes.set('row-process', { kind: 'turn-process', anchorSeq: 5, data: { seq: 5, turn: 1 } })
  const root = harness.document.createElement('div')
  root.setAttribute('data-slot', 'main.conversation')
  const node = harness.document.createElement('div')
  node.setAttribute('data-slot', 'conversation.chat.node')
  const body = harness.document.createElement('div')
  const paragraph = harness.document.createElement('p')
  paragraph.textContent = 'the original answer'
  body.appendChild(paragraph)
  node.appendChild(body)
  root.appendChild(node)
  row.appendChild(root)

  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => patchState({
      patches: [{ seq: 5, blockIndex: 1, kind: 'text', text: 'patched answer' }],
    }),
  })
  await controller.load(true)
  render(harness, controller, snapshot)

  assert.equal(body.textContent, 'patched answer')
  assert.equal(body.getAttribute('data-dshet-patch'), '5:1')
})

test('markdown emphasis in the recorded text does not defeat the rendered-text match', async () => {
  const harness = await loadBundle()
  const controller = harness.controller
  const { row, snapshot } = mountAssistantRow(harness.document)
  const root = harness.document.createElement('div')
  root.setAttribute('data-slot', 'main.conversation')
  const node = harness.document.createElement('div')
  node.setAttribute('data-slot', 'conversation.chat.node')
  const body = harness.document.createElement('div')
  const paragraph = harness.document.createElement('p')
  // The Markdown renderer consumes the emphasis markers; the recorded text
  // still has them. Stripping them must not leave a space that changes `1。`.
  paragraph.textContent = '第一行 1。\n第二行'
  body.appendChild(paragraph)
  node.appendChild(body)
  root.appendChild(node)
  row.appendChild(root)

  const reply = patchState().replies[0]
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => patchState({
      replies: [{
        ...reply,
        text: '第一行 **2**。\n第二行',
        patched: true,
        blocks: [{
          index: 1,
          kind: 'text',
          text: '第一行 **2**。\n第二行',
          original: '第一行 **1**。\n第二行',
          patched: true,
        }],
      }],
      patches: [{ seq: 5, blockIndex: 1, kind: 'text', text: '第一行 **2**。\n第二行' }],
    }),
  })
  await controller.load(true)
  render(harness, controller, snapshot)

  assert.equal(body.textContent, '第一行 2。\n第二行')
  assert.equal(body.getAttribute('data-dshet-patch'), '5:1')
})

// The settings card is exported so a composing bundle (dsh-as-aistudio) can
// render THE SAME component on its own page instead of re-implementing it.
// Dropping the export would silently empty that page, so it is asserted here.
test('exports the settings card for a composing bundle', async () => {
  const { exports } = await loadBundle()
  assert.equal(typeof exports.ConfigCard, 'function')
  assert.equal(exports.ConfigCard.name, 'EditorStyleOption')
  // The summary view is what the plugin row shows; the page is the form.
  const summary = exports.ConfigCard({ view: 'summary', t: (key) => key })
  assert.equal(typeof summary, 'string', 'summary renders an inline one-liner')
})
