#!/usr/bin/env node

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)

function fail(message, code = 1) {
  console.error(`[ERROR] ${message}`)
  process.exit(code)
}

function takeOption(name, fallback) {
  const equal = argv.find(arg => arg.startsWith(`${name}=`))
  if (equal) return equal.slice(name.length + 1)
  const index = argv.indexOf(name)
  if (index === -1) return fallback
  const value = argv[index + 1]
  if (!value || value.startsWith('--')) fail(`${name} requires a value`)
  return value
}

if (argv.includes('--help') || argv.includes('-h')) {
  console.log(`Usage: node scripts/install-local.mjs [options]

Options:
  --profile web|desktop|all  Target profile(s); default: all existing profiles
  --dsh <path>               DSH CLI path; default: dsh from PATH
  --dsh-home <path>          DSH home; default: DSH_HOME or ~/.dsh
  --keep-tgz                 Keep the generated archive after installation
  --no-restart               Do not quit or relaunch the desktop host automatically
  --allow-running            Install without stopping a running host (not recommended)
  --help                     Show this help

Flow: npm pack -> dsh plugin add <tgz> -> verify dependency, bundle and node_modules.`)
  process.exit(0)
}

const requestedProfile = takeOption('--profile', 'all')
if (!['web', 'desktop', 'all'].includes(requestedProfile)) fail('--profile must be web, desktop, or all')

const dshHome = path.resolve(takeOption('--dsh-home', process.env.DSH_HOME || path.join(os.homedir(), '.dsh')))
const explicitDsh = takeOption('--dsh', process.env.DSH_INSTALL_CLI || '')
const keepTgz = argv.includes('--keep-tgz')
const noRestart = argv.includes('--no-restart')
const allowRunning = argv.includes('--allow-running')

function profileDir(profile) {
  return path.join(dshHome, 'profiles', profile)
}

function existingProfiles() {
  const candidates = requestedProfile === 'all' ? ['web', 'desktop'] : [requestedProfile]
  return candidates.filter(profile => fs.existsSync(path.join(profileDir(profile), 'package.json')))
}

function commandExists(command) {
  const probe = process.platform === 'win32'
    ? spawnSync('where', [command], { encoding: 'utf8', windowsHide: true })
    : spawnSync('sh', ['-lc', `command -v ${JSON.stringify(command)}`], { encoding: 'utf8' })
  return probe.status === 0
}

function resolveDshInvocation(profiles) {
  if (explicitDsh) {
    const full = path.resolve(explicitDsh)
    if (!fs.existsSync(full)) fail(`DSH CLI does not exist: ${full}`)
    if (process.platform === 'win32' && /\.cmd$/i.test(full)) return { command: full, prefix: [], shell: true }
    if (process.platform !== 'win32' && !fs.statSync(full).mode.toString(8).endsWith('755')) {
      return { command: 'sh', prefix: [full], shell: false }
    }
    return { command: full, prefix: [], shell: false }
  }
  if (process.platform === 'darwin' && profiles.includes('desktop')) {
    const bundled = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
    if (fs.existsSync(bundled)) return { command: 'sh', prefix: [bundled], shell: false }
  }
  if (commandExists('dsh')) return { command: 'dsh', prefix: [], shell: process.platform === 'win32' }

  if (process.platform === 'darwin') {
    const bundled = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
    if (fs.existsSync(bundled)) return { command: 'sh', prefix: [bundled], shell: false }
  }
  fail('Cannot locate dsh. Put dsh in PATH or pass --dsh <path>.')
}

function runningTarget(profile) {
  if (process.platform === 'win32') {
    const out = spawnSync('tasklist', [], { encoding: 'utf8', windowsHide: true }).stdout || ''
    if (profile === 'desktop') return /DeepSeek Harness\.exe/i.test(out)
    return false
  }
  const out = spawnSync('ps', ['-axo', 'command='], { encoding: 'utf8' }).stdout || ''
  if (profile === 'desktop') return /DeepSeek Harness\.app|dsh-desktop-host/i.test(out)
  if (profile === 'web') return /(?:^|\s)dsh(?:\s+[^\n]*)?\sweb(?:\s|$)/m.test(out)
  return false
}

function waitUntilStopped(profile, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!runningTarget(profile)) return true
    const wait = spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},250)'], { stdio: 'ignore' })
    if (wait.error) break
  }
  return !runningTarget(profile)
}

function stopDesktopHost() {
  console.log('Desktop host is running; quitting it before installation...')
  if (process.platform === 'darwin') {
    spawnSync('osascript', ['-e', 'tell application "DeepSeek Harness" to quit'], { stdio: 'ignore' })
  } else if (process.platform === 'win32') {
    spawnSync('taskkill', ['/IM', 'DeepSeek Harness.exe'], { stdio: 'ignore', windowsHide: true })
  } else {
    spawnSync('pkill', ['-TERM', '-f', 'DeepSeek Harness|dsh-desktop-host'], { stdio: 'ignore' })
  }
  if (!waitUntilStopped('desktop')) fail('DeepSeek Harness did not exit within 15 seconds. Quit it manually and run the installer again.')
  console.log('Desktop host stopped.')
}

function startDesktopHost() {
  console.log('Restarting DeepSeek Harness...')
  if (process.platform === 'darwin') {
    const result = spawnSync('open', ['-a', 'DeepSeek Harness'], { stdio: 'ignore' })
    if (result.status !== 0) fail('Installation succeeded, but DeepSeek Harness could not be reopened. Start it manually.')
    return
  }
  if (process.platform === 'win32') {
    const candidates = [
      process.env.DSH_DESKTOP_EXE,
      process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe'),
      process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'DeepSeek Harness', 'DeepSeek Harness.exe'),
    ].filter(Boolean)
    const executable = candidates.find(candidate => fs.existsSync(candidate))
    if (!executable) {
      console.log('Installation succeeded. Start DeepSeek Harness manually.')
      return
    }
    const child = spawnSync('cmd', ['/c', 'start', '', executable], { stdio: 'ignore', windowsHide: true })
    if (child.status !== 0) console.log('Installation succeeded. Start DeepSeek Harness manually.')
    return
  }
  console.log('Installation succeeded. Start the desktop host manually.')
}

