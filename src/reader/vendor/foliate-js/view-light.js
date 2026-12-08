import * as CFI from './epubcfi.js'
import { TOCProgress, SectionProgress, PageProgress } from './progress.js'
import { Overlayer } from './overlayer.js'
import { textWalker } from './text-walker.js'
// [REword] 2026-08-23 问题1修复：EPUB XML（nav/ncx/opf）编码探测解码
import { decodeText } from '../../text-encoding'

const SEARCH_PREFIX = 'foliate-search:'

const NOTE_PREFIX = 'foliate-note:'

// [REword patch 2026-12-08] Shift 悬浮预览：修饰键状态兜底。
// 正文在 iframe 里，mousemove 的 shiftKey 在「焦点在父文档 / 刚跨 frame」时不一定同步，
// 所以父 window 与内容文档两侧各维护一份按压状态，判定时与 shiftKey 取或。
let reShiftHeld = false
if (typeof window !== 'undefined') {
    window.addEventListener('keydown', e => { if (e.key === 'Shift') reShiftHeld = true }, true)
    window.addEventListener('keyup', e => { if (e.key === 'Shift') reShiftHeld = false }, true)
    window.addEventListener('blur', () => { reShiftHeld = false })
}

const isZip = async file => {
    const arr = new Uint8Array(await file.slice(0, 4).arrayBuffer())
    return arr[0] === 0x50 && arr[1] === 0x4b && arr[2] === 0x03 && arr[3] === 0x04
}

// [REword patch 2026-08-29] PDF 适配 Phase 1：恢复 isPDF 嗅探
// 原 foliate-js view.js:15-20 的实现，检测 PDF 魔术字 %PDF-
const isPDF = async file => {
    const arr = new Uint8Array(await file.slice(0, 5).arrayBuffer())
    return arr[0] === 0x25
        && arr[1] === 0x50 && arr[2] === 0x44 && arr[3] === 0x46
        && arr[4] === 0x2d
}

const isCBZ = ({ name, type }) =>
    type === 'application/vnd.comicbook+zip' || name.endsWith('.cbz')

const isFB2 = ({ name, type }) =>
    type === 'application/x-fictionbook+xml' || name.endsWith('.fb2')

const isFBZ = ({ name, type }) =>
    type === 'application/x-zip-compressed-fb2'
    || name.endsWith('.fb2.zip') || name.endsWith('.fbz')

const makeZipLoader = async file => {
    // [REword] 2026-08-23 问题1修复：EPUB 的 nav/ncx/OPF 可能是 GBK 编码，
    // 官方 TextWriter 固定 UTF-8 会解出乱码目录 → 改用 blob + decodeText 自动探测。
    const { configure, ZipReader, BlobReader, BlobWriter } =
        await import('./vendor/zip.js')
    configure({ useWebWorkers: false })
    const reader = new ZipReader(new BlobReader(file))
    const entries = await reader.getEntries()
    const map = new Map(entries.map(entry => [entry.filename, entry]))
    const load = f => (name, ...args) =>
        map.has(name) ? f(map.get(name), ...args) : null
    const loadText = load(async entry => {
        const blob = await entry.getData(new BlobWriter())
        const buf = new Uint8Array(await blob.arrayBuffer())
        return decodeText(buf)
    })
    const loadBlob = load((entry, type) => entry.getData(new BlobWriter(type)))
    const getSize = name => map.get(name)?.uncompressedSize ?? 0
    return { entries, loadText, loadBlob, getSize }
}

const getFileEntries = async entry => entry.isFile ? entry
    : (await Promise.all(Array.from(
        await new Promise((resolve, reject) => entry.createReader()
            .readEntries(entries => resolve(entries), error => reject(error))),
        getFileEntries))).flat()

