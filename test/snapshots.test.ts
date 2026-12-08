import { afterEach, expect, test } from "bun:test"
import { execFile } from "node:child_process"
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, readdir, rm, symlink, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { createSnapshots } from "../src/snapshots"

const exec = promisify(execFile)
const temporary: string[] = []

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

async function fixture() {
  const base = await mkdtemp(path.join(tmpdir(), "request-controls-snapshots-"))
  temporary.push(base)
  const root = path.join(base, "workspace with spaces")
  const storageDirectory = path.join(base, "snapshot store")
  await mkdir(root)
  return { root, storageDirectory, snapshots: createSnapshots(root, { storageDirectory }) }
}

test("restores edits, deletions, created files and raw binary/CRLF across instances", async () => {
  const { root, storageDirectory, snapshots } = await fixture()
  const binary = Buffer.from([0, 255, 13, 10, 128, 0, 42])
  await writeFile(path.join(root, "text.txt"), "first\r\nsecond\r\n")
  await writeFile(path.join(root, "untracked.bin"), binary)
  await mkdir(path.join(root, "nested"))
  await writeFile(path.join(root, "nested/deleted.txt"), "restore me")
  const before = await snapshots.capture()
  expect(await snapshots.capture()).toBe(before)

  await writeFile(path.join(root, "text.txt"), "edited\n")
  await unlink(path.join(root, "untracked.bin"))
  await unlink(path.join(root, "nested/deleted.txt"))
  await writeFile(path.join(root, "created.bin"), Buffer.from([254, 0, 1]))
  const after = await snapshots.capture()
  expect(after).not.toBe(before)

  const reopened = createSnapshots(root, { storageDirectory })
  await reopened.restore(before)
  expect(await readFile(path.join(root, "text.txt"))).toEqual(Buffer.from("first\r\nsecond\r\n"))
  expect(await readFile(path.join(root, "untracked.bin"))).toEqual(binary)
  expect(await readFile(path.join(root, "nested/deleted.txt"), "utf8")).toBe("restore me")
  expect(await lstat(path.join(root, "created.bin")).catch(() => null)).toBeNull()
  expect(await reopened.capture()).toBe(before)

  // A completed step is restored from its after-tree, not its before-tree.
  await reopened.restore(after)
  expect(await readFile(path.join(root, "text.txt"), "utf8")).toBe("edited\n")
  expect(await readFile(path.join(root, "created.bin"))).toEqual(Buffer.from([254, 0, 1]))
  expect(await lstat(path.join(root, "untracked.bin")).catch(() => null)).toBeNull()
})

test("honors nested gitignore rules and preserves excluded data", async () => {
  const { root, snapshots } = await fixture()
  await writeFile(path.join(root, ".gitignore"), "*.log\n!keep.log\nignored/\n")
  await mkdir(path.join(root, "nested"))
  await writeFile(path.join(root, "nested/.gitignore"), "private.txt\n")
  for (const directory of [".git", "node_modules", "ignored", ".opencode-request-controls", ".opencode/request-controls/snapshots"]) {
    await mkdir(path.join(root, directory), { recursive: true })
    await writeFile(path.join(root, directory, "data"), "original")
  }
  await writeFile(path.join(root, "ignored.log"), "original")
  await writeFile(path.join(root, "keep.log"), "included")
  await writeFile(path.join(root, "nested/private.txt"), "original")
  const tree = await snapshots.capture()
  for (const file of [".git/data", "node_modules/data", "ignored/data", ".opencode-request-controls/data", ".opencode/request-controls/snapshots/data", "ignored.log", "nested/private.txt"]) {
    await writeFile(path.join(root, file), "leave this change")
  }
  expect(await snapshots.capture()).toBe(tree)
  await writeFile(path.join(root, "keep.log"), "changed")
  await snapshots.restore(tree)
  expect(await readFile(path.join(root, "keep.log"), "utf8")).toBe("included")
  expect(await readFile(path.join(root, "ignored.log"), "utf8")).toBe("leave this change")
  expect(await readFile(path.join(root, "node_modules/data"), "utf8")).toBe("leave this change")
})

test("never changes the working repository HEAD, index, refs or filtered bytes", async () => {
  const { root, snapshots } = await fixture()
  const git = (...args: string[]) => exec("git", ["-C", root, ...args])
  await git("init", "--quiet")
  await git("config", "core.autocrlf", "true")
  await writeFile(path.join(root, ".gitattributes"), "*.txt text eol=lf\n")
  await writeFile(path.join(root, "tracked.txt"), "committed\r\n")
  await git("add", ".")
  await git("-c", "user.name=Snapshot Test", "-c", "user.email=snapshot@example.test", "commit", "--quiet", "-m", "initial")
  await writeFile(path.join(root, "tracked.txt"), "staged\r\n")
  await git("add", "tracked.txt")
  await writeFile(path.join(root, "tracked.txt"), "unstaged\r\n")
  const head = await readFile(path.join(root, ".git/HEAD"))
  const index = await readFile(path.join(root, ".git/index"))
  const refs = (await git("show-ref")).stdout
  const tree = await snapshots.capture()
  await writeFile(path.join(root, "tracked.txt"), "different\n")
  await snapshots.restore(tree)
  expect(await readFile(path.join(root, "tracked.txt"))).toEqual(Buffer.from("unstaged\r\n"))
  expect(await readFile(path.join(root, ".git/HEAD"))).toEqual(head)
  expect(await readFile(path.join(root, ".git/index"))).toEqual(index)
  expect((await git("show-ref")).stdout).toBe(refs)
})

