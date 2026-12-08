import { createServer } from "vite"
import { fileURLToPath } from "node:url"
import { spawn } from "node:child_process"
import { createServer as createPortProbe } from "node:net"

const server = await createServer({ configFile: fileURLToPath(new URL("./vite.config.ts", import.meta.url)) })
try {
  // Vite maps port 0 back to 5173; ask the OS for an available port first.
  const port = await new Promise((resolve, reject) => {
    const probe = createPortProbe()
    probe.once("error", reject)
    probe.listen(0, "127.0.0.1", () => {
      const port = probe.address().port
      probe.close(() => resolve(port))
    })
  })
  await server.listen(port)
  const address = server.httpServer.address()
  console.log(`GUI fixture: http://127.0.0.1:${address.port}`)
  process.exitCode = await new Promise((resolve, reject) => {
    const child = spawn(process.env.PYTHON ?? "python", [fileURLToPath(new URL("./smoke.py", import.meta.url)), `http://127.0.0.1:${address.port}`], { stdio: "inherit", windowsHide: true })
    child.once("error", reject)
    child.once("exit", (code) => resolve(code ?? 1))
  })
} finally {
  await server.close()
}