const makeDirectoryLoader = async entry => {
    const entries = await getFileEntries(entry)
    const files = await Promise.all(
        entries.map(entry => new Promise((resolve, reject) =>
            entry.file(file => resolve([file, entry.fullPath]),
                error => reject(error)))))
    const map = new Map(files.map(([file, path]) =>
        [path.replace(entry.fullPath + '/', ''), file]))
    // [REword] 2026-08-23 问题1修复：同 makeZipLoader，目录模式也走探测解码
    const getBuffer = name => map.get(name)?.arrayBuffer() ?? null
    const loadText = async name => {
        const buf = await getBuffer(name)
        return buf ? decodeText(new Uint8Array(buf)) : null
    }
    const loadBlob = name => map.get(name)
    const getSize = name => map.get(name)?.size ?? 0
    return { loadText, loadBlob, getSize }
}

export class ResponseError extends Error {}
export class NotFoundError extends Error {}
export class UnsupportedTypeError extends Error {}

const fetchFile = async url => {
    const res = await fetch(url)
    if (!res.ok) throw new ResponseError(
        `${res.status} ${res.statusText}`, { cause: res })
    return new File([await res.blob()], new URL(res.url).pathname)
}

export const makeBook = async file => {
    if (typeof file === 'string') file = await fetchFile(file)
    let book
    if (file.isDirectory) {
        const loader = await makeDirectoryLoader(file)
        const { EPUB } = await import('./epub.js')
        book = await new EPUB(loader).init()
    }
    else if (!file.size) throw new NotFoundError('File not found')
    else if (await isZip(file)) {
        const loader = await makeZipLoader(file)
        if (isCBZ(file)) {
            const { makeComicBook } = await import('./comic-book.js')
            book = makeComicBook(loader, file)
        }
        else if (isFBZ(file)) {
            const { makeFB2 } = await import('./fb2.js')
            const { entries } = loader
            const entry = entries.find(entry => entry.filename.endsWith('.fb2'))
            const blob = await loader.loadBlob((entry ?? entries[0]).filename)
            book = await makeFB2(blob)
        }
        else {
            const { EPUB } = await import('./epub.js')
            book = await new EPUB(loader).init()
        }
    }
    // [REword patch 2026-08-29] PDF 适配 Phase 1：恢复 PDF 分支
    // 原 foliate-js view.js:108-111 的实现，按 PDF 魔术字嗅探后调 makePDF
    else if (await isPDF(file)) {
        const { makePDF } = await import('./pdf.js')
        book = await makePDF(file)
    }

    else {
        const { isMOBI, MOBI } = await import('./mobi.js')
        if (await isMOBI(file)) {
            const fflate = await import('./vendor/fflate.js')
            book = await new MOBI({ unzlib: fflate.unzlibSync }).open(file)
        }
        else if (isFB2(file)) {
            const { makeFB2 } = await import('./fb2.js')
            book = await makeFB2(file)
        }
    }
    if (!book) throw new UnsupportedTypeError('File type not supported')
    return book
}