test("serializes capture/restore operations and recovers the queue after a rejection", async () => {
  const { root, snapshots } = await fixture()
  await writeFile(path.join(root, "file"), "before")
  const before = await snapshots.capture()
  await writeFile(path.join(root, "file"), "after")
  const [after] = await Promise.all([snapshots.capture(), snapshots.restore(before), snapshots.capture()])
  expect(after).not.toBe(before)
  expect(await snapshots.capture()).toBe(before)
  await expect(snapshots.restore("../not-a-tree")).rejects.toThrow("Invalid snapshot")
  expect(await snapshots.capture()).toBe(before)
})

test("restores file/directory transitions without recursively deleting content", async () => {
  const { root, snapshots } = await fixture()
  await writeFile(path.join(root, "entry"), "file")
  const fileTree = await snapshots.capture()
  await unlink(path.join(root, "entry"))
  await mkdir(path.join(root, "entry/nested"), { recursive: true })
  await writeFile(path.join(root, "entry/nested/content"), "directory")
  const directoryTree = await snapshots.capture()
  await snapshots.restore(fileTree)
  expect(await readFile(path.join(root, "entry"), "utf8")).toBe("file")
  await snapshots.restore(directoryTree)
  expect(await readFile(path.join(root, "entry/nested/content"), "utf8")).toBe("directory")
})

test("rejects missing and corrupt snapshots before deleting or overwriting files", async () => {
  const { root, storageDirectory, snapshots } = await fixture()
  await writeFile(path.join(root, "file"), "snapshot")
  const tree = await snapshots.capture()
  await writeFile(path.join(root, "file"), "keep current")
  await writeFile(path.join(root, "created"), "keep created")
  await expect(snapshots.restore("0".repeat(64))).rejects.toThrow()
  const [workspace] = await readdir(storageDirectory)
  const blobDirectory = path.join(storageDirectory, workspace!, "blobs")
  const [blob] = await readdir(blobDirectory)
  await writeFile(path.join(blobDirectory, blob!), "corrupt")
  await expect(snapshots.restore(tree)).rejects.toThrow("Snapshot content is corrupt")
  expect(await readFile(path.join(root, "file"), "utf8")).toBe("keep current")
  expect(await readFile(path.join(root, "created"), "utf8")).toBe("keep created")
})

test("refuses an in-workspace store", async () => {
  const { root } = await fixture()
  const snapshots = createSnapshots(root, { storageDirectory: path.join(root, "snapshots") })
  await expect(snapshots.capture()).rejects.toThrow("outside the workspace")
})

test("restore reports a directory collision without deleting ignored contents", async () => {
  const { root, snapshots } = await fixture()
  await writeFile(path.join(root, ".gitignore"), "*.log\n")
  await writeFile(path.join(root, "file"), "snapshot")
  const tree = await snapshots.capture()
  await unlink(path.join(root, "file"))
  await mkdir(path.join(root, "file"))
  await writeFile(path.join(root, "file/ignored.log"), "keep")
  await expect(snapshots.restore(tree)).rejects.toThrow()
  expect(await readFile(path.join(root, "file/ignored.log"), "utf8")).toBe("keep")
})

test.skipIf(process.platform === "win32")("preserves POSIX symlinks and executable permissions without following links", async () => {
  const { root, snapshots } = await fixture()
  await writeFile(path.join(root, "script"), "#!/bin/sh\n")
  await chmod(path.join(root, "script"), 0o751)
  await symlink("script", path.join(root, "link"))
  const tree = await snapshots.capture()
  await unlink(path.join(root, "link"))
  await writeFile(path.join(root, "link"), "not a symlink")
  await chmod(path.join(root, "script"), 0o644)
  await snapshots.restore(tree)
  expect((await lstat(path.join(root, "link"))).isSymbolicLink()).toBe(true)
  expect(await readlink(path.join(root, "link"))).toBe("script")
  expect((await lstat(path.join(root, "script"))).mode & 0o777).toBe(0o751)
})

test.skipIf(process.platform !== "win32")("explicitly rejects Windows junctions rather than flattening them", async () => {
  const { root, snapshots } = await fixture()
  await mkdir(path.join(root, "target"))
  await writeFile(path.join(root, "target/file"), "unchanged")
  await symlink(path.join(root, "target"), path.join(root, "junction"), "junction")
  await expect(snapshots.capture()).rejects.toThrow("Unsupported snapshot symlink metadata")
  expect((await lstat(path.join(root, "junction"))).isSymbolicLink()).toBe(true)
  expect(await readFile(path.join(root, "target/file"), "utf8")).toBe("unchanged")
})
