import './vendor/foliate-js/view.js'
import { createTOCView } from './vendor/foliate-js/ui/tree.js'

const $ = sel => document.querySelector(sel)

const readerCSS = ({ spacing, justify, hyphenate }) => `
    @namespace epub "http://www.idpf.org/2007/ops";
    html { color-scheme: light dark; }
    @media (prefers-color-scheme: dark) {
        a:link { color: lightblue; }
    }
    p, li, blockquote, dd {
        line-height: ${spacing};
        text-align: ${justify ? 'justify' : 'start'};
        -webkit-hyphens: ${hyphenate ? 'auto' : 'manual'};
        hyphens: ${hyphenate ? 'auto' : 'manual'};
        -webkit-hyphenate-limit-before: 3;
        -webkit-hyphenate-limit-after: 2;
        -webkit-hyphenate-limit-lines: 2;
        hanging-punctuation: allow-end last;
        widows: 2;
    }
    [align="left"]    { text-align: left; }
    [align="right"]   { text-align: right; }
    [align="center"]  { text-align: center; }
    [align="justify"] { text-align: justify; }
    pre { white-space: pre-wrap !important; }
    aside[epub|type~="endnote"],
    aside[epub|type~="footnote"],
    aside[epub|type~="note"],
    aside[epub|type~="rearnote"] { display: none; }
`

const percentFormat = new Intl.NumberFormat('en', { style: 'percent' })
const listFormat = new Intl.ListFormat('en', { style: 'short', type: 'conjunction' })

const formatLanguageMap = x => {
    if (!x) return ''
    if (typeof x === 'string') return x
    const keys = Object.keys(x)
    return x[keys[0]]
}
const formatOneContributor = c => typeof c === 'string' ? c : formatLanguageMap(c?.name)
const formatContributor = c => Array.isArray(c)
    ? listFormat.format(c.map(formatOneContributor))
    : formatOneContributor(c)

class Reader {
    #tocView = null
    style = { spacing: 1.5, justify: true, hyphenate: true }

    async open(file) {
        if (typeof tts !== 'undefined') tts.stop()
        this.view?.close?.()
        $('#view-container').innerHTML = ''

        const view = document.createElement('foliate-view')
        $('#view-container').append(view)
        this.view = view

        try {
            await view.open(file)
        } catch (err) {
            console.error(err)
            showError(`Unable to open file: ${err.message || err}`)
            view.remove()
            this.view = null
            throw err
        }

        view.addEventListener('load', this.#onLoad.bind(this))
        view.addEventListener('relocate', this.#onRelocate.bind(this))

        const { book } = view
        book.transformTarget?.addEventListener('data', ({ detail }) => {
            detail.data = Promise.resolve(detail.data).catch(e => {
                console.error(new Error(`Failed to load ${detail.name}`, { cause: e }))
                return ''
            })
        })
        view.renderer.setStyles?.(readerCSS(this.style))
        view.renderer.setAttribute('flow', $('input[name="flow"]:checked').value)
        view.renderer.next()

        $('#drop-zone').hidden = true
        $('#viewer').hidden = false
        $('#sidebar').hidden = false

        const title = formatLanguageMap(book.metadata?.title) || 'Untitled'
        document.title = title
        $('#title').textContent = title
        $('#author').textContent = formatContributor(book.metadata?.author) || ''

        const coverImg = $('#cover')
        coverImg.hidden = true
        try {
            const blob = await book.getCover?.()
            if (blob) {
                coverImg.src = URL.createObjectURL(blob)
                coverImg.hidden = false
            }
        } catch (e) { /* no cover */ }

        const tocContainer = $('#toc')
        tocContainer.innerHTML = ''
        if (book.toc?.length) {
            this.#tocView = createTOCView(book.toc, href => {
                view.goTo(href).catch(e => console.error(e))
                this.closeSidebar()
            })
            tocContainer.append(this.#tocView.element)
        }

        const slider = $('#progress')
        const tickMarks = $('#tick-marks')
        tickMarks.innerHTML = ''
        slider.dir = book.dir || 'ltr'
        for (const fraction of view.getSectionFractions()) {
            const opt = document.createElement('option')
            opt.value = fraction
            tickMarks.append(opt)
        }
    }

    closeSidebar() {
        $('#sidebar').classList.remove('show')
        $('#dim-overlay').classList.remove('show')
    }
    openSidebar() {
        $('#sidebar').classList.add('show')
        $('#dim-overlay').classList.add('show')
    }

    #onLoad({ detail: { doc } }) {
        doc.addEventListener('keydown', handleKeydown)
    }
    #onRelocate({ detail }) {
        const { fraction, location, tocItem, pageItem } = detail
        const percent = percentFormat.format(fraction)
        const loc = pageItem ? `Page ${pageItem.label}` : `Loc ${location.current}`
        const slider = $('#progress')
        slider.value = fraction
        $('#status').textContent = `${percent} · ${loc}`
        if (tocItem?.href) this.#tocView?.setCurrentHref?.(tocItem.href)
    }
}

