/**
 * Behavioural test for the panel's Cancel button, driven through the real `client.js`.
 *
 * Why a hand-written shim instead of React + jsdom: `npm test` has no dependencies and stays
 * runnable on a bare checkout — that is deliberate, because this check is the one thing guarding a
 * release (1.1.0 shipped without `describe.js` precisely because nothing ran on install). Pulling in
 * React and jsdom to test one button would trade that away.
 *
 * The shim below is the smallest thing that honours what the panel actually uses — function
 * components plus useState/useCallback/useRef/useEffect — so clicking the rendered button runs the
 * real handler and the assertions after it see the real re-render.
 *
 * What it asserts (the roadmap's "done when" for step 1):
 *   · a running job's row offers Cancel, and offers no Delete (a running job must never be
 *     deletable — that was already true before, and this keeps it true);
 *   · clicking it POSTs exactly one /jobs/cancel with that job id, and locks the button meanwhile;
 *   · the row then reads cancelled, and the detail view names the cleanup boundary that applied —
 *     for a winget install we cannot remove the installer's own cache, and that has to be said
 *     rather than implied.
 *
 * Everything it installs on `globalThis` is restored before it returns.
 */

/**
 * @param {{ check: (name: string, fn: () => any) => Promise<void> }} harness
 */
export async function runClientCancelTests(harness) {
  // ---------------------------------------------------------------- fake timers
  // The panel polls /jobs recursively (setTimeout) and ticks a clock once a second. Both go through
  // here, so a test can move time forward instead of waiting for it.
  const timers = { seq: 0, queue: new Map(), now: 1_700_000_000_000 }

  const fakeSetTimeout = (fn, delay = 0) => {
    const id = ++timers.seq
    timers.queue.set(id, { at: timers.now + Number(delay || 0), fn, every: null })
    return id
  }
  const fakeSetInterval = (fn, delay = 0) => {
    const id = ++timers.seq
    const every = Math.max(1, Number(delay || 1))
    timers.queue.set(id, { at: timers.now + every, fn, every })
    return id
  }
  const fakeClear = (id) => timers.queue.delete(id)

  const drain = () => new Promise((resolve) => setImmediate(resolve))

  /** Run the effects that a completed render left pending, without touching pending network. */
  const runPendingEffects = () => {
    const effects = react.takeAfterRender()
    for (const effect of effects) effect.fn()
    return effects.length
  }

  async function advance(ms) {
    const target = timers.now + ms
    for (;;) {
      const due = [...timers.queue.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((a, b) => a[1].at - b[1].at)[0]
      if (!due) break
      const [id, timer] = due
      timers.now = timer.at
      if (timer.every) timer.at = timers.now + timer.every
      else timers.queue.delete(id)
      try {
        timer.fn()
      } catch {
        /* a polling failure is not what is under test */
      }
      await drain()
      // A timer almost always results in a state update, and the *next* timer is often scheduled by
      // the resulting effect. A browser gets that for free; here the effects are ours to run, and
      // without this a one-second interval advances exactly once per advance() call.
      for (let pass = 0; pass < 10; pass += 1) {
        if (react.queue.size) {
          const items = [...react.queue]
          react.queue.clear()
          for (const item of items) item()
          await drain()
          continue
        }
        if (runPendingEffects() === 0) break
        await drain()
      }
    }
    timers.now = target
    await drain()
  }

  // ---------------------------------------------------------------- React shim
  function createShim() {
    const current = { hooks: [], cursor: 0, rerender: null }
    const queue = new Set()
    let afterRender = []

    const slotAt = (initial) => {
      const index = current.cursor++
      if (current.hooks.length <= index) current.hooks[index] = { value: initial }
      return current.hooks[index]
    }

    const useState = (initial) => {
      const slot = slotAt(initial)
      if (!slot.setter) {
        slot.setter = (action) => {
          const next = typeof action === 'function' ? action(slot.value) : action
          if (Object.is(next, slot.value)) return
          slot.value = next
          queue.add(current.rerender)
        }
      }
      return [slot.value, slot.setter]
    }

    const React = {
      createElement(type, props, ...children) {
        const flat = children.length > 1 ? children : children[0]
        return { type, props: Object.assign({}, props || {}, flat === undefined ? {} : { children: flat }) }
      },
      useState,
      useCallback(fn, deps) {
        const slot = slotAt(undefined)
        // A faithful-enough memoisation: compare the dependency array, the way React does. Getting
        // this wrong is what made an earlier version of this shim re-run effects endlessly (a dep
        // that changed identity every render), which is why effects were once "run once" — and that
        // in turn made any dependency-driven effect untestable, including a countdown.
        if (slot.value && Array.isArray(deps) && Array.isArray(slot.value.deps) &&
            deps.length === slot.value.deps.length &&
            deps.every((dep, index) => Object.is(dep, slot.value.deps[index]))) {
          return slot.value.fn
        }
        slot.value = { fn, deps: Array.isArray(deps) ? [...deps] : null }
        return fn
      },
      useRef(initial) {
        const slot = slotAt(undefined)
        if (!slot.value) slot.value = { current: initial }
        return slot.value
      },
      useEffect(fn, deps) {
        const slot = slotAt(undefined)
        const previous = slot.value
        const firstRun = previous === undefined
        // No dependency array: run after every render, like React.
        if (!firstRun && !Array.isArray(deps)) {
          afterRender.push({ fn })
          return
        }
        if (!firstRun && Array.isArray(deps) && Array.isArray(previous.deps) &&
            deps.length === previous.deps.length &&
            deps.every((dep, index) => Object.is(dep, previous.deps[index]))) {
          return
        }
        slot.value = { deps: Array.isArray(deps) ? [...deps] : null }
        afterRender.push({ fn })
      },
    }

    return {
      React,
      current,
      queue,
      takeAfterRender: () => {
        const effects = afterRender
        afterRender = []
        return effects
      },
    }
  }

  // ---------------------------------------------------------------- fake DOM
  // Note the absence of a `props` key: that is what tells the element-tree walker below not to
  // descend into these. Without it, a `<style>` element carrying its CSS string would be walked as
  // if that string were a child element.
  function fakeNode(tag, props = {}) {
    const node = {
      tag,
      className: props.className || '',
      style: props.style || {},
      textContent: '',
      children: [],
    }
    node.appendChild = (child) => node.children.push(child)
    node.setAttribute = () => undefined
    let handler = props.onClick
    Object.defineProperty(node, 'onclick', {
      get: () => handler,
      set: (value) => {
        handler = value
      },
    })
    return node
  }

  function walk(tree, visit) {
    if (tree === null || tree === undefined || tree === false || tree === true) return
    if (typeof tree === 'string' || typeof tree === 'number') return
    if (Array.isArray(tree)) {
      for (const child of tree) walk(child, visit)
      return
    }
    visit(tree)
    if (tree.props && tree.props.children !== undefined) walk(tree.props.children, visit)
  }

  const allNodes = (root) => {
    const found = []
    walk(root, (node) => found.push(node))
    return found
  }

  const textOf = (node) => {
    let text = ''
    walk(node, (child) => {
      // Skip the panel's `<style>` element: its CSS is not copy, and including it makes every
      // failure message start with a screenful of stylesheet instead of what the user sees.
      if (child.type === 'style') return
      const children = child.props && child.props.children
      if (typeof children === 'string') text += children
      else if (typeof children === 'number') text += String(children)
    })
    return text
  }

  /**
   * Visible text only. `textOf` deliberately walks everything, including the panel's `<style>`
   * element, so a substring assertion against it would be searching the CSS as often as the copy.
   */
  const visibleTextOf = (node) => {
    let text = ''
    const visit = (current, inStyle) => {
      if (current === null || current === undefined || typeof current === 'boolean') return
      if (typeof current === 'string' || typeof current === 'number') {
        if (!inStyle) text += String(current)
        return
      }
      if (Array.isArray(current)) {
        for (const child of current) visit(child, inStyle)
        return
      }
      const children = current.props && current.props.children
      visit(children, inStyle || current.type === 'style')
    }
    visit(node, false)
    return text
  }

  const buttonByText = (root, label) =>
    allNodes(root).find((node) => node.type === 'button' && textOf(node).trim() === label)

  /** Press a button the way a browser does: run the handler, then let React flush the update. */
  const press = (button) => {
    const handler = button.onclick || (button.props && button.props.onClick)
    if (typeof handler !== 'function') {
      throw new Error(
        `button has no click handler (type ${button.type}, props: ${Object.keys(button.props || {}).join(', ')})`,
      )
    }
    handler()
    // React re-renders synchronously enough that the very next read sees the new tree; the queue is
    // drained here so a test can assert on the in-flight state before the request is ever resolved.
    // Note that `render()` replaces the tree object, so callers must read `tree` (or a fresh query)
    // afterwards rather than holding on to a node captured before the press.
    const items = [...react.queue]
    react.queue.clear()
    for (const item of items) item()
  }

  /**
   * Find the button labelled `label` inside the row that mentions `marker`.
   *
   * The conversation picker puts a button with the same label on every row, so picking by index is
   * brittle — nested wrappers walk more than once, and an off-by-one silently targets the wrong
   * conversation while still looking like a passing test. Matching on the row's own text is the
   * property that matters.
   */
  const buttonInRow = (root, marker, label) => {
    const node = allNodes(root).find(
      (candidate) =>
        typeof candidate.type === 'string' &&
        Array.isArray(candidate.props?.children) &&
        candidate.props.children.some((child) => child && child.type === 'button' && textOf(child).trim() === label) &&
        textOf(candidate).includes(marker),
    )
    if (!node) throw new Error(`no row mentioning ${marker} with a ${label} button`)
    return node.props.children.find((child) => child && child.type === 'button' && textOf(child).trim() === label)
  }

  const buttonLabels = (root) =>
    allNodes(root).filter((node) => node.type === 'button').map((node) => textOf(node).trim())

  /** Click a button by its visible label, failing loudly when there is nothing to click. */
  const clickButton = (root, label) => {
    const button = buttonByText(root, label)
    if (!button) throw new Error(`no button labelled ${label} (present: ${buttonLabels(root).join(' / ')})`)
    press(button)
  }

  // ---------------------------------------------------------------- harness
  const react = createShim()
  const SESSION_ID = 's-test-1'
  const storage = new Map()
  const fetchCalls = []
  const pending = []
  let tree = null
  let mock = null
  let component = null
  // The settings page lives in its own slot, so it is captured separately and rendered on its own —
  // the panel would never show it, and "the host marks it" is not observable from the panel's tree.
  let sectionComponent = null
  // Tab and dock components, keyed by their slot id: dev-env-handoff (项目条例), dev-env-state (状态),
  // dev-env-clause (the picker above the composer), dev-env-manual (the manual page).
  const views = {}
  let viewProps = { standard: { sessionId: SESSION_ID } }
  // The panel asks the optional client service `uiWorkspace` to open the real directory picker.
  // Tests install a stand-in before loading the plugin; `null` means "this DSH has no such service".
  let uiWorkspace = null

  const flush = async (limit = 60) => {
    for (let index = 0; index < limit; index += 1) {
      // Yield first. The loop body itself is synchronous, so without this a chain of pure
      // microtasks — awaiting the directory picker, for instance, which resolves without ever
      // hitting `fetch` — would never get a turn and every iteration would look like "nothing left".
      await drain()
      if (react.queue.size) {
        const items = [...react.queue]
        react.queue.clear()
        for (const item of items) item()
        await drain()
        continue
      }
      if (pending.length) {
        // Resolve every request that is waiting: the panel fires its inventory and jobs calls
        // together, and neither can proceed while the other is outstanding.
        for (const entry of [...pending]) entry.settle()
        await drain()
        continue
      }
      const effects = react.takeAfterRender()
      if (effects.length) {
        for (const effect of effects) effect.fn()
        await drain()
        continue
      }
      break
    }
    await drain()
  }

  /**
   * Settle only the in-flight requests a predicate names, leaving the rest pending.
   *
   * `flush()` settles everything, which is right for "let the page finish loading" but useless for a
   * concurrency check: it cannot finish one install while the other keeps running.
   */
  const settleWhere = async (match) => {
    const targets = pending.filter(match)
    if (!targets.length) throw new Error(`no pending request matched (${pending.map((entry) => entry.path).join(', ')})`)
    for (const entry of targets) entry.settle()
    await drain()
  }

  /** Run the state updates a handler queued, the way a click flushes them. */
  const drainRenders = () => {
    const items = [...react.queue]
    react.queue.clear()
    for (const item of items) item()
  }

  /**
   * Expand function components in place.
   *
   * The shim renders only the component it is handed; a nested function component (the clause columns, each
   * task list) would stay as an uninvoked element, so its text and buttons were invisible to every query.
   * Real React invokes them during reconciliation, and this does the same thing in tree order — which also
   * keeps the hook cursor deterministic, because the expansion order never changes between renders.
   *
   * The depth cap turns "a component returns itself" into a visible failure instead of a hang.
   */
  const expandTree = (node, depth = 0) => {
    if (depth > 40) throw new Error('component expansion recursed too far (a component is returning itself?)')
    if (node === null || node === undefined || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map((child) => expandTree(child, depth + 1))
    if (typeof node.type === 'function') return expandTree(node.type(node.props || {}), depth + 1)
    if (!node.props) return node
    const children = node.props.children
    if (children === undefined) return node
    return Object.assign({}, node, { props: Object.assign({}, node.props, { children: expandTree(children, depth + 1) }) })
  }

  function render() {
    // Only the read cursor resets per render. Clearing the slots array would recreate every useState
    // slot from its initial value and re-register every effect — that is a remount, not a re-render.
    react.current.cursor = 0
    react.current.rerender = render
    tree = expandTree(component())
  }

  /** Render the settings page into the same tree slot, so the shared assertions work unchanged. */
  function renderSection() {
    if (!sectionComponent) throw new Error('client.js did not register the settings section')
    react.current.cursor = 0
    react.current.rerender = renderSection
    tree = expandTree(sectionComponent({ standard: {} }))
  }

  /**
   * Render one of the conversation-slot components into the tree slot.
   *
   * These live outside the panel: `DevEnvHandoffView` and `DevEnvStateView` are `conversation.view`
   * occupants, and `DevEnvClauseDock` is `conversation.input.dock`. Nothing about them was observable from
   * the panel's tree, which is why the whole clause/state surface shipped with unit tests on the host side
   * and none on the client side.
   */
  function renderView(id) {
    const render = () => {
      if (!views[id]) throw new Error(`client.js did not register the ${id} view (registered: ${Object.keys(views).join(', ') || 'none'})`)
      react.current.cursor = 0
      react.current.rerender = render
      tree = expandTree(views[id](viewProps))
    }
    render()
  }

  /** Mount a conversation-slot component with its own routes, then let every request resolve. */
  async function mountView(id, routes = {}, props = {}) {
    storage.set('dsh-dev-env.lang', 'zh')
    fetchCalls.length = 0
    pending.length = 0
    timers.queue.clear()
    timers.now = 1_700_000_000_000
    react.current.hooks = []
    react.current.cursor = 0
    viewProps = Object.assign({ standard: { sessionId: SESSION_ID } }, props)
    mock = ({ path: target, method, body }) => {
      // Longest suffix wins, the way a real router would: `/handoff` must not swallow `/handoff/fill` just
      // because it was written first. Insertion order made these tests depend on the order of a literal.
      const entries = Object.entries(routes).sort((a, b) => b[0].length - a[0].length)
      for (const [suffix, answer] of entries) {
        if (target.includes(suffix)) return typeof answer === 'function' ? answer({ path: target, method, body }) : answer
      }
      // Settings are read by the clause tab to decide the fill method and tag defaults.
      if (target.includes('/settings')) return { status: 200, body: { ok: true, settings: { values: {} } } }
      return { status: 404, body: { ok: false, error: 'no route in the test double' } }
    }
    renderView(id)
    await flush()
    return () => renderView(id)
  }

  /** Set an input's value the way React would: call its onChange, then let the update land. */
  const setValue = (node, value) => {
    const handler = node.props && node.props.onChange
    if (typeof handler !== 'function') throw new Error('input has no onChange handler')
    handler({ target: { value } })
  }
  const inputByPlaceholder = (root, placeholder) =>
    allNodes(root).find((node) => node.props && node.props.placeholder === placeholder)

  // ---------------------------------------------------------------- globals
  const saved = {
    window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
    document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    fetch: Object.getOwnPropertyDescriptor(globalThis, 'fetch'),
    setTimeout: Object.getOwnPropertyDescriptor(globalThis, 'setTimeout'),
    setInterval: Object.getOwnPropertyDescriptor(globalThis, 'setInterval'),
    clearTimeout: Object.getOwnPropertyDescriptor(globalThis, 'clearTimeout'),
    clearInterval: Object.getOwnPropertyDescriptor(globalThis, 'clearInterval'),
    requestAnimationFrame: Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame'),
    cancelAnimationFrame: Object.getOwnPropertyDescriptor(globalThis, 'cancelAnimationFrame'),
  }

  const restore = (name) => {
    if (saved[name]) Object.defineProperty(globalThis, name, saved[name])
    else delete globalThis[name]
  }

  try {
    globalThis.setTimeout = fakeSetTimeout
    globalThis.setInterval = fakeSetInterval
    globalThis.clearTimeout = fakeClear
    globalThis.clearInterval = fakeClear
    globalThis.requestAnimationFrame = (fn) => fakeSetTimeout(() => fn(timers.now), 16)
    globalThis.cancelAnimationFrame = () => undefined

    const windowStub = {
      localStorage: {
        getItem: (key) => (storage.has(key) ? storage.get(key) : null),
        setItem: (key, value) => storage.set(key, String(value)),
        removeItem: (key) => storage.delete(key),
      },
    }
    globalThis.window = windowStub
    globalThis.document = {
      createElement: (tag) => fakeNode(String(tag)),
      head: fakeNode('head'),
      body: fakeNode('body'),
    }
    // Node >= 21 defines `navigator` as a getter-only global, so a plain assignment throws here.
    Object.defineProperty(globalThis, 'navigator', {
      value: { clipboard: { writeText: async () => undefined } },
      configurable: true,
      writable: true,
    })

    globalThis.fetch = (url, options = {}) => {
      const target = String(url)
      const method = String(options.method || 'GET').toUpperCase()
      let body = {}
      try {
        body = options.body ? JSON.parse(options.body) : {}
      } catch {
        body = {}
      }
      fetchCalls.push({ path: target, method, body })
      const result = mock
        ? mock({ path: target, method, body })
        : { status: 404, body: { ok: false, error: 'no route in the test double' } }
      return new Promise((resolve) => {
        // Keep the request identity with the pending entry. A test that drives two installs at once
        // must be able to settle one of them and leave the other in flight; without the path (and the
        // posted body) there is no way to tell them apart.
        const entry = { path: target, method, body, settle: null }
        entry.settle = () => {
          const index = pending.indexOf(entry)
          if (index >= 0) pending.splice(index, 1)
          resolve({ ok: result.status >= 200 && result.status < 300, status: result.status, json: async () => result.body })
        }
        pending.push(entry)
      })
    }

    // ---------------------------------------------------------------- load client.js
    let plugin = null
    windowStub.__ModuleLoader__ = { load: (definition) => { plugin = definition } }
    await import(new URL('../client.js', import.meta.url).href)
    if (!plugin || typeof plugin.factory !== 'function') throw new Error('client.js did not register a factory')

    // The panel component is not exported; it is whatever gets registered into the `main` slot.
    // The sidebar icon is registered too, so the slot name is what tells them apart.
    const module = plugin.factory((name) => {
      if (name === 'react') return react.React
      throw new Error(`the test double has no module for ${name}`)
    })
    const slots = {
      inject: (_name, register) => register(),
      register: (options, value) => {
        if (options && options.name === 'main' && typeof value === 'function') component = value
        if (options && options.name === 'settings.section' && options.id === 'dev-env' && typeof value === 'function') {
          sectionComponent = value
        }
        // The tab/dock components are registered into conversation slots. They are captured too, because
        // everything added after 1.2.0 lives there and none of it was observable from the panel tree —
        // that is the gap these cases close.
        if (typeof value === 'function' && options && options.id) {
          views[options.id] = value
        }
        return () => undefined
      },
    }
    /**
     * `apply` is the moment the panel asks for its optional services, so it has to run *after* a
     * test has installed them. Calling it per boot is also what really happens: a plugin applies
     * once, against the services that exist at that moment.
     */
    const bootApply = () => {
      module.apply({
        get: (name) => (name === 'uiWorkspace' ? uiWorkspace : undefined),
        effect: (fn) => fn(),
        slots,
      })
      if (!component) throw new Error('client.js did not register a panel component')
    }
    bootApply()

    // ---------------------------------------------------------------- fixtures
    const JOB = {
      id: 'job1',
      itemId: 'gcc',
      name: 'GCC',
      mode: 'winget',
      label: 'winget install --id GCC -e',
      status: 'running',
      phase: 'download',
      percent: 42,
      size: '12 MB',
      activity: 'Downloading 42%',
      startedAt: timers.now - 5_000,
      endedAt: null,
      exitCode: null,
      error: null,
      cleanup: null,
      log: ['Downloading 42%'],
    }

    const INVENTORY = {
      ok: true,
      scannedAt: new Date(timers.now).toISOString(),
      platform: 'win32',
      host: 'test',
      categories: [{ id: 'language', name: '语言运行时', nameEn: 'Language runtimes' }],
      items: [
        {
          id: 'gcc',
          name: 'GCC',
          nameEn: 'GCC',
          category: 'language',
          essential: true,
          installed: false,
          version: null,
          where: null,
          reason: '未找到 gcc',
          plans: [{ mode: 'winget', label: 'winget install --id GCC -e', url: null, note: null }],
          install: {},
        },
      ],
      summary: { total: 1, installed: 0, missing: 1, essentialMissing: 1 },
    }

    const cancelled = (job, cleanup) =>
      Object.assign({}, job, {
        status: 'cancelled',
        endedAt: timers.now,
        cleanup,
        log: [...job.log, '收到取消请求', '已终止进程树（PID 4242）'],
      })

    /**
     * A fresh panel holding one running job; `cancel` decides how the cancel route answers.
     *
     * `extra` can replace the inventory payload, install the directory picker, and pre-fill the
     * roots store — the extra-folders feature needs all three, and keeping it in the same harness
     * means the picker is exercised against the same panel the cancel tests drive.
     */
    async function boot(cancel, extra = {}) {
      storage.set('dsh-dev-env.lang', 'zh')
      fetchCalls.length = 0
      pending.length = 0
      timers.queue.clear()
      timers.now = 1_700_000_000_000
      react.current.hooks = []
      react.current.cursor = 0
      uiWorkspace = extra.uiWorkspace ?? null
      bootApply()
      let jobs = [extra.job ? Object.assign({}, JOB, extra.job) : JOB]
      let roots = extra.roots ?? []
      const inventory = extra.inventory ?? INVENTORY
      mock = ({ path: target, method, body }) => {
        // Per-test answers for one endpoint, matched before the built-in routes so a test can pin one
        // (uninstall, or the source list) without replacing the whole double. POST routes take
        // precedence because they are the more specific intent.
        for (const [suffix, answer] of Object.entries(extra.postRoutes || {})) {
          if (target.endsWith(suffix)) return answer(body)
        }
        for (const [suffix, answer] of Object.entries(extra.getRoutes || {})) {
          if (target.includes(suffix) && (method === undefined || method === 'GET')) return answer(body)
        }
        if (target.includes('/inventory')) return { status: 200, body: inventory }
        if (target.includes('/roots')) {
          if (method === 'DELETE') {
            roots = roots.filter((root) => root.dir.toLowerCase() !== String(body.dir).toLowerCase())
            return { status: 200, body: { ok: true, roots } }
          }
          if (method === 'POST') {
            roots = [...roots, { dir: body.dir, source: 'picked', removable: true }]
            const answer = extra.onPost ? extra.onPost(body) : { status: 200, body: { ok: true, roots, verdict: null } }
            if (answer.body && !answer.body.roots) answer.body.roots = roots
            return answer
          }
          return { status: 200, body: { ok: true, roots, env: extra.env ?? [] } }
        }
        if (target.includes('/jobs/cancel')) {
          const answer = cancel(jobs[0])
          if (answer.jobs) jobs = answer.jobs
          return answer
        }
        if (target.includes('/jobs')) return { status: 200, body: { ok: true, jobs } }
        return { status: 404, body: { ok: false, error: 'no route in the test double' } }
      }
      render()
      await flush()
      // Stop the world before moving the clock. The panel's poll effect is registered once, so it
      // keeps re-arming itself; letting fake time run would keep firing it (real React would re-run
      // that effect against a fresh closure instead). Freezing is what a user's page effectively
      // does between clicks — and the "已用" counter, driven by the one-second interval, still
      // advances, which is the point of moving the clock at all.
      timers.queue.clear()
      await advance(1_200)
      await flush()
      timers.queue.clear()
      if (!tree) throw new Error('the panel did not render')
      if (extra.tab) {
        // The panel opens on "Gaps", so a check about an *installed* tool must switch tabs — after
        // the first render, which is where the tab buttons exist.
        const tabButton = allNodes(tree).find(
          (node) => node.type === 'button' && textOf(node).trim().startsWith(extra.tab),
        )
        if (!tabButton) throw new Error(`no tab labelled ${extra.tab} (have: ${buttonLabels(tree).join(' / ')})`)
        press(tabButton)
      }
      return tree
    }

    // ---------------------------------------------------------------- cases

    /**
     * The inventory payload with a single item, for the checks that care about one row.
     * Declared before the checks that use it — a `const` further down would be a temporal dead zone,
     * which is exactly how these first failed.
     */
    const inventoryWith = (item, extraSummary = {}) =>
      Object.assign({}, INVENTORY, {
        items: [item],
        summary: Object.assign(
          { total: 1, installed: 0, missing: 1, essentialMissing: 0 },
          extraSummary,
        ),
      })

    /** Two missing rows, for the checks that need two installs in flight at the same time. */
    const twoItemInventory = () =>
      Object.assign({}, INVENTORY, {
        items: [
          Object.assign({}, INVENTORY.items[0], { id: 'gcc', name: 'GCC' }),
          Object.assign({}, INVENTORY.items[0], { id: 'node', name: 'Node.js' }),
        ],
        summary: { total: 2, installed: 0, missing: 2, essentialMissing: 0 },
      })

    await harness.check('a running job offers Cancel on its row, and no Delete', async () => {
      const root = await boot(() => ({ status: 200, body: { ok: true, jobs: [] } }))
      const cancelButton = buttonByText(root, '取消')
      if (!cancelButton) {
        throw new Error(`no Cancel button on the running job's row (buttons: ${buttonLabels(root).join(' / ')})`)
      }
      if (cancelButton.props.disabled === true) throw new Error('Cancel must be clickable while the job runs')
      if (buttonByText(root, '删除')) throw new Error('a running job must not offer Delete')
      if (!buttonByText(root, '详情')) throw new Error('the row should still offer Details')
      // The row has to look live, not frozen — that is the state someone cancels from.
      const text = visibleTextOf(root)
      if (!text.includes('已用')) throw new Error(`the running row should show elapsed time, got: ${text.slice(0, 200)}`)
    })

    await harness.check('clicking Cancel posts the job id once, and locks the button until it returns', async () => {
      const root = await boot((job) => {
        const done = cancelled(job, 'external-cache-untouched')
        return { status: 200, body: { ok: true, job: done, jobs: [done] } }
      })
      clickButton(root, '取消')
      // Left deliberately in flight: the button must already be locked at this point. The press
      // re-rendered the panel, so this reads the new tree rather than the pre-click one.
      const locked = buttonByText(tree, '取消中…')
      if (!locked) throw new Error(`the Cancel button should read 取消中… in flight (buttons: ${buttonLabels(tree).join(' / ')})`)
      if (locked.props.disabled !== true) throw new Error('the Cancel button must be disabled while the request is in flight')

      await flush()
      const cancels = fetchCalls.filter((call) => call.path.includes('/jobs/cancel'))
      if (cancels.length !== 1) throw new Error(`expected exactly one cancel request, got ${cancels.length}`)
      if (cancels[0].method !== 'POST') throw new Error(`cancel must be a POST, got ${cancels[0].method}`)
      if (cancels[0].body.id !== JOB.id) throw new Error(`cancel posted id ${JSON.stringify(cancels[0].body.id)}`)
    })

    await harness.check('after cancelling, the row reads cancelled and names the cleanup boundary', async () => {
      const root = await boot((job) => {
        const done = cancelled(job, 'external-cache-untouched')
        return { status: 200, body: { ok: true, job: done, jobs: [done] } }
      })
      clickButton(root, '取消')
      await flush()

      const text = visibleTextOf(tree)
      if (!text.includes('已取消')) throw new Error(`the row should read 已取消, got: ${text.slice(0, 200)}`)
      if (buttonByText(tree, '取消')) throw new Error('a cancelled job must not still offer Cancel')
      if (buttonByText(tree, '取消中…')) throw new Error('the in-flight label must not stick')
      if (!buttonByText(tree, '删除')) throw new Error('a cancelled job should be deletable')
      // A winget cache is not ours to delete: say which boundary applied rather than imply a clean sweep.
      if (!text.includes('安装器自己的缓存不是我们的，原样留下')) {
        throw new Error('the cleanup boundary should be shown, not implied')
      }
      if (text.includes('已删除我们自己下载的未完成残片')) {
        throw new Error('a winget job reports the external-cache boundary, not ours')
      }
    })

    await harness.check('a cancelled download reports the boundary the other way round', async () => {
      const root = await boot((job) => {
        const done = cancelled(job, 'partial-removed')
        return { status: 200, body: { ok: true, job: done, jobs: [done] } }
      })
      clickButton(root, '取消')
      await flush()
      if (!visibleTextOf(tree).includes('已删除我们自己下载的未完成残片')) {
        throw new Error('a transfer we ran ourselves should report its partial files as removed')
      }
    })

    await harness.check('a rejected cancel shows the reason and leaves the job usable', async () => {
      const root = await boot(() => ({ status: 400, body: { ok: false, error: '任务已经结束，不需要取消' } }))
      clickButton(root, '取消')
      await flush()
      if (!visibleTextOf(tree).includes('任务已经结束，不需要取消')) throw new Error('the server reason should be shown')
      if (!buttonByText(tree, '取消')) throw new Error('the row must stay usable so the user can retry')
    })

    await harness.check('a job we downloaded ourselves shows a real rate and ETA', async () => {
      // Only our own downloads have these numbers. A managed installer (winget etc.) prints no size
      // when its output is piped, so showing an invented rate there would be a lie.
      const root = await boot(() => ({ status: 200, body: { ok: true, jobs: [] } }), {
        job: {
          mode: 'download',
          status: 'running',
          phase: 'download',
          percent: 42,
          receivedBytes: 39_000_000,
          totalBytes: 90_631_635,
          bytesPerSecond: 13_300_000,
          etaSeconds: 4,
        },
      })
      clickButton(root, '详情')
      const text = visibleTextOf(tree)
      if (!/MB\/s/.test(text)) throw new Error(`the rate should be shown, got: ${text.slice(0, 300)}`)
      if (!text.includes('剩余')) throw new Error(`the ETA should be shown, got: ${text.slice(0, 300)}`)
      if (!text.includes('/ 86.4 MB')) throw new Error(`transferred and total should be shown, got: ${text.slice(0, 300)}`)
    })

    await harness.check('a managed installer job invents no rate', async () => {
      // The same row without those fields must stay silent about speed rather than print 0 B/s.
      const root = await boot(() => ({ status: 200, body: { ok: true, jobs: [] } }), {
        job: { mode: 'winget', status: 'running', phase: 'download', percent: 42 },
      })
      clickButton(root, '详情')
      const text = visibleTextOf(tree)
      if (/MB\/s|KB\/s/.test(text)) throw new Error(`no rate should be claimed, got: ${text.slice(0, 300)}`)
      if (text.includes('剩余')) throw new Error(`no ETA should be claimed, got: ${text.slice(0, 300)}`)
    })

    // ------------------------------------------------------------ uninstall
    // The panel's only destructive action, so it gets its own guards: who may offer it, what has to
    // be confirmed before anything happens, and whether the re-check reaches the user.

    const installedItem = (uninstall) => ({
      id: 'git',
      name: 'Git',
      nameEn: 'Git',
      category: 'language',
      essential: true,
      installed: true,
      version: '2.55.0',
      where: 'C:\\Program Files\\Git',
      reason: null,
      hint: null,
      plans: [],
      install: {},
      uninstall,
    })

    await harness.check('only tools with a real uninstall path are offered one', async () => {
      // `uninstall` is null for unpacked tools (zentao, adb, junit, scoop…). host decides, so the
      // panel cannot render a button that has nothing behind it.
      const root = await boot(() => ({ status: 200, body: { ok: true, jobs: [] } }), {
        inventory: inventoryWith(installedItem(null)),
        tab: '全部',
      })
      if (buttonByText(root, '卸载')) throw new Error('an unpacked tool must not offer Uninstall')

      const withWay = await boot(() => ({ status: 200, body: { ok: true, jobs: [] } }), {
        inventory: inventoryWith(
          installedItem({
            label: 'winget uninstall --id Git.Git -e',
            quiet: true,
            experimental: false,
            interactive: false,
            note: null,
          }),
        ),
        tab: '全部',
      })
      if (!buttonByText(withWay, '卸载')) throw new Error('a tool with a known uninstaller should offer Uninstall')
    })

    await harness.check('Uninstall asks first, and cancel writes nothing', async () => {
      const root = await boot(() => ({ status: 200, body: { ok: true, jobs: [] } }), {
        inventory: inventoryWith(installedItem({ label: 'winget uninstall --id Git.Git -e', quiet: true })),
        tab: '全部',
      })
      clickButton(root, '卸载')
      const text = visibleTextOf(tree)
      if (!text.includes('确定要从这台机器上移除它？')) throw new Error(`a confirmation is required, got: ${text.slice(0, 200)}`)
      if (!text.includes('不能撤销')) throw new Error('the warning should say it cannot be undone')
      if (!text.includes('核心工具')) throw new Error('an essential tool must carry the extra warning')
      if (!text.includes('winget uninstall --id Git.Git -e')) throw new Error('the exact command should be shown')

      // Nothing may have been sent yet: asking is not acting.
      const writes = fetchCalls.filter((call) => call.method !== 'GET')
      if (writes.length) throw new Error(`confirming is required before any write, saw ${JSON.stringify(writes)}`)

      clickButton(tree, '不卸载')
      if (visibleTextOf(tree).includes('确定要从这台机器上移除它？')) throw new Error('cancel should close the confirmation')
      const after = fetchCalls.filter((call) => call.method !== 'GET')
      if (after.length) throw new Error('cancel must not write anything')
    })

    await harness.check('confirming posts the id and opens the job it created', async () => {
      const uninstallJob = {
        id: 'un1',
        itemId: 'git',
        name: 'Git',
        mode: 'uninstall',
        label: 'winget uninstall --id Git.Git -e',
        status: 'running',
        phase: 'uninstall',
        percent: null,
        startedAt: timers.now,
        endedAt: null,
        log: ['卸载方式：winget uninstall --id Git.Git -e'],
      }
      const root = await boot(() => ({ status: 200, body: { ok: true, jobs: [] } }), {
        inventory: inventoryWith(installedItem({ label: 'winget uninstall --id Git.Git -e', quiet: true })),
        postRoutes: {
          '/api/uninstall': () => ({ status: 200, body: { ok: true, job: uninstallJob } }),
          '/api/jobs': () => ({ status: 200, body: { ok: true, jobs: [uninstallJob] } }),
        },
        tab: '全部',
      })
      clickButton(root, '卸载')
      // The confirming button carries its own label. An earlier version reused "卸载" for both, and
      // the second click landed back on the row button that had opened the panel — the confirmation
      // silently closed instead of running. Two identical labels on one screen is the bug, not the
      // test's lookup.
      clickButton(tree, '确认卸载')
      await flush()

      const posts = fetchCalls.filter((call) => call.path.endsWith('/api/uninstall'))
      if (posts.length !== 1) {
        throw new Error(
          `expected one uninstall POST, got ${posts.length}; ` +
            `calls: [${fetchCalls.map((c) => `${c.method} ${c.path}`).join(' | ')}]; ` +
            `pending=${pending.length}; text=${textOf(tree).replace(/\s+/g, ' ').slice(0, 200)}`,
        )
      }
      if (posts[0].method !== 'POST') throw new Error(`expected POST, got ${posts[0].method}`)
      if (posts[0].body.id !== 'git') throw new Error(`posted id ${JSON.stringify(posts[0].body.id)}`)
      const text = visibleTextOf(tree)
      if (!text.includes('卸载中')) throw new Error(`the job should read 卸载中, got: ${text.slice(0, 220)}`)
    })

    await harness.check('the post-uninstall re-check reaches the user, both ways', async () => {
      // The uninstaller exiting 0 is not evidence. host re-probes and says what it found, and that
      // verdict is the whole reason the button can be trusted.
      const settled = (uninstall) => ({
        id: 'un2',
        itemId: 'git',
        name: 'Git',
        mode: 'uninstall',
        label: 'winget uninstall --id Git.Git -e',
        status: 'succeeded',
        phase: 'done',
        startedAt: timers.now - 5000,
        endedAt: timers.now,
        log: ['卸载方式：winget uninstall --id Git.Git -e', '复查：已经探测不到这个工具了'],
        uninstall,
      })

      const gone = await boot(() => ({ status: 200, body: { ok: true, jobs: [] } }), {
        inventory: inventoryWith(installedItem({ label: 'winget uninstall --id Git.Git -e', quiet: true })),
        postRoutes: {
          '/api/uninstall': () => ({ status: 200, body: { ok: true, job: settled({ stillInstalled: false }) } }),
          '/api/jobs': () => ({ status: 200, body: { ok: true, jobs: [settled({ stillInstalled: false })] } }),
        },
        tab: '全部',
      })
      clickButton(gone, '卸载')
      clickButton(tree, '确认卸载')
      await flush()
      if (!visibleTextOf(tree).includes('复查：已经探测不到它了')) {
        throw new Error(`the clearance should be shown, got: ${visibleTextOf(tree).slice(0, 240)}`)
      }

      const still = await boot(() => ({ status: 200, body: { ok: true, jobs: [] } }), {
        inventory: inventoryWith(installedItem({ label: 'winget uninstall --id Git.Git -e', quiet: true })),
        postRoutes: {
          '/api/uninstall': () => ({ status: 200, body: { ok: true, job: settled({ stillInstalled: true }) } }),
          '/api/jobs': () => ({ status: 200, body: { ok: true, jobs: [settled({ stillInstalled: true })] } }),
        },
        tab: '全部',
      })
      clickButton(still, '卸载')
      clickButton(tree, '确认卸载')
      await flush()
      if (!visibleTextOf(tree).includes('仍然能被探测到')) {
        throw new Error(`a failed uninstall must not look successful, got: ${visibleTextOf(tree).slice(0, 240)}`)
      }
    })

    // ------------------------------------------------------------ help hand-off
    // A log that only appears inside the panel leaves the user where they started. This is the
    // button that hands the facts to DSH, which can actually run diagnostics on the machine.

    await harness.check('only a job that is stuck or failed offers the DSH hand-off', async () => {
      const forStatus = async (status) => {
        const root = await boot(() => ({ status: 200, body: { ok: true, jobs: [] } }), { job: { status } })
        clickButton(root, '详情')
        return visibleTextOf(tree)
      }
      // A running job is included on purpose: something that hangs is exactly when help is wanted.
      const failed = await forStatus('failed')
      if (!failed.includes('让 DSH 帮我解决')) throw new Error(`a failed job should offer the hand-off, got: ${failed.slice(0, 200)}`)
      const running = await forStatus('running')
      if (!running.includes('让 DSH 帮我解决')) throw new Error(`a running job should offer it too, got: ${running.slice(0, 200)}`)
      // A successful job has no problem to solve, so the button would only be noise.
      const succeeded = await forStatus('succeeded')
      if (succeeded.includes('让 DSH 帮我解决')) throw new Error('a succeeded job must not offer it')
    })

    await harness.check('the hand-off posts the job id, and says where it went', async () => {
      let posted = null
      const root = await boot(() => ({ status: 200, body: { ok: true, jobs: [] } }), {
        job: { id: 'job1', status: 'failed', error: '安装进程退出码 1' },
        postRoutes: {
          '/api/explain': (body) => {
            posted = body
            return { status: 200, body: { ok: true, sessionId: 's1', summary: '已让 DSH 诊断' } }
          },
        },
      })
      clickButton(root, '详情')
      clickButton(tree, '🆘 让 DSH 帮我解决')
      await flush()
      if (!posted) throw new Error('the hand-off must reach /api/explain')
      if (posted.jobId !== 'job1') throw new Error(`posted jobId ${JSON.stringify(posted.jobId)}`)
      if (posted.lang !== 'zh') throw new Error(`posted lang ${JSON.stringify(posted.lang)}`)
      if (!visibleTextOf(tree).includes('已交给 DSH')) throw new Error('the user should be told it was handed over')
    })

    // ------------------------------------------------------------ multi-conversation hand-off
    // "A unified list of tasks as progress, passable between conversations." The list already exists;
    // this is the passing. The property that matters is that choosing a conversation really targets it
    // — a picker that ignored the choice would look identical to a working one.

    const sessionsAnswer = {
      status: 200,
      body: {
        ok: true,
        sessions: [
          { sessionId: 's-aaa', cwd: 'C:\\work\\alpha', running: true, available: true, blank: false },
          { sessionId: 's-bbb', cwd: 'C:\\work\\beta', running: false, available: true, blank: false },
          { sessionId: 's-sub', cwd: null, running: false, available: false, blank: false, origin: 'subagent' },
        ],
      },
    }

    await harness.check('the job list offers a hand-off, and reads the conversations first', async () => {
      const root = await boot(() => ({ status: 200, body: { ok: true, jobs: [] } }), {
        job: { id: 'job1', status: 'running' },
        getRoutes: { '/api/sessions': () => sessionsAnswer },
      })
      clickButton(root, '交接给对话')
      await flush()
      const text = visibleTextOf(tree)
      if (!text.includes('交给哪个对话')) throw new Error(`the picker should open, got: ${text.slice(0, 240)}`)
      if (!text.includes('C:\\work\\alpha')) throw new Error('available conversations should be listed')
      // A subagent session cannot accept a prompt, so offering it would be a dead option.
      if (text.includes('s-sub')) throw new Error('a session that cannot accept a prompt must not be offered')
      if (fetchCalls.some((call) => call.path.endsWith('/api/explain'))) {
        throw new Error('opening the picker must not send anything')
      }
    })

    await harness.check('choosing a conversation targets exactly that conversation', async () => {
      let posted = null
      const root = await boot(() => ({ status: 200, body: { ok: true, jobs: [] } }), {
        job: { id: 'job1', status: 'running' },
        getRoutes: { '/api/sessions': () => sessionsAnswer },
        postRoutes: {
          '/api/explain': (body) => {
            posted = body
            return { status: 200, body: { ok: true, sessionId: body.sessionId || 's-aaa' } }
          },
        },
      })
      clickButton(root, '交接给对话')
      await flush()
      // Pick the row for s-bbb, not "the third button": the row is what identifies the choice.
      press(buttonInRow(tree, 's-bbb', '交接给对话'))
      await flush()
      if (!posted) throw new Error('the hand-off must reach /api/explain')
      if (posted.handoff !== true) throw new Error(`expected the handoff flag, got ${JSON.stringify(posted)}`)
      if (posted.sessionId !== 's-bbb') throw new Error(`posted sessionId ${JSON.stringify(posted.sessionId)}`)
      if (!visibleTextOf(tree).includes('已交接')) throw new Error('the user should be told it was handed over')
    })

    await harness.check('handing to the current conversation sends no sessionId at all', async () => {
      // Omitting it is what makes host pick the most recently active session. Sending an empty string
      // would instead ask for a session literally named "" and 404.
      let posted = null
      const root = await boot(() => ({ status: 200, body: { ok: true, jobs: [] } }), {
        job: { id: 'job1', status: 'running' },
        getRoutes: { '/api/sessions': () => sessionsAnswer },
        postRoutes: {
          '/api/explain': (body) => {
            posted = body
            return { status: 200, body: { ok: true, sessionId: 's-aaa' } }
          },
        },
      })
      clickButton(root, '交接给对话')
      await flush()
      // The "current conversation" row is the one whose label comes from the `handoffAuto` string, so
      // matching on that text keeps this test independent of how the row happens to be worded. (It
      // previously matched a bare "当前对话", which stopped matching the moment the label gained the
      // "交给" prefix — a test that silently depended on wording rather than on the key.)
      press(buttonInRow(tree, '交给当前对话', '交接给对话'))
      await flush()
      if (!posted) throw new Error('the hand-off must reach /api/explain')
      if ('sessionId' in posted) throw new Error(`sessionId must be omitted, got ${JSON.stringify(posted.sessionId)}`)
    })

    await harness.check('with no jobs there is nothing to hand over', async () => {
      // The corpus default is one job, so "no jobs" has to be constructed: finish it and clear it the
      // way a user would, which also proves the button follows the list rather than the mount.
      const root = await boot(() => ({ status: 200, body: { ok: true, jobs: [] } }), {
        job: { id: 'job1', status: 'succeeded' },
        getRoutes: { '/api/sessions': () => sessionsAnswer },
        postRoutes: { '/api/jobs/delete': () => ({ status: 200, body: { ok: true, removed: 1, jobs: [] } }) },
      })
      if (!visibleTextOf(tree).includes('交接给对话')) throw new Error('one job should offer the hand-off')
      clickButton(root, '清空已结束')
      await flush()
      const text = visibleTextOf(tree)
      if (text.includes('交接给对话')) throw new Error(`no jobs means no hand-off button, got: ${text.slice(0, 200)}`)
      if (fetchCalls.some((call) => call.path.endsWith('/api/sessions'))) {
        throw new Error('the session list should not be read when there is nothing to hand over')
      }
    })

    // ------------------------------------------------------------ winget fallback
    // winget adapts very differently across environments — no Store, sources disabled by policy, needs
    // admin — and every one of those reads to the user as the same thing: a non-zero exit code. So the
    // host records the alternative route and the panel offers it, without auto-retrying: a retry by
    // another mechanism still changes the machine and still needs a click.

    // Shared by the winget-fallback and source-picker checks below, so it is declared before both.
    const downloadItem = () => ({
      id: 'jmeter',
      name: 'Apache JMeter',
      nameEn: 'Apache JMeter',
      category: 'language',
      essential: true,
      installed: false,
      version: null,
      where: null,
      reason: '候选路径都不存在或匹配不到版本号',
      hint: null,
      install: {},
      uninstall: null,
      plans: [
        { mode: 'download', label: '自己下载 Apache JMeter 的官方压缩包', url: null, note: null,
          sources: [
            { name: 'apache', label: 'Apache 官方 (dlcdn)', host: 'dlcdn.apache.org' },
            { name: 'tuna', label: '清华 TUNA', host: 'mirrors.tuna.tsinghua.edu.cn' },
          ] },
        { mode: 'page', label: '打开官方下载页', url: 'https://jmeter.apache.org/', note: null, sources: null },
      ],
    })

    const verifiedSources = {
      status: 200,
      body: {
        ok: true,
        sources: [
          { name: 'apache', label: 'Apache 官方 (dlcdn)', host: 'dlcdn.apache.org', verified: true, version: '5.6.3', total: 90_631_635 },
          { name: 'tuna', label: '清华 TUNA', host: 'mirrors.tuna.tsinghua.edu.cn', verified: true, version: '5.6.3', total: 90_631_635 },
          { name: 'dead', label: '坏镜像', host: 'dead.example', verified: false, version: null, total: null },
        ],
      },
    }

    await harness.check('a failed winget job offers the download route, and only on demand', async () => {
      const root = await boot(() => ({ status: 200, body: { ok: true, jobs: [] } }), {
        job: {
          id: 'job1',
          status: 'failed',
          itemId: 'jmeter',
          mode: 'winget',
          error: '安装进程退出码 2316632084',
          fallback: { mode: 'download', label: '自己下载 Apache JMeter 的官方压缩包' },
        },
        inventory: inventoryWith(downloadItem()),
      })
      clickButton(root, '详情')
      const text = visibleTextOf(tree)
      if (!text.includes('改用另一条路')) throw new Error(`the alternative should be offered, got: ${text.slice(0, 240)}`)
      // Offering it must not have started anything.
      if (fetchCalls.some((call) => call.path.endsWith('/api/install'))) {
        throw new Error('offering the alternative must not start it')
      }
      clickButton(tree, '改用另一条路：自己下载')
      await flush()
      const installs = fetchCalls.filter((call) => call.path.endsWith('/api/install'))
      if (installs.length !== 1) throw new Error(`expected one install, got ${installs.length}`)
      if (installs[0].body.mode !== 'download') throw new Error(`posted mode ${JSON.stringify(installs[0].body.mode)}`)
      if (installs[0].body.id !== 'jmeter') throw new Error(`posted id ${JSON.stringify(installs[0].body.id)}`)
    })

    await harness.check('a job with no alternative shows no such button', async () => {
      // Most failures have no second route (a pip failure, an uninstall failure). A button leading
      // nowhere would be worse than the bare error message.
      const root = await boot(() => ({ status: 200, body: { ok: true, jobs: [] } }), {
        job: { id: 'job1', status: 'failed', error: '安装进程退出码 1' },
      })
      clickButton(root, '详情')
      if (visibleTextOf(tree).includes('改用另一条路')) throw new Error('no alternative was recorded, so none may be offered')
    })

    // ------------------------------------------------------------ source picker
    // "Pick a download source, and if nothing is chosen the first (most reliable) route starts on its
    // own after five seconds." Auto-starting is only defensible because host verifies every source
    // first, so the countdown begins on a proven route rather than on a hope.

    await harness.check('the install button opens a source picker, listing only verified sources', async () => {
      const root = await boot(() => ({ status: 200, body: { ok: true, jobs: [] } }), {
        inventory: inventoryWith(downloadItem()),
        getRoutes: { '/api/sources': () => verifiedSources },
      })
      clickButton(root, '一键补齐')
      await flush()
      const text = visibleTextOf(tree)
      if (!text.includes('选择下载来源')) throw new Error(`the picker should open, got: ${text.slice(0, 240)}`)
      if (!text.includes('Apache 官方')) throw new Error('the sources should be listed')
      if (!text.includes('清华 TUNA')) throw new Error('the mirror should be listed')
      // A source that failed verification must not appear: offering it would be a false option.
      if (text.includes('坏镜像')) throw new Error('an unverified source must not be offered')
      if (fetchCalls.some((call) => call.path.endsWith('/api/install'))) {
        throw new Error('opening the picker must not start an install')
      }
    })

    await harness.check('choosing a source starts with exactly that source', async () => {
      const root = await boot(() => ({ status: 200, body: { ok: true, jobs: [] } }), {
        inventory: inventoryWith(downloadItem()),
        getRoutes: { '/api/sources': () => verifiedSources },
      })
      clickButton(root, '一键补齐')
      await flush()
      const starts = allNodes(tree).filter(
        (node) => node.type === 'button' && textOf(node).trim() === '立即用这个来源开始',
      )
      if (starts.length !== 2) throw new Error(`expected one start button per verified source, got ${starts.length}`)
      press(starts[1])
      await flush()
      const installs = fetchCalls.filter((call) => call.path.endsWith('/api/install'))
      if (installs.length !== 1) throw new Error(`expected one install, got ${installs.length}`)
      if (installs[0].body.source !== 'tuna') throw new Error(`posted source ${JSON.stringify(installs[0].body.source)}`)
      if (installs[0].body.mode !== 'download') throw new Error(`posted mode ${JSON.stringify(installs[0].body.mode)}`)
    })

    await harness.check('five seconds without a choice starts the first route by itself', async () => {
      const root = await boot(() => ({ status: 200, body: { ok: true, jobs: [] } }), {
        inventory: inventoryWith(downloadItem()),
        getRoutes: { '/api/sources': () => verifiedSources },
      })
      clickButton(root, '一键补齐')
      await flush()
      if (!visibleTextOf(tree).includes('秒后自动用第一条')) throw new Error('the countdown should be visible')
      if (fetchCalls.some((call) => call.path.endsWith('/api/install'))) throw new Error('it must wait for the countdown')

      // Advance generously and assert the outcome rather than the exact second.
      await advance(6_000)
      await flush()
      const installs = fetchCalls.filter((call) => call.path.endsWith('/api/install'))
      if (installs.length !== 1) throw new Error(`expected the default route to start, got ${installs.length} installs`)
      if (installs[0].body.source !== 'apache') throw new Error(`auto-start used ${JSON.stringify(installs[0].body.source)}`)
      if (visibleTextOf(tree).includes('选择下载来源')) throw new Error('the picker should close once it starts')
    })

    await harness.check('no verified source means no auto-start', async () => {
      // The fallback that makes auto-start safe: with nothing verified the countdown must not run and
      // nothing may be installed — there is no proven route to take.
      const root = await boot(() => ({ status: 200, body: { ok: true, jobs: [] } }), {
        inventory: inventoryWith(downloadItem()),
        getRoutes: {
          '/api/sources': () => ({ status: 200, body: { ok: true, sources: [{ name: 'apache', label: 'Apache', verified: false }] } }),
        },
      })
      clickButton(root, '一键补齐')
      await flush()
      if (!visibleTextOf(tree).includes('没有验证通过的来源')) throw new Error('an empty result should say so')
      await advance(8_000)
      await flush()
      if (fetchCalls.some((call) => call.path.endsWith('/api/install'))) {
        throw new Error('nothing verified means nothing may start on its own')
      }
    })

    // ------------------------------------------------------------ extra folders
    // The "already installed? pick its folder" feature. Two halves matter: which rows offer the
    // picker at all, and what the user is told after choosing.

    const PICK_LABEL = '📁 已经安装？选择对应文件夹'
    const jmeterItem = (hint) => ({
      id: 'jmeter',
      name: 'Apache JMeter',
      nameEn: 'Apache JMeter',
      category: 'language',
      essential: true,
      installed: false,
      version: null,
      where: null,
      reason: '候选路径都不存在或匹配不到版本号',
      hint,
      plans: [{ mode: 'winget', label: 'winget install --id Apache.JMeter -e', url: null, note: null }],
      install: {},
    })

    await harness.check('the folder picker is offered only where a folder could identify the tool', async () => {
      // `hint` non-null means a pathList probe, which is the only kind a picked folder can satisfy.
      const root = await boot(() => ({ status: 200, body: { ok: true, jobs: [] } }), {
        inventory: inventoryWith(jmeterItem('请选择目录名匹配 apache-jmeter-([\\d.]+) 的那一层，或者它的上一级目录。')),
        uiWorkspace: { pickDirectory: async () => null },
      })
      if (!buttonByText(root, PICK_LABEL)) {
        throw new Error(`a pathList entry should offer the picker (buttons: ${buttonLabels(root).join(' / ')})`)
      }
      if (!visibleTextOf(root).includes('apache-jmeter-([\\d.]+)')) throw new Error('the hint should be shown next to it')
    })

    await harness.check('a registry entry is never offered a folder picker', async () => {
      // Picking a folder for a registry/argv probe would achieve nothing; offering it would only
      // teach the user that the button is broken.
      const root = await boot(() => ({ status: 200, body: { ok: true, jobs: [] } }), {
        inventory: inventoryWith(jmeterItem(null)),
        uiWorkspace: { pickDirectory: async () => null },
      })
      if (buttonByText(root, PICK_LABEL)) throw new Error('hint === null must not render a picker')
      if (!buttonByText(root, '一键补齐')) throw new Error('the rest of the row should be unchanged')
    })

    await harness.check('with no picker service the button is absent, not broken', async () => {
      // uiWorkspace is an optional client service. Without it there is no way to obtain a real path.
      const root = await boot(() => ({ status: 200, body: { ok: true, jobs: [] } }), {
        inventory: inventoryWith(jmeterItem('请选择目录名匹配 apache-jmeter-([\\d.]+) 的那一层。')),
        uiWorkspace: null,
      })
      if (buttonByText(root, PICK_LABEL)) throw new Error('no uiWorkspace means no picker button')
    })

    await harness.check('picking a folder posts it, reports the verdict, and lists it as removable', async () => {
      const picked = 'D:\\Java\\测试工具\\apache-jmeter-5.6.3'
      const root = await boot(() => ({ status: 200, body: { ok: true, jobs: [] } }), {
        inventory: inventoryWith(jmeterItem('请选择目录名匹配 apache-jmeter-([\\d.]+) 的那一层。')),
        uiWorkspace: { pickDirectory: async () => picked },
        onPost: () => ({
          status: 200,
          body: {
            ok: true,
            verdict: { id: 'jmeter', ok: true, version: '5.6.3', missing: [], message: '已认出 Apache JMeter（5.6.3）' },
          },
        }),
      })
      clickButton(root, PICK_LABEL)
      await flush()

      const posts = fetchCalls.filter((call) => call.path.endsWith('/api/roots') && call.method === 'POST')
      if (posts.length !== 1) {
        throw new Error(
          `expected one POST, got ${posts.length}; all calls: ${fetchCalls.map((call) => `${call.method} ${call.path}`).join(', ')}; text: ${visibleTextOf(tree).slice(0, 200)}`,
        )
      }
      if (posts[0].body.dir !== picked) throw new Error(`posted ${JSON.stringify(posts[0].body.dir)}`)
      if (posts[0].body.id !== 'jmeter') throw new Error(`posted id ${JSON.stringify(posts[0].body.id)}`)
      if (!visibleTextOf(tree).includes('已认出 Apache JMeter（5.6.3）')) {
        const rootNodes = allNodes(tree).filter((node) => String(node.props?.className || '').includes('dsh-de-root'))
        throw new Error(`the verdict should be shown; panel says: ${rootNodes.map(textOf).join(' | ').replace(/\s+/g, ' ').slice(0, 500)}`)
      }
      // The store is now listed, tagged as hand-added, with a way to undo it.
      if (!visibleTextOf(tree).includes(picked)) throw new Error('the picked folder should be listed')
      if (!visibleTextOf(tree).includes('手动添加')) throw new Error('the row should say where the root came from')
      if (!buttonByText(tree, '移除')) throw new Error('a hand-added root must be removable')
    })

    await harness.check('cancelling the picker does nothing at all', async () => {
      // pickDirectory() resolves null on cancel — not an error, and definitely not a stored root.
      const root = await boot(() => ({ status: 200, body: { ok: true, jobs: [] } }), {
        inventory: inventoryWith(jmeterItem('请选择目录名匹配 apache-jmeter-([\\d.]+) 的那一层。')),
        uiWorkspace: { pickDirectory: async () => null },
      })
      clickButton(root, PICK_LABEL)
      await flush()
      const writes = fetchCalls.filter((call) => call.method !== 'GET')
      if (writes.length) throw new Error(`cancelling must not write anything, saw ${JSON.stringify(writes)}`)
      if (visibleTextOf(tree).includes('已认出')) throw new Error('cancelling must not claim success')
    })

    await harness.check('a refused pick explains what is missing', async () => {
      const root = await boot(() => ({ status: 200, body: { ok: true, jobs: [] } }), {
        inventory: inventoryWith(jmeterItem('请选择目录名匹配 apache-jmeter-([\\d.]+) 的那一层。')),
        uiWorkspace: { pickDirectory: async () => 'D:\\Java\\测试工具' },
        onPost: () => ({
          status: 200,
          body: {
            ok: true,
            verdict: {
              id: 'jmeter',
              ok: false,
              version: null,
              missing: ['目录名或文件内容不匹配 apache-jmeter-([\\d.]+)'],
              message: '这个目录里没有认出 Apache JMeter（目录名或文件内容不匹配 apache-jmeter-([\\d.]+)）。',
            },
          },
        }),
      })
      clickButton(root, PICK_LABEL)
      await flush()
      if (!visibleTextOf(tree).includes('没有认出 Apache JMeter')) throw new Error('the refusal reason should be shown')
    })

    await harness.check('additionally-stored roots from the environment are shown but not removable', async () => {
      // An administrator-set root cannot be deleted from the panel. Saying so beats a dead button.
      const root = await boot(() => ({ status: 200, body: { ok: true, jobs: [] } }), {
        roots: [
          { dir: 'D:\\Java\\测试工具', source: 'picked', removable: true },
          { dir: 'E:\\env-root', source: 'env', removable: false },
        ],
      })
      const text = visibleTextOf(tree)
      if (!text.includes('D:\\Java\\测试工具') || !text.includes('E:\\env-root')) {
        throw new Error(`both roots should be listed, got: ${text.slice(0, 300)}`)
      }
      if (!text.includes('来自环境变量')) throw new Error('the environment root should be labelled')
      const removeButtons = allNodes(root).filter((node) => node.type === 'button' && textOf(node).trim() === '移除')
      if (removeButtons.length !== 1) {
        throw new Error(`exactly one root is removable here, found ${removeButtons.length} remove buttons`)
      }
    })

    await harness.check('removing a stored root deletes it and rescans', async () => {
      const keep = { dir: 'E:\\env-root', source: 'env', removable: false }
      const root = await boot(() => ({ status: 200, body: { ok: true, jobs: [] } }), {
        roots: [{ dir: 'D:\\wrong-pick', source: 'picked', removable: true }, keep],
      })
      clickButton(root, '移除')
      await flush()
      const deletes = fetchCalls.filter((call) => call.method === 'DELETE')
      if (deletes.length !== 1) throw new Error(`expected one DELETE, got ${deletes.length}`)
      if (deletes[0].body.dir !== 'D:\\wrong-pick') throw new Error(`deleted ${JSON.stringify(deletes[0].body.dir)}`)
      if (visibleTextOf(tree).includes('D:\\wrong-pick')) throw new Error('the removed root should be gone from the list')
      if (!visibleTextOf(tree).includes('E:\\env-root')) throw new Error('the environment root must survive')
    })
    /** A `/settings` payload with one boolean row and the fill-method enum, as the host sends it. */
    const settingsPayload = (unavailable, value = 'current') => ({
      file: 'C:/profile/dsh-dev-env/settings.json',
      values: { 'download.preferOfficial': true, 'handoff.autoFillMethod': value },
      defaults: { 'download.preferOfficial': true, 'handoff.autoFillMethod': 'current' },
      groups: [
        {
          id: 'download',
          label: '下载',
          items: [
            {
              key: 'download.preferOfficial',
              type: 'boolean',
              values: null,
              value: true,
              default: true,
              label: '下载优先用官方源',
              why: '打开时优先用官方源。',
              unavailable: [],
            },
          ],
        },
        {
          id: 'handoff',
          label: '交接与标签',
          items: [
            {
              key: 'handoff.autoFillMethod',
              type: 'enum',
              values: ['fork', 'current', 'compact'],
              value,
              default: 'current',
              label: '一键填充的方式',
              why: 'current 最直接。',
              unavailable,
            },
          ],
        },
      ],
    })

    async function bootSettings(unavailable, value = 'current') {
      storage.set('dsh-dev-env.lang', 'zh')
      fetchCalls.length = 0
      pending.length = 0
      timers.queue.clear()
      react.current.hooks = []
      react.current.cursor = 0
      mock = ({ path: target }) =>
        target.includes('/settings')
          ? { status: 200, body: { ok: true, settings: settingsPayload(unavailable, value) } }
          : { status: 404, body: { ok: false, error: 'no route in the test double' } }
      renderSection()
      await flush()
      timers.queue.clear()
      if (!tree) throw new Error('the settings page did not render')
      return tree
    }

    await harness.check('the settings page disables the fill method the host proved unusable, and says why', async () => {
      // The host measured the compaction service as absent. Offering `compact` anyway means the user
      // finds out at fill time, which is the moment it costs most — the whole point of probing.
      const root = await bootSettings([{ value: 'compact', reason: 'compaction 服务在这台机器上不可用' }], 'compact')
      const select = allNodes(root).find((node) => node.type === 'select')
      if (!select) throw new Error('the fill method should render as a select')
      const options = (select.props.children || []).filter((node) => node && node.type === 'option')
      const byValue = (value) => options.find((node) => node.props.value === value)
      for (const value of ['fork', 'current', 'compact']) {
        // Marked, not removed: the value is still a value the settings file can hold.
        if (!byValue(value)) throw new Error(`${value} should remain listed`)
      }
      if (byValue('compact').props.disabled !== true) throw new Error('compact must be disabled in the picker')
      if (byValue('fork').props.disabled === true) {
        throw new Error('fork must stay selectable here: it degrades to current, it does not fail')
      }
      if (byValue('current').props.disabled === true) throw new Error('the working route must stay selectable')
      if (!String(byValue('compact').props.title || '').includes('compaction')) {
        throw new Error('a disabled option should carry the reason as a tooltip, not just be grey')
      }
      const text = visibleTextOf(tree)
      if (!text.includes('这台机器上不可用')) throw new Error(`the reason should be visible, got: ${text.slice(0, 200)}`)
      if (!text.includes('compaction 服务在这台机器上不可用')) throw new Error('the reason should be the host\'s own')
    })

    await harness.check('with nothing proved unusable, the settings page disables nothing', async () => {
      const root = await bootSettings([])
      const select = allNodes(root).find((node) => node.type === 'select')
      const options = (select.props.children || []).filter((node) => node && node.type === 'option')
      for (const node of options) {
        if (node.props.disabled === true) {
          throw new Error(`${node.props.value} should not be disabled when the host reported nothing`)
        }
      }
      if (visibleTextOf(tree).includes('这台机器上不可用')) {
        throw new Error('no warning should appear without a measurement')
      }
    })

    await harness.check('saving settings locks the button, and a failed save falls back to the stored values', async () => {
      // A save is an in-flight action: without a saving state the user can click twice, and a failed
      // write used to leave the locally edited value on screen as if it had taken effect.
      await bootSettings([], 'current')
      const select = () => allNodes(tree).find((node) => node.type === 'select')
      select().props.onChange({ target: { value: 'fork' } })
      drainRenders()
      if (select().props.value !== 'fork') throw new Error('the picker should show the local edit')

      // The server refuses the write; the re-read still reports the value that is actually stored.
      mock = ({ method }) =>
        String(method).toUpperCase() === 'POST'
          ? { status: 500, body: { ok: false, error: '配置文件只读' } }
          : { status: 200, body: { ok: true, settings: settingsPayload([], 'current') } }

      clickButton(tree, '保存设置')
      const saving = buttonByText(tree, '保存中…')
      if (!saving) throw new Error(`the save button must say it is saving (buttons: ${buttonLabels(tree).join(' / ')})`)
      if (saving.props.disabled !== true) throw new Error('the save button must be disabled while the request is in flight')

      await flush()
      if (!visibleTextOf(tree).includes('配置文件只读')) throw new Error('the failure reason should be shown')
      if (visibleTextOf(tree).includes('已保存')) throw new Error('a failed save must not claim success')
      if (select().props.value !== 'current') {
        throw new Error(`the page must return to the stored value, got ${JSON.stringify(select().props.value)}`)
      }
      const retry = buttonByText(tree, '保存设置')
      if (!retry || retry.props.disabled === true) throw new Error('the user must be able to try saving again')
    })

    await harness.check('when the stored values cannot be re-read, the page keeps saying 未保存', async () => {
      // Falling back is not the same as succeeding: if the re-read fails too, the only honest thing is
      // to keep the local values but keep saying they were never written.
      await bootSettings([], 'current')
      const select = () => allNodes(tree).find((node) => node.type === 'select')
      select().props.onChange({ target: { value: 'fork' } })
      drainRenders()

      mock = () => ({ status: 500, body: { ok: false, error: '配置文件只读' } })
      clickButton(tree, '保存设置')
      await flush()
      const text = visibleTextOf(tree)
      if (!text.includes('未保存')) throw new Error(`the page must keep saying the value is not saved: ${text.slice(0, 200)}`)
      if (select().props.value !== 'fork') throw new Error('with no re-read, the local value is what the page has')
    })

    await harness.check('a successful save says so and unlocks the button', async () => {
      await bootSettings([], 'current')
      const select = () => allNodes(tree).find((node) => node.type === 'select')
      select().props.onChange({ target: { value: 'fork' } })
      drainRenders()
      mock = ({ method }) =>
        String(method).toUpperCase() === 'POST'
          ? { status: 200, body: { ok: true, settings: settingsPayload([], 'fork') } }
          : { status: 200, body: { ok: true, settings: settingsPayload([], 'current') } }

      clickButton(tree, '保存设置')
      await flush()
      const text = visibleTextOf(tree)
      if (!text.includes('已保存')) throw new Error('a successful save must say it succeeded')
      if (text.includes('未保存')) throw new Error('a saved value must not still read as unsaved')
      const again = buttonByText(tree, '保存设置')
      if (!again || again.props.disabled === true) throw new Error('the button must unlock after saving')
    })

    await harness.check('a filtered-empty list does not claim the environment is complete', async () => {
      // "Nothing to install — the environment is complete" is a conclusion. With a category filter on
      // and no rows in it, that conclusion is about the environment while the list is about the filter.
      const inventory = Object.assign({}, INVENTORY, {
        categories: [
          { id: 'language', name: '语言运行时', nameEn: 'Language runtimes' },
          { id: 'database', name: '数据库', nameEn: 'Databases' },
        ],
        items: [INVENTORY.items[0]],
        summary: { total: 1, installed: 0, missing: 1, essentialMissing: 0 },
      })
      await boot(() => ({ status: 200, body: { ok: true, jobs: [] } }), {
        job: { status: 'succeeded', itemId: 'other' },
        inventory,
      })
      const select = allNodes(tree).find((node) => node.type === 'select')
      if (!select) throw new Error('the category filter should render')
      select.props.onChange({ target: { value: 'database' } })
      drainRenders()
      const text = visibleTextOf(tree)
      if (text.includes('环境完整')) throw new Error(`a filter must not conclude the whole environment: ${text.slice(0, 200)}`)
      if (!text.includes('当前筛选下没有需要显示的项')) throw new Error('an empty filter should name the filter')
    })

    await harness.check('an unreadable roots list is not reported as empty', async () => {
      // "No folders added yet" is a statement about the stored list. When the read failed, the honest
      // word is "unknown" — otherwise the user goes and adds a folder that is already there.
      await boot(() => ({ status: 200, body: { ok: true, jobs: [] } }), {
        job: { status: 'succeeded', itemId: 'other' },
        getRoutes: { '/roots': () => ({ status: 500, body: { ok: false, error: '读不到' } }) },
      })
      const text = visibleTextOf(tree)
      if (text.includes('还没有添加任何目录')) throw new Error('an unreadable list must not claim there are none')
      if (!text.includes('无法确认')) throw new Error(`it should say the list could not be read: ${text.slice(0, 240)}`)
      // And the page offers one way to rescan, not two buttons that do the same thing.
      const rescans = allNodes(tree).filter((node) => node.type === 'button' && textOf(node).includes('重新扫描'))
      if (rescans.length !== 1) throw new Error(`expected one rescan entry, got ${rescans.length}`)
    })

    await harness.check('a failed install says it was the install, not the scan', async () => {
      // Every failure used to be labelled "扫描失败", so an install that winget refused sent the user to
      // look at the scan — which had just succeeded. The label has to name what actually failed.
      const root = await boot(() => ({ status: 200, body: { ok: true, jobs: [] } }), {
        job: { itemId: 'other', name: 'Other' },
        postRoutes: { '/install': () => ({ status: 500, body: { ok: false, error: 'winget 拒绝执行' } }) },
      })
      clickButton(root, '一键补齐')
      await flush()
      const text = visibleTextOf(tree)
      if (!text.includes('操作失败')) throw new Error(`an install failure should not blame the scan: ${text.slice(0, 220)}`)
      if (text.includes('扫描失败')) throw new Error('the scan did not fail; only the install did')
      if (!text.includes('winget 拒绝执行')) throw new Error('the reason should be shown, not swallowed')
      // Dismissable: before, the line stayed until the next successful scan, which could be much later.
      clickButton(tree, '关闭')
      await flush()
      if (visibleTextOf(tree).includes('winget 拒绝执行')) throw new Error('the message should be dismissable')
    })

    await harness.check('asking DSH to explain does not pretend an install is running', async () => {
      // `explainByDsh` shared the install lock, so the same row's install button switched to "安装中…"
      // while nothing was being installed — and stayed disabled for the duration of a chat request.
      const item = Object.assign({}, INVENTORY.items[0], { desc: 'GCC 是编译器' })
      const root = await boot(() => ({ status: 200, body: { ok: true, jobs: [] } }), {
        inventory: inventoryWith(item),
        job: { itemId: 'other', name: 'Other' },
        postRoutes: { '/explain': () => ({ status: 200, body: { ok: true } }) },
      })
      clickButton(root, '↗ 了解')
      clickButton(tree, '让 DSH 讲解')
      // press() drains the render queue but not the request, so this is the in-flight state.
      const asking = buttonByText(tree, '讲解中…')
      if (!asking) throw new Error(`the explain button should show its own progress (buttons: ${buttonLabels(tree).join(' / ')})`)
      if (asking.props.disabled !== true) throw new Error('the explain button should lock while it works')
      if (buttonByText(tree, '安装中…')) throw new Error('explaining must not look like installing')
      await flush()
      if (buttonByText(tree, '讲解中…')) throw new Error('the in-flight label must not stick')
    })

    await harness.check('two installs running at once each keep their own lock', async () => {
      // The panel held a single busy id. When the first install returned it cleared that id, which
      // unlocked the *other* row while its installer was still running — pressing it again would start
      // a second installer for the same tool. A set of ids is the only shape that survives concurrency.
      await boot(() => ({ status: 200, body: { ok: true, jobs: [] } }), {
        job: { status: 'succeeded', itemId: 'other' },
        inventory: twoItemInventory(),
        postRoutes: { '/install': () => ({ status: 200, body: { ok: true } }) },
      })

      /** The visible text of one row (rows are the only elements carrying this class). */
      const rowText = (marker) => {
        const row = allNodes(tree).find(
          (node) => node.props && node.props.className === 'dsh-de-row' && textOf(node).includes(marker),
        )
        if (!row) throw new Error(`no row for ${marker} (rows: ${visibleTextOf(tree).slice(0, 200)})`)
        return textOf(row)
      }
      const installButton = (marker) => {
        const row = allNodes(tree).find(
          (node) => node.props && node.props.className === 'dsh-de-row' && textOf(node).includes(marker),
        )
        const button = row && allNodes(row).find((node) => node.type === 'button' && textOf(node).trim() === '一键补齐')
        if (!button) {
          throw new Error(
            `${marker} should offer an install button (buttons: ${row ? buttonLabels(row).join(' / ') : 'no row'}; text: ${textOf(row || {}).slice(0, 160)})`,
          )
        }
        return button
      }

      press(installButton('GCC'))
      if (!rowText('GCC').includes('安装中…')) throw new Error('starting an install must lock its own row')

      press(installButton('Node.js'))
      // Starting the second install must not clear the first lock, and the second row locks too.
      if (!rowText('GCC').includes('安装中…')) throw new Error('a second install unlocked the first row')
      if (!rowText('Node.js').includes('安装中…')) throw new Error('the second row should lock as well')

      // Finish the first install only. The second is still in flight and must stay locked.
      await settleWhere((entry) => entry.path.endsWith('/install') && entry.body && entry.body.id === 'gcc')
      await settleWhere((entry) => entry.path.endsWith('/jobs') && entry.method === 'GET')
      drainRenders()
      if (rowText('GCC').includes('安装中…')) throw new Error('the finished row should offer install again')
      if (!rowText('Node.js').includes('安装中…')) {
        throw new Error('the first install finishing must not unlock the second row')
      }
    })

    // ------------------------------------------------------------ project clause tab
    // Everything below was added after 1.2.0 and had no client-side coverage at all: the whole clause and
    // state surface was verified only by hand, and by host-side unit tests that cannot see the DOM.

    const clauseRecord = (over = {}) => ({
      projectKey: 'dir:c:\\work\\alpha',
      projectPath: 'C:\\work\\alpha',
      projectScope: 'project',
      tags: ['continuation'],
      lastSessionId: SESSION_ID,
      handoff: Object.assign(
        {
          summary: '把条例做完',
          todo: [
            { id: 't1', text: '写测试', done: false, tag: null },
            { id: 't2', text: '拖动排序', done: true, tag: null },
          ],
          doing: [],
          done: ['存储改造'],
          next: '跑测试',
          notes: '经验一条',
        },
        over,
      ),
    })
    const clauseRoutes = (record, extra = {}) =>
      Object.assign(
        {
          '/handoff/clear': { status: 200, body: { ok: true, project: { key: record.projectKey, path: record.projectPath }, record: clauseRecord({ todo: [], done: [], summary: '', notes: '', next: '' }) } },
          '/handoff': {
            status: 200,
            body: { ok: true, project: { key: record.projectKey, path: record.projectPath, scope: 'project' }, record },
          },
        },
        extra,
      )

    await harness.check('the clause tab shows the project, both columns, and its tasks', async () => {
      const record = clauseRecord()
      await mountView('dev-env-handoff', clauseRoutes(record))
      const text = visibleTextOf(tree)
      for (const needle of ['C:\\work\\alpha', '需要提交的事', '任务清单', '把条例做完', '写测试', '拖动排序', '存储改造', '经验一条']) {
        if (!text.includes(needle)) throw new Error(`the clause is missing ${needle}: ${text.slice(0, 240)}`)
      }
      // A done task must read as done in the list, not silently vanish.
      const doneRow = allNodes(tree).find((node) => textOf(node).trim() === '拖动排序')
      if (!doneRow) throw new Error('a finished task should still be listed')
    })

    await harness.check('adding a task posts the whole list with the new item', async () => {
      const record = clauseRecord()
      await mountView('dev-env-handoff', clauseRoutes(record))
      const field = inputByPlaceholder(tree, '新任务，回车添加')
      if (!field) throw new Error('the add-task field should be present')
      setValue(field, '新加的一条')
      await flush()
      clickButton(tree, '添加')
      await flush()
      const posted = fetchCalls.filter((call) => call.method === 'POST' && call.path.endsWith('/handoff'))
      if (!posted.length) throw new Error('adding a task must post the record')
      const todo = posted[posted.length - 1].body.record.handoff.todo
      if (!todo.some((row) => row.text === '新加的一条')) {
        throw new Error(`the new task was not sent: ${JSON.stringify(todo)}`)
      }
      // The existing ids must survive: they are what makes dragging and deleting land on the right row.
      if (!todo.some((row) => row.id === 't1')) throw new Error('existing task ids must be preserved')
    })

    await harness.check('ticking a task posts it as done, keeping the rest', async () => {
      const record = clauseRecord()
      await mountView('dev-env-handoff', clauseRoutes(record))
      const boxes = allNodes(tree).filter((node) => node.type === 'input' && node.props && node.props.type === 'checkbox')
      if (!boxes.length) throw new Error('tasks should be tickable')
      boxes[0].props.onChange({ target: { checked: true } })
      await flush()
      const posted = fetchCalls.filter((call) => call.method === 'POST' && call.path.endsWith('/handoff'))
      const todo = posted[posted.length - 1].body.record.handoff.todo
      const first = todo.find((row) => row.id === 't1')
      if (!first || first.done !== true) throw new Error(`the first task should be done: ${JSON.stringify(first)}`)
      if (todo.length !== 2) throw new Error('ticking must not drop the other task')
    })

    /** The inline rename field: it is the only task input that opens with focus. */
    const renameField = (root) =>
      allNodes(root).find(
        (node) => node.type === 'input' && node.props && node.props.className === 'dsh-de-taskedit' && node.props.autoFocus === true,
      )
    const taskLabel = (root, text) =>
      allNodes(root).find(
        (node) =>
          node.type === 'span' &&
          node.props &&
          typeof node.props.className === 'string' &&
          node.props.className.includes('dsh-de-tasktext') &&
          textOf(node).trim() === text,
      )

    await harness.check('renaming a task writes once on blur, not on every keystroke', async () => {
      // The input used to be bound straight to the task, so every key posted the whole record and the
      // response then rewrote the input — in the middle of an IME composition the half-typed text
      // jumped back to the stored value. A local draft written once on blur has neither problem.
      await mountView('dev-env-handoff', clauseRoutes(clauseRecord()))
      const label = taskLabel(tree, '写测试')
      if (!label) throw new Error('the task text should be there to click')
      label.props.onClick()
      drainRenders()

      const field = renameField(tree)
      if (!field) throw new Error('clicking the text should open the rename field')
      if (field.props.value !== '写测试') throw new Error(`the field should start from the current text, got ${JSON.stringify(field.props.value)}`)

      // Two keystrokes: no write yet.
      setValue(renameField(tree), '写测试改')
      drainRenders()
      setValue(renameField(tree), '写测试改好')
      drainRenders()
      if (fetchCalls.some((call) => call.method === 'POST')) throw new Error('typing must not write to the server')

      // An Enter during IME composition is "pick a candidate", not "commit".
      renameField(tree).props.onKeyDown({ key: 'Enter', isComposing: true })
      drainRenders()
      if (fetchCalls.some((call) => call.method === 'POST')) throw new Error('an IME Enter must not commit the rename')

      renameField(tree).props.onBlur()
      await flush()
      const posted = fetchCalls.filter((call) => call.method === 'POST' && call.path.endsWith('/handoff'))
      if (posted.length !== 1) throw new Error(`expected exactly one write, got ${posted.length}`)
      const todo = posted[0].body.record.handoff.todo
      const renamed = todo.find((row) => row.id === 't1')
      if (!renamed || renamed.text !== '写测试改好') {
        throw new Error(`the commit must carry the final text, got ${JSON.stringify(renamed)}`)
      }
      if (todo.length !== 2) throw new Error('renaming must keep the other task')
    })

    await harness.check('Esc while renaming keeps the old text and writes nothing', async () => {
      await mountView('dev-env-handoff', clauseRoutes(clauseRecord()))
      taskLabel(tree, '写测试').props.onClick()
      drainRenders()
      setValue(renameField(tree), '不要了')
      drainRenders()

      const field = renameField(tree)
      field.props.onKeyDown({ key: 'Escape' })
      drainRenders()
      // A browser can deliver a blur while the field unmounts; that blur must not commit the draft.
      field.props.onBlur()
      await flush()
      if (fetchCalls.some((call) => call.method === 'POST')) throw new Error('Escape must not write anything')
      if (!taskLabel(tree, '写测试')) throw new Error('the old text must still be there')
      if (taskLabel(tree, '不要了')) throw new Error('the discarded draft must not be shown as the task')
    })

    await harness.check('the task grip is a button, and the arrow keys reorder without a mouse', async () => {
      // The grip used to be a span with draggable on the row: pointer-only, so a keyboard user could
      // never change priority — and priority is exactly what the order means.
      await mountView('dev-env-handoff', clauseRoutes(clauseRecord()))
      const grip = allNodes(tree).find((node) => node.props && node.props.className === 'dsh-de-taskgrip')
      if (!grip) throw new Error('each task needs a grip')
      if (grip.type !== 'button') throw new Error('the grip must be a focusable button, not a span')
      if (!grip.props['aria-label']) throw new Error('the grip needs an accessible name')

      grip.props.onKeyDown({ key: 'ArrowDown', preventDefault() {} })
      await flush()
      const posted = fetchCalls.filter((call) => call.method === 'POST' && call.path.endsWith('/handoff'))
      if (posted.length !== 1) throw new Error(`expected one reorder write, got ${posted.length}`)
      const ids = posted[0].body.record.handoff.todo.map((row) => row.id)
      if (ids.join(',') !== 't2,t1') throw new Error(`ArrowDown must move the first task down, got ${JSON.stringify(ids)}`)
      if (!visibleTextOf(tree).includes('位置 2 / 2')) {
        throw new Error(`the new position must be announced: ${visibleTextOf(tree).slice(-160)}`)
      }
    })

    await harness.check('arrow-up on the first task changes nothing but still reports the position', async () => {
      await mountView('dev-env-handoff', clauseRoutes(clauseRecord()))
      const grip = allNodes(tree).find((node) => node.props && node.props.className === 'dsh-de-taskgrip')
      grip.props.onKeyDown({ key: 'ArrowUp', preventDefault() {} })
      await flush()
      if (fetchCalls.some((call) => call.method === 'POST')) throw new Error('nothing moved, so nothing may be written')
      if (!visibleTextOf(tree).includes('位置 1 / 2')) throw new Error('it should still say where the task is')
    })

    /** Three tasks in three different groups: the shape that exposes the grouping bug. */
    const groupedRecord = () =>
      clauseRecord({
        todo: [
          { id: 'g1', text: '需求一', done: false, tag: 'continuation' },
          { id: 'g2', text: '经验一', done: false, tag: 'reusable' },
          { id: 'g3', text: '没打标签', done: false, tag: null },
        ],
      })
    const groupNodes = (root) =>
      allNodes(root).filter(
        (node) => node.props && typeof node.props.className === 'string' && node.props.className.split(' ').includes('dsh-de-cl-group'),
      )

    await harness.check('tasks are grouped by their own tag, not by the record-level tags', async () => {
      // The grouping loop used to read the record's tags for every row, so everything landed in the
      // first group and the rest rendered empty — "grouped by tag" never actually happened.
      await mountView('dev-env-handoff', clauseRoutes(groupedRecord()))
      const groups = groupNodes(tree)
      if (groups.length !== 3) {
        throw new Error(`expected three groups (two tags + untagged), got ${groups.length}: ${visibleTextOf(tree).slice(0, 220)}`)
      }
      const textIn = (node) => visibleTextOf(node)
      const withTask = (task) => groups.filter((group) => textIn(group).includes(task))
      for (const [task, other] of [['需求一', '经验一'], ['经验一', '需求一']]) {
        const holders = withTask(task)
        if (holders.length !== 1) throw new Error(`${task} should appear in exactly one group, found ${holders.length}`)
        if (textIn(holders[0]).includes(other)) throw new Error(`${task} and ${other} must not share a group`)
      }
    })

    await harness.check('editing one group keeps the other groups instead of deleting them', async () => {
      // Each group's list hands back only its own tasks, while the save writes the whole `todo`. Without
      // merging by group, ticking one task would drop every task that lives in another group — the one
      // path in this tab that loses content for good.
      await mountView('dev-env-handoff', clauseRoutes(groupedRecord()))
      const boxes = allNodes(tree).filter((node) => node.type === 'input' && node.props && node.props.type === 'checkbox')
      if (!boxes.length) throw new Error('tasks should be tickable')
      boxes[0].props.onChange({ target: { checked: true } })
      await flush()
      const posted = fetchCalls.filter((call) => call.method === 'POST' && call.path.endsWith('/handoff'))
      if (!posted.length) throw new Error('ticking a task must post the record')
      const todo = posted[posted.length - 1].body.record.handoff.todo
      const ids = todo.map((row) => row.id).sort()
      if (ids.join(',') !== 'g1,g2,g3') throw new Error(`saving one group must keep every task, got ${JSON.stringify(ids)}`)
      const ticked = todo.find((row) => row.id === 'g1')
      if (!ticked || ticked.done !== true) throw new Error(`the ticked task should be done: ${JSON.stringify(ticked)}`)
    })

    await harness.check('a task added inside a group carries that group’s tag', async () => {
      // Without the tag the new row is "untagged" on the next render, so it appears to jump out of the
      // group the user typed it into.
      await mountView('dev-env-handoff', clauseRoutes(groupedRecord()))
      const groups = groupNodes(tree)
      const reusable = groups.find((group) => visibleTextOf(group).includes('经验一'))
      if (!reusable) throw new Error('the reusable group should render')
      const field = inputByPlaceholder(reusable, '新任务，回车添加')
      if (!field) throw new Error('the group should offer its own add field')
      setValue(field, '新增一条')
      await flush()
      // Re-query after the re-render: the button's handler closes over the draft state, and the node
      // captured before the flush still closes over the empty one.
      const fresh = groupNodes(tree).find((group) => visibleTextOf(group).includes('经验一'))
      if (!fresh) throw new Error('the reusable group should still render')
      clickButton(fresh, '添加')
      await flush()
      const posted = fetchCalls.filter((call) => call.method === 'POST' && call.path.endsWith('/handoff'))
      const todo = posted[posted.length - 1].body.record.handoff.todo
      const added = todo.find((row) => row.text === '新增一条')
      if (!added) throw new Error(`the new task was not sent: ${JSON.stringify(todo)}`)
      if (added.tag !== 'reusable') throw new Error(`the new task should carry the group tag, got ${JSON.stringify(added.tag)}`)
      if (todo.length !== 4) throw new Error(`adding must keep the other tasks, got ${todo.length}`)
    })

    await harness.check('clearing a clause asks first, and cancelling writes nothing', async () => {
      const record = clauseRecord()
      await mountView('dev-env-handoff', clauseRoutes(record))
      clickButton(tree, '清空条例')
      await flush()
      if (!visibleTextOf(tree).includes('清空这份条例？')) throw new Error('a confirmation must appear')
      // The dialog must say what is kept, or the warning invites the wrong answer.
      if (!visibleTextOf(tree).includes('标签会保留')) throw new Error('the confirmation should state what survives')
      if (fetchCalls.some((call) => call.path.includes('/handoff/clear'))) {
        throw new Error('nothing may be cleared before the user confirms')
      }
      clickButton(tree, '不清空')
      await flush()
      if (fetchCalls.some((call) => call.path.includes('/handoff/clear'))) {
        throw new Error('cancelling must not clear anything')
      }
    })

    await harness.check('confirming a clear actually posts it', async () => {
      const record = clauseRecord()
      await mountView('dev-env-handoff', clauseRoutes(record))
      clickButton(tree, '清空条例')
      await flush()
      clickButton(tree, '确认清空')
      await flush()
      const cleared = fetchCalls.filter((call) => call.path.includes('/handoff/clear'))
      if (cleared.length !== 1) throw new Error(`expected one clear call, got ${cleared.length}`)
      if (cleared[0].body.projectKey !== record.projectKey) {
        throw new Error(`the clear must name the project, got ${JSON.stringify(cleared[0].body)}`)
      }
    })

    await harness.check('the clear confirmation is a real dialog, and Esc keeps the clause', async () => {
      // It used to be a styled box: no role, no aria-modal, Esc did nothing, and it was positioned
      // absolute against a tab root that is not a positioning context — so "covering the tab" was a hope.
      await mountView('dev-env-handoff', clauseRoutes(clauseRecord()))
      clickButton(tree, '清空条例')
      await flush()

      const dialog = allNodes(tree).find((node) => node.props && node.props.role === 'dialog')
      if (!dialog) throw new Error('the confirmation must be a dialog, not a div that looks like one')
      if (dialog.props['aria-modal'] !== 'true') throw new Error('aria-modal must mark everything behind it inert')
      const titleId = dialog.props['aria-labelledby']
      const title = allNodes(tree).find((node) => node.props && node.props.id === titleId)
      if (!title || !textOf(title).includes('清空这份条例？')) {
        throw new Error(`aria-labelledby must name the dialog title, got ${JSON.stringify(titleId)}`)
      }

      // The initial focus has to be the safe choice: focusing "确认清空" means one Enter deletes it.
      const cancel = buttonByText(dialog, '不清空')
      if (!cancel) throw new Error('the dialog must offer the way out')
      if (cancel.props['data-autofocus'] !== '1') throw new Error('initial focus must land on 不清空, not on the destructive action')

      // The body carries `**不能撤销**` markup; showing the asterisks instead of the emphasis is a lie
      // about the formatting, and it hides the one part of the sentence that matters most.
      if (textOf(dialog).includes('**')) throw new Error('markup must be rendered, not printed as asterisks')
      if (!allNodes(dialog).some((node) => node.type === 'b' && textOf(node).includes('不能撤销'))) {
        throw new Error('the irreversible part must actually be emphasised')
      }

      const keyDown = dialog.props.onKeyDown
      if (typeof keyDown !== 'function') throw new Error('the dialog must handle Escape and Tab itself')
      keyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} })
      await flush()
      if (visibleTextOf(tree).includes('清空这份条例？')) throw new Error('Esc must close the dialog')
      if (fetchCalls.some((call) => call.path.includes('/handoff/clear'))) {
        throw new Error('Esc means keep it: nothing may be cleared')
      }
    })

    await harness.check('the tag picker is the same real dialog', async () => {
      // Same box, same missing semantics. The tags decide what the record is used for later, so
      // "confirm" here writes to the project too — it deserves the same keyboard contract.
      await mountView('dev-env-handoff', clauseRoutes(clauseRecord()))
      clickButton(tree, '添加标签')
      await flush()

      const dialog = allNodes(tree).find((node) => node.props && node.props.role === 'dialog')
      if (!dialog) throw new Error('the tag picker must be a dialog')
      if (dialog.props['aria-modal'] !== 'true') throw new Error('aria-modal is missing on the tag dialog')
      if (!buttonByText(dialog, '确认标签')) throw new Error('the tag dialog lost its confirm button')
      const cancel = buttonByText(dialog, '暂时不打标签')
      if (!cancel) throw new Error('the tag dialog must say what "cancel" means here, not borrow "先不装"')
      if (cancel.props['data-autofocus'] !== '1') {
        throw new Error('initial focus must land on the cancel button, not on 确认标签')
      }

      dialog.props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} })
      await flush()
      if (visibleTextOf(tree).includes('给这份条例打标签')) throw new Error('Esc must close the tag dialog')
      if (fetchCalls.some((call) => call.method === 'POST' && call.path.endsWith('/handoff'))) {
        throw new Error('closing with Esc must not write any tags')
      }
    })

    await harness.check('a fill that fell back to the current conversation says so', async () => {
      // The host refuses to silently downgrade: when `fork` cannot run it falls back to `current` and puts
      // the reason in the response, because the cost of the fallback is this conversation's context.
      const record = clauseRecord()
      await mountView(
        'dev-env-handoff',
        clauseRoutes(record, {
          '/handoff/fill': {
            status: 200,
            body: { ok: true, via: 'current', fellBackFrom: 'fork', note: '没有子智能体启动入口，已改用当前对话总结' },
          },
          '/handoff/capability': { status: 200, body: { ok: true, capability: { canForkFill: false, canCompact: false, canSubagentFill: true } } },
        }),
      )
      clickButton(tree, '一键填充')
      await flush()
      const fills = fetchCalls.filter((call) => call.path.includes('/handoff/fill'))
      if (fills.length !== 1) throw new Error(`expected one fill call, got ${fills.length}`)
      if (!visibleTextOf(tree).includes('已改用当前对话总结')) {
        throw new Error(`the fallback reason must reach the user: ${visibleTextOf(tree).slice(0, 240)}`)
      }
    })

    await harness.check('the raw fields stay collapsed until asked for, so the clause reads as two columns', async () => {
      // The tab used to render the read-only columns *and* six textareas for the same fields. Two
      // representations of one record is not just clutter: a reader has to skip one, and an editor can
      // change the same content in two places without either showing the other's state.
      const record = clauseRecord()
      await mountView('dev-env-handoff', clauseRoutes(record))
      const collapsed = visibleTextOf(tree)
      if (collapsed.includes('待办事项（一行一件）')) throw new Error('the raw list fields should start hidden')
      if (!collapsed.includes('需要提交的事')) throw new Error('the columns should be the visible form')
      clickButton(tree, '编辑原文')
      await flush()
      const opened = visibleTextOf(tree)
      for (const needle of ['这个项目要做什么（目标与约束）', '待办事项（一行一件）', '正在进行', '经验与坑']) {
        if (!opened.includes(needle)) throw new Error(`editing should reveal ${needle}`)
      }
      // And it closes again, so the reader can get back to the two-column view.
      clickButton(tree, '收起编辑')
      await flush()
      if (visibleTextOf(tree).includes('待办事项（一行一件）')) throw new Error('editing should collapse again')
    })

    // ------------------------------------------------------------ state tab

    const stateBody = (over = {}) => ({
      status: 200,
      body: {
        ok: true,
        state: Object.assign(
          {
            pressure: { band: 'hot', ratio: 0.75, usedTokens: 75000, contextWindow: 100000, reason: null },
            messages: 210,
            compactions: 2,
            bands: [{ id: 'hot', zh: '偏高', en: 'High', advice: { zh: '先把条例更新一次', en: 'update the clause' } }],
            checklist: [{ id: 'repeat', zh: '重复已纠正的错', en: 'repeating a fixed mistake' }],
          },
          over,
        ),
      },
    })

    await harness.check('the state tab draws the numbers it was given', async () => {
      await mountView('dev-env-state', { '/state': stateBody() })
      const text = visibleTextOf(tree)
      for (const needle of ['75.0%', '75,000 / 100,000 tokens', '偏高', '210', '先把条例更新一次', '重复已纠正的错']) {
        if (!text.includes(needle)) throw new Error(`the state tab is missing ${needle}: ${text.slice(0, 240)}`)
      }
    })

    await harness.check('an unmeasurable state shows a dash and the reason, never a fake percentage', async () => {
      await mountView('dev-env-state', {
        '/state': stateBody({ pressure: { band: 'unknown', ratio: null, usedTokens: null, contextWindow: null, reason: '缺少窗口' }, messages: null, compactions: null, bands: [], checklist: [] }),
      })
      const text = visibleTextOf(tree)
      if (!text.includes('—')) throw new Error('an unknown state should show a dash')
      if (!text.includes('缺少窗口')) throw new Error('it should say what is missing')
      if (/\d+\.\d%/.test(text)) throw new Error(`no percentage may be invented: ${text.slice(0, 200)}`)
    })

    await harness.check('ticking two symptoms raises the warning', async () => {
      await mountView('dev-env-state', {
        '/state': stateBody({
          checklist: [
            { id: 'a', zh: '征兆一', en: 'one' },
            { id: 'b', zh: '征兆二', en: 'two' },
          ],
        }),
      })
      const boxes = allNodes(tree).filter((node) => node.type === 'input')
      if (boxes.length < 2) throw new Error('the checklist should be present')
      boxes[0].props.onChange({ target: { checked: true } })
      await flush()
      if (visibleTextOf(tree).includes('现在就该更新项目条例')) throw new Error('one symptom is not enough to warn')
      boxes[1].props.onChange({ target: { checked: true } })
      await flush()
      if (!visibleTextOf(tree).includes('现在就该更新项目条例')) {
        throw new Error(`two symptoms should warn: ${visibleTextOf(tree).slice(0, 240)}`)
      }
    })

    await harness.check('a failed refresh keeps the last numbers but says they are stale', async () => {
      // The old code left the previous numbers in place with no indication that the poll had failed:
      // a user reading "75.0%" had no way to know it was from ten minutes ago.
      let calls = 0
      await mountView('dev-env-state', {
        '/state': () => {
          calls += 1
          return calls === 1 ? stateBody() : { status: 500, body: { ok: false, error: 'tokenMeter 读不到' } }
        },
      })
      if (!visibleTextOf(tree).includes('75.0%')) throw new Error('the first read should be drawn')
      await advance(11_000)
      await flush()
      const text = visibleTextOf(tree)
      if (!text.includes('75.0%')) throw new Error('a failed refresh must not blank the last numbers')
      if (!text.includes('刷新失败')) throw new Error(`the failed refresh must be visible: ${text.slice(0, 240)}`)
      if (!text.includes('tokenMeter 读不到')) throw new Error('the reason should be shown')
      if (!text.includes('更新于')) throw new Error('it must say when the numbers were last updated')
      if (!text.includes('可能已经变了')) throw new Error('stale numbers must be labelled as stale')
    })

    await harness.check('switching conversations clears the numbers and the checklist', async () => {
      // State was fetched per session but never reset when the tab moved to another conversation, so
      // the first frame of the new conversation showed the previous one's percentage and ticks.
      await mountView('dev-env-state', { '/state': stateBody() })
      const boxes = allNodes(tree).filter((node) => node.type === 'input')
      if (!boxes.length) throw new Error('the checklist should be present')
      boxes[0].props.onChange({ target: { checked: true } })
      await flush()

      viewProps = { standard: { sessionId: 's-other' } }
      renderView('dev-env-state')
      // Before the new read returns, the previous conversation's numbers must already be gone.
      const switching = visibleTextOf(tree)
      if (switching.includes('75.0%') || switching.includes('210')) {
        throw new Error(`stale numbers from the previous conversation: ${switching.slice(0, 200)}`)
      }
      await flush()
      const fresh = allNodes(tree).filter((node) => node.type === 'input')
      if (!fresh.length) throw new Error('the new conversation should draw its own checklist')
      if (fresh[0].props.checked === true) throw new Error("the previous conversation's tick must not carry over")
    })

    // ------------------------------------------------------------ clause dock (above the composer)

    await harness.check('the dock asks to seed exactly once per conversation', async () => {
      await mountView('dev-env-clause', {
        '/handoff/seed': { status: 200, body: { ok: true, injected: true } },
      })
      const seeds = () => fetchCalls.filter((call) => call.path.includes('/handoff/seed'))
      if (seeds().length !== 1) throw new Error(`expected one seed attempt, got ${seeds().length}`)
      if (!visibleTextOf(tree).includes('已自动带入本项目的条例')) throw new Error('an injected clause should be reported')
      // A re-render is what a poll causes; it must not post the premise again.
      renderView('dev-env-clause')
      await flush()
      if (seeds().length !== 1) throw new Error('a re-render must not seed twice')
    })

    await harness.check('the dock sends the chosen project clause by its key', async () => {
      await mountView('dev-env-clause', {
        '/handoff/seed': { status: 200, body: { ok: true, injected: false, reason: '自动带入未开启' } },
        '/handoff/projects': {
          status: 200,
          body: {
            ok: true,
            currentKey: 'dir:c:\\work\\alpha',
            projects: [
              { projectKey: 'dir:c:\\work\\alpha', projectPath: 'C:\\work\\alpha', summary: '当前项目摘要', open: 2, isCurrent: true },
              { projectKey: 'dir:c:\\work\\beta', projectPath: 'C:\\work\\beta', summary: '另一个项目', open: 0, isCurrent: false },
            ],
          },
        },
        '/handoff/send': { status: 200, body: { ok: true, summary: '已把项目条例交给会话' } },
      })
      clickButton(tree, '📋 项目条例')
      await flush()
      const text = visibleTextOf(tree)
      if (!text.includes('C:\\work\\alpha') || !text.includes('C:\\work\\beta')) {
        throw new Error(`both projects should be offered: ${text.slice(0, 240)}`)
      }
      // The current project's row is marked, because that is the one a user almost always wants.
      if (!text.includes('当前项目')) throw new Error('the current project should be marked')
      // Send through the second row, to prove the choice is honoured rather than the first row being used.
      const sends = allNodes(tree).filter((node) => node.type === 'button' && textOf(node).trim() === '带进这个对话')
      if (sends.length !== 2) throw new Error(`expected one send per project, got ${sends.length}`)
      press(sends[1])
      await flush()
      const posted = fetchCalls.filter((call) => call.path.includes('/handoff/send'))
      if (posted.length !== 1) throw new Error(`expected one send, got ${posted.length}`)
      if (posted[0].body.projectKey !== 'dir:c:\\work\\beta') {
        throw new Error(`the chosen project must be the one sent, got ${JSON.stringify(posted[0].body)}`)
      }
      // The session is the recipient, and it is sent explicitly so the host does not pick another one.
      if (posted[0].body.sessionId !== SESSION_ID) throw new Error('the send must name this conversation')
    })

  } finally {
    for (const name of Object.keys(saved)) restore(name)
  }
}
