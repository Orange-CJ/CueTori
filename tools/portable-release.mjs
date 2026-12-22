// Pure checks shared by the portable builder, the standalone stager and regression tests.
const number = '(?:0|[1-9][0-9]*)'
const versionPattern = new RegExp('^' + [number, number, number].join('\\.') +
  '(?:-(?:alpha|beta|rc)\\.' + number + ')?$')

export function portableVersion(pkg, lock) {
  const version = pkg.version
  if (typeof version !== 'string' || version.length > 64 || version !== version.trim() ||
      !versionPattern.test(version) || version === '0.0.0')
    throw Error('Expected a release version such as 0.1.0-beta.1 or 0.1.0 in package.json')
  if (lock.version !== version || lock.packages?.['']?.version !== version)
    throw Error('Version mismatch in package-lock.json')
  return version
}

// Inspect the ZIP before extraction. Windows may silently collapse duplicate members.
// Only directories implied by the staged files are allowed. Directory entries are optional.
export function checkZipMembers(listing, files) {
  const required = new Set()
  const folders = new Set()
  for (const key of files) {
    const path = 'CueTori/' + key
    required.add(path)
    for (let i = path.indexOf('/'); i !== -1; i = path.indexOf('/', i + 1))
      folders.add(path.slice(0, i))
  }
  for (const block of listing.trimEnd().split(/\r?\n\r?\n/u)) {
    const name = /^Path = (.+)$/mu.exec(block)?.[1]?.replaceAll('\\', '/')
    const folder = /^Folder = ([+-])$/mu.exec(block)?.[1]
    if (!name || !folder || !(folder === '+' ? folders : required).delete(name) ||
        !/^Encrypted = -$/mu.test(block))
      throw Error('Unexpected, duplicate or encrypted ZIP entry: ' + name)
  }
  if (required.size) throw Error('Missing ZIP entry: ' + required.values().next().value)
}
