import { spawn, execFile, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import type { IncomingMessage, Server } from "node:http";
import { createConnection } from "node:net";
import os from "node:os";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { WebSocket, WebSocketServer } from "ws";

const id = () => randomBytes(24).toString("hex");
const validToken = (token: unknown): token is string =>
  typeof token === "string" && /^[a-f0-9]{48}$/.test(token);
const executeFile = promisify(execFile);
const runtimeScript = fileURLToPath(
  new URL("../../workbenches/blender/runtime/bridge.py", import.meta.url),
);
const desktop = { width: 1100, height: 760 };
const workerOperations = new Set(["status", "inspect", "catalog", "preview", "apply"]);
const idleMs = 20 * 60_000;
const maxConnections = 3;

export class BlenderOperationError extends Error {}

async function waitFor<T>(probe: () => Promise<T | undefined>, timeout: number) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await probe();
    if (result !== undefined) return result;
    await delay(80);
  }
  throw new Error("等待 Blender 响应超时。");
}

const exists = (file: string) =>
  fs.access(file).then(
    () => true,
    () => false,
  );

class BlenderInstance {
  readonly viewers = new Set<WebSocket>();
  readonly viewToken = id();
  readonly processes: ChildProcess[] = [];
  private diagnostic = "";
  private pending = 0;
  private queue = Promise.resolve();
  private stopped = false;
  lastUse = Date.now();
  constructor(
    readonly project: string,
    readonly spool: string,
  ) {}

  get vncSocket() {
    return path.join(this.spool, "view.sock");
  }
  get savedFile() {
    return path.join(this.project, "project.blend");
  }
  get alive() {
    return (
      !this.stopped &&
      this.processes.every(
        (proc) =>
          proc.exitCode === null &&
          proc.signalCode === null &&
          !this.diagnostic.startsWith("spawn:"),
      )
    );
  }
  get idle() {
    return !this.viewers.size && !this.pending && Date.now() - this.lastUse > idleMs;
  }

  private launch(executable: string, args: string[], env: NodeJS.ProcessEnv, display = false) {
    const proc = spawn(executable, args, {
      cwd: this.project,
      env,
      stdio: display ? ["ignore", "ignore", "pipe", "pipe"] : ["ignore", "ignore", "pipe"],
    });
    this.processes.push(proc);
    proc.stderr?.on("data", (data: Buffer) => {
      if (!this.diagnostic.startsWith("spawn:"))
        this.diagnostic = (this.diagnostic + data.toString()).slice(-2000);
    });
    proc.once("error", (error) => {
      this.diagnostic = `spawn: ${error.message}`;
    });
    return proc;
  }