function run(command, args, options = {}) {
  const printable = [command, ...args].map(value => JSON.stringify(value)).join(' ')
  console.log(`> ${printable}`)
  const result = spawnSync(command, args, {
    cwd: options.cwd || repoRoot,
    encoding: 'utf8',
    stdio: options.capture ? 'pipe' : 'inherit',
    shell: options.shell || false,
    windowsHide: true,
    env: { ...process.env, DSH_HOME: dshHome },
  })
  if (result.error) fail(`${printable}: ${result.error.message}`)
  if (result.status !== 0) {
    if (options.capture) {
      if (result.stdout) process.stdout.write(result.stdout)
      if (result.stderr) process.stderr.write(result.stderr)
    }
    fail(`Command failed with exit code ${result.status}: ${printable}`, result.status || 1)
  }
  return result
}

function packArchive() {
  const result = run('npm', ['pack', '--json'], { cwd: repoRoot, capture: true })
  let report
  try {
    report = JSON.parse(result.stdout)
  } catch {
    fail(`npm pack returned invalid JSON:\n${result.stdout}`)
  }
  const filename = report?.[0]?.filename
  if (typeof filename !== 'string' || !filename.endsWith('.tgz')) fail('npm pack did not report a .tgz filename')
  const temporaryArchive = path.resolve(repoRoot, filename)
  if (!fs.existsSync(temporaryArchive)) fail(`npm pack archive was not created: ${temporaryArchive}`)

  const packageStore = path.join(dshHome, 'plugins', 'packages')
  fs.mkdirSync(packageStore, { recursive: true })
  const archive = path.join(packageStore, filename)
  fs.copyFileSync(temporaryArchive, archive)
  if (!keepTgz) fs.rmSync(temporaryArchive)
  return { archive, packageReport: report[0], temporaryArchive }
}

function installProfile(invocation, profile, archive) {
  console.log(`\nTG @xiaomajiang9919`)
  console.log(`Installing profile: ${profile}`)
  const args = [...invocation.prefix, 'plugin', '--profile', profile, 'add', archive]
  run(invocation.command, args, { shell: invocation.shell })
}

function verifyProfile(profile) {
  const manifestPath = path.join(profileDir(profile), 'package.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  const dependency = manifest.dependencies?.['dsh-purge-safe']
  const bundleCount = Array.isArray(manifest.dsh?.profile?.bundles)
    ? manifest.dsh.profile.bundles.filter(name => name === 'dsh-purge-safe').length
    : 0
  const installedManifest = path.join(profileDir(profile), 'node_modules', 'dsh-purge-safe', 'package.json')

  const checks = [
    ['dependency exists', typeof dependency === 'string'],
    ['dependency is not link:', typeof dependency === 'string' && !dependency.startsWith('link:')],
    ['bundle enabled exactly once', bundleCount === 1],
    ['installed package exists', fs.existsSync(installedManifest)],
  ]
  for (const [label, passed] of checks) console.log(`${passed ? 'PASS' : 'FAIL'} ${profile}: ${label}`)
  if (checks.some(([, passed]) => !passed)) fail(`Verification failed for profile ${profile}`)

  const installed = JSON.parse(fs.readFileSync(installedManifest, 'utf8'))
  return { profile, dependency, version: installed.version }
}

console.log('TG @xiaomajiang9919')
console.log('Building dsh-purge-safe local package')

const profiles = existingProfiles()
if (profiles.length === 0) fail(`No requested profile exists under ${path.join(dshHome, 'profiles')}`)
let restartDesktop = false
for (const profile of profiles) {
  if (!runningTarget(profile) || allowRunning) continue
  if (profile === 'desktop' && !noRestart) {
    stopDesktopHost()
    restartDesktop = true
    continue
  }
  const option = profile === 'desktop' ? 'Remove --no-restart or quit it manually.' : 'Stop it manually.'
  fail(`The ${profile} host is running. ${option} Use --allow-running only if you accept session reloads.`)
}

const invocation = resolveDshInvocation(profiles)
let archive
let temporaryArchive
let packageReport
const results = []
let completed = false
try {
  const packed = packArchive()
  archive = packed.archive
  temporaryArchive = packed.temporaryArchive
  packageReport = packed.packageReport
  console.log(`Packed: ${archive}`)
  console.log(`Package: ${packageReport.name}@${packageReport.version}`)

  for (const profile of profiles) {
    installProfile(invocation, profile, archive)
    results.push(verifyProfile(profile))
  }
  completed = true
} finally {
  if (!keepTgz && temporaryArchive && fs.existsSync(temporaryArchive)) fs.rmSync(temporaryArchive)
  if (restartDesktop && !completed) startDesktopHost()
}

console.log('\nTG @xiaomajiang9919')
console.log('Installation and verification finished')
for (const result of results) {
  console.log(`- ${result.profile}: dsh-purge-safe@${result.version} (${result.dependency})`)
}
if (restartDesktop) startDesktopHost()
console.log(restartDesktop
  ? 'DeepSeek Harness was reopened. Open dsh-purge-safe -> Clean -> Apply.'
  : 'Start each installed host, then open dsh-purge-safe -> Clean -> Apply.')
