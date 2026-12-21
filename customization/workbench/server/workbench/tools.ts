import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { readWorkbenchBundle } from "./catalog.js";
import {
  replacesWorkbench,
  validWorkbenchKey,
  workbenchKey,
  type AppWorkbench,
} from "./manifest.js";

const leaseMs = 30_000;
const callMs = 90_000;
const maxPayload = 48_000;
const validId = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);

type Reply = { ok: boolean; value: unknown };
type Job = {
  id: string;
  tool: string;
  args: unknown;
  expiresAt: number;
  approvalRequired: boolean;
};
type Binding = {
  plugin: AppWorkbench;
  threadId?: string;
  starting?: boolean;
  seenAt: number;
  waiting?: (job: Job | null) => void;
  pending?: { job: Job; finish: (reply: Reply) => void };
};

const failure = (message: string): Reply => ({ ok: false, value: message });

export class WorkbenchTools {
  private bindings = new Map<string, Binding>();
  private turns = new Map<string, { token: string; plan: boolean; fullAccess: boolean }>();

  constructor(
    private directory: string,
    private sessions = directory,
  ) {}

  async bind(key: string) {
    const { manifest } = await readWorkbenchBundle(this.directory, key);
    if (!manifest.tools) throw new Error("此工作台未声明 Agent 工具。");
    for (const [token, entry] of this.bindings) if (!this.alive(entry)) this.close(token);
    if (this.bindings.size >= 128) throw new Error("工作台连接过多，请稍后重试。");
    const token = randomUUID();
    this.bindings.set(token, { plugin: manifest, seenAt: Date.now() });
    return token;
  }

  private alive(binding: Binding) {
    return Date.now() - binding.seenAt < leaseMs || !!binding.pending;
  }

  require(token: unknown) {
    const binding = typeof token === "string" ? this.bindings.get(token) : undefined;
    if (!binding || !this.alive(binding)) throw new Error("工作台连接已断开，请重新打开侧栏。");
    return binding;
  }

  private sessionFile(threadId: string) {
    if (!validId(threadId)) throw new Error("Invalid workbench session ID");
    return path.join(this.sessions, ".tool-sessions", threadId);
  }

  async createThread<T>(
    token: string,
    start: (plugin: AppWorkbench) => Promise<T & { thread: { id: string } }>,
  ) {
    const binding = this.require(token);
    if (binding.threadId || binding.starting) throw new Error("请使用新会话的工作台连接。");
    binding.starting = true;
    try {
      const result = await start(binding.plugin);
      const file = this.sessionFile(result.thread.id);
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await fs.writeFile(file, workbenchKey(binding.plugin), { mode: 0o600, flag: "wx" });
      binding.threadId = result.thread.id;
      return result;
    } finally {
      binding.starting = false;
    }
  }

  async validate(token: string, threadId: string) {
    const binding = this.require(token);
    if (binding.threadId && binding.threadId !== threadId)
      throw new Error("这个工作台页面已绑定到另一个会话。");
    const key = await fs.readFile(this.sessionFile(threadId), "utf8").catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return "";
    });
    if (workbenchKey(binding.plugin) !== key) {
      const previous = validWorkbenchKey(key)
        ? await readWorkbenchBundle(this.directory, key)
            .then(({ manifest }) => manifest)
            .catch(() => undefined)
        : undefined;
      if (!previous || !replacesWorkbench(binding.plugin, previous))
        throw new Error("此会话没有注册当前工作台的工具。请打开工作台后新建会话。");
    }
    // Recheck after the file read in case another turn claimed this connection.
    if (this.require(token) !== binding || (binding.threadId && binding.threadId !== threadId))
      throw new Error("工作台连接已切换。");
    binding.threadId = threadId;
    return binding.plugin;
  }

  async begin(
    token: string,
    threadId: string,
    { plan, fullAccess }: { plan: boolean; fullAccess: boolean },
  ) {
    const plugin = await this.validate(token, threadId);
    this.turns.set(threadId, { token, plan, fullAccess });
    return plugin;
  }

  end(threadId: string) {
    const turn = this.turns.get(threadId);
    this.turns.delete(threadId);
    if (turn) this.bindings.get(turn.token)?.pending?.finish(failure("当前 Codex 请求已结束。"));
  }

  reset() {
    for (const threadId of this.turns.keys()) this.end(threadId);
  }

  async forget(threadId: string) {
    if (validId(threadId)) await fs.rm(this.sessionFile(threadId), { force: true });
  }

  close(token: string) {
    const binding = this.bindings.get(token);
    this.bindings.delete(token);
    binding?.waiting?.(null);
    binding?.pending?.finish(failure("工作台已关闭，执行结果未确认。"));
  }

  async poll(token: string, after: unknown, signal: AbortSignal) {
    const binding = this.require(token);
    binding.seenAt = Date.now();
    if (binding.pending && binding.pending.job.id !== after)
      return { job: binding.pending.job, active: false };
    if ((after && !binding.pending) || binding.waiting || signal.aborted)
      return { job: null, active: binding.pending?.job.id === after };
    const job = await new Promise<Job | null>((resolve) => {
      const abort = () => finish(null);
      const timeout = setTimeout(abort, 12_000);
      const finish = (job: Job | null) => {
        clearTimeout(timeout);
        signal.removeEventListener("abort", abort);
        binding.waiting = undefined;
        resolve(job);
      };
      binding.waiting = finish;
      signal.addEventListener("abort", abort, { once: true });
    });
    return { job, active: binding.pending?.job.id === after };
  }

  reply(token: string, id: string, reply: Reply) {
    const binding = this.require(token);
    if (binding.pending?.job.id !== id) return;
    binding.seenAt = Date.now();
    binding.pending.finish(
      typeof reply?.ok === "boolean" && Buffer.byteLength(JSON.stringify(reply)) <= maxPayload
        ? reply
        : failure("工作台返回的数据格式无效或超出大小限制。"),
    );
  }

  async call(threadId: string, name: string, args: unknown): Promise<Reply> {
    const turn = this.turns.get(threadId);
    const binding = turn && this.bindings.get(turn.token);
    if (!binding || !this.alive(binding) || binding.threadId !== threadId)
      return failure("当前请求没有连接工作台。请打开对应工作台并重新发送请求。");
    const tool = binding.plugin.tools?.find((entry) => entry.name === name);
    if (!tool) return failure("当前工作台未声明此工具。");
    if (turn.plan && tool.access === "confirm")
      return failure("计划模式只能读取工作台。切换到执行模式后可请求修改。");
    if (binding.pending) return failure("工作台正在处理另一条调用，请等待结果。");
    if (
      !args ||
      typeof args !== "object" ||
      Array.isArray(args) ||
      Buffer.byteLength(JSON.stringify(args)) > maxPayload
    )
      return failure("工作台工具参数无效或超出大小限制。");
    const approvalRequired =
      tool.access === "confirm" && !(turn.fullAccess && binding.plugin.followsSessionApproval);
    const job: Job = {
      id: randomUUID(),
      tool: name,
      args,
      expiresAt: Date.now() + callMs,
      approvalRequired,
    };
    return new Promise((resolve) => {
      const timeout = setTimeout(
        () =>
          finish(
            failure(
              approvalRequired ? "工作台确认未在时限内返回。" : "工作台调用超时，未收到执行结果。",
            ),
          ),
        callMs,
      );
      const finish = (reply: Reply) => {
        clearTimeout(timeout);
        binding.pending = undefined;
        binding.waiting?.(null);
        resolve(reply);
      };
      binding.pending = { job, finish };
      binding.waiting?.(job);
    });
  }
}