class CursorAutohider {
    #timeout
    #el
    #check
    #state
    constructor(el, check, state = {}) {
        this.#el = el
        this.#check = check
        this.#state = state
        if (this.#state.hidden) this.hide()
        this.#el.addEventListener('mousemove', ({ screenX, screenY }) => {
            // check if it actually moved
            if (screenX === this.#state.x && screenY === this.#state.y) return
            this.#state.x = screenX, this.#state.y = screenY
            this.show()
            if (this.#timeout) clearTimeout(this.#timeout)
            if (check()) this.#timeout = setTimeout(this.hide.bind(this), 1000)
        }, false)
    }
    cloneFor(el) {
        return new CursorAutohider(el, this.#check, this.#state)
    }
    #hasSelection() {
        const selection = this.#el.ownerDocument?.getSelection()
        return selection ? !selection.isCollapsed : false
    }
    hide() {
        // The pointer is what the reader aims a selection with, so leave it
        // alone while one stands: a paused drag, or a double-click word
        // select (which fires no mousemove at all), would otherwise blank it.
        if (this.#hasSelection()) return
        this.#el.style.cursor = 'none'
        this.#state.hidden = true
    }
    show() {
        this.#el.style.removeProperty('cursor')
        this.#state.hidden = false
    }
}

class History extends EventTarget {
    #arr = []
    #index = -1
    pushState(x) {
        const last = this.#arr[this.#index]
        if (last === x || last?.fraction && last.fraction === x.fraction) return
        this.#arr[++this.#index] = x
        this.#arr.length = this.#index + 1
        this.dispatchEvent(new Event('index-change'))
    }
    replaceState(x) {
        const index = this.#index
        this.#arr[index] = x
    }
    back() {
        const index = this.#index
        if (index <= 0) return
        const detail = { state: this.#arr[index - 1] }
        this.#index = index - 1
        this.dispatchEvent(new CustomEvent('popstate', { detail }))
        this.dispatchEvent(new Event('index-change'))
    }
    forward() {
        const index = this.#index
        if (index >= this.#arr.length - 1) return
        const detail = { state: this.#arr[index + 1] }
        this.#index = index + 1
        this.dispatchEvent(new CustomEvent('popstate', { detail }))
        this.dispatchEvent(new Event('index-change'))
    }
    get canGoBack() {
        return this.#index > 0
    }
    get canGoForward() {
        return this.#index < this.#arr.length - 1
    }
    clear() {
        this.#arr = []
        this.#index = -1
    }
}

const languageInfo = lang => {
    if (!lang) return {}
    try {
        const canonical = Intl.getCanonicalLocales(lang)[0]
        const locale = new Intl.Locale(canonical)
        const isCJK = ['zh', 'ja', 'kr'].includes(locale.language)
        const direction = (locale.getTextInfo?.() ?? locale.textInfo)?.direction
        return { canonical, locale, isCJK, direction }
    } catch (e) {
        console.warn(e)
        return {}
    }
}

export class View extends HTMLElement {
    #root = this.attachShadow({ mode: 'open' })
    #sectionProgress
    #tocProgress
    #pageProgress
    #cfiProgress
    #searchResults = new Map()
    #cursorAutohider = new CursorAutohider(this, () =>
        this.hasAttribute('autohide-cursor'))
    isFixedLayout = false
    lastLocation
    history = new History()
    constructor() {
        super()
        this.history.addEventListener('popstate', ({ detail }) => {
            const resolved = this.resolveNavigation(detail.state)
            this.renderer.goTo(resolved)
        })
    }
    async open(book) {
        if (typeof book === 'string'
        || typeof book.arrayBuffer === 'function'
        || book.isDirectory) book = await makeBook(book)
        this.book = book
        this.language = languageInfo(book.metadata?.language)

        if (book.splitTOCHref && book.getTOCFragment) {
            const ids = book.sections.map(s => s.id)
            this.#sectionProgress = new SectionProgress(book.sections, 1500, 1600)
            const splitHref = book.splitTOCHref.bind(book)
            const getFragment = book.getTOCFragment.bind(book)
            this.#tocProgress = new TOCProgress()
            await this.#tocProgress.init({
                toc: book.toc ?? [], ids, splitHref, getFragment })
            this.#pageProgress = new TOCProgress()
            await this.#pageProgress.init({
                toc: book.pageList ?? [], ids, splitHref, getFragment })
        }
        this.#cfiProgress = new PageProgress(book, this.resolveNavigation.bind(this))

        this.isFixedLayout = this.book.rendition?.layout === 'pre-paginated'
        if (this.isFixedLayout) {
            await import('./fixed-layout.js')
            this.renderer = document.createElement('reword-foliate-fxl')
        } else {
            await import('./paginator.js')
            this.renderer = document.createElement('reword-foliate-paginator')
        }
        this.renderer.setAttribute('exportparts', 'head,foot,filter,container')
        this.renderer.addEventListener('load', e => this.#onLoad(e.detail))
        this.renderer.addEventListener('relocate', e => this.#onRelocate(e.detail))
        this.renderer.addEventListener('create-overlayer', e =>
            e.detail.attach(this.#createOverlayer(e.detail)))
        this.renderer.open(book)
        this.#root.append(this.renderer)

        if (book.sections.some(section => section.mediaOverlay)) {
            const activeClass = book.media.activeClass
            const playbackActiveClass = book.media.playbackActiveClass
            this.mediaOverlay = book.getMediaOverlay()
            let lastActive
            this.mediaOverlay.addEventListener('highlight', e => {
                const resolved = this.resolveNavigation(e.detail.text)
                this.renderer.goTo(resolved)
                    .then(() => {
                        const { doc } = this.renderer.getContents()
                            .find(x => x.index = resolved.index)
                        const el = resolved.anchor(doc)
                        el.classList.add(activeClass)
                        if (playbackActiveClass) el.ownerDocument
                            .documentElement.classList.add(playbackActiveClass)
                        lastActive = new WeakRef(el)
                    })
            })
            this.mediaOverlay.addEventListener('unhighlight', () => {
                const el = lastActive?.deref()
                if (el) {
                    el.classList.remove(activeClass)
                    if (playbackActiveClass) el.ownerDocument
                        .documentElement.classList.remove(playbackActiveClass)
                }
            })
        }
    }
    close() {
        this.renderer?.destroy()
        this.renderer?.remove()
        this.#sectionProgress = null
        this.#tocProgress = null
        this.#pageProgress = null
        this.#cfiProgress = null
        this.#searchResults = new Map()
        this.lastLocation = null
        this.history.clear()
        this.tts = null
        this.mediaOverlay = null
    }
    goToTextStart() {
        return this.goTo(this.book.landmarks
            ?.find(m => m.type.includes('bodymatter') || m.type.includes('text'))
            ?.href ?? this.book.sections.findIndex(s => s.linear !== 'no'))
    }
    async init({ lastLocation, showTextStart }) {
        const resolved = lastLocation ? this.resolveNavigation(lastLocation) : null
        if (resolved) {
            await this.renderer.goTo(resolved)
            this.history.pushState(lastLocation)
        }
        else if (showTextStart) await this.goToTextStart()
        else {
            this.history.pushState(0)
            await this.next()
        }
    }
    #emit(name, detail, cancelable) {
        return this.dispatchEvent(new CustomEvent(name, { detail, cancelable }))
    }
    #onRelocate({ reason, range, index, fraction, size }) {
        const progress = this.#sectionProgress?.getProgress(index, fraction, size) ?? {}
        const tocItem = this.#tocProgress?.getProgress(index, range)
        const pageItem = this.#pageProgress?.getProgress(index, range)
        const cfi = this.getCFI(index, range)
        this.lastLocation = { ...progress, tocItem, pageItem, cfi, range }
        if (reason === 'snap' || reason === 'page' || reason === 'scroll')
            this.history.replaceState(cfi)
        this.#emit('relocate', this.lastLocation)
    }
    #onLoad({ doc, index }) {
        // set language and dir if not already set
        doc.documentElement.lang ||= this.language.canonical ?? ''
        if (!this.language.isCJK)
            doc.documentElement.dir ||= this.language.direction ?? ''

        this.#handleLinks(doc, index)
        this.#cursorAutohider.cloneFor(doc.documentElement)

        this.#emit('load', { doc, index })
    }
    #handleLinks(doc, index) {
        const { book } = this
        const section = book.sections[index]
        doc.addEventListener('click', e => {
            const a = e.target.closest('a[href]')
            if (!a) return
            e.preventDefault()
            const href_ = a.getAttribute('href')
            const href = section?.resolveHref?.(href_) ?? href_
            if (book?.isExternal?.(href))
                Promise.resolve(this.#emit('external-link', { a, href }, true))
                    .then(x => x ? globalThis.open(href, '_blank') : null)
                    .catch(e => console.error(e))
            else {
                let internalHref = href
                if (!book.resolveHref(href)) {
                    const hashIndex = href_.indexOf('#')
                    if (hashIndex >= 0) {
                        const hash = href_.slice(hashIndex)
                        internalHref = section?.resolveHref?.(hash) ?? href
                    }
                }
                Promise.resolve(this.#emit('link', { a, href: internalHref }, true))
                    .then(x => x ? this.goTo(internalHref) : null)
                    .catch(e => console.error(e))
            }
        })
    }
    async addAnnotation(annotation, remove) {
        const { value } = annotation
        // [REword patch 2026-09-09] PDF 双绘最终收口：阅读器实际加载的是本文件
        // （ReaderView import view-light.js，view.js 不在运行路径）。PDF 文本标注的
        // 视觉单一真源是自建覆盖层 PdfTextHlLayer；原生 Overlayer 坐标系与 PDF
        // 文本层（缩放 transform、碎片化 span）不匹配，画出来必然漂移。凡 PDF 书，
        // 非搜索、非删除语义的标注在此一律不画——ReaderView 三个入口守卫之外的
        // 任何未知旁路（补绘、撤销、改色改样式的隐藏调用链）也被兜住。
        if (this.book?.rewordPdf && !remove && !value.startsWith(SEARCH_PREFIX)) return
        if (value.startsWith(SEARCH_PREFIX)) {
            const cfi = value.replace(SEARCH_PREFIX, '')
            // [REword patch 2026-11-12] resolveNavigation 是「软失败」契约（解析不了返回
            // undefined），这里必须先判空再解构，否则会抛 destructure 错误刷控制台。
            const resolved = await this.resolveNavigation(cfi)
            if (!resolved) return
            const { index, anchor } = resolved
            const obj = this.#getOverlayer(index)
            if (obj) {
                const { overlayer, doc } = obj
                if (remove) {
                    overlayer.remove(value)
                    return
                }
                const range = doc ? anchor(doc) : anchor
                if (range) overlayer.add(value, range, Overlayer.outline)
            }
            return
        } else if (value.startsWith(NOTE_PREFIX)) {
            const cfi = value.replace(NOTE_PREFIX, '')
            const resolved = await this.resolveNavigation(cfi)
            if (!resolved) return
            const { index, anchor } = resolved
            const obj = this.#getOverlayer(index)
            if (obj) {
                const { overlayer, doc } = obj
                if (remove) {
                    overlayer.remove(value)
                    return
                }
                const range = doc ? anchor(doc) : anchor
                if (range) {
                    const draw = (func, opts) => overlayer.add(value, range, func, opts)
                    this.#emit('draw-annotation', { draw, annotation, doc, range })
                }
            }
            return
        }
        const resolved = await this.resolveNavigation(value)
        if (!resolved) return
        const { index, anchor } = resolved
        const obj = this.#getOverlayer(index)
        if (obj) {
            const { overlayer, doc } = obj
            overlayer.remove(value)
            if (!remove) {
                const range = doc ? anchor(doc) : anchor
                if (range) {
                    const draw = (func, opts) => overlayer.add(value, range, func, opts)
                    this.#emit('draw-annotation', { draw, annotation, doc, range })
                }
            }
        }
        const label = this.#tocProgress?.getProgress(index)?.label ?? ''
        return { index, label }
    }
    deleteAnnotation(annotation) {
        return this.addAnnotation(annotation, true)
    }
    #getOverlayer(index) {
        return this.renderer.getContents()
            .find(x => x.index === index && x.overlayer)
    }
    #createOverlayer({ doc, index }) {
        const overlayer = new Overlayer(doc)
        doc.addEventListener('click', e => {
            const [value, range, rect] = overlayer.hitTest(e)
            if (value && !value.startsWith(SEARCH_PREFIX)) {
                this.#emit('show-annotation', { value, index, range, rect })
            }
        }, false)

        let lastHitTestTime = 0
        // [REword patch 2026-12-08] 200 → 80。原值只为光标切换服务，200ms 够用；
        // Shift 悬浮预览要跟手，hitTest 只是一次 rect 线性扫描，80ms 无压力。
        const THROTTLE_MS = 80
        const isAndroid = /Android/i.test(navigator.userAgent)
        // 悬浮去重：同一段高亮内连续移动不重复派发，否则卡片会反复重定位。
        let lastHoverValue = null
        const shiftOn = e => e.shiftKey || reShiftHeld

        doc.addEventListener('mousemove', (e) => {
            if (isAndroid) return
            const now = performance.now()
            if (now - lastHitTestTime < THROTTLE_MS) return
            lastHitTestTime = now
            const [value, range, rect] = overlayer.hitTest(e)
            if (value && !value.startsWith(SEARCH_PREFIX)) {
                doc.body.style.cursor = 'pointer'
                // Shift + 按住左键 = 正在扩选区，不是要看批注（用 buttons 判，
                // 不用「存在非折叠选区」—— 用户划词查词残留的选区会让预览永远不弹）
                if (shiftOn(e) && e.buttons === 1) {
                    if (lastHoverValue) {
                        lastHoverValue = null
                        this.#emit('hover-annotation-end', { index })
                    }
                } else if (shiftOn(e) && value !== lastHoverValue) {
                    lastHoverValue = value
                    this.#emit('hover-annotation', { value, index, range, rect })
                } else if (!shiftOn(e) && lastHoverValue && value !== lastHoverValue) {
                    // 松手后（Shift 已不按）指针溜到**另一条**高亮上：
                    // 这张卡已经不指向指针所在处了，收掉比挂在原地更不容易误读。
                    lastHoverValue = null
                    this.#emit('hover-annotation-end', { index })
                }
            } else {
                doc.body.style.cursor = ''
                if (lastHoverValue) {
                    lastHoverValue = null
                    this.#emit('hover-annotation-end', { index })
                }
            }
        })

        // 指针离开 iframe（移到父文档 / 批注卡上）→ 收起。
        // 父文档侧再延迟 240ms，卡片 mouseenter 能取消 —— 避免「想点卡片却先消失」。
        doc.documentElement.addEventListener('mouseleave', () => {
            if (!lastHoverValue) return
            lastHoverValue = null
            this.#emit('hover-annotation-end', { index })
        })

        // 松开 Shift **不收起**（2026-12-08 手感改造）：
        // Shift 只是「打开预览」的开关，弹出之后由指针位置决定去留 ——
        // 用户松手想点卡片、或者只是换气，窗口都不该消失。
        // 这里仍要维护 reShiftHeld，因为跨 iframe 时 event.shiftKey 未必同步。
        doc.addEventListener('keyup', (e) => {
            if (e.key !== 'Shift') return
            reShiftHeld = false
        })
        doc.addEventListener('keydown', (e) => {
            if (e.key === 'Shift') reShiftHeld = true
        })

        const list = this.#searchResults.get(index)
        if (list) for (const item of list) this.addAnnotation(item)

        this.#emit('create-overlay', { index })
        return overlayer
    }
    async showAnnotation(annotation) {
        const { value } = annotation
        const resolved = await this.goTo(value)
        if (resolved) {
            const { index, anchor } = resolved
            const { doc } =  this.#getOverlayer(index)
            const range = anchor(doc)
            this.#emit('show-annotation', { value, index, range })
        }
    }
    getCFI(index, range) {
        const baseCFI = this.book.sections[index].cfi ?? CFI.fake.fromIndex(index)
        if (!range) return baseCFI
        return CFI.joinIndir(baseCFI, CFI.fromRange(range))
    }
    resolveCFI(cfi) {
        // [REword patch 2026-11-12] book 还没挂上时（open() 里 await makeBook 解析期间），
        // 解析 CFI 必然失败：以前这里抛 TypeError，被 resolveNavigation 的 catch 吞掉后
        // 每条批注刷 2 行红色 console.error，再被 addAnnotation 解构 undefined 抛第二次。
        // 直接返回空，让调用方静默跳过；书解析完 create-overlay 会补绘，不会丢标注。
        if (!this.book) return
        if (this.book.resolveCFI)
            return this.book.resolveCFI(cfi)
        else {
            const parts = CFI.parse(cfi)
            const index = CFI.fake.toIndex((parts.parent ?? parts).shift())
            const anchor = doc => CFI.toRange(doc, parts)
            return { index, anchor }
        }
    }
    resolveNavigation(target) {
        try {
            if (typeof target === 'number') return { index: target }
            if (typeof target.fraction === 'number') {
                const [index, anchor] = this.#sectionProgress.getSection(target.fraction)
                return { index, anchor }
            }
            if (CFI.isCFI.test(target)) return this.resolveCFI(target)
            return this.book.resolveHref(target)
        } catch (e) {
            console.error(e)
            console.error(`Could not resolve target ${target}`)
        }
    }
    async goTo(target) {
        const resolved = this.resolveNavigation(target)
        try {
            await this.renderer.goTo(resolved)
            this.history.pushState(target)
            return resolved
        } catch(e) {
            console.error(e)
            console.error(`Could not go to ${target}`)
        }
    }
    async goToFraction(frac) {
        const [index, anchor] = this.#sectionProgress.getSection(frac)
        await this.renderer.goTo({ index, anchor })
        this.history.pushState({ fraction: frac })
    }
    async select(target) {
        try {
            const obj = await this.resolveNavigation(target)
            await this.renderer.goTo({ ...obj, select: true })
            this.history.pushState(target)
        } catch(e) {
            console.error(e)
            console.error(`Could not go to ${target}`)
        }
    }
    deselect() {
        for (const { doc } of this.renderer.getContents())
            doc.defaultView.getSelection().removeAllRanges()
    }
    getSectionFractions() {
        return (this.#sectionProgress?.sectionFractions ?? [])
            .map(x => x + Number.EPSILON)
    }
    getProgressOf(index, range) {
        const tocItem = this.#tocProgress?.getProgress(index, range)
        const pageItem = this.#pageProgress?.getProgress(index, range)
        return { tocItem, pageItem }
    }
    async getCFIProgress(cfi) {
        const progress = await this.#cfiProgress?.getProgress(cfi)
        if (!progress || progress.index === -1) return null
        return this.#sectionProgress?.getProgress(progress.index, progress.fraction)
    }
    async getTOCItemOf(target) {
        try {
            const { index, anchor } = await this.resolveNavigation(target)
            const doc = await this.book.sections[index].createDocument()
            const frag = anchor(doc)
            const isRange = frag instanceof Range
            const range = isRange ? frag : doc.createRange()
            if (!isRange) range.selectNodeContents(frag)
            return this.#tocProgress?.getProgress(index, range)
        } catch(e) {
            console.error(e)
            console.error(`Could not get ${target}`)
        }
    }
    async prev(distance) {
        await this.renderer.prev(distance)
    }
    async next(distance) {
        await this.renderer.next(distance)
    }
    async pan(dx, dy) {
        await this.renderer.pan(dx, dy)
    }
    isOverflowX() {
        return this.renderer.isOverflowX
    }
    isOverflowY() {
        return this.renderer.isOverflowY
    }
    goLeft() {
        // REword P2 (2026-09-29)：当前节方向优先（paginator 含 RTL 内容检测结果）；
        // 方向未计算（开书瞬间）回退 book.dir 元数据。与 view.js 保持同步（本文件为打包实际引用副本）。
        const rendererRtl = this.renderer?.rtl
        const isRtl = typeof rendererRtl === 'boolean' ? rendererRtl : this.book.dir === 'rtl'
        return isRtl ? this.next() : this.prev()
    }
    goRight() {
        const rendererRtl = this.renderer?.rtl
        const isRtl = typeof rendererRtl === 'boolean' ? rendererRtl : this.book.dir === 'rtl'
        return isRtl ? this.prev() : this.next()
    }
    // A matcher result carries a primary `range` (nav/excerpt anchor) and, for
    // nearby-words, per-word `subRanges` to highlight each matched word.
    #toSearchMatch(index, { range, excerpt, subRanges }) {
        const cfi = this.getCFI(index, range)
        if (subRanges?.length)
            return { cfi, cfis: subRanges.map(r => this.getCFI(index, r)), excerpt }
        return { cfi, excerpt }
    }
    async * #searchSection(matcher, query, index) {
        const doc = await this.book.sections[index].createDocument()
        for (const match of matcher(doc, query))
            yield this.#toSearchMatch(index, match)
    }
    async * #searchBook(matcher, query) {
        const { sections } = this.book
        for (const [index, { createDocument }] of sections.entries()) {
            if (!createDocument) continue
            const doc = await createDocument()
            const subitems = Array.from(matcher(doc, query), match => this.#toSearchMatch(index, match))
            const progress = (index + 1) / sections.length
            yield { progress }
            if (subitems.length) yield { index, subitems }
        }
    }
    async * search(opts) {
        this.clearSearch()
        const { searchMatcher } = await import('./search.js')
        const { sections } = this.book
        const { query, index, results } = opts
        const matcher = searchMatcher(textWalker,
            { defaultLocale: this.language, ...opts })

        const iter = results?.length
            ? (async function* () {
                for (const result of results) {
                    if (result.subitems) {
                        const progress = (result.index + 1) / sections.length
                        yield { progress }
                        yield { index: result.index, subitems: result.subitems }
                    } else {
                        yield { cfi: result.cfi, cfis: result.cfis, excerpt: result.excerpt }
                    }
                }
            })()
            : index != null
                ? this.#searchSection(matcher, query, index)
                : this.#searchBook(matcher, query)

        const list = []
        const seen = new Set()
        this.#searchResults.set(index, list)
        // Add one annotation per unique CFI (a nearby-words match carries several
        // via `cfis`); dedupe so overlapping CFIs don't collide in #searchResults.
        const addHighlights = (cfis, sink, sinkSeen) => {
            for (const cfi of cfis) {
                if (sinkSeen.has(cfi)) continue
                sinkSeen.add(cfi)
                const item = { value: SEARCH_PREFIX + cfi }
                sink.push(item)
                this.addAnnotation(item)
            }
        }

        for await (const result of iter) {
            if (result.subitems){
                const sectionList = []
                const sectionSeen = new Set()
                for (const item of result.subitems)
                    addHighlights(item.cfis ?? [item.cfi], sectionList, sectionSeen)
                this.#searchResults.set(result.index, sectionList)
                yield {
                    index: result.index,
                    label: this.#tocProgress?.getProgress(result.index)?.label ?? '',
                    subitems: result.subitems,
                }
            }
            else {
                if (result.cfi) addHighlights(result.cfis ?? [result.cfi], list, seen)
                yield result
            }
        }
        yield 'done'
    }
    clearSearch() {
        for (const list of this.#searchResults.values())
            for (const item of list) this.deleteAnnotation(item)
        this.#searchResults.clear()
    }
    async initTTS(granularity = 'word', nodeFilter, highlighter) {
        const contents = this.renderer.getContents()
        const primaryIndex = this.renderer.primaryIndex
        const primary = contents.find(x => x.index === primaryIndex) ?? contents[0]
        const doc = primary?.doc
        if (!doc) return
        if (this.tts && this.tts.doc === doc) return
        const { TTS } = await import('./tts.js')
        this.tts = new TTS(doc, textWalker, nodeFilter, highlighter || (range =>
            this.renderer.scrollToAnchor(range, true)), granularity)
    }
    startMediaOverlay() {
        const contents = this.renderer.getContents()
        const primaryIndex = this.renderer.primaryIndex
        const primary = contents.find(x => x.index === primaryIndex) ?? contents[0]
        const { index } = primary ?? {}
        return this.mediaOverlay.start(index)
    }
}

customElements.define('reword-foliate-view', View)