let reader = null

function handleKeydown(e) {
    if (!reader?.view) return
    const k = e.key
    if (k === 'ArrowLeft' || k === 'h') reader.view.goLeft()
    else if (k === 'ArrowRight' || k === 'l') reader.view.goRight()
    else if (k === 'Escape') reader.closeSidebar()
    else if (k === ' ' && e.target === document.body) {
        e.preventDefault()
        tts.toggle()
    }
}

/* ---- Text-to-speech ---- */

const HIGHLIGHT_STYLE = 'background-color: rgba(255,220,0,0.45); box-shadow: 0 0 0 2px rgba(255,220,0,0.45);'

class TTS {
    #state = 'idle' // idle | playing | paused
    #paragraphs = []
    #index = 0
    #currentEl = null
    #pendingAdvance = null

    setVoice(v) { this.voice = v }
    setRate(r) { this.rate = r }

    toggle() {
        if (this.#state === 'playing') this.pause()
        else this.play()
    }

    play() {
        if (!reader?.view) return
        if (this.#state === 'paused') {
            speechSynthesis.resume()
            this.#state = 'playing'
            this.#updateUI()
            return
        }
        if (this.#state === 'idle') {
            this.#loadParagraphs()
            if (!this.#paragraphs.length) {
                showError('Nothing to read on this page')
                return
            }
            this.#state = 'playing'
            this.#speakCurrent()
            this.#updateUI()
        }
    }

    pause() {
        if (this.#state !== 'playing') return
        speechSynthesis.pause()
        this.#state = 'paused'
        this.#updateUI()
    }

    stop() {
        speechSynthesis.cancel()
        if (this.#pendingAdvance) {
            clearTimeout(this.#pendingAdvance.timer)
            reader?.view?.removeEventListener('load', this.#pendingAdvance.handler)
            this.#pendingAdvance = null
        }
        this.#clearHighlight()
        this.#paragraphs = []
        this.#index = 0
        this.#state = 'idle'
        this.#updateUI()
    }

    #loadParagraphs() {
        const contents = reader.view.renderer.getContents?.()
        if (!contents?.length) return
        const { doc } = contents[0]
        if (!doc) return
        const sel = 'p, li, blockquote, dd, h1, h2, h3, h4, h5, h6, pre'
        this.#paragraphs = Array.from(doc.querySelectorAll(sel))
            .filter(el => el.textContent.trim().length > 1)
            .filter(el => !el.closest('[hidden], [aria-hidden="true"]'))
        this.#index = 0
    }

    #speakCurrent() {
        if (this.#state !== 'playing') return
        if (this.#index >= this.#paragraphs.length) {
            this.#advanceSection()
            return
        }
        const el = this.#paragraphs[this.#index]
        const text = el.textContent.trim()
        if (!text) {
            this.#index++
            this.#speakCurrent()
            return
        }
        this.#highlight(el)
        const utter = new SpeechSynthesisUtterance(text)
        if (this.voice) utter.voice = this.voice
        utter.rate = this.rate || 1
        utter.onend = () => {
            if (this.#state !== 'playing') return
            this.#index++
            this.#speakCurrent()
        }
        utter.onerror = e => {
            if (e.error === 'canceled' || e.error === 'interrupted') return
            console.warn('TTS error', e)
            this.#index++
            if (this.#state === 'playing') this.#speakCurrent()
        }
        speechSynthesis.speak(utter)
    }

    #advanceSection() {
        if (this.#pendingAdvance) return
        const view = reader.view
        const handler = () => {
            if (!this.#pendingAdvance) return
            clearTimeout(this.#pendingAdvance.timer)
            view.removeEventListener('load', handler)
            this.#pendingAdvance = null
            setTimeout(() => {
                if (this.#state !== 'playing') return
                this.#loadParagraphs()
                if (this.#paragraphs.length) this.#speakCurrent()
                else this.stop()
            }, 150)
        }
        const timer = setTimeout(() => {
            view.removeEventListener('load', handler)
            this.#pendingAdvance = null
            this.stop()
        }, 3000)
        this.#pendingAdvance = { handler, timer }
        view.addEventListener('load', handler)
        view.goRight()
    }

    #highlight(el) {
        this.#clearHighlight()
        el.dataset.ttsPrevStyle = el.getAttribute('style') || ''
        el.setAttribute('style', (el.dataset.ttsPrevStyle ? el.dataset.ttsPrevStyle + ';' : '') + HIGHLIGHT_STYLE)
        try { el.scrollIntoView({ behavior: 'smooth', block: 'center' }) } catch {}
        this.#currentEl = el
    }

    #clearHighlight() {
        const el = this.#currentEl
        if (!el) return
        const prev = el.dataset.ttsPrevStyle
        if (prev) el.setAttribute('style', prev)
        else el.removeAttribute('style')
        delete el.dataset.ttsPrevStyle
        this.#currentEl = null
    }

    #updateUI() {
        const toggle = $('#tts-toggle')
        const stop = $('#tts-stop')
        if (this.#state === 'playing') {
            toggle.textContent = '⏸ Pause'
            toggle.classList.add('playing')
            stop.hidden = false
        } else if (this.#state === 'paused') {
            toggle.textContent = '▶ Resume'
            toggle.classList.remove('playing')
            stop.hidden = false
        } else {
            toggle.textContent = '▶ Read aloud'
            toggle.classList.remove('playing')
            stop.hidden = true
        }
    }
}

const tts = new TTS()

function populateVoices() {
    const voices = speechSynthesis.getVoices()
    const select = $('#tts-voice')
    const prev = select.value
    select.innerHTML = ''
    const prefLang = (document.documentElement.lang || navigator.language || 'en').slice(0, 2)
    const sorted = voices.slice().sort((a, b) => {
        const aPref = a.lang.startsWith(prefLang) ? 0 : 1
        const bPref = b.lang.startsWith(prefLang) ? 0 : 1
        return aPref - bPref || a.name.localeCompare(b.name)
    })
    for (const v of sorted) {
        const opt = document.createElement('option')
        opt.value = v.name
        opt.textContent = `${v.name} (${v.lang})${v.default ? ' — default' : ''}`
        select.append(opt)
    }
    if (prev && voices.some(v => v.name === prev)) select.value = prev
    else if (sorted[0]) select.value = sorted[0].name
    tts.setVoice(voices.find(v => v.name === select.value) || null)
}

if ('speechSynthesis' in window) {
    populateVoices()
    speechSynthesis.onvoiceschanged = populateVoices
} else {
    $('#tts-toggle').hidden = true
}

function showError(msg) {
    const toast = $('#error-toast')
    toast.textContent = msg
    toast.hidden = false
    setTimeout(() => { toast.hidden = true }, 4000)
}

async function openFile(file) {
    if (!reader) reader = new Reader()
    try {
        await reader.open(file)
    } catch (err) { /* already surfaced */ }
}

/* ---- Event wiring ---- */

$('#file-input').addEventListener('change', e => {
    const file = e.target.files[0]
    if (file) openFile(file)
})

$('#open-new').addEventListener('click', () => $('#file-input').click())

$('#sidebar-toggle').addEventListener('click', () => {
    if ($('#sidebar').classList.contains('show')) reader?.closeSidebar()
    else reader?.openSidebar()
})
$('#dim-overlay').addEventListener('click', () => reader?.closeSidebar())

$('#prev').addEventListener('click', () => reader?.view?.goLeft())
$('#next').addEventListener('click', () => reader?.view?.goRight())

$('#progress').addEventListener('input', e => {
    reader?.view?.goToFraction(parseFloat(e.target.value))
})

document.querySelectorAll('input[name="flow"]').forEach(radio => {
    radio.addEventListener('change', e => {
        reader?.view?.renderer?.setAttribute('flow', e.target.value)
    })
})

$('#dark-mode').addEventListener('change', e => {
    document.body.classList.toggle('dark', e.target.checked)
})

$('#tts-toggle').addEventListener('click', () => tts.toggle())
$('#tts-stop').addEventListener('click', () => tts.stop())
$('#tts-voice').addEventListener('change', e => {
    const v = speechSynthesis.getVoices().find(x => x.name === e.target.value)
    tts.setVoice(v || null)
})
$('#tts-rate').addEventListener('input', e => {
    const rate = parseFloat(e.target.value)
    tts.setRate(rate)
    $('#tts-rate-value').textContent = rate.toFixed(1) + 'x'
})
tts.setRate(1)

/* Stop speech if user navigates/unloads or loads a new book */
window.addEventListener('beforeunload', () => speechSynthesis.cancel())
if (window.matchMedia?.('(prefers-color-scheme: dark)').matches) {
    document.body.classList.add('dark')
    $('#dark-mode').checked = true
}

document.addEventListener('keydown', handleKeydown)

/* Drag & drop anywhere on page */
const dropZone = $('#drop-zone')
;['dragenter', 'dragover'].forEach(evt =>
    document.addEventListener(evt, e => {
        e.preventDefault()
        if (e.dataTransfer?.types?.includes('Files')) {
            dropZone.classList.add('dragover')
        }
    })
)
;['dragleave', 'drop'].forEach(evt =>
    document.addEventListener(evt, e => {
        e.preventDefault()
        if (evt === 'dragleave' && e.target !== document.documentElement) return
        dropZone.classList.remove('dragover')
    })
)
document.addEventListener('drop', e => {
    e.preventDefault()
    const file = e.dataTransfer?.files?.[0]
    if (file) openFile(file)
})

/* Support ?url=... for loading a remote ebook */
const params = new URLSearchParams(location.search)
const urlParam = params.get('url')
if (urlParam) openFile(urlParam)
