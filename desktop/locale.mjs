import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { localPathParts } from '../server/config-source.mjs'

let language = 'zh-CN'
let file

/** @param {string} zh @param {string} en */
export function t(zh, en) {
  return language === 'en' ? en : zh
}

// Never follow junctions into a live profile or a network share.
export function checkLocalDirectory(dir) {
  const parts = localPathParts(dir)
  if (!parts) throw Error('Expected a local desktop directory')
  for (const part of parts) {
    const info = lstatSync(part, { throwIfNoEntry: false })
    if (!info) break
    if (!info.isDirectory()) throw Error('Expected a local desktop directory without links')
  }
}

export function initLocale(dir) {
  language = 'zh-CN'
  file = undefined
  try {
    checkLocalDirectory(dir)
    const target = join(dir, 'ui-language.local.txt')
    const info = lstatSync(target, { throwIfNoEntry: false })
    if (info && (!info.isFile() || info.nlink !== 1 || info.size > 8)) throw Error('Invalid locale file')
    if (info && readFileSync(target, 'utf8').trim() === 'en') language = 'en'
    file = target
  } catch (error) {
    console.warn('locale.read', String(error))
  }
}

export function bindLocale(view, page, onChange) {
  // The renderer reads once on mount and saves before a possible immediate relaunch.
  view.ipc.on('desktop:locale', (event, next) => {
    if (event.sender !== view || event.senderFrame !== view.mainFrame || event.senderFrame.url !== page) {
      event.returnValue = false
      return
    }
    if (next === undefined) {
      event.returnValue = language
      return
    }
    if (next !== 'zh-CN' && next !== 'en') {
      event.returnValue = false
      return
    }
    language = next
    let saved = false
    try {
      onChange?.()
      if (file) {
        const temp = file + '.' + randomUUID() + '.tmp'
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(temp, language, { flag: 'wx' })
        try {
          renameSync(temp, file)
          saved = true
        } finally {
          if (!saved) unlinkSync(temp)
        }
      }
    } catch (error) {
      console.warn('locale.save', String(error))
    }
    event.returnValue = saved
  })
}
