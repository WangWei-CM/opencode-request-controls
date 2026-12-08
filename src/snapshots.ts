import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { chmod, lstat, mkdir, readFile, readdir, readlink, realpath, rename, rm, rmdir, symlink, unlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"

const exec = promisify(execFile)
const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex")
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT"
const excluded = (name: string) => name === ".git" || name === "node_modules" || name === ".opencode-request-controls"
const reserved = (name: string) => name.split("/").some(excluded) || name === ".opencode/request-controls/snapshots" || name.startsWith(".opencode/request-controls/snapshots/")
const decode = (value: Buffer) => new TextDecoder("utf-8", { fatal: true }).decode(value)

type Entry = { path: string; kind: "file" | "symlink"; hash: string; mode: number }
type File = Omit<Entry, "hash"> & { absolute: string }

/**
 * Independent, byte-preserving snapshots. Git is used only to evaluate ignore rules
 * in a private empty repository; the working repository's index and HEAD are never used.
 * Empty directories, timestamps, ACLs and hard-link relationships are not preserved.
 * Operations on this instance are serialized, but external writers must be quiescent.
 * Restore is not a filesystem transaction: an I/O failure can leave partial changes.
 */
export function createSnapshots(directory: string, options: { storageDirectory?: string } = {}) {
  let queue: Promise<unknown> = Promise.resolve()
  let initialized: Promise<{ root: string; store: string }> | undefined
  // Inherited Git environment overrides must not redirect even `git init` into
  // the user's repository. Normal Git config still supplies global ignore rules.
  const gitEnvironment = { ...process.env }
  for (const name of Object.keys(gitEnvironment)) {
    if (name.startsWith("GIT_")) delete gitEnvironment[name]
  }

  function serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = queue.then(operation)
    queue = next.catch(() => {})
    return next
  }

  async function initialize() {
    const root = await realpath(directory)
    if (!(await lstat(root)).isDirectory()) throw new Error("Snapshot workspace must be a directory")
    const base = path.resolve(options.storageDirectory ?? path.join(
      process.env.XDG_DATA_HOME || process.env.LOCALAPPDATA || path.join(homedir(), ".local", "share"),
      "opencode-request-controls", "snapshots",
    ))
    const inside = (candidate: string) => {
      const relative = path.relative(root, candidate)
      return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
    }
    if (inside(base)) throw new Error("Snapshot storage must be outside the workspace")
    await mkdir(base, { recursive: true })
    const canonical = await realpath(base)
    if (inside(canonical)) throw new Error("Snapshot storage must be outside the workspace")
    const store = path.join(canonical, digest(root))
    await mkdir(path.join(store, "blobs"), { recursive: true })
    await mkdir(path.join(store, "trees"), { recursive: true })
    await exec("git", ["init", "--bare", "--quiet", "--template=", path.join(store, "ignore.git")], { env: gitEnvironment, windowsHide: true })
    return { root, store }
  }

  const context = () => initialized ??= initialize()

  async function list(root: string, store: string): Promise<File[]> {
    const { stdout, stderr } = await exec("git", [
      "--git-dir", path.join(store, "ignore.git"), "--work-tree", root,
      "ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z",
    ], { encoding: "buffer", maxBuffer: 64 * 1024 * 1024, windowsHide: true, env: { ...gitEnvironment, GIT_INDEX_FILE: path.join(store, "ignore.index") } })
    if (stderr.length) throw new Error(`Cannot evaluate snapshot ignore rules: ${decode(stderr).trim()}`)
    const ignored = new Set(decode(stdout).split("\0").filter(Boolean).map((name) => name.replace(/\/$/, "")))
    const result: File[] = []
    async function walk(relative: string) {
      for (const item of await readdir(path.join(root, relative), { encoding: "buffer" })) {
        const name = decode(item)
        // Backslashes cannot be round-tripped as portable manifest paths.
        if (name.includes("\\")) throw new Error(`Unsupported snapshot filename: ${name}`)
        const file = relative ? `${relative}/${name}` : name
        if (reserved(file) || ignored.has(file)) continue
        const absolute = path.join(root, file)
        const stat = await lstat(absolute)
        if (stat.isSymbolicLink()) {
          // Windows junctions and file/directory link types cannot be reconstructed
          // reliably from readlink alone. Refuse rather than dereference or flatten them.
          if (process.platform === "win32" || (stat.mode & 0o7777) !== 0o777) {
            throw new Error(`Unsupported snapshot symlink metadata: ${file}`)
          }
          result.push({ path: file, absolute, kind: "symlink", mode: 0o777 })
        } else if (stat.isDirectory()) {
          // Git does not descend into nested repositories when evaluating ignores.
          if (await lstat(path.join(absolute, ".git")).then(() => true, (error) => {
            if (missing(error)) return false
            throw error
          })) throw new Error(`Nested repositories are not supported by snapshots: ${file}`)
          await walk(file)
        } else if (stat.isFile()) {
          result.push({ path: file, absolute, kind: "file", mode: stat.mode & 0o7777 })
        } else {
          throw new Error(`Unsupported snapshot file type: ${file}`)
        }
      }
    }
    await walk("")
    return result.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  }

  async function put(destination: string, data: Buffer) {
    try {
      await lstat(destination)
      return
    } catch (error) {
      if (!missing(error)) throw error
    }
    const temporary = `${destination}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, data, { mode: 0o600, flag: "wx" })
      await rename(temporary, destination)
    } finally {
      await rm(temporary, { force: true })
    }
  }

  async function capture() {
    const { root, store } = await context()
    const files: Entry[] = []
    for (const file of await list(root, store)) {
      const data = file.kind === "symlink"
        ? await readlink(file.absolute, { encoding: "buffer" })
        : await readFile(file.absolute)
      const hash = digest(data)
      await put(path.join(store, "blobs", hash), data)
      files.push({ path: file.path, kind: file.kind, mode: file.mode, hash })
    }
    const manifest = Buffer.from(JSON.stringify({ version: 1, files }))
    const tree = digest(manifest)
    await put(path.join(store, "trees", tree), manifest)
    return tree
  }

  async function restore(tree: string) {
    if (!/^[a-f0-9]{64}$/.test(tree)) throw new Error("Invalid snapshot tree identifier")
    const { root, store } = await context()
    const manifest = await readFile(path.join(store, "trees", tree))
    if (digest(manifest) !== tree) throw new Error("Snapshot manifest is corrupt")
    const parsed = JSON.parse(manifest.toString("utf8"))
    if (parsed.version !== 1 || !Array.isArray(parsed.files)) throw new Error("Unsupported snapshot manifest")
    const files = parsed.files as Entry[]
    const data = new Map<string, Buffer>()
    const targets = new Map<string, Entry>()
    // Validate every object before making any workspace changes.
    for (const file of files) {
      if (typeof file.path !== "string" || file.path.includes("\\") || file.path.split("/").some((part) => !part || part === "." || part === "..")
        || reserved(file.path) || !/^[a-f0-9]{64}$/.test(file.hash) || !["file", "symlink"].includes(file.kind)
        || !Number.isInteger(file.mode) || file.mode < 0 || file.mode > 0o7777 || targets.has(file.path)) {
        throw new Error("Invalid snapshot entry")
      }
      if (file.kind === "symlink" && (process.platform === "win32" || file.mode !== 0o777)) {
        throw new Error(`Unsupported snapshot symlink metadata: ${file.path}`)
      }
      targets.set(file.path, file)
      if (!data.has(file.hash)) {
        const bytes = await readFile(path.join(store, "blobs", file.hash))
        if (digest(bytes) !== file.hash) throw new Error(`Snapshot content is corrupt: ${file.path}`)
        data.set(file.hash, bytes)
      }
    }
    const current = await list(root, store)
    const parents = new Set<string>()
    for (const file of current) {
      if (targets.get(file.path)?.kind === file.kind) continue
      await unlink(file.absolute)
      let parent = path.dirname(file.absolute)
      while (parent !== root) {
        parents.add(parent)
        parent = path.dirname(parent)
      }
    }
    // Never recursively delete directories: ignored contents must survive restoration.
    for (const parent of [...parents].sort((a, b) => b.length - a.length)) {
      await rmdir(parent).catch((error: NodeJS.ErrnoException) => {
        if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code ?? "")) throw error
      })
    }
    for (const file of files) {
      const parts = file.path.split("/")
      let parent = root
      for (const part of parts.slice(0, -1)) {
        parent = path.join(parent, part)
        const stat = await lstat(parent).catch((error) => {
          if (!missing(error)) throw error
        })
        if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw new Error(`Snapshot path is blocked: ${file.path}`)
        if (!stat) await mkdir(parent)
      }
      const destination = path.join(root, file.path)
      const stat = await lstat(destination).catch((error) => {
        if (!missing(error)) throw error
      })
      if (stat?.isDirectory()) await rmdir(destination)
      const temporary = path.join(parent, `.request-controls-${randomUUID()}.tmp`)
      try {
        if (file.kind === "symlink") {
          await symlink(data.get(file.hash)!, temporary)
        } else {
          await writeFile(temporary, data.get(file.hash)!, { flag: "wx", mode: file.mode })
          await chmod(temporary, file.mode)
        }
        await rename(temporary, destination)
      } finally {
        await rm(temporary, { force: true })
      }
    }
  }

  return {
    capture: () => serialize(capture),
    restore: (tree: string) => serialize(() => restore(tree)),
  }
}