  async start() {
    const auth = path.join(this.spool, "auth");
    await fs.writeFile(auth, "", { mode: 0o600 });
    const env: NodeJS.ProcessEnv = {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([name]) => !/^(CODEX_|HG_WORKBENCH_)/.test(name)),
      ),
      XAUTHORITY: auth,
      CODEX_BLENDER_SPOOL: this.spool,
      BLENDER_USER_CONFIG: path.join(this.spool, "blender-config"),
      LIBGL_ALWAYS_SOFTWARE: process.env.BLENDER_WORKBENCH_SOFTWARE === "0" ? "0" : "1",
    };
    const xvfb = this.launch(
      "Xvfb",
      [
        "-displayfd",
        "3",
        "-screen",
        "0",
        `${desktop.width}x${desktop.height}x24`,
        "-nolisten",
        "tcp",
        "-auth",
        auth,
        "+extension",
        "GLX",
        "-noreset",
      ],
      env,
      true,
    );
    let number = "";
    xvfb.stdio[3]?.on("data", (data: Buffer) => {
      number += data.toString();
    });
    const display = await waitFor(async () => {
      this.check();
      return /^\d+\n$/.test(number) ? `:${number.trim()}` : undefined;
    }, 5000);
    await executeFile("xauth", ["-f", auth, "add", display, ".", randomBytes(16).toString("hex")]);
    env.DISPLAY = display;
    const file = (await exists(this.savedFile)) ? [this.savedFile] : [];
    this.launch(
      process.env.BLENDER_WORKBENCH_BIN || "blender",
      [
        "--factory-startup",
        "--disable-autoexec",
        "--no-window-focus",
        "-p",
        "0",
        "0",
        String(desktop.width),
        String(desktop.height),
        "-t",
        "4",
        ...file,
        "--python",
        runtimeScript,
      ],
      env,
    );
    this.launch(
      process.env.BLENDER_WORKBENCH_VNC || "x11vnc",
      [
        "-display",
        display,
        "-auth",
        auth,
        "-unixsock",
        this.vncSocket,
        "-rfbport",
        "0",
        "-forever",
        "-shared",
        "-noxdamage",
        "-nopw",
        "-norepeat",
        "-quiet",
      ],
      env,
    );
    await waitFor(async () => {
      this.check();
      return (await exists(this.vncSocket)) ? true : undefined;
    }, 12_000);
    return this.request("status", {}, 40_000);
  }

  private check() {
    if (!this.alive)
      throw new Error(`Blender 桌面进程已退出。${this.diagnostic.trim().slice(-700)}`);
  }

  use<T>(work: () => Promise<T>) {
    if (this.pending >= 4) throw new Error("Blender 正在处理操作，请稍后重试。");
    this.lastUse = Date.now();
    this.pending++;
    const result = this.queue.then(async () => {
      this.check();
      return work();
    });
    this.queue = result.then(
      () => {},
      () => {},
    );
    return result.finally(() => {
      this.pending--;
    });
  }

  async request(operation: string, args: object, timeout = 23_000) {
    this.check();
    const nonce = id().slice(0, 16);
    const request = path.join(this.spool, `request-${nonce}.json`);
    const response = path.join(this.spool, `response-${nonce}.json`);
    const temp = path.join(this.spool, `write-${nonce}.tmp`);
    await fs.writeFile(temp, JSON.stringify({ operation, arguments: args }), { mode: 0o600 });
    await fs.rename(temp, request);
    try {
      const payload = await waitFor(async () => {
        this.check();
        return await fs.readFile(response, "utf8").catch((error) => {
          if (error.code !== "ENOENT") throw error;
          return undefined;
        });
      }, timeout);
      const result = JSON.parse(payload);
      if (!result.ok) throw new BlenderOperationError(result.error || "Blender 操作失败。");
      return result.value;
    } finally {
      await Promise.all(
        [request, response].map((file) => fs.rm(file, { force: true }).catch(() => {})),
      );
    }
  }

  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    for (const viewer of this.viewers) viewer.terminate();
    const processes = [...this.processes].reverse();
    for (const proc of processes) proc.kill("SIGTERM");
    const done = () =>
      processes.every((p) => p.pid === undefined || p.exitCode !== null || p.signalCode !== null);
    await waitFor(async () => done() || undefined, 1500).catch(() => {
      for (const proc of processes) proc.kill("SIGKILL");
    });
    await fs.rm(this.spool, { recursive: true, force: true });
  }
}

/** Each browser project has its own display and interpreter. Project capabilities never enter a model prompt. */
export class BlenderRuntime {
  private instances = new Map<string, BlenderInstance>();
  private starting = new Map<string, Promise<BlenderInstance>>();
  private sweep?: ReturnType<typeof setInterval>;
  private closed = false;

  constructor(
    private directory: string,
    private route: (pathname: string) => string,
  ) {}

  private async create(token: string) {
    const project = path.join(this.directory, token);
    await fs.mkdir(project, { recursive: true, mode: 0o700 });
    const instance = new BlenderInstance(project, await fs.mkdtemp(path.join(os.tmpdir(), "cwb-")));
    try {
      await instance.start();
      if (this.closed) throw new Error("Blender 服务正在关闭。");
      this.instances.set(token, instance);
      return instance;
    } catch (error) {
      await instance.stop();
      throw error;
    }
  }

  async open(resume?: unknown) {
    if (this.closed) throw new Error("Blender 服务正在关闭。");
    const token =
      validToken(resume) && (await exists(path.join(this.directory, resume))) ? resume : id();
    let instance = this.instances.get(token);
    if (!instance?.alive) {
      let pending = this.starting.get(token);
      if (!pending) {
        for (const [existing, item] of this.instances)
          if (!item.alive || item.idle) {
            this.instances.delete(existing);
            void item.stop().catch(() => {});
          }
        if (this.instances.size + this.starting.size >= maxConnections)
          throw new Error("正在使用的 Blender 桌面已达到上限。");
        pending = this.create(token).finally(() => this.starting.delete(token));
        this.starting.set(token, pending);
        if (!this.sweep) {
          this.sweep = setInterval(() => {
            for (const [key, item] of this.instances)
              if (!item.alive || item.idle) {
                this.instances.delete(key);
                void item.stop().catch(() => {});
              }
          }, 60_000);
          this.sweep.unref();
        }
      }
      instance = await pending;
    }
    instance.lastUse = Date.now();
    const view = this.route(`/api/workbench/blender/view/${instance.viewToken}`);
    return { token, view };
  }

  private require(token: unknown) {
    const instance = validToken(token) ? this.instances.get(token) : undefined;
    if (!instance?.alive) throw new Error("Blender 已断开，请重新连接。");
    return instance;
  }

  call(token: unknown, operation: string, args: object) {
    if (!workerOperations.has(operation)) throw new Error("未知的 Blender 操作。");
    const project = this.require(token);
    return project.use(() => project.request(operation, args));
  }

  async save(token: unknown, expectedRevision?: unknown) {
    const project = this.require(token);
    return project.use(async () => {
      await project.request("save", { path: project.savedFile, expectedRevision });
      return {
        filename: "project.blend",
        download: this.route(`/api/workbench/blender/download?token=${token}`),
      };
    });
  }

  async download(token: unknown) {
    const project = this.require(token);
    const target = await fs.lstat(project.savedFile);
    if (!target.isFile()) throw new Error("请先保存 .blend。");
    return { path: project.savedFile, size: target.size };
  }

  async upload(token: unknown, req: IncomingMessage, maximum: number, expectedRevision: unknown) {
    const project = this.require(token);
    if (Number(req.headers["content-length"]) > maximum)
      throw new Error(".blend 文件超过上传大小限制。");
    return project.use(async () => {
      const file = path.join(project.project, `upload-${id().slice(0, 16)}.blend`);
      let bytes = 0;
      try {
        const limit = new Transform({
          transform(chunk: Buffer, _encoding, done) {
            bytes += chunk.length;
            if (bytes > maximum) done(new Error(".blend 文件超过上传大小限制。"));
            else done(null, chunk);
          },
        });
        // Destroy the iterator, not the HTTP socket, if the size check fails.
        await pipeline(
          req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>,
          limit,
          createWriteStream(file, { flags: "wx", mode: 0o600 }),
        );
        if (!bytes) throw new Error("选择的 .blend 文件为空。");
        await project.request("open", { path: file, expectedRevision });
        await project.request("save", { path: project.savedFile });
        return project.request("status", {});
      } finally {
        await fs.rm(file, { force: true }).catch(() => {});
      }
    });
  }

  attach(server: Server) {
    const ws = new WebSocketServer({
      noServer: true,
      perMessageDeflate: false,
      maxPayload: 128 * 1024,
    });
    const prefix = this.route("/api/workbench/blender/view/");
    server.on("upgrade", (req, socket, head) => {
      const url = req.url || "";
      if (!url.startsWith(prefix)) return;
      const token = url.slice(prefix.length);
      const project =
        validToken(token) &&
        [...this.instances.values()].find((item) => item.viewToken === token && item.alive);
      if (!project || project.viewers.size >= 2) {
        socket.destroy();
        return;
      }
      ws.handleUpgrade(req, socket, head, (viewer) => {
        const vnc = createConnection(project.vncSocket);
        project.viewers.add(viewer);
        project.lastUse = Date.now();
        vnc.on("data", (chunk) => {
          if (viewer.readyState !== WebSocket.OPEN) return;
          vnc.pause();
          viewer.send(chunk, { binary: true }, (error) => {
            if (error) vnc.destroy();
            else vnc.resume();
          });
        });
        viewer.on("message", (chunk, binary) => {
          if (!binary || vnc.writableLength > 512 * 1024) return viewer.terminate();
          vnc.write(Array.isArray(chunk) ? Buffer.concat(chunk) : Buffer.from(chunk as Buffer));
        });
        viewer.on("error", () => vnc.destroy());
        viewer.on("close", () => {
          vnc.destroy();
          project.viewers.delete(viewer);
          project.lastUse = Date.now();
        });
        vnc.on("error", () => viewer.terminate());
        vnc.on("close", () => viewer.terminate());
      });
    });
  }

  async stop() {
    this.closed = true;
    clearInterval(this.sweep);
    await Promise.allSettled(this.starting.values());
    await Promise.allSettled([...this.instances.values()].map((item) => item.stop()));
    this.instances.clear();
  }
}
